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
  HostTaskCompletion,
  ToolCall,
  ToolExecutionOutput,
  ToolAuthorizationPort,
  ToolExecutionContext,
  ToolCapabilities,
} from '../tools/index.js';
import { createToolAuthorizationPort } from '../../runtime/policy/tool-authorization.js';
import { renderReviewerHistory } from '../../runtime/policy/reviewer-context.js';
import {
  finalizeRegistrySnapshot,
  resolveStagedRegistryCandidate,
  stageRegistryUnit,
} from '../../runtime/composition/registry-builder.js';
import { AgentRunner } from './AgentRunner.js';
import { DEFAULT_COMPACTION_CONFIG } from './compaction-config.js';
import { SessionExecution } from './async-tools/session-executions.js';
import { DefaultAsyncToolExecutionFramework, SessionExecutions } from './async-tools/index.js';
import type { AgentEvent, SessionInput } from './types.js';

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

function invocationPort(
  call: ToolCall,
  requests: ModelInvocationRequest[],
  rawEnvelope = false,
): ModelInvocationPort {
  let round = 0;
  return {
    async *chatStream(request) {
      requests.push(request);
      round++;
      yield { type: 'message_start' as const };
      if (round === 1) {
        yield {
          type: 'tool_call' as const,
          call: call.input.state === 'ready' && !rawEnvelope
            ? { ...call, input: { state: 'ready' as const, value: { input: call.input.value } } }
            : call,
        };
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

  it('passes business input to Hooks, authorization and execution while replaying the raw envelope', async () => {
    const businessInput = { count: 2, control: 'business' };
    const rawInput = { input: businessInput, control: {} };
    const effectiveInput = { count: 2, control: 'hook' };
    const before = vi.fn(({ input }: { input: Record<string, unknown> }) => ({
      action: 'allow' as const,
      input: { ...input, control: 'hook' },
    }));
    const authorize = vi.fn<ToolAuthorizationPort['authorize']>(async () => {});
    const execute = vi.fn(async (input: Record<string, unknown>, context: ToolExecutionContext) => {
      await context.authorize({ operations: [{ action: 'tool_call', input }] });
      return { outcome: 'success' as const, content: 'done' };
    });
    const snapshot = snapshotWithTool({
      before, execute, afterResults: [],
      inputSchema: {
        type: 'object',
        properties: { count: { type: 'integer' }, control: { type: 'string' } },
        required: ['count', 'control'],
        additionalProperties: false,
      },
    });
    const requests: ModelInvocationRequest[] = [];
    const events: AgentEvent[] = [];
    const port = invocationPort({
      callId: 'wrapped-call', name: 'demo', input: { state: 'ready', value: rawInput },
    }, requests, true);

    await new AgentRunner({ sessionManager, onEvent: event => events.push(event) }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
      toolAuthorization: authorizationPort(authorize),
    });

    expect(before).toHaveBeenCalledWith(expect.objectContaining({ input: businessInput }));
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({ input: effectiveInput }), expect.anything(), expect.anything(),
    );
    expect(execute).toHaveBeenCalledWith(effectiveInput, expect.any(Object));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_call_requested', callId: 'wrapped-call', input: rawInput,
    }));
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: 'assistant',
      content: expect.arrayContaining([expect.objectContaining({ type: 'tool_use', input: rawInput })]),
    }));
    expect(sessionManager.getMessages(MAIN_SESSION_ID)).toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        role: 'assistant',
        content: expect.arrayContaining([expect.objectContaining({ type: 'tool_use', input: rawInput })]),
      }),
    }));
  });

  it('replays historical flat Tool calls without rewriting or revalidating them', async () => {
    const legacyCall = { type: 'tool_use' as const, id: 'legacy', name: 'demo', input: { count: 7 } };
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'old-turn', role: 'user', content: 'old request',
    });
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'old-turn', role: 'assistant', content: [legacyCall],
    });
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'old-turn', role: 'toolResult',
      content: [{ type: 'tool_result', tool_use_id: 'legacy', content: 'old result', status: 'success' }],
    });
    const execute = vi.fn(async () => ({ outcome: 'success' as const, content: 'done' }));
    const snapshot = snapshotWithTool({ before: () => ({ action: 'allow' }), execute, afterResults: [] });
    const requests: ModelInvocationRequest[] = [];

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'new request', systemPrompt: '', turnId: 'new-turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'new', name: 'demo', input: { state: 'ready', value: { count: 1 } },
      }, requests)),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    expect(requests[0]?.messages).toContainEqual(expect.objectContaining({
      role: 'assistant', content: [legacyCall],
    }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ count: 1 }, expect.any(Object));
  });

  it('does not recover an execution still owned by the Session', async () => {
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'old-turn', role: 'user', content: 'start work',
    });
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'old-turn', role: 'assistant',
      content: [{ type: 'tool_use', id: 'live-call', name: 'demo', input: { input: { count: 1 } } }],
    });
    const sessionExecutions = new SessionExecutions();
    let finish!: (output: ToolExecutionOutput) => void;
    const pending = new Promise<ToolExecutionOutput>(resolve => { finish = resolve; });
    const framework = new DefaultAsyncToolExecutionFramework({
      sessionManager, sessionExecutions, createExecutionId: () => 'live-execution',
      reportDetachedFailure: vi.fn(),
    });
    await framework.submit({
      callId: 'live-call', toolName: 'demo', unitId: 'test-demo', input: { count: 1 },
      execute: () => pending,
    }, {
      sessionId: MAIN_SESSION_ID, turnId: 'old-turn', subagentDepth: 0,
      signal: new AbortController().signal,
    });
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'done' }),
    });
    await new AgentRunner({ sessionManager, sessionExecutions }).run({
      sessionId: MAIN_SESSION_ID, message: 'continue', systemPrompt: '', turnId: 'new-turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'new-call', name: 'demo', input: { state: 'ready', value: { count: 1 } },
      }, [])),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
      record => record.type === 'tool_execution_terminal' && record.executionId === 'live-execution',
    )).toHaveLength(0);
    finish({ outcome: 'success', content: 'done' });
    await framework.waitForNextEvent(new AbortController().signal);
    sessionExecutions.retire('live-execution');
  });

  it('does not recover a dropped completion until a new Runtime owns the Session', async () => {
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'original', role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'demo', input: { input: {} } }],
    });
    await sessionManager.appendToolExecutionAccepted(MAIN_SESSION_ID, {
      turnId: 'original', callId: 'call', executionId: 'execution', toolName: 'demo',
    });
    await sessionManager.appendToolExecutionTerminal(MAIN_SESSION_ID, {
      executionId: 'execution', outcome: 'success', content: 'finished',
    });
    const registry = new SessionExecutions();
    registry.suppressCompletion(MAIN_SESSION_ID, 'execution');
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'done' }),
    });
    const port: ModelInvocationPort = {
      async *chatStream() {
        yield { type: 'message_start' };
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
      },
      async chat() { throw new Error('not used'); },
    };
    const params = {
      sessionId: MAIN_SESSION_ID, message: 'continue', systemPrompt: '',
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    };
    await new AgentRunner({ sessionManager, sessionExecutions: registry }).run({ ...params, turnId: 'same-runtime' });
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
      record => record.type === 'host_task_completion',
    )).toHaveLength(0);
    await new AgentRunner({ sessionManager, sessionExecutions: new SessionExecutions() }).run({
      ...params, turnId: 'new-runtime',
    });
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toContainEqual(expect.objectContaining({
      type: 'host_task_completion', completion: expect.objectContaining({ executionId: 'execution' }),
    }));
  });

  it('omits compacted completions while recovering undelivered work into retained history', async () => {
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'original', role: 'user', content: 'start',
    });
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'original', role: 'assistant',
      content: [
        { type: 'tool_use', id: 'old-call', name: 'demo', input: {} },
        { type: 'tool_use', id: 'pending-call', name: 'demo', input: {} },
      ],
    });
    for (const id of ['old', 'pending']) {
      await sessionManager.appendToolExecutionAccepted(MAIN_SESSION_ID, {
        turnId: 'original', callId: `${id}-call`, executionId: id, toolName: 'demo',
      });
      await sessionManager.appendToolExecutionTerminal(MAIN_SESSION_ID, {
        executionId: id, outcome: 'success', content: `${id}-result`,
      });
    }
    await sessionManager.appendHostTaskCompletion(MAIN_SESSION_ID, {
      turnId: 'original',
      completion: { executionId: 'old', toolName: 'demo', status: 'success', content: 'old-result' },
    });
    const retained = await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'retained', role: 'user', content: 'retained request',
    });
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'retained', role: 'assistant', content: 'retained answer',
    });
    await sessionManager.appendCompactionRecord(MAIN_SESSION_ID, {
      type: 'compaction', id: 'compaction-test', timestamp: new Date().toISOString(),
      summary: 'Earlier history.', tokensBefore: 100, tokensAfter: 10,
      trigger: 'manual', droppedMessages: 2,
    }, { kind: 'messages', firstKeptEntryId: retained.id });

    const requests: ModelInvocationRequest[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'must not run' }),
    });
    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'continue', systemPrompt: '', turnId: 'next',
      resolvedModel: resolvedModel({
        async *chatStream(request) {
          requests.push(request);
          yield { type: 'message_start' };
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
        },
        async chat() { throw new Error('not used'); },
      }),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    const history = JSON.stringify(requests[0]?.messages);
    expect(history).not.toContain('old-result');
    expect(history).toContain('pending-result');
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
      record => record.type === 'host_task_completion',
    )).toEqual([
      expect.objectContaining({ turnId: 'original', completion: expect.objectContaining({ executionId: 'old' }) }),
      expect.objectContaining({ turnId: 'original', completion: expect.objectContaining({ executionId: 'pending' }) }),
    ]);
  });

  it('keeps Host-origin input separate from actual user steering', async () => {
    const content = 'HEAD--untrusted middle--TAIL';
    const compaction = { ...DEFAULT_COMPACTION_CONFIG, toolResultHeadChars: 4, toolResultTailChars: 4 };
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'original', role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'demo', input: { input: {} } }],
    });
    await sessionManager.appendToolExecutionAccepted(MAIN_SESSION_ID, {
      turnId: 'original', callId: 'call', executionId: 'execution', toolName: 'demo',
    });
    await sessionManager.appendToolExecutionTerminal(MAIN_SESSION_ID, {
      executionId: 'execution', outcome: 'outcome_unknown', reason: 'host_recovery', content,
    });
    const requests: ModelInvocationRequest[] = [];
    const port: ModelInvocationPort = {
      async *chatStream(request) {
        requests.push(request);
        yield { type: 'message_start' as const };
        yield { type: 'text_delta' as const, text: 'continued' };
        yield { type: 'message_end' as const, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
      async chat() { throw new Error('not used'); },
    };
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'done' }),
    });

    const runner = new AgentRunner({ sessionManager });
    const params = {
      sessionId: MAIN_SESSION_ID, turnId: 'continuation', systemPrompt: '',
      hostCompletion: {
        executionId: 'execution', toolName: 'demo', status: 'outcome_unknown' as const,
        reason: 'host_recovery' as const, content,
      },
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks, toolPolicy: allowPolicy, compaction,
    };
    await expect(runner.run({ ...params, userPrompt: 'not a Host input' }))
      .rejects.toThrow('cannot carry an initial user prompt or message ID');
    let firstClaim = true;
    await runner.run({
      ...params,
      toolAuthorization: authorizationPort(vi.fn()),
      steeringSource: {
        claimReady: () => {
          if (!firstClaim) return [];
          firstClaim = false;
          return [{ role: 'user', content: 'new user instruction', messageId: 'steering-id' }];
        },
        waitUntilPotentiallyReady: async () => {},
      },
    });

    expect(sessionManager.getMessages(MAIN_SESSION_ID).filter(record => record.message.role === 'user'))
      .toEqual([expect.objectContaining({
        messageId: 'steering-id',
        message: expect.objectContaining({ content: 'new user instruction' }),
      })]);
    const lifecycle = sessionManager.getAsyncToolRecords(MAIN_SESSION_ID);
    expect(lifecycle).toContainEqual(expect.objectContaining({
      type: 'host_task_completion', turnId: 'original', completion: expect.objectContaining({ content }),
    }));
    const host = requests[0]?.messages.find(message => message.origin === 'host');
    if (typeof host?.content !== 'string') throw new Error('Expected Host completion text.');
    const projected = JSON.parse(host.content.split('\n')[1]!) as {
      status: string; reason: string; toolContent: { text: string };
    };
    expect(projected).toMatchObject({ status: 'outcome_unknown', reason: 'host_recovery' });
    expect(projected.toolContent.text).toContain('HEAD');
    expect(projected.toolContent.text).toContain('TAIL');
    expect(projected.toolContent.text).not.toContain('untrusted middle');
    const review = renderReviewerHistory({
      messages: sessionManager.getMessages(MAIN_SESSION_ID), lifecycle,
      currentTurnId: 'continuation', child: false, compaction,
    });
    expect(review).toContain(JSON.stringify(projected.toolContent.text));
    expect(review).toContain('"reason":"host_recovery"');
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: 'user', content: 'new user instruction',
    }));
  });

  it.each([
    { count: 1 },
    { input: { count: 1 }, control: { yieldAfterMs: 1 } },
    { input: null },
  ])('rejects invalid envelopes before Hooks and execution: %j', async (rawInput) => {
    const before = vi.fn(() => ({ action: 'allow' as const }));
    const execute = vi.fn(async () => ({ outcome: 'success' as const, content: 'unexpected' }));
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({ before, execute, afterResults });
    const port = invocationPort({
      callId: 'invalid-envelope', name: 'demo', input: { state: 'ready', value: rawInput },
    }, [], true);

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    expect(before).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(afterResults).toEqual([expect.objectContaining({ outcome: 'invalid_input' })]);
  });

  it('passes only business input to observers for an unknown Tool', async () => {
    const afterInput = vi.fn();
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [], afterInput,
      execute: async () => ({ outcome: 'success', content: 'unexpected' }),
    });
    const port = invocationPort({
      callId: 'unknown', name: 'missing',
      input: { state: 'ready', value: { input: { count: 1 }, control: {} } },
    }, [], true);

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    expect(afterInput).toHaveBeenCalledWith({ count: 1 });
  });

  it('yields a Root Tool and hands off its later completion without replaying observers', async () => {
    const before = vi.fn(() => ({ action: 'allow' as const }));
    let settle!: (value: ToolExecutionOutput) => void;
    const work = new Promise<ToolExecutionOutput>(resolve => { settle = resolve; });
    const execute = vi.fn(() => work);
    const afterResults: CanonicalToolResult[] = [];
    const delivered: string[] = [];
    const registry = new SessionExecutions();
    registry.setCompletionHandoff((_sessionId, completion) => delivered.push(completion.executionId));
    const snapshot = snapshotWithTool({ before, execute, afterResults, capabilities: { yield: true } });
    const requests: ModelInvocationRequest[] = [];
    const port = invocationPort({
      callId: 'yield-call', name: 'demo',
      input: { state: 'ready', value: { input: { count: 1 }, control: { yieldAfterMs: 0 } } },
    }, requests, true);

    try {
      await new AgentRunner({ sessionManager, sessionExecutions: registry }).run({
        sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
        resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
        hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
      });
      expect(before).toHaveBeenCalledWith(expect.objectContaining({ input: { count: 1 } }));
      expect(execute).toHaveBeenCalledWith({ count: 1 }, expect.anything());
      expect(afterResults).toEqual([]);
      expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
        content: [expect.objectContaining({ type: 'execution_accepted', tool_use_id: 'yield-call' })],
      }));
      settle({ outcome: 'success', content: 'done' });
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      registry.retire(delivered[0]!);
    } finally {
      settle({ outcome: 'success', content: 'cleanup' });
    }
  });

  it.each([
    { control: undefined, expectedWait: 300_000 },
    { control: { yieldAfterMs: 1_234 }, expectedWait: 1_234 },
  ])('passes the configured or default Yield wait to the framework', async ({ control, expectedWait }) => {
    const submit = vi.spyOn(DefaultAsyncToolExecutionFramework.prototype, 'submit');
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults,
      capabilities: { yield: true },
      execute: async () => ({ outcome: 'success', content: 'done' }),
    });
    const registry = new SessionExecutions();
    registry.setCompletionHandoff(() => {});
    try {
      await new AgentRunner({ sessionManager, sessionExecutions: registry }).run({
        sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
        resolvedModel: resolvedModel(invocationPort({
          callId: 'yield-wait', name: 'demo',
          input: { state: 'ready', value: { input: { count: 1 }, ...(control ? { control } : {}) } },
        }, [], true)),
        toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
      });
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ input: { count: 1 }, yieldAfterMs: expectedWait }),
        expect.anything(),
      );
      expect(afterResults).toEqual([expect.objectContaining({ outcome: 'success' })]);
    } finally {
      submit.mockRestore();
    }
  });

  it('rejects Root Yield when Session completion delivery is unavailable', async () => {
    const execute = vi.fn(async () => ({ outcome: 'success' as const, content: 'unexpected' }));
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults, execute, capabilities: { yield: true },
    });
    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'no-delivery', name: 'demo',
        input: { state: 'ready', value: { input: { count: 1 }, control: { yieldAfterMs: 0 } } },
      }, [], true)),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(afterResults).toEqual([expect.objectContaining({ outcome: 'unavailable' })]);
  });

  it('keeps a Yield-capable Child Tool bound to its Turn', async () => {
    vi.useFakeTimers();
    let settle!: (value: ToolExecutionOutput) => void;
    const work = new Promise<ToolExecutionOutput>(resolve => { settle = resolve; });
    let started!: () => void;
    const toolStarted = new Promise<void>(resolve => { started = resolve; });
    const afterResults: CanonicalToolResult[] = [];
    const registry = new SessionExecutions();
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults,
      capabilities: { yield: true },
      execute: () => { started(); return work; },
    });
    const requests: ModelInvocationRequest[] = [];
    const run = new AgentRunner({ sessionManager, sessionExecutions: registry }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'child', subagentDepth: 1,
      resolvedModel: resolvedModel(invocationPort({
        callId: 'child-call', name: 'demo',
        input: { state: 'ready', value: { input: { count: 1 }, control: { yieldAfterMs: 0 } } },
      }, requests, true)),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });
    try {
      await toolStarted;
      await vi.advanceTimersByTimeAsync(1);
      expect(registry.entries()[0]?.yielded).toBe(false);
      expect(requests).toHaveLength(1);
      settle({ outcome: 'success', content: 'child done' });
      await run;
      expect(afterResults).toEqual([expect.objectContaining({ outcome: 'success' })]);
      expect(requests).toHaveLength(2);
    } finally {
      settle({ outcome: 'success', content: 'cleanup' });
      vi.useRealTimers();
    }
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

  it('guides envelope retry from schema without echoing rejected arguments', async () => {
    const before = vi.fn(() => ({ action: 'allow' as const }));
    const afterResults: CanonicalToolResult[] = [];
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const snapshot = snapshotWithTool({ before, afterResults, execute });
    const rejectedValue = { count: 'private-value', secret: 'do-not-echo' };

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'bad-envelope', name: 'demo',
        input: { state: 'ready', value: rejectedValue },
      }, [], true)),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    expect(before).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(afterResults).toEqual([{
      callId: 'bad-envelope',
      outcome: 'invalid_input',
      content: 'Invalid input for tool "demo". Call it again with this shape: {"input":{"count":<integer>}}. '
        + 'Keys marked ? are optional; include only those you need. '
        + 'Replace each <type> placeholder with your actual value.',
    }]);
  });

  it('includes optional Yield control in envelope retry guidance', async () => {
    const before = vi.fn(() => ({ action: 'allow' as const }));
    const afterResults: CanonicalToolResult[] = [];
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const snapshot = snapshotWithTool({
      before, afterResults, execute, capabilities: { yield: true },
    });

    await new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'bad-yield', name: 'demo',
        input: { state: 'ready', value: { input: { count: 1 }, control: { yieldAfterMs: -1 } } },
      }, [], true)),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    expect(before).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(afterResults).toEqual([{
      callId: 'bad-yield',
      outcome: 'invalid_input',
      content: 'Invalid input for tool "demo". Call it again with this shape: '
        + '{"input":{"count":<integer>},"control"?:{"yieldAfterMs"?:<integer>}}. '
        + 'Keys marked ? are optional; include only those you need. '
        + 'Replace each <type> placeholder with your actual value.',
    }]);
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
    expect(afterResults[0]).toEqual({
      callId: 'transformed-call',
      outcome: 'invalid_input',
      content: 'Invalid input for tool "demo". Call it again with this shape: {"input":{"count":<integer>}}. '
        + 'Keys marked ? are optional; include only those you need. '
        + 'Replace each <type> placeholder with your actual value.',
    });
  });

  it.each([
    { op: 'list', executionId: 'x' },
    { op: 'snapshot', executionIds: ['x'] },
    { op: 'abort', executionIds: ['x', 'x'] },
    { op: 'abort', executionId: 'x', executionIds: ['y'] },
  ])('rejects malformed tool_ctl input before admission: %j', async (input) => {
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const observeResult = vi.fn();
    const unit = stageRegistryUnit({
      id: 'test-observer', source: 'builtin',
      register(api) {
        api.registerHook({
          id: 'observe', hookName: 'after_tool_call', handler: ({ result }) => { observeResult(result); },
        });
      },
    });
    const snapshot = finalizeRegistrySnapshot({
      toolControl: execute,
      candidate: resolveStagedRegistryCandidate({ providers: [], units: [unit] }),
      acceptedUnits: [unit], channelBindings: [], generation: 1,
    });
    const events: AgentEvent[] = [];
    await new AgentRunner({ sessionManager, onEvent: event => events.push(event) }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'bad-control', name: 'tool_ctl', input: { state: 'ready', value: input },
      }, [])),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    expect(execute).not.toHaveBeenCalled();
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toEqual([]);
    expect(observeResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      callId: 'bad-control', outcome: 'invalid_input',
    }));
    const result = events.find(event => event.type === 'tool_result' && event.callId === 'bad-control');
    expect(result).toMatchObject({
      result: { status: 'error', content: expect.stringContaining('Invalid input for tool "tool_ctl"') },
    });
    expect(result).not.toHaveProperty('executionId');
  });

  it('applies ordinary deny-only visibility and admission to tool_ctl', async () => {
    const execute = vi.fn(async (): Promise<ToolExecutionOutput> => ({ outcome: 'success', content: 'executed' }));
    const snapshot = finalizeRegistrySnapshot({
      toolControl: execute,
      candidate: resolveStagedRegistryCandidate({ providers: [], units: [] }),
      acceptedUnits: [], channelBindings: [], generation: 1,
    });
    const requests: ModelInvocationRequest[] = [];
    const events: AgentEvent[] = [];
    await new AgentRunner({ sessionManager, onEvent: event => events.push(event) }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'denied-control', name: 'tool_ctl', input: { state: 'ready', value: { op: 'list' } },
      }, requests)),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks,
      toolPolicy: { isDenied: name => name === 'tool_ctl' },
    });

    expect(requests[0]?.tools ?? []).not.toContainEqual(expect.objectContaining({ name: 'tool_ctl' }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_result', callId: 'denied-control', result: { status: 'denied', content: expect.any(String) },
    }));
    expect(execute).not.toHaveBeenCalled();
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toEqual([]);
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
                input: { state: 'ready' as const, value: { input: { count: index } } },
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
      agentHome, webFetchEnabled: false, execEnabled: false,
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
                  name: 'read_image', arguments: JSON.stringify({ input: { path } }),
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
                input: { state: 'ready' as const, value: { input: { count: index } } },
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
        includesHostCompletions: true,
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
    const sessionExecutions = new SessionExecutions();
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

    const runPromise = new AgentRunner({ sessionManager, sessionExecutions }).run({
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
    expect(sessionExecutions.isBusy(MAIN_SESSION_ID)).toBe(false);
  });

  it('retires a Host-origin completion for transcript recovery when persistence fails', async () => {
    const registry = new SessionExecutions();
    const entry = new SessionExecution({
      executionId: 'recovered-completion',
      sessionId: MAIN_SESSION_ID,
      turnId: 'original-turn',
      subagentDepth: 0,
      unitId: 'test-demo',
      call: { callId: 'call', toolName: 'demo', unitId: 'test-demo', input: {} },
      execute: async () => ({ outcome: 'success', content: 'done' }),
      controller: new AbortController(),
      slot: { release: () => {} },
      cancel: async () => {},
    });
    entry.markImplementationStarted(1);
    entry.markSettled();
    registry.add(entry);
    await sessionManager.appendMessage(MAIN_SESSION_ID, {
      turnId: 'original-turn', role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'demo', input: { input: {} } }],
    });
    await sessionManager.appendToolExecutionAccepted(MAIN_SESSION_ID, {
      turnId: 'original-turn', callId: 'call', executionId: entry.executionId, toolName: 'demo',
    });
    await sessionManager.appendToolExecutionTerminal(MAIN_SESSION_ID, {
      executionId: entry.executionId, outcome: 'success', content: 'done',
    });

    vi.spyOn(sessionManager, 'appendHostTaskCompletion')
      .mockRejectedValueOnce(new Error('completion append failed'));
    const requests: ModelInvocationRequest[] = [];
    const port: ModelInvocationPort = {
      async *chatStream(request) {
        requests.push(request);
        yield { type: 'message_start' as const };
        yield { type: 'text_delta' as const, text: 'continued' };
        yield { type: 'message_end' as const, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
      async chat() { throw new Error('not used'); },
    };
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'done' }),
    });
    const runner = new AgentRunner({ sessionManager, sessionExecutions: registry });
    const completion = {
      executionId: entry.executionId, toolName: 'demo', status: 'success' as const, content: 'done',
    };
    await expect(runner.run({
      sessionId: MAIN_SESSION_ID, turnId: 'continuation', systemPrompt: '',
      hostCompletion: completion,
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    })).rejects.toThrow('completion append failed');
    expect(registry.get(entry.executionId)).toBeUndefined();
    expect(requests).toHaveLength(0);

    // Recovery must be able to reconstruct the completion because retirement
    // left it eligible rather than suppressing it as a dropped queue item.
    await runner.run({
      sessionId: MAIN_SESSION_ID, message: 'recover', turnId: 'recovery-turn', systemPrompt: '',
      resolvedModel: resolvedModel(port),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toContainEqual(expect.objectContaining({
      type: 'host_task_completion',
      turnId: 'original-turn',
      completion: expect.objectContaining({ executionId: entry.executionId, content: 'done' }),
    }));
  });

  it.each([
    { handoff: 'available', releaseFailure: undefined },
    { handoff: 'throws', releaseFailure: 'queue failure' },
    { handoff: 'unavailable', releaseFailure: 'Completion handoff is unavailable.' },
  ] as const)('resolves queued terminal ownership on a failing Turn release when handoff is $handoff', async ({
    handoff, releaseFailure,
  }) => {
    const pending = Array.from({ length: 3 }, () => {
      let resolve!: (value: ToolExecutionOutput) => void;
      const promise = new Promise<ToolExecutionOutput>(done => { resolve = done; });
      return { promise, resolve };
    });
    let rejectFirst!: (reason: Error) => void;
    const firstPersistence = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    let persistenceCalls = 0;
    vi.spyOn(sessionManager, 'appendHostTaskCompletion').mockImplementation(async () => {
      persistenceCalls++;
      if (persistenceCalls === 1) await firstPersistence;
      throw new Error('drain persistence failed');
    });
    const registry = new SessionExecutions();
    const delivered = vi.fn((_sessionId: string, _completion: HostTaskCompletion) => {
      expect(registry.isBusy(MAIN_SESSION_ID)).toBe(true);
      if (handoff === 'throws') throw new Error('queue failure');
    });
    if (handoff !== 'unavailable') registry.setCompletionHandoff(delivered);
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults,
      execute: input => pending[Number(input.count) - 1]!.promise,
    });
    const run = new AgentRunner({ sessionManager, sessionExecutions: registry }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel({
        async *chatStream() {
          yield { type: 'message_start' };
          for (let count = 1; count <= 3; count++) {
            yield {
              type: 'tool_call',
              call: {
                callId: `call-${count}`, name: 'demo',
                input: { state: 'ready', value: { input: { count } } },
              },
            };
          }
          yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        },
        async chat() { throw new Error('not used'); },
      }),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });
    const settled = run.then(() => undefined, error => error);
    try {
      await vi.waitFor(() => expect(registry.entries()).toHaveLength(3));
      pending[0]!.resolve({ outcome: 'success', content: 'first' });
      await vi.waitFor(() => expect(persistenceCalls).toBe(1));
      pending[1]!.resolve({ outcome: 'success', content: 'second' });
      await vi.waitFor(() => expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
        record => record.type === 'tool_execution_terminal',
      )).toHaveLength(2));
      pending[2]!.resolve({ outcome: 'success', content: 'third' });
      await vi.waitFor(() => expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
        record => record.type === 'tool_execution_terminal',
      )).toHaveLength(3));
      rejectFirst(new Error('original persistence failed'));
      const failure = await settled;
      const turnFailure = {
        errors: [
          expect.objectContaining({ message: 'original persistence failed' }),
          expect.objectContaining({ message: 'drain persistence failed' }),
        ],
      };
      expect(failure).toMatchObject(releaseFailure ? {
        errors: [
          expect.objectContaining(turnFailure),
          expect.objectContaining({ message: expect.stringContaining(releaseFailure) }),
        ],
      } : turnFailure);
      if (handoff === 'unavailable') {
        expect(delivered).not.toHaveBeenCalled();
      } else {
        expect(delivered).toHaveBeenCalledExactlyOnceWith(MAIN_SESSION_ID, expect.objectContaining({
          toolName: 'demo', status: 'success', content: 'third',
        }));
      }
      expect(registry.entries()).toHaveLength(handoff === 'available' ? 1 : 0);
      expect(registry.isBusy(MAIN_SESSION_ID)).toBe(false);
      expect(afterResults.map(result => result.content)).toEqual(['first', 'second']);
    } finally {
      rejectFirst(new Error('cleanup'));
      for (const work of pending) work.resolve({ outcome: 'success', content: 'cleanup' });
      await settled;
      for (const entry of registry.entries()) registry.retire(entry.executionId);
    }
  });

  it('keeps the Session busy until the observed completion is persisted', async () => {
    const sessionExecutions = new SessionExecutions();
    let release!: () => void;
    const persistenceGate = new Promise<void>(resolve => { release = resolve; });
    const append = sessionManager.appendHostTaskCompletion.bind(sessionManager);
    const persistence = vi.spyOn(sessionManager, 'appendHostTaskCompletion')
      .mockImplementation(async (...args) => {
        await persistenceGate;
        return append(...args);
      });
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults: [],
      execute: async () => ({ outcome: 'success', content: 'done' }),
    });
    const run = new AgentRunner({ sessionManager, sessionExecutions }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'handoff', name: 'demo', input: { state: 'ready', value: { count: 1 } },
      }, [])),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
    });

    await vi.waitFor(() => expect(persistence).toHaveBeenCalledOnce());
    expect(sessionExecutions.isBusy(MAIN_SESSION_ID)).toBe(true);
    release();
    await run;
    expect(sessionExecutions.isBusy(MAIN_SESSION_ID)).toBe(false);
  });

  it('does not lose an observed completion when steering wakes during terminal persistence', async () => {
    let settleTool!: (value: ToolExecutionOutput) => void;
    const pendingTool = new Promise<ToolExecutionOutput>(resolve => { settleTool = resolve; });
    let wakeSteering!: () => void;
    const appendTerminal = sessionManager.appendToolExecutionTerminal.bind(sessionManager);
    vi.spyOn(sessionManager, 'appendToolExecutionTerminal').mockImplementation(async (...args) => {
      const result = await appendTerminal(...args);
      wakeSteering();
      return result;
    });
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults, execute: () => pendingTool,
    });
    let claimed = false;
    const requests: ModelInvocationRequest[] = [];
    const run = new AgentRunner({ sessionManager }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(invocationPort({
        callId: 'race', name: 'demo', input: { state: 'ready', value: { count: 1 } },
      }, requests)),
      toolProjection: snapshot.tools, hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
      steeringSource: {
        claimReady: () => {
          if (claimed) return [];
          claimed = true;
          return [{ role: 'user', content: 'new instruction' }];
        },
        waitUntilPotentiallyReady: signal => new Promise<void>((resolve, reject) => {
          wakeSteering = resolve;
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }),
      },
    });
    await vi.waitFor(() => expect(wakeSteering).toBeTypeOf('function'));
    settleTool({ outcome: 'success', content: 'finished' });
    await run;
    expect(afterResults).toEqual([expect.objectContaining({ outcome: 'success' })]);
    expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
      record => record.type === 'host_task_completion',
    )).toHaveLength(1);
    expect(requests.some(request => request.messages.some(
      message => message.role === 'user' && message.content === 'new instruction',
    ))).toBe(true);
  });

  it('does not make another Model call when Yield follows a steering response', async () => {
    let settleTool!: (value: ToolExecutionOutput) => void;
    const pendingTool = new Promise<ToolExecutionOutput>(resolve => { settleTool = resolve; });
    let resumeModel!: () => void;
    const modelGate = new Promise<void>(resolve => { resumeModel = resolve; });
    const delivered: string[] = [];
    const registry = new SessionExecutions();
    registry.setCompletionHandoff((_sessionId, completion) => delivered.push(completion.executionId));
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults, execute: () => pendingTool,
      capabilities: { yield: true },
    });
    const requests: ModelInvocationRequest[] = [];
    const port: ModelInvocationPort = {
      async *chatStream(request) {
        requests.push(request);
        yield { type: 'message_start' };
        if (requests.length === 1) {
          yield {
            type: 'tool_call',
            call: {
              callId: 'running', name: 'demo',
              input: { state: 'ready', value: { input: { count: 1 }, control: { yieldAfterMs: 0 } } },
            },
          };
          yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        await modelGate;
        yield { type: 'text_delta', text: 'still working' };
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
      async chat() { throw new Error('not used'); },
    };
    let claimed = false;
    const run = new AgentRunner({ sessionManager, sessionExecutions: registry }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
      steeringSource: {
        claimReady: () => {
          if (claimed) return [];
          claimed = true;
          return [{ role: 'user', content: 'status?' }];
        },
        waitUntilPotentiallyReady: async () => {},
      },
    });
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      await vi.waitFor(() => expect(registry.entries()[0]?.yielded).toBe(true));
      resumeModel();
      await run;
      expect(requests).toHaveLength(2);
      expect(afterResults).toEqual([]);
      settleTool({ outcome: 'success', content: 'finished' });
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      registry.retire(delivered[0]!);
    } finally {
      settleTool({ outcome: 'success', content: 'cleanup' });
      resumeModel();
    }
  });

  it.each([
    { scenario: 'delivers', failure: undefined, yielded: false },
    { scenario: 'reports handoff failure for', failure: 'handoff', yielded: false },
    { scenario: 'reports handoff failure for yielded', failure: 'handoff', yielded: true },
    { scenario: 'reports terminal persistence failure for yielded', failure: 'persistence', yielded: true },
  ] as const)('$scenario a completion during a steering Model call', async ({ failure, yielded }) => {
    let settleTool!: (value: ToolExecutionOutput) => void;
    const pendingTool = new Promise<ToolExecutionOutput>(resolve => { settleTool = resolve; });
    let resumeModel!: () => void;
    const modelGate = new Promise<void>(resolve => { resumeModel = resolve; });
    const queued: SessionInput[] = [];
    let wake: (() => void) | undefined;
    const enqueue = (item: SessionInput) => {
      queued.push(item);
      wake?.();
    };
    const registry = new SessionExecutions();
    registry.setCompletionHandoff((_sessionId, completion) => {
      if (failure === 'handoff') throw new Error('queue failure');
      enqueue({ kind: 'hostCompletion', completion });
    });
    if (failure === 'persistence') {
      vi.spyOn(sessionManager, 'appendToolExecutionTerminal')
        .mockRejectedValueOnce(new Error('terminal persistence failure'));
    }
    const afterResults: CanonicalToolResult[] = [];
    const snapshot = snapshotWithTool({
      before: () => ({ action: 'allow' }), afterResults, execute: () => pendingTool,
      ...(yielded ? { capabilities: { yield: true } } : {}),
    });
    const requests: ModelInvocationRequest[] = [];
    const port: ModelInvocationPort = {
      async *chatStream(request) {
        requests.push(request);
        yield { type: 'message_start' };
        if (requests.length === 1) {
          yield {
            type: 'tool_call',
            call: {
              callId: 'running', name: 'demo',
              input: {
                state: 'ready',
                value: { input: { count: 1 }, ...(yielded ? { control: { yieldAfterMs: 0 } } : {}) },
              },
            },
          };
          yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        if (requests.length === 2) await modelGate;
        yield { type: 'text_delta', text: 'done' };
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
      async chat() { throw new Error('not used'); },
    };
    const run = new AgentRunner({ sessionManager, sessionExecutions: registry }).run({
      sessionId: MAIN_SESSION_ID, message: 'go', systemPrompt: '', turnId: 'turn',
      resolvedModel: resolvedModel(port), toolProjection: snapshot.tools,
      hookProjection: snapshot.hooks, toolPolicy: allowPolicy,
      steeringSource: {
        includesHostCompletions: true,
        claimReady: () => queued.splice(0),
        waitUntilPotentiallyReady: signal => {
          if (queued.length) return Promise.resolve();
          return new Promise<void>((resolve, reject) => {
            const abort = () => reject(new DOMException('Aborted', 'AbortError'));
            wake = () => {
              wake = undefined;
              signal.removeEventListener('abort', abort);
              resolve();
            };
            signal.addEventListener('abort', abort, { once: true });
          });
        },
      },
    });
    try {
      await vi.waitFor(() => expect(wake).toBeTypeOf('function'));
      enqueue({ role: 'user', content: 'status?' });
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      if (yielded) await vi.waitFor(() => expect(registry.entries()[0]?.yielded).toBe(true));
      settleTool({ outcome: 'success', content: 'finished while model ran' });
      if (!failure) {
        await vi.waitFor(() => expect(queued).toHaveLength(1));
      } else if (failure === 'handoff') {
        await vi.waitFor(() => expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toContainEqual(
          expect.objectContaining({ type: 'tool_execution_terminal', content: 'finished while model ran' }),
        ));
      } else {
        await vi.waitFor(() => expect(registry.entries()).toHaveLength(0));
      }
      resumeModel();
      if (!failure) {
        await run;
        expect(requests).toHaveLength(3);
        expect(requests[2]?.messages).toContainEqual(expect.objectContaining({
          origin: 'host', content: expect.stringContaining('finished while model ran'),
        }));
      } else {
        await expect(run).rejects.toThrow(
          failure === 'handoff' ? 'queue failure' : 'terminal persistence failure',
        );
        expect(requests).toHaveLength(2);
      }
      expect(afterResults).toEqual([]);
    } finally {
      settleTool({ outcome: 'success', content: 'cleanup' });
      resumeModel();
    }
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
            input: { state: 'ready' as const, value: { input: { count: 1 } } },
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
  afterInput?: (input: Record<string, unknown>) => void;
  inputSchema?: Readonly<Record<string, unknown>>;
  capabilities?: ToolCapabilities;
}) {
  const unit: RuntimeContributionUnit = {
    id: 'builtin-test-tool',
    source: 'builtin',
    register(api) {
      api.registerTool({
        name: 'demo',
        description: 'Demo tool',
        inputSchema: options.inputSchema ?? {
          type: 'object',
          properties: { count: { type: 'integer' } },
          required: ['count'],
          additionalProperties: false,
        },
        ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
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
        handler: async ({ input, result }) => {
          options.afterInput?.(input);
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
