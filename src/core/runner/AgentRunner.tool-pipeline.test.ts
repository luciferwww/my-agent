import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { createEnvironmentContribution } from '../../builtins/tools/environment/contribution.js';
import { OpenAIResponsesClient } from '../../builtins/providers/builtin/OpenAIResponsesClient.js';
import type { ModelInvocationPort, ModelInvocationRequest } from '../model-invocation/index.js';
import type { RuntimeContributionUnit } from '../registry/index.js';
import { SessionManager } from '../session/index.js';
import type {
  ApplicationToolPolicy,
  CanonicalToolResult,
  ToolCall,
  ToolExecutionOutput,
  ToolAuthorizationPort,
  ToolExecutionContext,
} from '../tools/index.js';
import { createToolAuthorizationPort } from '../../runtime/policy/tool-authorization.js';
import {
  finalizeRegistrySnapshot,
  resolveStagedRegistryCandidate,
  stageRegistryUnit,
} from '../../runtime/composition/registry-builder.js';
import { AgentRunner } from './AgentRunner.js';
import type { AgentEvent } from './types.js';

const MAIN_SESSION_ID = '00000000-0000-4000-8000-000000000201';

async function createEmptyTestSession(
  sessionManager: SessionManager,
  sessionId: string,
): Promise<void> {
  await sessionManager.materializeSession({
    sessionId,
    createdAt: Date.now(),
  });
}

function invocationPort(call: ToolCall, requests: ModelInvocationRequest[]): ModelInvocationPort {
  let round = 0;
  return {
    async *chatStream(request) {
      requests.push(request);
      round++;
      yield { type: 'message_start' as const };
      if (round === 1) {
        yield { type: 'tool_call' as const, call };
        yield {
          type: 'message_end' as const,
          stopReason: 'tool_use',
          usage: { inputTokens: 2, outputTokens: 1 },
        };
        return;
      }
      yield { type: 'text_delta' as const, text: 'done' };
      yield {
        type: 'message_end' as const,
        stopReason: 'end_turn',
        usage: { inputTokens: 2, outputTokens: 1 },
      };
    },
    async chat() {
      throw new Error('not used');
    },
  };
}

function resolvedModel(port: ModelInvocationPort, outputTokenLimit?: number) {
  return {
    identity: { providerId: 'test', modelId: 'test' },
    referenceSource: 'native' as const,
    protocol: 'test',
    endpointId: 'test',
    invocationPort: port,
    invocationDefaults: {
      ...(outputTokenLimit === undefined ? {} : { outputTokenLimit }),
    },
    facts: {
      effectiveContextLimit: 200_000,
      maximumOutputTokens: 4096,
      toolUse: true,
    },
  };
}

const allowPolicy: ApplicationToolPolicy = Object.freeze({
  isDenied: () => false,
});

function authorizationPort(authorize: ToolAuthorizationPort['authorize']): ToolAuthorizationPort {
  return {
    authorize,
    evaluate: vi.fn(async () => ({ kind: 'requires_approval' as const, isCurrent: () => true })),
    getReviewerUsage: () => ({ calls: 0, unknownUsageCalls: 0, usage: { inputTokens: 0, outputTokens: 0 } }),
  };
}

