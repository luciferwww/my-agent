import { describe, expect, it, vi } from 'vitest';
import type { ModelInvocationRequest, ModelInvocationResponse } from '../../core/model-invocation/index.js';
import type { ResolvedModel } from '../../core/model-resolution/index.js';
import type { MessageRecord } from '../../core/session/types.js';
import { createApplicationToolPolicy } from './tool-approval-policy.js';
import { createRootUserAuthorization, createToolAuthorizationEvaluator } from './smart-approval.js';

function response(text = '{"allow":true,"reason":"Routine project test"}'): ModelInvocationResponse {
  return { content: [{ type: 'text', text }], toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } };
}

function fixture(chat = vi.fn<(request: ModelInvocationRequest) => Promise<ModelInvocationResponse>>(async () => response())) {
  const user = createRootUserAuthorization('Fix the project issue');
  const history: MessageRecord[] = [];
  let mode = { sessionId: 'root', mode: 'smart' as const, changedAt: 0 };
  const model: ResolvedModel = {
    identity: { providerId: 'current-provider', modelId: 'current-model' },
    referenceSource: 'turn-explicit', protocol: 'test', endpointId: 'current-endpoint',
    facts: { effectiveContextLimit: 10000, maximumOutputTokens: 9000, reasoning: { efforts: ['low', 'high'] } },
    invocationDefaults: {},
    invocationPort: { chat, async *chatStream() {} },
  };
  const evaluator = createToolAuthorizationEvaluator({
    model, agentHome: process.cwd(), sandboxEnabled: true, resourceConstraints: { network: 'none' },
    policy: createApplicationToolPolicy({ allow: ['exec'], deny: [] }),
    currentTask: 'Run the focused tests', child: true, hasApprovalCapability: false,
    getMode: () => mode, getUserAuthorization: user.get,
    sessionManager: { getMessages: () => history, getAsyncToolRecords: () => [] },
  });
  const call = {
    sessionId: 'child', turnId: 'turn', callId: 'call', toolName: 'exec',
    unitId: 'builtin-environment', input: { command: 'npm test', env: { NODE_ENV: 'test' } },
  };
  return { evaluator, call, chat, model, user, history, changeMode: () => { mode = { ...mode, changedAt: 1 }; } };
}

