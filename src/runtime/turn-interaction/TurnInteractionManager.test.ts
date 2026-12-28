import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../../core/channel/index.js';
import { TurnInteractionManager } from './TurnInteractionManager.js';

const testLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function requestApproval(
  manager: TurnInteractionManager,
  signal: AbortSignal,
  overrides: Partial<Omit<ApprovalRequest, 'id'>> = {},
) {
  return manager.request({
    request: {
      callId: 'call-1', executionId: 'execution-1', toolName: 'demo_tool',
      operations: [{ action: 'tool_call', input: { nested: { value: 1 } } }],
      summary: 'Call demo_tool', sessionId: 'main', turnId: 'turn-1', ...overrides,
    },
    signal,
  });
}

describe('TurnInteractionManager approval lifecycle', () => {
  it.each([
    ['allow', { code: 'approved', source: 'user' }],
    ['deny', { code: 'user_denied', message: 'User denied this authorization request.' }],
  ] as const)('retains the %s proposal until final settlement and closes exactly once', async (decision, expected) => {
    const manager = new TurnInteractionManager(testLog);
    const closed = vi.fn();
    manager.onRequest(() => ({ status: 'accepted' }));
    manager.onClose((request, result) => {
      expect(manager.getPending()).toEqual([]);
      closed(request.id, result);
    });

    const candidate = requestApproval(manager, new AbortController().signal);
    const [request] = manager.getPending();
    manager.resolve(request.id, decision);
    await expect(candidate).resolves.toEqual(expected);
    expect(manager.getPending()).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
    expect(manager.settle(request.id, expected)).toBe(true);
    expect(manager.settle(request.id, { code: 'aborted', message: 'late' })).toBe(false);
    expect(closed).toHaveBeenCalledExactlyOnceWith(request.id, expected);
  });

  it('keeps same-execution requests independent and returns detached query snapshots', async () => {
    const manager = new TurnInteractionManager(testLog);
    manager.onRequest(() => ({ status: 'accepted' }));
    const controller = new AbortController();
    const first = requestApproval(manager, controller.signal, {
      originChannelId: 'websocket', originClientId: 'client-a',
    });
    const second = requestApproval(manager, controller.signal);
    const [one, two] = manager.getPending('main');
    expect(one.id).not.toBe(two.id);
    expect(manager.isExecutionAwaitingDecision('main', 'execution-1')).toBe(true);
    expect(manager.isExecutionAwaitingDecision('other', 'execution-1')).toBe(false);
    const operation = one.operations[0];
    if (operation.action !== 'tool_call') throw new Error('Expected opaque request.');
    Object.assign(operation.input, { nested: { value: 99 } });
    expect(manager.getPending('main')[0].operations[0]).toEqual({
      action: 'tool_call', input: { nested: { value: 1 } },
    });
    manager.resolve(one.id, 'deny');
    await expect(first).resolves.toMatchObject({ code: 'user_denied' });
    manager.settle(one.id, { code: 'user_denied', message: 'User denied.' });
    expect(manager.getPending().map(request => request.id)).toEqual([two.id]);
    expect(manager.isExecutionAwaitingDecision('main', 'execution-1')).toBe(true);
    controller.abort('idle_timeout');
    await expect(second).resolves.toMatchObject({ code: 'execution_timeout' });
    expect(manager.getPending()).toHaveLength(1);
    expect(manager.isExecutionAwaitingDecision('main', 'execution-1')).toBe(false);
    manager.settle(two.id, { code: 'execution_timeout', message: 'Execution timed out.' });
    expect(manager.getPending()).toEqual([]);
  });

  it('does not turn a candidate into approval when execution times out during finalization', async () => {
    const manager = new TurnInteractionManager(testLog);
    const controller = new AbortController();
    const closed = vi.fn();
    manager.onRequest(() => ({ status: 'accepted' }));
    manager.onClose(closed);
    const result = requestApproval(manager, controller.signal);
    const [request] = manager.getPending();
    manager.resolve(request.id, 'allow');
    await expect(result).resolves.toMatchObject({ code: 'approved' });
    controller.abort('total_timeout');
    expect(closed).not.toHaveBeenCalled();
    expect(manager.settle(request.id, { code: 'approved', source: 'user' })).toBe(true);
    expect(closed).toHaveBeenCalledExactlyOnceWith(request, expect.objectContaining({ code: 'execution_timeout' }));
  });

  it('proposes Allow All only for eligible Turns in the selected Session and permits reassessment', async () => {
    const manager = new TurnInteractionManager(testLog);
    const controller = new AbortController();
    manager.onRequest(() => ({ status: 'accepted' }));
    const first = requestApproval(manager, controller.signal);
    const ineligible = requestApproval(manager, controller.signal, { turnId: 'turn-ineligible' });
    const other = requestApproval(manager, controller.signal, { sessionId: 'other' });
    const [request, ineligibleRequest] = manager.getPending('main');
    expect(manager.authorizeSession('main', turnId => turnId === request.turnId)).toBe(1);
    await expect(first).resolves.toEqual({ code: 'approved', source: 'session_allow_all' });
    expect(manager.isAwaitingDecision(ineligibleRequest.id)).toBe(true);
    const next = manager.request({ request, signal: controller.signal });
    manager.resolve(request.id, 'deny');
    await expect(next).resolves.toMatchObject({ code: 'user_denied' });
    manager.close();
    await expect(ineligible).resolves.toMatchObject({ code: 'aborted' });
    await expect(other).resolves.toMatchObject({ code: 'aborted' });
  });

  it('keeps unanswered requests pending without its own timer and contains closure failures', async () => {
    vi.useFakeTimers();
    try {
      const manager = new TurnInteractionManager(testLog);
      manager.onRequest(() => ({ status: 'accepted' }));
      manager.onClose(() => { throw new Error('transport failed'); });
      const controller = new AbortController();
      let answered = false;
      const result = requestApproval(manager, controller.signal).then(value => {
        answered = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(answered).toBe(false);
      controller.abort('shutdown');
      await expect(result).resolves.toMatchObject({ code: 'aborted' });
      manager.settle(manager.getPending()[0].id, { code: 'aborted', message: 'Execution aborted.' });
      expect(testLog.error).toHaveBeenCalledWith('interaction close handler failed', expect.any(Object));
    } finally {
      vi.useRealTimers();
    }
  });
});
