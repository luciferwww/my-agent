import { join } from 'node:path';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { createFilesystemPlan } from '../../builtins/tools/environment/common/filesystem-plan.js';
import { withSessionFilesGrant } from '../../builtins/tools/environment/common/session-files-grant.js';
import { resolveSandboxConfig } from '../../builtins/tools/environment/process/sandbox/config.js';
import type { SessionManager } from '../../core/session/SessionManager.js';
import type { SessionPermissionState } from '../../core/approval/index.js';
import type { ResolvedModel } from '../../core/model-resolution/index.js';
import type { ToolAuthorizationEvaluationPort } from '../../core/tools/authorization.js';
import type { AuthorizationResult } from '../../core/tools/operation-authorization.js';
import { TurnInteractionManager } from '../turn-interaction/TurnInteractionManager.js';
import { createToolAuthorizationPort } from './tool-authorization.js';
import { createRootUserAuthorization, createToolAuthorizationEvaluator } from './smart-approval.js';
import { createApplicationToolPolicy } from './tool-approval-policy.js';

function fixture(resolveFilesystemPlan?: Parameters<typeof createToolAuthorizationPort>[0]['resolveFilesystemPlan']) {
  const manager = new TurnInteractionManager({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  const delivered = vi.fn(() => ({ status: 'accepted' as const }));
  const closed = vi.fn();
  manager.onRequest(delivered);
  manager.onClose(closed);
  const controller = new AbortController();
  const results: AuthorizationResult[] = [];
  const evaluate = vi.fn<ToolAuthorizationEvaluationPort['evaluate']>(async () => ({
    kind: 'allow', authorization: { source: 'smart_rule' }, isCurrent: () => true,
  }));
  const record = (result: AuthorizationResult) => { results.push(result); };
  const sessionManager = {
    appendToolAuthorizationRequest: vi.fn<SessionManager['appendToolAuthorizationRequest']>(async () => {}),
    finalizeToolAuthorization: vi.fn<SessionManager['finalizeToolAuthorization']>(
      async (_session, _input, finalize) => finalize(record),
    ),
  };
  const port = createToolAuthorizationPort({
    evaluator: { evaluate, getReviewerUsage: () => ({ calls: 0, unknownUsageCalls: 0, usage: { inputTokens: 0, outputTokens: 0 } }) },
    approval: {
      request: (request, signal) => manager.request({ request: { ...request, summary: 'Review operation' }, signal }),
      complete: (id, result, before) => manager.settle(id, result, before),
    },
    canRequestApproval: () => true, sessionManager, resolveFilesystemPlan,
  });
  const call = {
    sessionId: 'session', turnId: 'turn', callId: 'call', executionId: 'execution',
    toolName: 'read_file', unitId: 'builtin-environment', input: { path: 'one.txt' },
  };
  const request = { operations: [{ action: 'read' as const, targets: [{ type: 'file' as const, path: join(process.cwd(), 'one.txt') }] }] };
  return { manager, delivered, closed, controller, results, record, evaluate, sessionManager, port, call, request };
}

describe('execution-bound tool authorization', () => {
  it('applies the same Session policy to extension operations before approval and rechecks after manual consent', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'authorization-session-files-'));
    try {
      const owner = join(root, 'owner', 'files');
      const sibling = join(root, 'sibling', 'files');
      const denied = join(owner, 'denied');
      await Promise.all([mkdir(denied, { recursive: true }), mkdir(sibling, { recursive: true })]);
      const base = createFilesystemPlan(resolveSandboxConfig({ mode: 'strict', deny: [denied] }))!;
      let activePlan = await withSessionFilesGrant(base, owner);
      const f = fixture(async () => activePlan);
      const extension = { ...f.call, toolName: 'extension_writer', unitId: 'external-extension' };
      const write = (path: string) => ({
        operations: [{ action: 'write' as const, files: [{ operation: 'create' as const, path }] }],
      });

      await expect(f.port.authorize(extension, write(join(owner, 'out.txt')), f.controller.signal)).resolves.toBeUndefined();
      for (const path of [join(sibling, 'out.txt'), join(denied, 'out.txt')]) {
        await expect(f.port.authorize(extension, write(path), f.controller.signal)).rejects.toMatchObject({ code: 'policy_denied' });
      }
      expect(f.evaluate).toHaveBeenCalledOnce();
      expect(f.delivered).not.toHaveBeenCalled();

      f.evaluate.mockResolvedValue({ kind: 'requires_approval', isCurrent: () => true });
      const pending = f.port.authorize(extension, write(join(owner, 'next.txt')), f.controller.signal);
      const rejected = expect(pending).rejects.toMatchObject({ code: 'policy_denied' });
      await vi.waitFor(() => expect(f.delivered).toHaveBeenCalledOnce());
      const [request] = f.manager.getPending();
      activePlan = base;
      f.manager.resolve(request.id, 'allow');
      await rejected;
      expect(f.results.at(-1)).toMatchObject({ code: 'policy_denied' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects unknown raw request fields before evaluation or recording', async () => {
    const f = fixture();
    const request = { ...f.request, note: 'must not be discarded' };
    await expect(f.port.authorize(f.call, request, f.controller.signal)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(f.sessionManager.appendToolAuthorizationRequest).not.toHaveBeenCalled();
  });

  it('does not release an operation when scope or final recording fails', async () => {
    const f = fixture();
    f.sessionManager.appendToolAuthorizationRequest.mockRejectedValueOnce(new Error('scope unavailable'));
    await expect(f.port.authorize(f.call, f.request, f.controller.signal)).rejects.toMatchObject({ code: 'failed' });
    expect(f.evaluate).not.toHaveBeenCalled();
    f.sessionManager.finalizeToolAuthorization.mockRejectedValue(new Error('final write unavailable'));
    await expect(f.port.authorize(f.call, f.request, f.controller.signal)).rejects.toMatchObject({ code: 'failed' });
    expect(f.results).toEqual([]);
  });

  it('rejects a partial opaque invocation before review or recording', async () => {
    const f = fixture();
    await expect(f.port.authorize(f.call, {
      operations: [{ action: 'tool_call', input: {} }],
    }, f.controller.signal)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(f.sessionManager.appendToolAuthorizationRequest).not.toHaveBeenCalled();
  });

  it('revokes a request without waiting for a Reviewer that ignores cancellation', async () => {
    const f = fixture();
    let release!: (assessment: Awaited<ReturnType<typeof f.evaluate>>) => void;
    f.evaluate.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const pending = f.port.authorize(f.call, f.request, f.controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'execution_timeout' });
    await vi.waitFor(() => expect(f.evaluate).toHaveBeenCalledOnce());
    f.controller.abort('idle_timeout');
    await rejected;
    release({ kind: 'allow', authorization: { source: 'smart_reviewer' }, isCurrent: () => true });
    await Promise.resolve();
    expect(f.results).toEqual([expect.objectContaining({ code: 'execution_timeout' })]);
  });

  it('redelivers a stale human decision under the same ID and closes only after final recording', async () => {
    const f = fixture();
    let revision = 0;
    f.evaluate.mockImplementation(async () => {
      const current = revision;
      return { kind: 'requires_approval', isCurrent: () => current === revision };
    });
    const pending = f.port.authorize(f.call, f.request, f.controller.signal);
    await vi.waitFor(() => expect(f.delivered).toHaveBeenCalledOnce());
    const [request] = f.manager.getPending();
    revision++;
    f.manager.resolve(request.id, 'allow');
    await vi.waitFor(() => expect(f.delivered).toHaveBeenCalledTimes(2));
    expect(f.manager.getPending().map(item => item.id)).toEqual([request.id]);
    expect(f.closed).not.toHaveBeenCalled();
    expect(f.results).toEqual([]);
    f.manager.resolve(request.id, 'allow');
    await pending;
    expect(f.results).toEqual([{ code: 'approved', source: 'user' }]);
    expect(f.closed).toHaveBeenCalledOnce();
  });

  it('records unavailable delivery without publishing a human pending or closed event', async () => {
    const f = fixture();
    f.evaluate.mockImplementation(async () => ({ kind: 'requires_approval', isCurrent: () => true }));
    f.manager.onRequest(() => ({ status: 'unavailable', reason: 'delivery_failed' }));
    await expect(f.port.authorize(f.call, f.request, f.controller.signal))
      .rejects.toMatchObject({ code: 'approval_unavailable' });
    expect(f.manager.getPending()).toEqual([]);
    expect(f.closed).not.toHaveBeenCalled();
    expect(f.results).toEqual([expect.objectContaining({ code: 'approval_unavailable' })]);
  });

  it('keeps concurrent requests for one execution independently addressable', async () => {
    const f = fixture();
    f.evaluate.mockImplementation(async () => ({ kind: 'requires_approval', isCurrent: () => true }));
    const first = f.port.authorize(f.call, f.request, f.controller.signal);
    const second = f.port.authorize(f.call, f.request, f.controller.signal);
    const firstRejected = expect(first).rejects.toMatchObject({ code: 'user_denied' });
    await vi.waitFor(() => expect(f.manager.getPending()).toHaveLength(2));
    const [one, two] = f.manager.getPending();
    expect(one.id).not.toBe(two.id);
    f.manager.resolve(one.id, 'deny');
    await firstRejected;
    expect(f.manager.getPending().map(request => request.id)).toEqual([two.id]);
    f.manager.resolve(two.id, 'allow');
    await expect(second).resolves.toBeUndefined();
    expect(f.results.map(result => result.code)).toEqual(['user_denied', 'approved']);
    expect(f.results[1]).toMatchObject({ source: 'user' });
    expect(f.closed).toHaveBeenCalledTimes(2);
  });

  it('settles a human approval in one decision after the permission mode changes', async () => {
    const manager = new TurnInteractionManager({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
    const delivered = vi.fn(() => ({ status: 'accepted' as const }));
    const closed = vi.fn();
    manager.onRequest(delivered);
    manager.onClose(closed);
    let mode: SessionPermissionState = { sessionId: 'root', mode: 'manual', changedAt: 0 };
    const results: AuthorizationResult[] = [];
    const managerPort = {
      appendToolAuthorizationRequest: vi.fn(async () => {}),
      finalizeToolAuthorization: vi.fn(async (_s: string, _i: unknown, finalize: (record: (result: AuthorizationResult) => void) => boolean) => finalize(result => { results.push(result); })),
    };
    const chat = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: '{"allow":false,"reason":"Needs the user"}' }],
      toolCalls: [], stopReason: 'end_turn' as const, usage: { inputTokens: 10, outputTokens: 2 },
    }));
    const model: ResolvedModel = {
      identity: { providerId: 'p', modelId: 'm' }, referenceSource: 'turn-explicit', protocol: 'test',
      endpointId: 'e', facts: { effectiveContextLimit: 10000, maximumOutputTokens: 9000 },
      invocationDefaults: {}, invocationPort: { chat, async *chatStream() {} },
    };
    const user = createRootUserAuthorization('Fix the project issue');
    const port = createToolAuthorizationPort({
      evaluator: createToolAuthorizationEvaluator({
        model, agentHome: process.cwd(), sandboxEnabled: true, resourceConstraints: {},
        policy: createApplicationToolPolicy({ deny: [] }), currentTask: 'Fix the project issue', child: false,
        getMode: () => mode, getUserAuthorization: user.get,
        sessionManager: { getMessages: () => [], getAsyncToolRecords: () => [] },
      }),
      approval: {
        request: (request, signal) => manager.request({ request: { ...request, summary: 'Review operation' }, signal }),
        complete: (id, result, before) => manager.settle(id, result, before),
      },
      canRequestApproval: () => true, sessionManager: managerPort as never,
    });
    const call = {
      sessionId: 'session', turnId: 'turn', callId: 'call', executionId: 'execution',
      toolName: 'read_file', unitId: 'builtin-environment', input: { path: 'one.txt' },
    };
    const request = { operations: [{ action: 'read' as const, targets: [{ type: 'file' as const, path: join(process.cwd(), 'one.txt') }] }] };
    const pending = port.authorize(call, request, new AbortController().signal);
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
    const [approval] = manager.getPending();
    mode = { sessionId: 'root', mode: 'smart', changedAt: 1 };
    manager.resolve(approval!.id, 'allow');
    await expect(pending).resolves.toBeUndefined();
    expect(results).toEqual([{ code: 'approved', source: 'user' }]);
    expect(delivered).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  });

  it('reassesses a candidate that becomes stale while awaiting the final journal slot', async () => {
    const f = fixture();
    let revision = 0;
    f.evaluate.mockImplementation(async () => {
      const captured = revision;
      return { kind: 'allow', authorization: { source: 'smart_rule' }, isCurrent: () => captured === revision };
    });
    f.sessionManager.finalizeToolAuthorization.mockImplementationOnce(async (_session, _input, finalize) => {
      revision += 1;
      return finalize(f.record);
    });
    await expect(f.port.authorize(f.call, f.request, f.controller.signal)).resolves.toBeUndefined();
    expect(f.evaluate).toHaveBeenCalledTimes(2);
    expect(f.results).toEqual([{ code: 'approved', source: 'smart_rule' }]);
    expect(f.delivered).not.toHaveBeenCalled();
  });

  it('keeps a Session Allow All candidate pending until authorization finalization', async () => {
    const f = fixture();
    f.evaluate.mockResolvedValue({ kind: 'requires_approval', isCurrent: () => true });
    let startFinalization!: () => void;
    let releaseFinalization!: () => void;
    const finalizationStarted = new Promise<void>(resolve => { startFinalization = resolve; });
    const release = new Promise<void>(resolve => { releaseFinalization = resolve; });
    f.sessionManager.finalizeToolAuthorization.mockImplementationOnce(async (_session, _input, finalize) => {
      startFinalization();
      await release;
      return finalize(f.record);
    });

    const pending = f.port.authorize(f.call, f.request, f.controller.signal);
    await vi.waitFor(() => expect(f.manager.getPending()).toHaveLength(1));
    expect(f.manager.authorizeSession(f.call.sessionId, turnId => turnId === f.call.turnId)).toBe(1);
    await finalizationStarted;
    expect(f.manager.getPending()).toHaveLength(1);
    expect(f.results).toEqual([]);
    expect(f.closed).not.toHaveBeenCalled();

    releaseFinalization();
    await expect(pending).resolves.toBeUndefined();
    expect(f.results).toEqual([{ code: 'approved', source: 'session_allow_all' }]);
    expect(f.closed).toHaveBeenCalledOnce();
  });

  it('records timeout, not approval, when cancellation precedes finalization', async () => {
    const f = fixture();
    f.sessionManager.finalizeToolAuthorization.mockImplementationOnce(async (_session, _input, finalize) => {
      f.controller.abort('total_timeout');
      return finalize(f.record);
    });
    await expect(f.port.authorize(f.call, f.request, f.controller.signal)).rejects.toMatchObject({ code: 'execution_timeout' });
    expect(f.results).toEqual([expect.objectContaining({ code: 'execution_timeout' })]);
  });

  it('does not rewrite a final permission fact when cancellation follows its commit', async () => {
    const f = fixture();
    f.sessionManager.finalizeToolAuthorization.mockImplementationOnce(async (_session, _input, finalize) => {
      const result = finalize(f.record);
      f.controller.abort('execution_finished');
      return result;
    });
    await expect(f.port.authorize(f.call, f.request, f.controller.signal)).resolves.toBeUndefined();
    expect(f.results).toEqual([{ code: 'approved', source: 'smart_rule' }]);
  });
});
