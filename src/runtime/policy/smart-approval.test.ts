import { describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import type { ModelInvocationRequest, ModelInvocationResponse } from '../../core/model-invocation/index.js';
import type { ResolvedModel } from '../../core/model-resolution/index.js';
import type { SessionPermissionState } from '../../core/approval/index.js';
import type { MessageRecord } from '../../core/session/types.js';
import type { ValidatedToolAuthorizationCall } from '../../core/tools/authorization.js';
import { normalizeExecRequest, toExecAuthorizationOperation } from '../../builtins/tools/environment/process/exec-tool.js';
import { createApplicationToolPolicy } from './tool-approval-policy.js';
import { createRootUserAuthorization, createToolAuthorizationEvaluator } from './smart-approval.js';

function response(text = '{"allow":true,"reason":"Routine project test"}'): ModelInvocationResponse {
  return { content: [{ type: 'text', text }], toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } };
}

function execCall(input: Record<string, unknown> = {
  command: 'npm test', env: { NODE_ENV: 'test' },
}): ValidatedToolAuthorizationCall {
  const normalized = normalizeExecRequest(input, process.cwd());
  if ('error' in normalized) throw new Error(normalized.error);
  return {
    sessionId: 'child', turnId: 'turn', callId: 'call', executionId: 'execution',
    toolName: 'exec', unitId: 'builtin-environment', input,
    operations: [toExecAuthorizationOperation(normalized.request)],
  };
}

function fixture(
  chat = vi.fn<(request: ModelInvocationRequest) => Promise<ModelInvocationResponse>>(async () => response()),
  sandboxEnabled = true,
) {
  const user = createRootUserAuthorization('Fix the project issue');
  const history: MessageRecord[] = [];
  let mode: SessionPermissionState = { sessionId: 'root', mode: 'smart', changedAt: 0 };
  const model: ResolvedModel = {
    identity: { providerId: 'current-provider', modelId: 'current-model' },
    referenceSource: 'turn-explicit', protocol: 'test', endpointId: 'current-endpoint',
    facts: { effectiveContextLimit: 10000, maximumOutputTokens: 9000, reasoning: { efforts: ['low', 'high'] } },
    invocationDefaults: {},
    invocationPort: { chat, async *chatStream() {} },
  };
  const evaluator = createToolAuthorizationEvaluator({
    model, agentHome: process.cwd(), sandboxEnabled, resourceConstraints: { network: 'none' },
    policy: createApplicationToolPolicy({ deny: [] }),
    currentTask: 'Run the focused tests', child: true,
    getMode: () => mode, getUserAuthorization: user.get,
    sessionManager: { getMessages: () => history, getAsyncToolRecords: () => [] },
  });
  const call = execCall();
  return {
    evaluator, call, chat, model, user, history,
    setMode: (next: 'manual' | 'smart' | 'allow_all') => { mode = { sessionId: 'root', mode: next, changedAt: 1 }; },
  };
}

