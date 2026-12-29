import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createExecTool } from '../../../builtins/tools/environment/process/exec-tool.js';
import type { CommandRunOutcome } from '../../../builtins/tools/environment/process/exec-types.js';
import { processRegistry } from '../../../builtins/tools/environment/process/process-registry.js';
import { SessionManager } from '../../session/index.js';
import type { SupervisedToolExecutionContext, ToolExecutionOutput } from '../../tools/index.js';
import { getToolTurnAuthority } from '../../tools/execution.js';
import { DefaultAsyncToolExecutionFramework } from './framework.js';
import { SessionExecutions } from './session-executions.js';
import { ToolExecutionRuntimeState } from './runtime-state.js';
import { createToolControl } from './tool-control.js';

const SESSION_ID = '00000000-0000-4000-8000-000000000301';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('DefaultAsyncToolExecutionFramework', () => {
  let agentHome: string;
  let sessionManager: SessionManager;
  let runtimeState: ToolExecutionRuntimeState;
  let nextExecutionId: number;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'async-tool-framework-'));
    sessionManager = new SessionManager(agentHome);
    runtimeState = new ToolExecutionRuntimeState();
    nextExecutionId = 0;
    await sessionManager.materializeSession({
      sessionId: SESSION_ID,
      createdAt: Date.now(),
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(agentHome, { recursive: true, force: true });
  });

  function framework(sessionExecutions?: SessionExecutions) {
    return new DefaultAsyncToolExecutionFramework({
      sessionManager,
      reportDetachedFailure: vi.fn(),
      runtimeState,
      sessionExecutions,
      createExecutionId: () => `execution-${++nextExecutionId}`,
    });
  }

  function context(signal = new AbortController().signal) {
    return {
      sessionId: SESSION_ID,
      turnId: 'turn-1',
      subagentDepth: 0,
      signal,
    };
  }

  function call(
    callId: string,
    execute: (
      input: Readonly<Record<string, unknown>>,
      executionContext: SupervisedToolExecutionContext,
    ) => Promise<ToolExecutionOutput>,
  ) {
    return {
      callId,
      toolName: 'demo',
      unitId: 'builtin-demo',
      input: { callId },
      execute,
    };
  }

  function toolControl(registry: SessionExecutions, reportCancellationFailure = vi.fn()) {
    const subject = framework(registry);
    const execute = createToolControl(registry, () => false, reportCancellationFailure);
    return async (input: Record<string, unknown>, sessionId = SESSION_ID) => {
      const receipt = await subject.submit({
        callId: `ctl-${nextExecutionId + 1}`, unitId: 'host:tool_ctl',
        toolName: 'tool_ctl', input, execute,
      }, { ...context(), sessionId });
      const event = await subject.waitForNextEvent(new AbortController().signal);
      if (event.type !== 'execution_terminal') throw new Error(`Unexpected event: ${event.type}`);
      registry.retire(receipt.executionId);
      return { outcome: event.outcome, content: JSON.parse(event.content) as unknown };
    };
  }

  it('persists accepted ownership before starting and emits one terminal event', async () => {
    const pending = deferred<ToolExecutionOutput>();
    const execute = vi.fn(() => pending.promise);
    const subject = framework();

    const receipt = await subject.submit(call('call-1', execute), context());

    expect(receipt).toEqual({ executionId: 'execution-1', status: 'accepted' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sessionManager.getAsyncToolRecords(SESSION_ID)).toEqual([
      expect.objectContaining({
        type: 'tool_execution_accepted',
        executionId: 'execution-1',
      }),
    ]);
    expect(subject.hasUnsettledWork()).toBe(true);
    expect(runtimeState.occupiedSlotCount).toBe(1);

    pending.resolve({ outcome: 'success', content: 'done' });
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal',
      executionId: 'execution-1',
      callId: 'call-1',
      outcome: 'success',
      content: 'done',
      implementationStarted: true,
    });

    expect(subject.hasUnsettledWork()).toBe(false);
    expect(runtimeState.occupiedSlotCount).toBe(0);
    expect(sessionManager.getAsyncToolRecords(SESSION_ID).at(-1)).toMatchObject({
      type: 'tool_execution_terminal',
      outcome: 'success',
    });
  });

  it('flushes a bounded UTF-8 suffix on the first timer and discards a pending batch on settlement', async () => {
    vi.useFakeTimers();
    const registry = new SessionExecutions();
    const publish = vi.fn();
    registry.setOutputPresentation(publish);
    const subject = framework(registry);
    const pending = deferred<ToolExecutionOutput>();
    let report!: NonNullable<SupervisedToolExecutionContext['reportOutput']>;
    const { executionId } = await subject.submit(call('stream', (_input, execution) => {
      report = execution.reportOutput!;
      return pending.promise;
    }), context());

    report('omitted\n');
    await vi.advanceTimersByTimeAsync(99);
    report('\u{1F680}'.repeat(2048) + 'end');
    expect(publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      type: 'tool_output_delta', sessionId: SESSION_ID, turnId: 'turn-1', callId: 'stream',
      executionId, seq: 1, text: '\u{1F680}'.repeat(2047) + 'end', truncated: true,
    });
    report('pending');
    pending.resolve({ outcome: 'success', content: 'authoritative' });
    await subject.waitForNextEvent(new AbortController().signal);
    report('late');
    await vi.advanceTimersByTimeAsync(100);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith({
      type: 'tool_output_terminal', sessionId: SESSION_ID, turnId: 'turn-1', callId: 'stream',
      executionId, outcome: 'success', content: 'authoritative',
    });
  });

  it('keeps Session ownership through terminal persistence until completion handoff', async () => {
    const pending = deferred<ToolExecutionOutput>();
    const persistenceStarted = deferred<void>();
    const finishPersistence = deferred<void>();
    const registry = new SessionExecutions();
    const release = vi.fn();
    const appendTerminal = sessionManager.appendToolExecutionTerminal.bind(sessionManager);
    vi.spyOn(sessionManager, 'appendToolExecutionTerminal').mockImplementation(async (...args) => {
      persistenceStarted.resolve();
      await finishPersistence.promise;
      return appendTerminal(...args);
    });

    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager,
      reportDetachedFailure: vi.fn(),
      runtimeState,
      sessionExecutions: registry,
      createExecutionId: () => 'execution-shared',
    });

    await subject.submit(call('call-1', () => pending.promise), {
      ...context(), retainGeneration: () => ({ generation: 1, release }),
    });
    expect(registry.has(SESSION_ID, 'execution-shared')).toBe(true);
    expect(registry.has('other-session', 'execution-shared')).toBe(false);
    expect(registry.isBusy(SESSION_ID)).toBe(true);
    expect(registry.countNonterminal(SESSION_ID)).toBe(1);
    expect(registry.countNonterminal('other-session')).toBe(0);

    pending.resolve({ outcome: 'success', content: 'done' });
    await persistenceStarted.promise;
    expect(registry.isBusy(SESSION_ID)).toBe(true);
    expect(registry.countNonterminal(SESSION_ID)).toBe(0);
    expect(release).not.toHaveBeenCalled();
    finishPersistence.resolve();
    await subject.waitForNextEvent(new AbortController().signal);
    expect(registry.isBusy(SESSION_ID)).toBe(true);
    expect(release).not.toHaveBeenCalled();

    registry.markHandedOff('execution-shared');
    expect(registry.isBusy(SESSION_ID)).toBe(false);
    expect(registry.has(SESSION_ID, 'execution-shared')).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    registry.retire('execution-shared');
    expect(registry.has(SESSION_ID, 'execution-shared')).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });

  it('starts independent calls before any sibling Promise settles', async () => {
    const pending = [deferred<ToolExecutionOutput>(), deferred<ToolExecutionOutput>(), deferred<ToolExecutionOutput>()];
    const started: string[] = [];
    const subject = framework();

    await Promise.all(pending.map((item, index) => subject.submit(
      call(`call-${index + 1}`, async (input) => {
        started.push(String(input.callId));
        return item.promise;
      }),
      context(),
    )));

    expect(started).toEqual(['call-1', 'call-2', 'call-3']);
    expect(runtimeState.occupiedSlotCount).toBe(3);

    pending.forEach((item, index) => {
      item.resolve({ outcome: 'success', content: `done-${index + 1}` });
    });
    const events = await Promise.all([
      subject.waitForNextEvent(new AbortController().signal),
      subject.waitForNextEvent(new AbortController().signal),
      subject.waitForNextEvent(new AbortController().signal),
    ]);
    expect(events).toHaveLength(3);
    expect(runtimeState.occupiedSlotCount).toBe(0);
  });

  it('preserves Parent Turn authority separately from execution cancellation', async () => {
    const rootController = new AbortController();
    const pending = deferred<ToolExecutionOutput>();
    let executionContext!: SupervisedToolExecutionContext;
    const subject = framework();

    await subject.submit(call('call-1', async (_input, receivedContext) => {
      executionContext = receivedContext;
      return pending.promise;
    }), context(rootController.signal));

    expect(executionContext.signal).not.toBe(rootController.signal);
    expect(getToolTurnAuthority(executionContext)).toBe(rootController.signal);

    pending.resolve({ outcome: 'success', content: 'done' });
    await subject.waitForNextEvent(new AbortController().signal);
  });

  it('rejects capacity immediately without an accepted record or queue', async () => {
    runtimeState = new ToolExecutionRuntimeState(1);
    const pending = deferred<ToolExecutionOutput>();
    const subject = framework();
    await subject.submit(call('call-1', () => pending.promise), context());

    await expect(subject.submit(
      call('call-2', async () => ({ outcome: 'success', content: 'unexpected' })),
      context(),
    )).rejects.toMatchObject({
      name: 'ToolExecutionUnavailableError',
      reason: 'capacity',
    });
    expect(sessionManager.getAsyncToolRecords(SESSION_ID)).toHaveLength(1);

    pending.resolve({ outcome: 'success', content: 'done' });
    await subject.waitForNextEvent(new AbortController().signal);
  });

  it('admits tool_ctl at full capacity and lists only nonterminal ordinary executions', async () => {
    const pending = deferred<ToolExecutionOutput>();
    const registry = new SessionExecutions();
    const subject = framework(registry);
    const slots = 8;
    const receipts = await Promise.all(Array.from({ length: slots }, (_, index) => (
      subject.submit(call(`ordinary-${index}`, () => pending.promise), context())
    )));

    const control = toolControl(registry);
    await expect(control({ op: 'list' })).resolves.toEqual({
      outcome: 'success',
      content: { executions: receipts.map(({ executionId }) => ({
        executionId, toolName: 'demo', status: 'active',
      })) },
    });
    expect(runtimeState.occupiedSlotCount).toBe(slots);

    pending.resolve({ outcome: 'success', content: 'done' });
    for (const receipt of receipts) {
      await subject.waitForNextEvent(new AbortController().signal);
      registry.retire(receipt.executionId);
    }
    expect(runtimeState.occupiedSlotCount).toBe(0);
  });

  it('dispatches tool_ctl abort independently and does not wait for live tools to stop', async () => {
    const registry = new SessionExecutions();
    const subject = framework(registry);
    const reportCancellationFailure = vi.fn();
    const control = toolControl(registry, reportCancellationFailure);
    const pending = deferred<ToolExecutionOutput>();
    const dispatch = deferred<void>();
    const foreignSession = '00000000-0000-4000-8000-000000000302';
    await sessionManager.materializeSession({ sessionId: foreignSession, createdAt: Date.now() });
    await sessionManager.appendMessage(SESSION_ID, { turnId: 'turn-1', role: 'user', content: 'start work' });
    const unread = vi.fn(() => 'must not be read at settlement');
    const terminal = await subject.submit(call('terminal', async (_input, ctx) => {
      ctx.registerSnapshot(unread);
      return { outcome: 'success', content: 'done' };
    }), context());
    await subject.waitForNextEvent(new AbortController().signal);
    const startLive = async (callId: string, sessionId = SESSION_ID) => {
      const onCancel = vi.fn();
      const { executionId } = await subject.submit(call(callId, (_input, executionContext) => {
        executionContext.signal.addEventListener('abort', () => onCancel(executionContext.signal.reason));
        return pending.promise;
      }), { ...context(), sessionId });
      return { executionId, onCancel };
    };
    const broken = await startLive('broken');
    const live = await startLive('live');
    const foreign = await startLive('foreign', foreignSession);
    const failedEntry = registry.get(broken.executionId);
    if (!failedEntry) throw new Error('Expected accepted execution.');
    vi.spyOn(failedEntry, 'cancel').mockImplementationOnce(async () => {
      await dispatch.promise;
      throw new Error('test dispatch failure');
    });
    const result = control({ op: 'abort', executionIds: [
      'missing', broken.executionId, live.executionId, terminal.executionId, foreign.executionId,
    ] });
    await vi.waitFor(() => expect(live.onCancel).toHaveBeenCalledExactlyOnceWith('tool_ctl'));
    expect(foreign.onCancel).not.toHaveBeenCalled();
    dispatch.resolve();
    await expect(result).resolves.toEqual({
      outcome: 'success',
      content: { notAccepted: [
        { executionId: 'missing', reason: 'unavailable' },
        { executionId: broken.executionId, reason: 'internal_error' },
        { executionId: foreign.executionId, reason: 'unavailable' },
      ] },
    });
    expect(reportCancellationFailure).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION_ID, executionId: broken.executionId, error: 'test dispatch failure',
    });
    await expect(control({ op: 'abort', executionIds: [live.executionId] })).resolves.toMatchObject({
      content: { notAccepted: [] },
    });
    expect(live.onCancel).toHaveBeenCalledOnce();
    await expect(control({ op: 'snapshot', executionId: live.executionId })).resolves.toMatchObject({
      content: { status: 'active' },
    });
    await expect(control({ op: 'snapshot', executionId: foreign.executionId })).resolves.toEqual({
      outcome: 'failed', content: { executionId: foreign.executionId, reason: 'unavailable' },
    });
    await expect(control({ op: 'snapshot', executionId: terminal.executionId })).resolves.toEqual({
      outcome: 'success', content: { executionId: terminal.executionId, status: 'success' },
    });
    expect(unread).not.toHaveBeenCalled();
    const fork = await sessionManager.forkSession(SESSION_ID);
    expect(sessionManager.getAsyncToolRecords(fork.sessionId)).toContainEqual(expect.objectContaining({
      type: 'tool_execution_terminal', executionId: terminal.executionId,
    }));
    await expect(control({ op: 'snapshot', executionId: terminal.executionId }, fork.sessionId)).resolves.toEqual({
      outcome: 'failed', content: { executionId: terminal.executionId, reason: 'unavailable' },
    });

    pending.resolve({ outcome: 'success', content: 'done' });
    for (const { executionId } of [broken, live, foreign]) {
      await subject.waitForNextEvent(new AbortController().signal);
      registry.retire(executionId);
    }
    registry.retire(terminal.executionId);
  });

  it('bounds live tool_ctl snapshots, reuses the last successful copy after settlement, and forgets it on retirement', async () => {
    const registry = new SessionExecutions();
    const subject = framework(registry);
    const control = toolControl(registry);
    const pending = deferred<ToolExecutionOutput>();
    const release = vi.fn();
    const largeSnapshot = 'h'.repeat(9_999) + '😀' + 'm'.repeat(2_998) + '😀'.repeat(2_500) + 't';
    expect(largeSnapshot).toHaveLength(18_000);
    const provider = vi.fn<() => unknown>()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce('e'.repeat(15_000))
      .mockReturnValueOnce(largeSnapshot)
      .mockImplementationOnce(() => { throw new Error('tool-authored error'); })
      .mockReturnValue({ invalid: true });
    const { executionId } = await subject.submit(call('snapshot-source', (_input, ctx) => {
      ctx.registerSnapshot(() => {
        // Runtime must also guard against untyped providers.
        return provider() as string | undefined;
      });
      return pending.promise;
    }), { ...context(), retainGeneration: () => ({ generation: 1, release }) });
    const snapshot = () => control({ op: 'snapshot', executionId });
    await expect(snapshot()).resolves.toEqual({ outcome: 'success', content: { executionId, status: 'active' } });
    await expect(snapshot()).resolves.toEqual({
      outcome: 'success', content: { executionId, status: 'active', content: 'e'.repeat(15_000) },
    });
    const { content: truncated } = await snapshot();
    const expectedCopy = 'h'.repeat(9_999) + '\n[Host truncated snapshot content]\n' + '😀'.repeat(2_482) + 't';
    expect(expectedCopy).toHaveLength(14_999);
    expect(truncated).toEqual({
      executionId, status: 'active', contentTruncated: true, content: expectedCopy,
    });
    await expect(snapshot()).resolves.toEqual({
      outcome: 'success', content: { executionId, status: 'active', contentError: 'Snapshot provider threw an error.' },
    });
    await expect(snapshot()).resolves.toEqual({
      outcome: 'success', content: {
        executionId, status: 'active', contentError: 'Snapshot provider returned a non-string value.',
      },
    });
    expect(release).not.toHaveBeenCalled();

    pending.resolve({ outcome: 'success', content: 'final result, not snapshot content' });
    await subject.waitForNextEvent(new AbortController().signal);
    registry.markHandedOff(executionId);
    expect(release).toHaveBeenCalledOnce();
    await expect(snapshot()).resolves.toEqual({
      outcome: 'success', content: { executionId, status: 'success', content: expectedCopy, contentTruncated: true },
    });
    expect(provider).toHaveBeenCalledTimes(5);
    registry.retire(executionId);
    await expect(snapshot()).resolves.toEqual({ outcome: 'failed', content: { executionId, reason: 'unavailable' } });
  });

  it('releases capacity and does not invoke the Tool when accepted persistence fails', async () => {
    vi.spyOn(sessionManager, 'appendToolExecutionAccepted')
      .mockRejectedValueOnce(new Error('disk failed'));
    const execute = vi.fn(async () => ({ outcome: 'success' as const, content: 'unexpected' }));
    const subject = framework();

    await expect(subject.submit(call('call-1', execute), context()))
      .rejects.toThrow('disk failed');
    expect(execute).not.toHaveBeenCalled();
    expect(runtimeState.occupiedSlotCount).toBe(0);
    expect(subject.hasUnsettledWork()).toBe(false);
  });

  it('does not start an execution cancelled while admission is being persisted', async () => {
    const admission = deferred<void>();
    const registry = new SessionExecutions();
    const append = sessionManager.appendToolExecutionAccepted.bind(sessionManager);
    vi.spyOn(sessionManager, 'appendToolExecutionAccepted').mockImplementation(async (...args) => {
      await admission.promise;
      return append(...args);
    });
    const execute = vi.fn(async () => ({ outcome: 'success' as const, content: 'unexpected' }));
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => 'execution-admitting',
    });

    const receipt = subject.submit(call('call-1', execute), context());
    const entry = registry.get('execution-admitting');
    expect(entry).toBeDefined();
    await entry!.cancel('shutdown');
    admission.resolve();
    await receipt;
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal', outcome: 'aborted', implementationStarted: false,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(runtimeState.occupiedSlotCount).toBe(0);
    registry.retire('execution-admitting');
  });

  it('terminalizes an already-aborted Turn without invoking the Tool', async () => {
    const controller = new AbortController();
    controller.abort();
    const execute = vi.fn(async () => ({ outcome: 'success' as const, content: 'unexpected' }));
    const subject = framework();

    await subject.submit(call('call-1', execute), context(controller.signal));
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal',
      outcome: 'aborted',
      implementationStarted: false,
    });

    expect(execute).not.toHaveBeenCalled();
    expect(runtimeState.occupiedSlotCount).toBe(0);
    expect(sessionManager.getAsyncToolRecords(SESSION_ID).at(-1)).toMatchObject({
      type: 'tool_execution_terminal',
      outcome: 'aborted',
      reason: 'start_interrupted',
    });
  });

  it('converges after terminal persistence fails', async () => {
    vi.spyOn(sessionManager, 'appendToolExecutionTerminal')
      .mockRejectedValueOnce(new Error('terminal disk failed'));
    const registry = new SessionExecutions();
    const release = vi.fn();
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => 'execution-1',
    });

    await subject.submit(
      call('call-1', async () => ({ outcome: 'success', content: 'done' })),
      { ...context(), retainGeneration: () => ({ generation: 1, release }) },
    );
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_persistence_failed',
      executionId: 'execution-1',
      error: expect.objectContaining({ message: 'terminal disk failed' }),
    });

    expect(subject.hasUnsettledWork()).toBe(false);
    expect(runtimeState.occupiedSlotCount).toBe(0);
    expect(registry.get('execution-1')).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
  });

  it('keeps silent work alive until the total deadline', async () => {
    vi.useFakeTimers();
    const pending = deferred<ToolExecutionOutput>();
    let executionContext!: SupervisedToolExecutionContext;
    const subject = framework();
    await subject.submit(call('call-1', async (_input, receivedContext) => {
      executionContext = receivedContext;
      return pending.promise;
    }), context());

    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(executionContext.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(54 * 60_000 - 1);
    expect(executionContext.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(executionContext.signal.aborted).toBe(true);
    expect(executionContext.signal.reason).toBe('total_timeout');

    pending.resolve({ outcome: 'success', content: 'settled during grace' });
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal',
      outcome: 'success',
    });
  });

  it('lists silent yielded execs, stops one by ID, and removes it before a failed terminal append', async () => {
    vi.useFakeTimers();
    const registry = new SessionExecutions();
    const subject = framework(registry);
    const first = deferred<ToolExecutionOutput>();
    const second = deferred<ToolExecutionOutput>();
    const firstAbort = vi.fn();
    const secondAbort = vi.fn();
    const turn = new AbortController();
    const snapshots: ReturnType<SessionExecutions['listBackgroundTools']>[] = [];
    registry.onBackgroundToolsChanged(sessionId => snapshots.push(registry.listBackgroundTools(sessionId)));
    async function submit(command: string, pending: typeof first, onAbort: () => void) {
      return subject.submit({
        ...call(command, async (_input, execution) => {
          execution.signal.addEventListener('abort', onAbort, { once: true });
          return pending.promise;
        }),
        toolName: 'exec', input: { command, env: { OMIT: 'value' } }, yieldAfterMs: 0,
      }, context(turn.signal));
    }
    const { executionId: firstId } = await submit('first', first, firstAbort);
    const { executionId: secondId } = await submit('second', second, secondAbort);
    await vi.advanceTimersByTimeAsync(1);
    const running = (executionId: string, command: string) => ({ executionId, command, status: 'running' });
    expect(snapshots).toEqual([[running(firstId, 'first')], [running(firstId, 'first'), running(secondId, 'second')]]);
    expect(registry.listBackgroundTools('other')).toEqual([]);

    await expect(registry.abortTool(firstId)).resolves.toBe(true);
    await expect(registry.abortTool(firstId)).resolves.toBe(true);
    expect(firstAbort).toHaveBeenCalledTimes(1);
    expect(secondAbort).not.toHaveBeenCalled();
    expect(turn.signal.aborted).toBe(false);
    expect(snapshots).toHaveLength(3);
    expect(snapshots.at(-1)).toEqual([{ ...running(firstId, 'first'), status: 'stopping' }, running(secondId, 'second')]);

    const append = deferred<never>();
    const persist = vi.spyOn(sessionManager, 'appendToolExecutionTerminal').mockReturnValueOnce(append.promise);
    first.reject(new Error('cancelled'));
    await vi.advanceTimersByTimeAsync(0);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(snapshots.at(-1)).toEqual([running(secondId, 'second')]);
    await expect(registry.abortTool(firstId)).resolves.toBe(true);
    append.reject(new Error('terminal storage unavailable'));
    second.resolve({ outcome: 'success', content: 'done' });
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshots).toHaveLength(5);
    expect(snapshots.at(-1)).toEqual([]);
  });

  it.each([
    { event: 'natural exit', status: 'success' },
    { event: 'Host deadline', status: 'aborted' },
  ] as const)('delivers yielded exec once after $event, preserving captured output', async ({ event, status }) => {
    vi.useFakeTimers();
    const registry = new SessionExecutions();
    const handoff = vi.fn();
    registry.setCompletionHandoff(handoff);
    const subject = framework(registry);
    const settled = deferred<CommandRunOutcome>();
    const aborted = vi.fn();
    const exec = createExecTool(agentHome, options => {
      options.signal?.addEventListener('abort', () => aborted(options.signal?.reason), { once: true });
      options.onStdout?.({ stream: 'stdout', text: 'begin\n' + 'x'.repeat(18_000), timestamp: 1 });
      options.onStderr?.({ stream: 'stderr', text: '\nend', timestamp: 2 });
      return {
        control: { released: true, terminate: async () => {} },
        started: Promise.resolve(1),
        completion: settled.promise,
      };
    });
    try {
      const { executionId } = await subject.submit({
        callId: 'exec-call', toolName: exec.name, unitId: 'builtin-environment',
        input: { command: 'test' }, execute: exec.execute, yieldAfterMs: 0,
      }, { ...context(), authorize: async () => {} });
      await vi.advanceTimersByTimeAsync(1);
      await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toEqual({
        type: 'execution_yielded', executionId,
      });
      subject.releaseTurn();
      const snapshot = await toolControl(registry)({ op: 'snapshot', executionId });
      expect(snapshot).toMatchObject({
        outcome: 'success', content: { status: 'active', contentTruncated: true, content: expect.stringContaining('\nend') },
      });
      if (event === 'Host deadline') {
        await vi.advanceTimersByTimeAsync(60 * 60_000 - 2);
        expect(aborted).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(aborted).toHaveBeenCalledExactlyOnceWith('total_timeout');
        settled.resolve({ status: 'aborted' });
      } else {
        expect(aborted).not.toHaveBeenCalled();
        settled.resolve({ status: 'completed', exitCode: 0 });
      }
      const output = 'begin\n' + 'x'.repeat(18_000) + '\nend';
      const content = status === 'aborted' ? output + '\nProcess aborted' : output;
      vi.useRealTimers();
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {
        executionId, toolName: 'exec', status, content,
        ...(status === 'aborted' ? { reason: 'cancelled' } : {}),
      }));
      expect(sessionManager.getAsyncToolRecords(SESSION_ID).filter(record =>
        record.type === 'tool_execution_terminal' && record.executionId === executionId,
      )).toEqual([expect.objectContaining({ outcome: status, content })]);
      registry.retire(executionId);
      expect(runtimeState.occupiedSlotCount).toBe(0);
    } finally {
      await processRegistry.cleanupSession(SESSION_ID);
    }
  });

  it('keeps the total deadline through authorization and Yield, and rejects later authorization', async () => {
    vi.useFakeTimers();
    const approval = deferred<void>();
    const pending = deferred<ToolExecutionOutput>();
    const registry = new SessionExecutions();
    const root = new AbortController();
    const handoff = vi.fn();
    const terminalWrite = vi.spyOn(sessionManager, 'appendToolExecutionTerminal');
    registry.setCompletionHandoff(handoff);
    let executionContext!: SupervisedToolExecutionContext;
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => 'execution-yield',
    });
    const request = { operations: [{ action: 'tool_call' as const, input: {} }] };
    const authorize = vi.fn(() => approval.promise);

    const deadline = Date.now() + 60 * 60_000;
    await subject.submit({
      ...call('call-1', async (_input, receivedContext) => {
        executionContext = receivedContext;
        await receivedContext.authorize(request);
        return pending.promise;
      }),
      yieldAfterMs: 0,
    }, { ...context(root.signal), authorize });
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(registry.get('execution-yield')?.yielded).toBe(false);
    expect(executionContext.signal.aborted).toBe(false);
    expect(registry.isBusy(SESSION_ID)).toBe(true);
    expect(registry.countNonterminal(SESSION_ID)).toBe(1);
    expect(runtimeState.occupiedSlotCount).toBe(1);

    approval.resolve();
    await vi.advanceTimersByTimeAsync(1);
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toEqual({
      type: 'execution_yielded', executionId: 'execution-yield',
    });
    expect(registry.countNonterminal(SESSION_ID)).toBe(1);
    expect(subject.hasUnsettledWork()).toBe(false);
    await expect(executionContext.authorize(request)).rejects.toMatchObject({
      code: 'approval_unavailable',
    });
    expect(authorize).toHaveBeenCalledOnce();

    subject.releaseTurn();
    root.abort();
    expect(executionContext.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(executionContext.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(executionContext.signal.aborted).toBe(true);
    expect(executionContext.signal.reason).toBe('total_timeout');

    await vi.advanceTimersByTimeAsync(9_999);
    expect(terminalWrite).not.toHaveBeenCalled();
    expect(runtimeState.occupiedSlotCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(terminalWrite).toHaveBeenCalledExactlyOnceWith(SESSION_ID, expect.objectContaining({
      executionId: 'execution-yield', outcome: 'outcome_unknown', reason: 'cancellation_grace_expired',
    }));
    vi.useRealTimers();
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledExactlyOnceWith(SESSION_ID, expect.objectContaining({
      executionId: 'execution-yield', status: 'outcome_unknown',
    })));
    expect(runtimeState.quarantineCount).toBe(1);
    pending.resolve({ outcome: 'success', content: 'late' });
    await vi.waitFor(() => expect(runtimeState.occupiedSlotCount).toBe(0));
    registry.retire('execution-yield');
  });

  it('cancels yielded work when its initiating Turn is still active', async () => {
    const root = new AbortController();
    const registry = new SessionExecutions();
    const handoff = vi.fn();
    const cancelled = vi.fn();
    registry.setCompletionHandoff(handoff);
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => 'execution-yield-abort',
    });
    const pending = deferred<ToolExecutionOutput>();
    const { executionId } = await subject.submit({
      ...call('call', (_input, { signal }) => {
        signal.addEventListener('abort', () => {
          cancelled(signal.reason);
          pending.reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
        return pending.promise;
      }),
      yieldAfterMs: 0,
    }, context(root.signal));
    try {
      await expect(subject.waitForNextEvent(root.signal)).resolves.toEqual({
        type: 'execution_yielded', executionId,
      });
      root.abort();
      expect(cancelled).toHaveBeenCalledExactlyOnceWith('root_abort');
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledExactlyOnceWith(
        SESSION_ID, expect.objectContaining({ executionId, status: 'aborted' }),
      ));
      expect(sessionManager.getAsyncToolRecords(SESSION_ID)).toContainEqual(expect.objectContaining({
        type: 'tool_execution_terminal', executionId, outcome: 'aborted',
      }));
    } finally {
      root.abort();
      pending.resolve({ outcome: 'success', content: 'cleanup' });
      subject.releaseTurn();
      registry.retire(executionId);
    }
  });

  it('hands off a completion during a Model call without removing active Turn authorization', async () => {
    const pending = deferred<ToolExecutionOutput>();
    const registry = new SessionExecutions();
    const delivered = deferred<string>();
    const authorize = vi.fn(async () => {});
    let executionContext!: SupervisedToolExecutionContext;
    registry.setCompletionHandoff((_sessionId, completion) => delivered.resolve(completion.content));
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => 'execution-model-call',
    });
    await subject.submit(call('call', async (_input, receivedContext) => {
      executionContext = receivedContext;
      return pending.promise;
    }), { ...context(), authorize });
    subject.setObserving(false);
    await executionContext.authorize({ operations: [{ action: 'tool_call', input: {} }] });
    expect(authorize).toHaveBeenCalledOnce();
    pending.resolve({ outcome: 'success', content: 'done' });
    await expect(delivered.promise).resolves.toBe('done');
    expect(subject.hasUnsettledWork()).toBe(false);
    registry.retire('execution-model-call');
  });

  it('reports a failed handoff and leaves the durable terminal eligible for recovery', async () => {
    const pending = deferred<ToolExecutionOutput>();
    const registry = new SessionExecutions();
    const reportDetachedFailure = vi.fn();
    registry.setCompletionHandoff(() => { throw new Error('queue failure'); });
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure,
      createExecutionId: () => 'execution-handoff-failure',
    });
    await subject.submit(call('call', () => pending.promise), context());
    subject.setObserving(false);
    pending.resolve({ outcome: 'success', content: 'done' });
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_invariant_failed', executionId: 'execution-handoff-failure',
      error: expect.objectContaining({ message: 'queue failure' }),
    });
    expect(reportDetachedFailure).not.toHaveBeenCalled();
    expect(registry.has(SESSION_ID, 'execution-handoff-failure')).toBe(false);
    expect(sessionManager.getAsyncToolRecords(SESSION_ID)).toContainEqual(expect.objectContaining({
      type: 'tool_execution_terminal', executionId: 'execution-handoff-failure', content: 'done',
    }));
  });

  it.each([
    { state: 'yielded', message: 'queue failure' },
    { state: 'pending persistence', message: 'Completion handoff is unavailable.' },
  ] as const)('reports a failed handoff after release with a $state execution', async ({ state, message }) => {
    const pending = deferred<ToolExecutionOutput>();
    const persistenceStarted = deferred<void>();
    const finishPersistence = deferred<void>();
    const registry = new SessionExecutions();
    const reportDetachedFailure = vi.fn();
    if (state === 'yielded') {
      registry.setCompletionHandoff(() => { throw new Error('queue failure'); });
    } else {
      const appendTerminal = sessionManager.appendToolExecutionTerminal.bind(sessionManager);
      vi.spyOn(sessionManager, 'appendToolExecutionTerminal').mockImplementation(async (...args) => {
        persistenceStarted.resolve();
        await finishPersistence.promise;
        return appendTerminal(...args);
      });
    }
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure,
      createExecutionId: () => 'execution-released',
    });
    await subject.submit({
      ...call('call', () => pending.promise),
      ...(state === 'yielded' ? { yieldAfterMs: 0 } : {}),
    }, context());
    if (state === 'yielded') {
      await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
        type: 'execution_yielded',
      });
    } else {
      pending.resolve({ outcome: 'success', content: 'done' });
      await persistenceStarted.promise;
    }
    subject.releaseTurn();
    finishPersistence.resolve();
    pending.resolve({ outcome: 'success', content: 'done' });
    await vi.waitFor(() => expect(reportDetachedFailure).toHaveBeenCalledExactlyOnceWith({
      type: 'execution_invariant_failed',
      executionId: 'execution-released',
      error: expect.objectContaining({ message }),
    }));
    expect(registry.has(SESSION_ID, 'execution-released')).toBe(false);
    expect(subject.hasUnsettledWork()).toBe(false);
  });

  it('hands off a yielded completion instead of delivering it to a sibling Tool wait', async () => {
    vi.useFakeTimers();
    const yielded = deferred<ToolExecutionOutput>();
    const sibling = deferred<ToolExecutionOutput>();
    const registry = new SessionExecutions();
    const deliveries: Array<{ sessionId: string; executionId: string; content: string }> = [];
    registry.setCompletionHandoff((sessionId, completion) => {
      deliveries.push({ sessionId, executionId: completion.executionId, content: completion.content });
    });
    const release = vi.fn();
    let next = 0;
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => `execution-${++next}`,
    });
    await subject.submit({ ...call('yielded', () => yielded.promise), yieldAfterMs: 0 }, {
      ...context(), retainGeneration: () => ({ generation: 1, release }),
    });
    await subject.submit(call('sibling', () => sibling.promise), context());
    await vi.advanceTimersByTimeAsync(0);
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_yielded', executionId: 'execution-1',
    });
    const siblingEvent = subject.waitForNextEvent(new AbortController().signal);
    vi.useRealTimers();
    yielded.resolve({ outcome: 'success', content: 'yielded result' });
    await vi.waitFor(() => expect(deliveries).toEqual([
      { sessionId: SESSION_ID, executionId: 'execution-1', content: 'yielded result' },
    ]));
    expect(release).toHaveBeenCalledOnce();
    expect(registry.has(SESSION_ID, 'execution-1')).toBe(true);
    sibling.resolve({ outcome: 'success', content: 'sibling result' });
    await expect(siblingEvent).resolves.toMatchObject({
      type: 'execution_terminal', executionId: 'execution-2', content: 'sibling result',
    });
    registry.retire('execution-1');
    registry.retire('execution-2');
  });

  it('does not Yield a Child execution or a Tool that settles before the wait', async () => {
    vi.useFakeTimers();
    const pending = deferred<ToolExecutionOutput>();
    const registry = new SessionExecutions();
    const handoff = vi.fn();
    registry.setCompletionHandoff(handoff);
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => `execution-${++nextExecutionId}`,
    });
    await subject.submit({
      ...call('child', () => pending.promise), yieldAfterMs: 0,
    }, { ...context(), subagentDepth: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(subject.hasUnsettledWork()).toBe(true);
    subject.setObserving(false);
    pending.resolve({ outcome: 'success', content: 'child done' });
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal', content: 'child done',
    });
    expect(handoff).not.toHaveBeenCalled();

    subject.setObserving(true);
    await subject.submit({
      ...call('quick', async () => ({ outcome: 'success', content: 'quick' })), yieldAfterMs: 1_000,
    }, context());
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal', content: 'quick',
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(subject.hasUnsettledWork()).toBe(false);
  });

  it('does not Yield when an in-flight authorization is denied', async () => {
    vi.useFakeTimers();
    const approval = deferred<void>();
    const subject = framework();
    await subject.submit({
      ...call('call-1', async (_input, receivedContext) => {
        await receivedContext.authorize({ operations: [{ action: 'tool_call', input: {} }] });
        return { outcome: 'success', content: 'unexpected' };
      }),
      yieldAfterMs: 0,
    }, { ...context(), authorize: () => approval.promise });
    await vi.advanceTimersByTimeAsync(0);
    approval.reject(new Error('denied'));
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal', outcome: 'failed',
    });
    expect(subject.hasUnsettledWork()).toBe(false);
  });

  it('quarantines after cancellation grace and ignores late settlement', async () => {
    vi.useFakeTimers();
    const pending = deferred<ToolExecutionOutput>();
    const subject = framework();
    const receipt = await subject.submit(call('call-1', () => pending.promise), context());

    await subject.cancel(receipt.executionId, 'root_abort');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal',
      outcome: 'outcome_unknown',
    });
    expect(subject.hasUnsettledWork()).toBe(false);
    expect(runtimeState.occupiedSlotCount).toBe(1);
    expect(runtimeState.quarantineCount).toBe(1);
    expect(runtimeState.isUnitDisabled('builtin-demo')).toBe(true);

    pending.resolve({ outcome: 'success', content: 'late success' });
    await Promise.resolve();
    await Promise.resolve();

    expect(runtimeState.occupiedSlotCount).toBe(0);
    expect(runtimeState.quarantineCount).toBe(0);
    expect(runtimeState.isUnitDisabled('builtin-demo')).toBe(true);
    expect(sessionManager.getAsyncToolRecords(SESSION_ID).filter(
      (record) => record.type === 'tool_execution_terminal',
    )).toHaveLength(1);
  });

  it('retains the generation through handoff and until quarantined work settles', async () => {
    vi.useFakeTimers();
    const pending = deferred<ToolExecutionOutput>();
    const registry = new SessionExecutions();
    const control = toolControl(registry);
    const release = vi.fn();
    const subject = new DefaultAsyncToolExecutionFramework({
      sessionManager, runtimeState, sessionExecutions: registry,
      reportDetachedFailure: vi.fn(),
      createExecutionId: () => 'execution-pinned',
    });
    const receipt = await subject.submit(call('call-1', () => pending.promise), {
      ...context(), retainGeneration: () => ({ generation: 1, release }),
    });

    await subject.cancel(receipt.executionId, 'shutdown');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_terminal', outcome: 'outcome_unknown',
    });
    expect(release).not.toHaveBeenCalled();
    registry.markHandedOff(receipt.executionId);
    expect(registry.has(SESSION_ID, receipt.executionId)).toBe(true);
    expect(release).not.toHaveBeenCalled();
    await expect(control({ op: 'snapshot', executionId: receipt.executionId })).resolves.toEqual({
      outcome: 'success', content: { executionId: receipt.executionId, status: 'outcome_unknown' },
    });
    registry.retire(receipt.executionId);
    expect(registry.isBusy(SESSION_ID)).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(registry.get(receipt.executionId)).toBeDefined();
    await expect(control({ op: 'snapshot', executionId: receipt.executionId })).resolves.toEqual({
      outcome: 'failed', content: { executionId: receipt.executionId, reason: 'unavailable' },
    });

    pending.resolve({ outcome: 'success', content: 'late' });
    await Promise.resolve();
    await Promise.resolve();
    expect(release).toHaveBeenCalledOnce();
    expect(registry.get(receipt.executionId)).toBeUndefined();
  });

  it('detaches and disables the Tool registration when quarantine transfer fails', async () => {
    vi.useFakeTimers();
    const pending = deferred<ToolExecutionOutput>();
    vi.spyOn(runtimeState, 'moveToQuarantine').mockImplementationOnce(() => {
      throw new Error('quarantine invariant failed');
    });
    const subject = framework();
    const receipt = await subject.submit(call('call-1', () => pending.promise), context());

    await subject.cancel(receipt.executionId, 'root_abort');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(subject.waitForNextEvent(new AbortController().signal)).resolves.toMatchObject({
      type: 'execution_invariant_failed',
      executionId: 'execution-1',
      error: expect.objectContaining({ message: 'quarantine invariant failed' }),
    });

    expect(subject.hasUnsettledWork()).toBe(false);
    expect(runtimeState.occupiedSlotCount).toBe(1);
    expect(runtimeState.quarantineCount).toBe(0);
    expect(runtimeState.isUnitDisabled('builtin-demo')).toBe(true);

    pending.resolve({ outcome: 'success', content: 'late success' });
    await Promise.resolve();
    await Promise.resolve();
    expect(runtimeState.occupiedSlotCount).toBe(0);
  });
});