describe('AgentRunner canonical Tool pipeline', () => {
  let agentHome: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'tool-pipeline-'));
    sessionManager = new SessionManager(agentHome);
    await createEmptyTestSession(sessionManager, MAIN_SESSION_ID);
  });

  afterEach(async () => {
    await rm(agentHome, { recursive: true, force: true });
  });

  it('pairs malformed input without invoking Hook, policy, approval, or Tool', async () => {
    const before = vi.fn(() => ({ action: 'allow' as const }));
    const afterResults: CanonicalToolResult[] = [];
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const approvalRequest = vi.fn(async () => ({ code: 'approved' as const, source: 'user' as const }));
    const snapshot = snapshotWithTool({ before, afterResults, execute });
    const requests: ModelInvocationRequest[] = [];
    const port = invocationPort({
      callId: 'malformed-call',
      name: 'demo',
      input: { state: 'invalid', reason: 'malformed_json' },
    }, requests);

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port, 8192),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: { isDenied: () => false, },
      approvalCapability: { request: approvalRequest, complete: vi.fn() },
    });

    expect(before).not.toHaveBeenCalled();
    expect(approvalRequest).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(afterResults).toEqual([{
      callId: 'malformed-call',
      outcome: 'invalid_input',
      content: 'Invalid input for tool "demo": malformed_json.',
    }]);
    expect(requests).toHaveLength(2);
    expect(requests.every((value) => value.outputTokenLimit === 8192)).toBe(true);
  });

  it('validates only the final transformed input before policy and execution', async () => {
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow', input: { count: 'not-a-number' } }),
      afterResults,
      execute,
    });
    const port = invocationPort({
      callId: 'transformed-call',
      name: 'demo',
      input: { state: 'ready', value: { count: 2 } },
    }, []);

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: { isDenied: () => false, },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(afterResults[0]).toEqual(expect.objectContaining({
      callId: 'transformed-call',
      outcome: 'invalid_input',
    }));
  });

  it('executes final schema-valid input without manufacturing an authorization request', async () => {
    const authorize = vi.fn<ToolAuthorizationPort['authorize']>(async () => {});
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({
      outcome: 'success',
      content: 'executed',
    }));
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow', input: { count: 3 } }),
      afterResults: [],
      execute,
    });
    const port = invocationPort({
      callId: 'valid-transformed-call',
      name: 'demo',
      input: { state: 'ready', value: { count: 2 } },
    }, []);

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy,
      toolAuthorization: authorizationPort(authorize),
    });

    expect(authorize).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith({ count: 3 }, expect.any(Object));
  });

  it('records independent Tool-owned requests after acceptance without changing its actual result', async () => {
    const afterResults: CanonicalToolResult[] = [];
    const capturedInputs: Readonly<Record<string, unknown>>[] = [];
    let assessments = 0;
    const authorization = createToolAuthorizationPort({
      evaluator: {
        evaluate: async call => {
          capturedInputs.push(structuredClone(call.input));
          return ++assessments === 1
            ? { kind: 'blocked', outcome: 'denied', reason: 'First target is prohibited.', isCurrent: () => true }
            : { kind: 'allow', authorization: { source: 'smart_rule' }, isCurrent: () => true };
        },
        getReviewerUsage: () => ({ calls: 0, unknownUsageCalls: 0, usage: { inputTokens: 0, outputTokens: 0 } }),
      },
      approval: { request: vi.fn(), complete: vi.fn() },
      canRequestApproval: () => false,
      sessionManager,
    });
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow', input: { count: 3 } }),
      afterResults,
      execute: async (input, context) => {
        expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toContainEqual(
          expect.objectContaining({ type: 'tool_execution_accepted', executionId: context.executionId }),
        );
        await expect(context.authorize({
          operations: [{ action: 'read', targets: [{ type: 'file', path: join(agentHome, 'one.txt') }] }],
        })).rejects.toMatchObject({ code: 'policy_denied' });
        input.count = 99;
        await context.authorize({
          operations: [{ action: 'read', targets: [{ type: 'file', path: join(agentHome, 'two.txt') }] }],
        });
        return { outcome: 'success', content: 'continued with the second target' };
      },
    });
    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'requests-call', name: 'demo', input: { state: 'ready', value: { count: 2 } },
      }, [])),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy, toolAuthorization: authorization,
    });
    expect(capturedInputs).toEqual([{ count: 3 }, { count: 3 }]);
    const records = sessionManager.getAsyncToolRecords(MAIN_SESSION_ID);
    const scopes = records.filter(record => record.type === 'tool_authorization_request');
    expect(scopes).toHaveLength(2);
    expect(scopes[0].requestId).not.toBe(scopes[1].requestId);
    expect(scopes[0].executionId).toBe(scopes[1].executionId);
    expect(records.filter(record => record.type === 'tool_authorization_result').map(record => record.result))
      .toEqual([{ code: 'policy_denied' }, { code: 'approved', source: 'smart_rule' }]);
    expect(afterResults).toEqual([expect.objectContaining({ outcome: 'success' })]);
  });

  it('keeps noninteractive Smart rejection from releasing the operation and accounts Reviewer usage separately', async () => {
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [],
      execute: async (input, context) => {
        await context.authorize({ operations: [{ action: 'tool_call', input }] });
        return execute();
      },
    });
    const requests: ModelInvocationRequest[] = [];
    const port = invocationPort({ callId: 'smart-call', name: 'demo', input: { state: 'ready', value: { count: 1 } } }, requests);
    const events: AgentEvent[] = [];
    const authorization = createToolAuthorizationPort({
      evaluator: {
        evaluate: vi.fn(async () => ({ kind: 'not_allowed' as const, reason: 'Unknown effect', isCurrent: () => true })),
        getReviewerUsage: () => ({ calls: 1, unknownUsageCalls: 0, usage: { inputTokens: 10, outputTokens: 3 } }),
      },
      approval: { request: vi.fn(), complete: vi.fn() },
      canRequestApproval: () => false, sessionManager,
    });
    const result = await new AgentRunner({ sessionManager, onEvent: event => events.push(event) }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools, hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy, toolAuthorization: authorization,
      getSessionPermissionMode: () => 'smart', maxLlmCalls: 2,
    });
    expect(requests).toHaveLength(2);
    expect(result.stopReason).toBe('end_turn');
    expect(result.usage).toEqual({ inputTokens: 14, outputTokens: 5 });
    expect(result.reviewer?.calls).toBe(1);
    expect(execute).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'tool_result' && event.result.content.includes('Unknown effect'))).toBe(true);
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toContainEqual(
      expect.objectContaining({ type: 'tool_authorization_result', result: { code: 'approval_unavailable' } }),
    );
  });

  it('hides an explicit-deny definition and still denies a stale Provider call at runtime', async () => {
    const afterResults: CanonicalToolResult[] = [];
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }),
      afterResults,
      execute,
    });
    const policy: ApplicationToolPolicy = Object.freeze({
      isDenied: (name: string) => name === 'demo',
    });
    const requests: ModelInvocationRequest[] = [];
    const port = invocationPort({
      callId: 'stale-call',
      name: 'demo',
      input: { state: 'ready', value: { count: 1 } },
    }, requests);

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: policy,
    });

    expect(requests[0]?.tools).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(afterResults[0]).toEqual(expect.objectContaining({
      callId: 'stale-call',
      outcome: 'denied',
    }));
  });

  it('publishes an accepted call while a sibling approval remains pending', async () => {
    let releaseApproval!: () => void;
    const approval = new Promise<void>((resolve) => {
      releaseApproval = resolve;
    });
    let releaseExecution!: (value: ToolExecutionOutput) => void;
    const execution = new Promise<ToolExecutionOutput>((resolve) => {
      releaseExecution = resolve;
    });
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }),
      afterResults: [],
      execute: async (input, context) => {
        if (input.count === 2) await context.authorize({ operations: [{ action: 'tool_call', input }] });
        return execution;
      },
    });
    const events: AgentEvent[] = [];
    let round = 0;
    const port: ModelInvocationPort = {
      async *chatStream() {
        round++;
        yield { type: 'message_start' as const };
        if (round === 1) {
          for (let index = 1; index <= 2; index++) {
            yield {
              type: 'tool_call' as const,
              call: {
                callId: `call-${index}`,
                name: 'demo',
                input: { state: 'ready' as const, value: { count: index } },
              },
            };
          }
          yield {
            type: 'message_end' as const,
            stopReason: 'tool_use',
            usage: { inputTokens: 2, outputTokens: 1 },
          };
          return;
        }
        yield { type: 'text_delta' as const, text: 'done' };
        yield {
          type: 'message_end' as const,
          stopReason: 'end_turn',
          usage: { inputTokens: 2, outputTokens: 1 },
        };
      },
      async chat() {
        throw new Error('not used');
      },
    };
    const runner = new AgentRunner({
      sessionManager,
      onEvent: (event) => events.push(event),
    });
    const run = runner.run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: {
        isDenied: () => false,
      },
      toolAuthorization: authorizationPort(async () => approval),
    });

    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_use',
      callId: 'call-1',
    })));
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'tool_result',
      callId: 'call-2',
    }));

    await vi.waitFor(() => {
      expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(record => record.type === 'tool_execution_accepted'))
        .toHaveLength(2);
    });
    releaseApproval();
    releaseExecution({ outcome: 'success', content: 'done' });
    await run;
  });

  it('persists the complete Tool exchange before after observers settle', async () => {
    let releaseObserver!: () => void;
    const observerBarrier = new Promise<void>((resolve) => {
      releaseObserver = resolve;
    });
    const observerEntered = vi.fn();
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }),
      afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'executed' }),
      after: async () => {
        observerEntered();
        await observerBarrier;
      },
    });
    const appendMessage = vi.spyOn(sessionManager, 'appendMessage');
    const requests: ModelInvocationRequest[] = [];
    const port = invocationPort({
      callId: 'observed-call',
      name: 'demo',
      input: { state: 'ready', value: { count: 1 } },
    }, requests);

    const runPromise = new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy,
    });

    await vi.waitFor(() => expect(observerEntered).toHaveBeenCalledTimes(1));
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toEqual([
      expect.objectContaining({ type: 'tool_execution_accepted' }),
      expect.objectContaining({ type: 'tool_execution_terminal' }),
    ]);
    expect(appendMessage).not.toHaveBeenCalledWith(MAIN_SESSION_ID, expect.objectContaining({
      role: 'toolResult',
    }));
    expect(requests).toHaveLength(1);

    releaseObserver();
    await runPromise;
    expect(requests).toHaveLength(2);
  });

  it('does not publish an extra image field on a normal Tool result', async () => {
    const bytes = await sharp({
      create: { width: 2, height: 3, channels: 3, background: '#138acd' },
    }).png().toBuffer();
    const content = 'Synthetic image generated.';
    const execute = vi.fn(async () => ({
      outcome: 'success' as const,
      content,
      image: { type: 'image', bytes, mimeType: 'image/png' },
    }));
    const snapshot = snapshotWithTool({ before: () => ({ action: 'allow' }), afterResults: [], execute });
    const requests: ModelInvocationRequest[] = [];

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'Generate a test image',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'image-call',
        name: 'demo',
        input: { state: 'ready', value: { count: 1 } },
      }, requests)),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const records = new SessionManager(agentHome).getAsyncToolRecords(MAIN_SESSION_ID);
    const terminal = records.find(record => record.type === 'tool_execution_terminal');
    const completion = records.find(record => record.type === 'host_task_completion');
    expect(terminal).toMatchObject({ outcome: 'success', content });
    expect(completion).toMatchObject({ completion: { content } });
    expect(terminal).not.toHaveProperty('image');
    expect(completion).not.toHaveProperty('completion.image');

    expect(requests).toHaveLength(2);
    const nextRequest = JSON.stringify(requests[1]?.messages);
    expect(nextRequest).toContain(content);
    expect(nextRequest).not.toContain('image/png');
    expect(nextRequest).not.toContain(bytes.toString('base64'));
  });

  it('sends authorized local images with their own call IDs in reversed completion order without replaying their bytes', async () => {
    const images = await Promise.all(['#138acd', '#f0a844'].map(background => sharp({
      create: { width: 2, height: 3, channels: 3, background },
    }).png().toBuffer()));
    const paths = [join(agentHome, 'environment.png'), join(agentHome, 'detail.png')];
    await Promise.all(paths.map((path, index) => writeFile(path, images[index]!)));
    const unit = createEnvironmentContribution({
      agentHome, webFetchEnabled: false, execEnabled: false, processEnabled: false,
    });
    const candidate = resolveStagedRegistryCandidate({ providers: [], units: [stageRegistryUnit(unit)] });
    const snapshot = finalizeRegistrySnapshot({
      candidate, acceptedUnits: candidate.units, channelBindings: [], generation: 1,
    });
    const requests: Array<{ input: unknown[]; tools?: Array<{ name: string }> }> = [];
    const responseFrames = (frames: unknown[]) => new Response(
      frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    );
    const port = new OpenAIResponsesClient({
      baseURL: 'https://example.test',
      fetch: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return responseFrames([
          { type: 'response.created', response: { model: 'test' } },
          ...(requests.length === 1
            ? paths.map((path, index) => ({
                type: 'response.output_item.done',
                item: {
                  type: 'function_call', call_id: `call-${index + 1}`,
                  name: 'read_image', arguments: JSON.stringify({ path }),
                },
              }))
            : [{ type: 'response.output_text.delta', delta: 'done' }]),
          { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 2 } } },
        ]);
      },
    });
    const runner = new AgentRunner({ sessionManager });
    const runParams = {
      sessionId: MAIN_SESSION_ID,
      systemPrompt: '',
      resolvedModel: {
        ...resolvedModel(port),
        identity: { providerId: 'builtin', modelId: 'test' },
        protocol: 'openai-responses',
        facts: { ...resolvedModel(port).facts, mediaKinds: ['image'], toolResultImages: true },
      },
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy,
    };
    const authorize = vi.fn<ToolAuthorizationPort['authorize']>(async (origin) => {
      if (origin.callId === 'call-1') {
        await vi.waitFor(() => {
          expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toContainEqual(expect.objectContaining({
            type: 'host_task_completion',
            completion: expect.objectContaining({ content: expect.stringContaining('detail.png') }),
          }));
        });
      }
    });
    const initial = await runner.run({
      ...runParams,
      message: 'Use environment.png as the main environment reference and detail.png to supplement details.',
      turnId: 'image-turn',
      toolAuthorization: authorizationPort(authorize),
    });
    expect(initial.text).toBe('done');
    expect(authorize.mock.calls.map(([origin, request]) => [origin.callId, request.operations])).toEqual(
      paths.map((path, index) => [`call-${index + 1}`, [{ action: 'read', targets: [{ path, type: 'file' }] }]]),
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools).toContainEqual(expect.objectContaining({ name: 'read_image' }));
    expect(requests[1]?.input.filter(item => (item as { type?: string }).type === 'function_call_output'))
      .toEqual(['call-1', 'call-2'].map(id => expect.objectContaining({ call_id: id })));
    expect(requests[1]?.input.at(-1)).toEqual({
      role: 'user',
      content: [1, 0].flatMap(index => [
        {
          type: 'input_text',
          text: expect.stringMatching(new RegExp(`${index ? 'detail' : 'environment'}\\.png[\\s\\S]*tool call "call-${index + 1}"`)),
        },
        { type: 'input_image', image_url: `data:image/png;base64,${images[index]!.toString('base64')}` },
      ]),
    });

    await new AgentRunner({ sessionManager: new SessionManager(agentHome) }).run({
      ...runParams, message: 'Follow up.', turnId: 'next-turn',
    });
    expect(JSON.stringify(requests[2]?.input)).not.toContain('data:image/');
    expect(JSON.stringify(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID))).not.toContain('modelImage');
  });

  it('uses one shared completion reserve for concurrent Tools and preserves queued steering', async () => {
    const pending = [0, 1, 2].map(() => {
      let resolve!: (value: ToolExecutionOutput) => void;
      const promise = new Promise<ToolExecutionOutput>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    });
    const beforeOrder: number[] = [];
    const started: number[] = [];
    let activeBeforeHooks = 0;
    let maxActiveBeforeHooks = 0;
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: async ({ input }: { input: { count: number } }) => {
        activeBeforeHooks++;
        maxActiveBeforeHooks = Math.max(maxActiveBeforeHooks, activeBeforeHooks);
        beforeOrder.push(input.count);
        await Promise.resolve();
        activeBeforeHooks--;
        return { action: 'allow' as const };
      },
      afterResults,
      execute: async (input) => {
        const index = Number(input.count) - 1;
        started.push(index + 1);
        return pending[index]!.promise;
      },
    });
    const requests: ModelInvocationRequest[] = [];
    const claimReady = vi.fn(() => [{ role: 'user' as const, content: 'queued steering' }]);
    const waitUntilPotentiallyReady = vi.fn(async () => {});
    let round = 0;
    const port: ModelInvocationPort = {
      async *chatStream(request) {
        requests.push(request);
        round++;
        yield { type: 'message_start' as const };
        if (round === 1) {
          for (let index = 1; index <= 3; index++) {
            yield {
              type: 'tool_call' as const,
              call: {
                callId: `call-${index}`,
                name: 'demo',
                input: { state: 'ready' as const, value: { count: index } },
              },
            };
          }
          yield {
            type: 'message_end' as const,
            stopReason: 'tool_use',
            usage: { inputTokens: 2, outputTokens: 1 },
          };
          return;
        }
        yield { type: 'text_delta' as const, text: 'done' };
        yield {
          type: 'message_end' as const,
          stopReason: 'end_turn',
          usage: { inputTokens: 2, outputTokens: 1 },
        };
      },
      async chat() {
        throw new Error('not used');
      },
    };

    const runPromise = new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy,
      maxLlmCalls: 2,
      steeringSource: {
        claimReady,
        waitUntilPotentiallyReady,
      },
    });

    await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));
    expect(beforeOrder).toEqual([1, 2, 3]);
    expect(maxActiveBeforeHooks).toBe(1);
    expect(requests).toHaveLength(1);
    expect(claimReady).not.toHaveBeenCalled();
    expect(waitUntilPotentiallyReady).not.toHaveBeenCalled();

    pending[2]!.resolve({ outcome: 'success', content: 'third' });
    pending[0]!.resolve({ outcome: 'success', content: 'first' });
    pending[1]!.resolve({ outcome: 'success', content: 'second' });
    await runPromise;
    expect(requests).toHaveLength(2);
    expect(claimReady).not.toHaveBeenCalled();

    const paired = requests[1]!.messages.find((message) => (
      message.role === 'user'
      && Array.isArray(message.content)
      && message.content.some((block) => block.type === 'execution_accepted')
    ));
    expect(paired?.content).toEqual([
      { type: 'execution_accepted', tool_use_id: 'call-1', execution_id: expect.any(String) },
      { type: 'execution_accepted', tool_use_id: 'call-2', execution_id: expect.any(String) },
      { type: 'execution_accepted', tool_use_id: 'call-3', execution_id: expect.any(String) },
    ]);
    const hostCompletion = requests[1]!.messages.find((message) => message.origin === 'host');
    expect(hostCompletion?.content).toEqual(expect.stringContaining('third'));
    expect(hostCompletion?.content).toEqual(expect.stringContaining('first'));
    expect(hostCompletion?.content).toEqual(expect.stringContaining('second'));
  });

  it('runs observers before reporting Host-completion persistence failure', async () => {
    const observerEntered = vi.fn();
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }),
      afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'executed' }),
      after: () => observerEntered(),
    });

    vi.spyOn(sessionManager, 'appendHostTaskCompletion')
      .mockRejectedValueOnce(new Error('persistence failed'));
    const port = invocationPort({
      callId: 'persistence-call',
      name: 'demo',
      input: { state: 'ready', value: { count: 1 } },
    }, []);

    const runPromise = new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy,
    });
    await expect(runPromise).rejects.toThrow('persistence failed');
    expect(observerEntered).toHaveBeenCalledTimes(1);
  });

  it('converges active execution before surfacing a steering Model failure', async () => {
    let settleTool!: (value: ToolExecutionOutput) => void;
    const pendingTool = new Promise<ToolExecutionOutput>((resolve) => {
      settleTool = resolve;
    });
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }),
      afterResults: [],
      execute: () => pendingTool,
    });
    let round = 0;
    const requests: ModelInvocationRequest[] = [];
    const port: ModelInvocationPort = {
      async *chatStream(request) {
        requests.push(request);
        round++;
        if (round === 2) throw new Error('steering invocation failed');
        yield { type: 'message_start' as const };
        yield {
          type: 'tool_call' as const,
          call: {
            callId: 'failure-call',
            name: 'demo',
            input: { state: 'ready' as const, value: { count: 1 } },
          },
        };
        yield {
          type: 'message_end' as const,
          stopReason: 'tool_use',
          usage: { inputTokens: 2, outputTokens: 1 },
        };
      },
      async chat() {
        throw new Error('not used');
      },
    };
    let claimed = false;
    const runOutcome = new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID,
      message: 'go',
      systemPrompt: '',
      turnId: 'turn',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks,
      toolPolicy: allowPolicy,
      steeringSource: {
        claimReady: () => {
          if (claimed) return [];
          claimed = true;
          return [{ role: 'user', content: 'status?' }];
        },
        waitUntilPotentiallyReady: async () => {},
      },
    }).then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    let settled = false;
    void runOutcome.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    settleTool({ outcome: 'success', content: 'completed after failure' });
    const outcome = await runOutcome;

    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') {
      expect(outcome.error).toEqual(expect.objectContaining({
        message: 'steering invocation failed',
      }));
    }
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool_execution_terminal',
          outcome: 'success',
          content: 'completed after failure',
        }),
        expect.objectContaining({
          type: 'host_task_completion',
          completion: expect.objectContaining({ content: 'completed after failure' }),
        }),
      ]),
    );
  });
});