describe('bound Smart Reviewer', () => {
  it('starts without Host-origin user authority and adopts only actual user steering', async () => {
    const f = fixture();
    const user = createRootUserAuthorization();
    const mode = { sessionId: 'root', mode: 'smart' as const, changedAt: 0 };
    const evaluator = createToolAuthorizationEvaluator({
      model: f.model, agentHome: process.cwd(), sandboxEnabled: true, resourceConstraints: {},
      policy: createApplicationToolPolicy({ deny: [] }), currentTask: '', child: false,
      getMode: () => mode, getUserAuthorization: user.get,
      sessionManager: { getMessages: () => [], getAsyncToolRecords: () => [] },
    });
    const call = {
      ...f.call,
      operations: [{ action: 'webfetch' as const, url: 'https://example.test/data' }],
    };
    const before = await evaluator.evaluate(call, new AbortController().signal);
    expect(before).toMatchObject({ kind: 'not_allowed' });
    expect(f.chat).not.toHaveBeenCalled();
    user.append('Check the result');
    expect(before.isCurrent()).toBe(false);
    const after = await evaluator.evaluate(call, new AbortController().signal);
    expect(after).toMatchObject({ kind: 'allow', authorization: { source: 'smart_reviewer' } });
    const context = JSON.parse(String(f.chat.mock.calls[0]![0].messages[0]!.content));
    expect(context.userAuthorization).toEqual({ origin: 'user', request: 'Check the result', steering: [] });
    user.append('Also check the logs');
    expect(after.isCurrent()).toBe(false);
    expect(user.get()).toEqual({ request: 'Check the result', steering: ['Also check the logs'] });
  });

  it('reviews a mixed group once and never releases it using a matching Exec subset', async () => {
    const f = fixture();
    const call = execCall({
      command: process.platform === 'win32' ? 'powershell -NoProfile -Command "Get-Location"' : 'pwd',
    });
    expect(await f.evaluator.evaluate(call, new AbortController().signal))
      .toMatchObject({ kind: 'allow', authorization: { source: 'smart_rule' } });
    const operations: ValidatedToolAuthorizationCall['operations'] = [
      ...call.operations,
      { action: 'read', targets: [{ type: 'file', path: join(process.cwd(), 'one.txt') }] },
      { action: 'write', files: [{ operation: 'edit', path: join(process.cwd(), 'two.txt'), diff: 'complete preview' }] },
      { action: 'webfetch', url: 'https://example.test/data' },
    ];
    expect(await f.evaluator.evaluate({ ...call, operations }, new AbortController().signal))
      .toMatchObject({ kind: 'allow', authorization: { source: 'smart_reviewer' } });
    expect(f.chat).toHaveBeenCalledOnce();
    expect(JSON.parse(String(f.chat.mock.calls[0]![0].messages[0]!.content)).operations).toEqual(operations);
    expect(await f.evaluator.evaluate({
      ...call, operations: [...operations, { action: 'tool_call', input: call.input }],
    }, new AbortController().signal)).toMatchObject({ kind: 'requires_approval' });
    expect(f.chat).toHaveBeenCalledOnce();
  });

  it('does not send known credential values or required sensitive current context', async () => {
    const f = fixture();
    const marker = 'synthetic-credential-value';
    for (const input of [
      { command: 'npm test', env: { API_TOKEN: marker } },
      { command: `API_TOKEN=${marker} npm test` },
    ]) {
      expect(await f.evaluator.evaluate(execCall(input), new AbortController().signal))
        .toMatchObject({ kind: 'not_allowed' });
    }
    expect(await f.evaluator.evaluate({
      ...f.call,
      operations: [{ action: 'write', files: [{
        operation: 'edit', path: join(process.cwd(), 'ordinary.txt'),
        moveTo: join(process.cwd(), '.env'), diff: marker,
      }] }],
    }, new AbortController().signal)).toMatchObject({ kind: 'not_allowed' });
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
    expect(context.operations).toEqual(f.call.operations);
    expect(f.evaluator.getReviewerUsage()).toEqual({ calls: 1, unknownUsageCalls: 0, usage: { inputTokens: 10, outputTokens: 2 } });
  });

  it('omits unsupported reasoning and preserves configured output behavior', async () => {
    const f = fixture();
    const model: ResolvedModel = { ...f.model, facts: { effectiveContextLimit: 10000 }, invocationDefaults: { outputTokenLimit: 1234 } };
    const mode = { sessionId: 'root', mode: 'smart' as const, changedAt: 0 };
    const evaluator = createToolAuthorizationEvaluator({
      model, agentHome: process.cwd(), sandboxEnabled: true, resourceConstraints: {},
      policy: createApplicationToolPolicy({ deny: [] }), currentTask: 'test', child: false,
      getMode: () => mode,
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

  it('keeps a pending human decision answerable after the permission mode changes', async () => {
    const f = fixture();
    f.setMode('manual');
    const manual = await f.evaluator.evaluate(f.call, new AbortController().signal);
    expect(manual).toMatchObject({ kind: 'requires_approval' });
    expect(manual.isCurrent()).toBe(true);
    f.setMode('smart');
    expect(manual.isCurrent()).toBe(true);
    f.user.append('Also clean the build output');
    expect(manual.isCurrent()).toBe(false);
  });

  it('treats an automatic conclusion as stale once the permission mode changes', async () => {
    const f = fixture();
    const automatic = await f.evaluator.evaluate(f.call, new AbortController().signal);
    expect(automatic).toMatchObject({ kind: 'allow' });
    f.setMode('manual');
    expect(automatic.isCurrent()).toBe(false);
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

  it('allows Smart without applied Sandbox and still blocks Allow All', async () => {
    const f = fixture(undefined, false);
    expect(await f.evaluator.evaluate(f.call, new AbortController().signal))
      .toMatchObject({ kind: 'allow', authorization: { source: 'smart_reviewer' } });
    f.setMode('allow_all');
    expect(await f.evaluator.evaluate(f.call, new AbortController().signal))
      .toMatchObject({
        kind: 'blocked', outcome: 'failed',
        reason: 'Allow All requires the applied Sandbox.',
      });
  });
});