describe('bound Smart Reviewer', () => {
  it('does not send known credential values or required sensitive current context', async () => {
    const f = fixture();
    const marker = 'synthetic-credential-value';
    for (const input of [
      { command: 'npm test', env: { API_TOKEN: marker } },
      { command: `API_TOKEN=${marker} npm test` },
    ]) {
      expect(await f.evaluator.evaluate({ ...f.call, input }, new AbortController().signal))
        .toMatchObject({ kind: 'not_allowed' });
    }
    f.user.append(`Authorization: Bearer ${marker}`);
    expect(await f.evaluator.evaluate(f.call, new AbortController().signal))
      .toMatchObject({ kind: 'not_allowed' });
    expect(f.chat).not.toHaveBeenCalled();
    expect(f.evaluator.getReviewerUsage().calls).toBe(0);
  });

  it('omits sensitive historical groups while retaining safe task evidence', async () => {
    const f = fixture();
    f.history.push(
      { type: 'message', id: 'a', parentId: null, timestamp: '', turnId: 'old', message: {
        role: 'assistant', content: [
          { type: 'tool_use', id: 'read', name: 'read_file', input: { path: '.env' } },
          { type: 'tool_use', id: 'write', name: 'write_file', input: { path: 'script.js', content: 'console.log(1)' } },
        ],
      } },
      { type: 'message', id: 'b', parentId: null, timestamp: '', turnId: 'old', message: {
        role: 'toolResult', content: [
          { type: 'tool_result', tool_use_id: 'read', status: 'success', content: 'synthetic-credential-value' },
          { type: 'tool_result', tool_use_id: 'write', status: 'success', content: 'written' },
        ],
      } },
    );
    expect((await f.evaluator.evaluate(f.call, new AbortController().signal)).kind).toBe('allow');
    const request = f.chat.mock.calls[0]![0];
    const payload = String(request.messages[0]!.content);
    expect(payload).not.toContain('synthetic-credential-value');
    expect(payload).not.toContain('.env');
    expect(payload).toContain('[Sensitive history item omitted]');
    expect(payload).toContain('script.js');
    expect(payload).toContain('written');
    const history = JSON.parse(payload).history;
    expect(Buffer.byteLength(JSON.stringify({ history }), 'utf8')).toBeLessThanOrEqual(16 * 1024);
    f.history.push({
      type: 'message', id: 'large', parentId: null, timestamp: '', turnId: 'old',
      message: { role: 'user', content: '\\'.repeat(16000) },
    });
    await f.evaluator.evaluate(f.call, new AbortController().signal);
    const finalHistory = JSON.parse(String(f.chat.mock.calls[1]![0].messages[0]!.content)).history;
    expect(finalHistory).toContain('[History items omitted]');
    expect(finalHistory).toContain('script.js');
    expect(Buffer.byteLength(JSON.stringify({ history: finalHistory }), 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  it('uses the actual binding and keeps Child task and user authority separate', async () => {
    const f = fixture();
    expect(await f.evaluator.evaluate(f.call, new AbortController().signal)).toMatchObject({
      kind: 'allow', authorization: { source: 'smart_reviewer' },
    });
    const request = f.chat.mock.calls[0]![0];
    expect(request.model).toBe('current-model');
    expect(request.reasoning).toEqual({ effort: 'low' });
    expect(request.outputTokenLimit).toBeUndefined();
    expect(request.tools).toBeUndefined();
    const context = JSON.parse(String(request.messages[0]!.content));
    expect(context.userAuthorization).toMatchObject({ origin: 'user', request: 'Fix the project issue' });
    expect(context.currentTask).toEqual({ origin: 'agent', input: 'Run the focused tests' });
    expect(context.invocation.input).toEqual(f.call.input);
    expect(f.evaluator.getReviewerUsage()).toEqual({ calls: 1, unknownUsageCalls: 0, usage: { inputTokens: 10, outputTokens: 2 } });
  });

  it('omits unsupported reasoning and preserves configured output behavior', async () => {
    const f = fixture();
    const model: ResolvedModel = { ...f.model, facts: { effectiveContextLimit: 10000 }, invocationDefaults: { outputTokenLimit: 1234 } };
    const mode = { sessionId: 'root', mode: 'smart' as const, changedAt: 0 };
    const evaluator = createToolAuthorizationEvaluator({
      model, agentHome: process.cwd(), sandboxEnabled: true, resourceConstraints: {},
      policy: createApplicationToolPolicy({ allow: [], deny: [] }), currentTask: 'test', child: false,
      hasApprovalCapability: true, getMode: () => mode,
      getUserAuthorization: f.user.get, sessionManager: { getMessages: () => [], getAsyncToolRecords: () => [] },
    });
    await evaluator.evaluate(f.call, new AbortController().signal);
    expect(f.chat).toHaveBeenCalledTimes(1);
    expect(f.chat.mock.calls[0]![0].reasoning).toBeUndefined();
    expect(f.chat.mock.calls[0]![0].outputTokenLimit).toBe(1234);
  });

  it('does not confuse Model false, bad format and invocation failure or retry', async () => {
    const chat = vi.fn<(request: ModelInvocationRequest) => Promise<ModelInvocationResponse>>()
      .mockResolvedValueOnce(response('{"allow":false,"reason":"Insufficient authorization"}'))
      .mockResolvedValueOnce(response('{"allow":true,"reason":"ok","confidence":1}'))
      .mockRejectedValueOnce(new Error('sensitive-error-body'));
    const f = fixture(chat);
    expect((await f.evaluator.evaluate(f.call, new AbortController().signal)).kind).toBe('not_allowed');
    expect((await f.evaluator.evaluate(f.call, new AbortController().signal)).kind).toBe('review_failed');
    const failed = await f.evaluator.evaluate(f.call, new AbortController().signal);
    expect(failed).toMatchObject({ kind: 'review_failed' });
    expect(JSON.stringify(failed)).not.toContain('sensitive-error-body');
    expect(chat).toHaveBeenCalledTimes(3);
    expect(f.evaluator.getReviewerUsage().unknownUsageCalls).toBe(1);
  });

  it('rejects late context changes and never calls a cancelled request', async () => {
    let release!: (value: ModelInvocationResponse) => void;
    const pending = new Promise<ModelInvocationResponse>(resolve => { release = resolve; });
    const f = fixture(vi.fn(async () => pending));
    const controller = new AbortController();
    const evaluation = f.evaluator.evaluate(f.call, controller.signal);
    await vi.waitFor(() => expect(f.chat).toHaveBeenCalledTimes(1));
    f.user.append('Do not run tests');
    release(response());
    const result = await evaluation;
    expect(result.kind).toBe('not_allowed');
    expect(result.isCurrent()).toBe(false);
    controller.abort();
    await expect(f.evaluator.evaluate(f.call, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.chat).toHaveBeenCalledTimes(1);
  });
});