function snapshotWithTool(options: {
  before: (...args: never[]) => unknown;
  afterResults: CanonicalToolResult[];
  execute: (input: Record<string, unknown>, context: ToolExecutionContext) => Promise<ToolExecutionOutput>;
  after?: () => void | Promise<void>;
}) {
  const unit: RuntimeContributionUnit = {
    id: 'builtin-test-tool',
    source: 'builtin',
    register(api) {
      api.registerTool({
        name: 'demo',
        description: 'Demo tool',
        inputSchema: {
          type: 'object',
          properties: { count: { type: 'integer' } },
          required: ['count'],
          additionalProperties: false,
        },
        execute: options.execute,
      });
      api.registerHook({
        id: 'before-demo',
        hookName: 'before_tool_call',
        handler: options.before as never,
      });
      api.registerHook({
        id: 'after-demo',
        hookName: 'after_tool_call',
        handler: async ({ result }) => {
          options.afterResults.push(result);
          await options.after?.();
        },
      });
    },
  };
  const candidate = resolveStagedRegistryCandidate({
    providers: [],
    units: [stageRegistryUnit(unit)],
  });
  return finalizeRegistrySnapshot({
    candidate,
    acceptedUnits: candidate.units,
    channelBindings: [],
    generation: 1,
  });
}
