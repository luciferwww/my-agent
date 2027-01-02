import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import sharp from 'sharp';
import { AgentRunner as ProductionAgentRunner } from './AgentRunner.js';
import { AgentExecutionFailure, ContextOverflowError } from './errors.js';
import { ModelInvocationError } from '../model-invocation/index.js';
import { SessionManager } from '../session/SessionManager.js';
import type { ImageFileReference } from '../session/types.js';
import type { SessionMessageInput } from '../session/SessionManager.js';
import { loadTranscript } from '../session/transcript.js';
import type {
  ChatContentBlock,
  ChatMessage,
  ModelInvocationPort,
  ModelInvocationRequest,
  ModelInvocationResponse,
  ModelStreamEvent as ModelStreamEvent,
} from '../model-invocation/index.js';
import { compilePortableToolSchema } from '../tools/portable-schema.js';
import type {
  ApplicationToolPolicy,
  ToolExecutionContext,
  ToolDefinition,
} from '../tools/types.js';
import type { HookName, HookHandlerMap, HookRegistration } from './hooks/index.js';
import type { HookProjection, ToolProjection } from '../registry/index.js';
import type { AgentEvent, AgentRunnerConfig, RunParams, RunResult, SteeringMessage } from './types.js';

type LegacyTestRunParams = Omit<
  Extract<RunParams, { message: unknown }>,
  'resolvedModel' | 'toolProjection' | 'hookProjection' | 'toolPolicy'
> & {
  model: string;
  contextWindowTokens?: number;
  mediaKinds?: readonly string[];
  tools?: ToolDefinition[];
};

type LegacyTestRunnerConfig = AgentRunnerConfig & {
  llmClient: ModelInvocationPort;
  toolExecutor?: ToolExecutor;
};

interface LegacyToolResult {
  content: string;
  isError?: boolean;
}

type ToolExecutor = (
  toolName: string,
  input: Record<string, unknown>,
  context: ToolExecutionContext,
) => Promise<LegacyToolResult>;

const MAIN_SESSION_ID = '00000000-0000-4000-8000-000000000101';
const CHILD_SESSION_ID = '00000000-0000-4000-8000-000000000102';
const OTHER_SESSION_ID = '00000000-0000-4000-8000-000000000103';
const CONCURRENT_SESSION_ID = '00000000-0000-4000-8000-000000000104';
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ1kAAAAASUVORK5CYII=';

async function createEmptyTestSession(
  sessionManager: SessionManager,
  sessionId: string,
): Promise<void> {
  await sessionManager.materializeSession({
    sessionId,
    createdAt: Date.now(),
  });
}

function appendPersistedMessage(
  sessionManager: SessionManager,
  message: Omit<SessionMessageInput, 'turnId'>,
  turnId = 'fixture-turn',
) {
  return sessionManager.appendMessage(MAIN_SESSION_ID, { turnId, ...message });
}

const allowAllTools: ApplicationToolPolicy = Object.freeze({
  isDenied: () => false,
  decide: () => 'allow' as const,
});

const permissiveValidator = compilePortableToolSchema({
  type: 'object',
  additionalProperties: true,
});

function testSteeringSource(claimReady: () => SteeringMessage[]) {
  let notified = false;
  return {
    claimReady,
    waitUntilPotentiallyReady: (signal: AbortSignal) => {
      if (!notified) {
        notified = true;
        return Promise.resolve();
      }
      return new Promise<void>((_resolve, reject) => {
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

/** Test-only fixture adapter; production Runner has no legacy input path. */
class AgentRunner extends ProductionAgentRunner {
  private readonly testInvocationPort: ModelInvocationPort;
  private readonly testToolExecutor?: ToolExecutor;
  private readonly testHooks: HookRegistration[] = [];

  constructor(config: LegacyTestRunnerConfig) {
    const { llmClient, toolExecutor, ...runnerConfig } = config;
    super(runnerConfig);
    this.testInvocationPort = llmClient;
    this.testToolExecutor = toolExecutor;
  }

  on<K extends HookName>(
    hookName: K,
    handler: HookHandlerMap[K],
    options?: { priority?: number; name?: string },
  ): this {
    this.testHooks.push({
      hookName,
      handler,
      priority: options?.priority ?? 0,
      name: options?.name,
    } as HookRegistration);
    return this;
  }

  override run(params: RunParams | LegacyTestRunParams): Promise<RunResult> {
    if ('resolvedModel' in params) {
      return super.run(params);
    }
    const { model, contextWindowTokens, mediaKinds, tools = [], ...rest } = params;
    const toolProjection = this.makeToolProjection(tools);
    return super.run({
      ...rest,
      toolProjection,
      hookProjection: this.makeHookProjection(),
      toolPolicy: allowAllTools,
      resolvedModel: {
        identity: { providerId: 'test', modelId: model },
        referenceSource: 'native',
        protocol: 'test',
        endpointId: 'test',
        invocationPort: this.testInvocationPort,
        invocationDefaults: {},
        facts: {
          effectiveContextLimit: contextWindowTokens ?? 200_000,
          maximumOutputTokens: 1_000_000,
          toolUse: true,
          ...(mediaKinds === undefined ? {} : { mediaKinds }),
        },
      },
    });
  }

  private makeToolProjection(definitions: readonly ToolDefinition[]): ToolProjection {
    const executor = this.testToolExecutor;
    return Object.freeze({
      definitions,
      resolve(name: string) {
        if (!executor) return undefined;
        const definition = definitions.find((candidate) => candidate.name === name) ?? {
          name,
          description: '',
          inputSchema: permissiveValidator.schema,
        };
        return Object.freeze({
          unitId: 'test-tools',
          definition,
          validator: permissiveValidator,
          execute: async (input: Record<string, unknown>, context: ToolExecutionContext) => {
            const result = await executor(name, input, context);
            return {
              outcome: result.isError ? 'failed' as const : 'success' as const,
              content: result.content,
            };
          },
        });
      },
      visibleDefinitions() {
        return definitions;
      },
    });
  }

  private makeHookProjection(): HookProjection {
    const bindings = <K extends HookName>(hookName: K) => this.testHooks
      .filter((registration) => registration.hookName === hookName)
      .sort((left, right) => right.priority - left.priority)
      .map((registration, index) => ({
        unitId: 'test-hooks',
        contributionId: registration.name ?? `${hookName}-${index}`,
        hookName,
        priority: registration.priority,
        handler: registration.handler as HookHandlerMap[K],
      }));
    return Object.freeze({
      beforeToolCall: Object.freeze(bindings('before_tool_call')),
      afterToolCall: Object.freeze(bindings('after_tool_call')),
      beforeCompaction: Object.freeze(bindings('before_compaction')),
      afterCompaction: Object.freeze(bindings('after_compaction')),
    });
  }
}

// ── Mock ModelInvocationPort ────────────────────────────

type LegacyTestStreamEvent = ModelStreamEvent | {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
};

function createMockLLMClient(responses: LegacyTestStreamEvent[][]): ModelInvocationPort {
  let callIndex = 0;
  return {
    async *chatStream(): AsyncIterable<ModelStreamEvent> {
      const events = responses[callIndex++] ?? [];
      for (const event of events) {
        yield event.type === 'tool_use'
          ? {
              type: 'tool_call',
              call: {
                callId: event.id,
                name: event.name,
                input: { state: 'ready', value: { input: event.input } },
              },
            }
          : event;
      }
    },
    async chat(): Promise<ModelInvocationResponse> {
      throw new Error('Not used in tests');
    },
  };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

describe('newly materialized Session', () => {
  it('persists the Runner message exactly once in the Transcript and Provider input', async () => {
    const agentHome = await mkdtemp(join(tmpdir(), 'runner-materialized-test-'));
    try {
      const sessionManager = new SessionManager(agentHome);
      const sessionId = '00000000-0000-4000-8000-000000000001';
      await sessionManager.materializeSession({
        sessionId,
        createdAt: Date.now(),
      });
      let providerMessages: ModelInvocationRequest['messages'] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request: ModelInvocationRequest) {
          expect(request.sessionId).toBe(sessionId);
          providerMessages = request.messages.map((message) => ({ ...message }));
          yield { type: 'message_start' } as ModelStreamEvent;
          yield { type: 'text_delta', text: 'done' } as ModelStreamEvent;
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          } as ModelStreamEvent;
        },
        async chat() {
          throw new Error('Not used');
        },
      };

      await new AgentRunner({ llmClient, sessionManager }).run({
        sessionId: sessionId,
        message: 'materialized once',
        model: 'test',
        systemPrompt: '',
        turnId: 'materialized-turn',
      });

      const persistedUsers = sessionManager.getMessages(sessionId)
        .filter(({ message }) => message.role === 'user');
      const providerUsers = providerMessages.filter((message) => message.role === 'user');
      expect(persistedUsers).toHaveLength(1);
      expect(providerUsers).toEqual([{ role: 'user', content: 'materialized once' }]);
    } finally {
      await rm(agentHome, { recursive: true, force: true });
    }
  });
});

// ── Tests ───────────────────────────────────────────────

describe('AgentRunner', () => {
  let agentHome: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'runner-test-'));
    sessionManager = new SessionManager(agentHome);
    await createEmptyTestSession(sessionManager, MAIN_SESSION_ID);
  });

  afterEach(async () => {
    await rm(agentHome, { recursive: true, force: true });
  });

  // ── Basic conversation ──────────────────────────────

  describe('basic conversation', () => {
    it('projects Session image files from current input using actual bytes and includes their reusable path', async () => {
      const originalBytes = Buffer.from(TINY_PNG, 'base64');
      const currentBytes = await sharp({
        create: { width: 2, height: 1, channels: 3, background: 'blue' },
      }).png().toBuffer();
      const messageId = randomUUID();
      const [reference] = await sessionManager.storeSessionImages(MAIN_SESSION_ID, messageId, [{
        bytes: originalBytes,
        mediaType: 'image/png',
        dimensions: { width: 99, height: 88 },
      }]);
      if (!reference) throw new Error('Session image write returned no reference.');
      await writeFile(join(agentHome, reference.path), currentBytes);
      const llmClient = createMockLLMClient([[{ type: 'message_start' },
        { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }]]);
      const call = vi.spyOn(llmClient, 'chatStream');
      const runner = new AgentRunner({ sessionManager, llmClient });

      await runner.run({
        sessionId: MAIN_SESSION_ID, model: 'test', systemPrompt: '', turnId: 'session-image',
        message: [reference],
      });

      expect(call.mock.calls[0]?.[0].messages.filter(message => message.role === 'user')).toEqual([{
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: currentBytes.toString('base64') },
            dimensions: { width: 2, height: 1 },
          },
          { type: 'text', text: `Image file: ${reference.path}` },
        ],
      }]);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)[0]?.message.content).toEqual([reference]);
      const transcript = await readFile(join(agentHome, 'sessions', `${MAIN_SESSION_ID}.jsonl`), 'utf8');
      expect(transcript).toContain(JSON.stringify(reference));
      expect(transcript).not.toContain(originalBytes.toString('base64'));
      expect(transcript).not.toContain(currentBytes.toString('base64'));
    });

    it('fails a required Session image read before persisting the current message', async () => {
      const messageId = randomUUID();
      const [reference] = await sessionManager.storeSessionImages(MAIN_SESSION_ID, messageId, [{
        bytes: Buffer.from(TINY_PNG, 'base64'),
        mediaType: 'image/png',
        dimensions: { width: 1, height: 1 },
      }]);
      if (!reference) throw new Error('Session image write returned no reference.');
      await unlink(join(agentHome, reference.path));
      const llmClient = createMockLLMClient([[{ type: 'message_start' },
        { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }]]);
      const call = vi.spyOn(llmClient, 'chatStream');

      await expect(new AgentRunner({ sessionManager, llmClient }).run({
        sessionId: MAIN_SESSION_ID, model: 'test', systemPrompt: '', turnId: 'missing-session-image',
        message: [reference],
      })).rejects.toThrow();
      expect(call).not.toHaveBeenCalled();
      expect(sessionManager.getMessages(MAIN_SESSION_ID)).toHaveLength(0);
    });

    it('replays only the two most recent user Turns containing Session image files', async () => {
      const colors = ['red', 'green', 'blue'] as const;
      const references: Array<{ reference: ImageFileReference; bytes: Buffer }> = [];
      for (const [index, color] of colors.entries()) {
        const bytes = await sharp({
          create: { width: 2, height: 1, channels: 3, background: color },
        }).png().toBuffer();
        const [reference] = await sessionManager.storeSessionImages(MAIN_SESSION_ID, randomUUID(), [{
          bytes,
          mediaType: 'image/png',
          dimensions: { width: 2, height: 1 },
        }]);
        if (!reference) throw new Error('Session image write returned no reference.');
        references.push({ reference, bytes });
        const turnId = `image-turn-${index}`;
        await appendPersistedMessage(sessionManager, { role: 'user', content: [reference] }, turnId);
        await appendPersistedMessage(sessionManager, { role: 'assistant', content: [
          { type: 'text', text: 'Noted.' },
        ] }, turnId);
      }

      const requests: ModelInvocationRequest[] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push(structuredClone(request));
          yield { type: 'message_start' };
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
        async chat() { throw new Error('Not used'); },
      };
      await new AgentRunner({ sessionManager, llmClient }).run({
        sessionId: MAIN_SESSION_ID, model: 'test', systemPrompt: '', turnId: 'current-image-turn',
        message: 'Continue from those images.',
      });

      const projectedImages = requests[0]!.messages.flatMap(message => typeof message.content === 'string'
        ? []
        : message.content.filter(block => block.type === 'image'));
      expect(projectedImages.map(image => image.type === 'image' ? image.source.data : '')).toEqual([
        references[1]!.bytes.toString('base64'),
        references[2]!.bytes.toString('base64'),
      ]);
      const replayedText = requests[0]!.messages.flatMap(message => typeof message.content === 'string'
        ? []
        : message.content.filter(block => block.type === 'text').map(block => block.text));
      expect(replayedText).toContain(`Image file: ${references[1]!.reference.path}`);
      expect(replayedText).toContain(`Image file: ${references[2]!.reference.path}`);
      expect(JSON.stringify(requests[0])).not.toContain(references[0]!.bytes.toString('base64'));
    });

    it('leaves an unavailable optional Session image placeholder and emits an omission notice', async () => {
      const [reference] = await sessionManager.storeSessionImages(MAIN_SESSION_ID, randomUUID(), [{
        bytes: Buffer.from(TINY_PNG, 'base64'),
        mediaType: 'image/png',
        dimensions: { width: 1, height: 1 },
      }]);
      if (!reference) throw new Error('Session image write returned no reference.');
      await appendPersistedMessage(sessionManager, { role: 'user', content: [reference] }, 'unavailable-image-turn');
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: [
        { type: 'text', text: 'I will use this image later.' },
      ] }, 'unavailable-image-turn');
      await unlink(join(agentHome, reference.path));
      const requests: ModelInvocationRequest[] = [];
      const events: AgentEvent[] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push(structuredClone(request));
          yield { type: 'message_start' };
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
        async chat() { throw new Error('Not used'); },
      };

      await new AgentRunner({
        sessionManager,
        llmClient,
        onEvent: event => events.push(event),
      }).run({
        sessionId: MAIN_SESSION_ID, model: 'test', systemPrompt: '', turnId: 'after-unavailable-image',
        message: 'Continue.',
      });

      const texts = requests[0]!.messages.flatMap(message => typeof message.content === 'string'
        ? [message.content]
        : message.content.filter(block => block.type === 'text').map(block => block.text));
      expect(texts).toContain('[Image omitted from model context.]');
      expect(requests[0]!.messages.some(message =>
        Array.isArray(message.content) && message.content.some(block => block.type === 'image'),
      )).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: 'history_images_omitted', count: 1 }));
    });

    it('keeps the initiating and steering images together in the continuation', async () => {
      const [image] = await sessionManager.storeSessionImages(MAIN_SESSION_ID, randomUUID(), [{
        bytes: Buffer.from(TINY_PNG, 'base64'),
        mediaType: 'image/png',
        dimensions: { width: 1, height: 1 },
      }]);
      if (!image) throw new Error('Session image write returned no reference.');
      const response = [
        { type: 'message_start' },
        { type: 'text_delta', text: 'answer' },
        { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
      ] satisfies ModelStreamEvent[];
      const llmClient = createMockLLMClient([response, response]);
      const call = vi.spyOn(llmClient, 'chatStream');
      const runner = new AgentRunner({ sessionManager, llmClient });
      const claimReady = vi.fn<() => SteeringMessage[]>().mockReturnValueOnce([
        { role: 'user', content: [image] },
      ]).mockReturnValue([]);

      await runner.run({
        sessionId: MAIN_SESSION_ID, model: 'test', systemPrompt: '', turnId: 'steered',
        message: [image], steeringSource: testSteeringSource(claimReady),
      });
      expect(call).toHaveBeenCalledTimes(2);
      const userMessages = call.mock.calls[1]?.[0].messages.filter(message => message.role === 'user');
      const sentImage = {
        type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG },
        dimensions: { width: 1, height: 1 },
      };
      const pathHint = { type: 'text', text: `Image file: ${image.path}` };
      expect(userMessages?.map(message => message.content)).toEqual([
        [sentImage, pathHint],
        [sentImage, pathHint],
      ]);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)
        .filter(record => record.message.role === 'user')
        .map(record => record.message.content)).toEqual([[image], [image]]);
    });

    it('does not replay persisted inline images or model-only prompt sections on the next turn', async () => {
      const requests: ModelInvocationRequest[] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push(structuredClone(request));
          yield { type: 'message_start' };
          yield { type: 'text_delta', text: 'answer' };
          yield {
            type: 'message_end', stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        async chat() { throw new Error('Not used'); },
      };
      const message: ChatContentBlock[] = [
        { type: 'text', text: '<turn_start>user literal</turn_start>\n\nlook' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aaaa' },
          dimensions: { width: 10, height: 10 } },
      ];
      const userPrompt: ChatContentBlock[] = [
        { type: 'text', text: 'time section\n\nfuture section\n\n<turn_start>user literal</turn_start>\n\nlook' },
        message[1]!,
      ];
      const runner = new AgentRunner({ sessionManager, llmClient });
      await runner.run({
        sessionId: MAIN_SESSION_ID, turnId: 'first', message, userPrompt,
        model: 'test', systemPrompt: '',
      });
      expect(requests[0]!.messages).toEqual([{ role: 'user', content: userPrompt }]);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)[0]!.message.content).toEqual(message);
      const replay = [message[0]];
      expect(sessionManager.getHistory({ sessionId: MAIN_SESSION_ID }).items[0]!.content)
        .toEqual(replay);
      await runner.run({
        sessionId: MAIN_SESSION_ID, turnId: 'second', message: 'next',
        model: 'test', systemPrompt: '',
      });
      expect(requests[1]!.messages[0]).toEqual({ role: 'user', content: replay });
      expect(requests[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'next' });
      expect(message[0]).toEqual({
        type: 'text', text: '<turn_start>user literal</turn_start>\n\nlook',
      });
    });

    it('assigns distinct initial input identities to separate runs without mutating caller params', async () => {
      const llmClient = createMockLLMClient([
        [{ type: 'message_start' }, { type: 'text_delta', text: 'first' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }],
        [{ type: 'message_start' }, { type: 'text_delta', text: 'second' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }],
      ]);
      const runner = new AgentRunner({ sessionManager, llmClient });
      for (const turnId of ['first', 'second']) {
        const params = {
          sessionId: MAIN_SESSION_ID, turnId, message: 'same text', model: 'test', systemPrompt: '',
        };
        await runner.run(params);
        expect(params).not.toHaveProperty('originMessageId');
      }
      const users = sessionManager.getMessages(MAIN_SESSION_ID)
        .filter(record => record.message.role === 'user');
      expect(users).toHaveLength(2);
      expect(users.every(record => typeof record.messageId === 'string' && record.messageId.length > 0))
        .toBe(true);
      expect(new Set(users.map(record => record.messageId)).size).toBe(2);
    });

    it.each(['root', 'child', 'direct'] as const)(
      'keeps one input identity across actual compaction and retry for %s execution',
      async kind => {
        const sessionId = kind === 'child' ? CHILD_SESSION_ID : MAIN_SESSION_ID;
        if (kind === 'child') {
          await appendPersistedMessage(sessionManager, {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'task', name: 'task', input: {} }],
          }, 'parent-turn');
          const identity = {
            sessionId, callerSessionId: MAIN_SESSION_ID, turnId: 'retry-turn',
            parentTurnId: 'parent-turn', parentToolUseId: 'task',
            runId: 'run', depth: 1, subagentType: 'test',
          };
          const registration = { sessionId, callerSessionId: MAIN_SESSION_ID, createdAt: 1 };
          sessionManager.registerPreparingSubagentSession(registration);
          await sessionManager.beginSubagentPresentation(identity);
          await sessionManager.createTransientSubagentTranscript(registration);
        }
        for (const [index, role] of (['user', 'assistant', 'user', 'assistant'] as const).entries()) {
          await sessionManager.appendMessage(sessionId, {
            turnId: `seed-${Math.floor(index / 2)}`, role,
            content: `seed-${index} ${'context '.repeat(80)}`,
          });
        }
        const events: AgentEvent[] = [];
        const requests: ModelInvocationRequest[] = [];
        const llmClient: ModelInvocationPort = {
          async *chatStream(request) {
            requests.push(structuredClone(request));
            if (requests.length === 1) throw new ContextOverflowError('controlled overflow', 'overflow');
            yield { type: 'message_start' };
            yield { type: 'text_delta', text: requests.length === 2 ? 'summary' : 'answer' };
            yield {
              type: 'message_end', stopReason: 'end_turn',
              usage: { inputTokens: 10, outputTokens: 2 },
            };
          },
          async chat() { throw new Error('Not used'); },
        };
        const params: LegacyTestRunParams = {
          sessionId, turnId: 'retry-turn', message: 'one submitted input', model: 'test',
          systemPrompt: '',
          userPrompt: 'model-only context\n\none submitted input',
          ...(kind === 'root' ? { originMessageId: 'root-input-id' } : {}),
          compaction: {
            enabled: true, reserveTokens: 0, keepRecentTurns: 1,
            toolResultContextShare: 0.5, toolResultHeadChars: 100,
            toolResultTailChars: 100, timeoutSeconds: 30,
          },
        };
        const result = await new AgentRunner({
          sessionManager, llmClient, onEvent: event => events.push(event),
        }).run(params);
        expect(result.compacted).toBe(true);
        expect(requests).toHaveLength(3);
        for (const request of [requests[0]!, requests[2]!]) {
          expect(request.messages).toContainEqual({
            role: 'user', content: 'model-only context\n\none submitted input',
          });
        }
        const starts = events.filter(event => event.type === 'run_start');
        expect(starts).toHaveLength(1);
        const messageId = starts[0]?.originMessageId;
        expect(messageId).toEqual(expect.any(String));
        if (kind === 'root') expect(messageId).toBe('root-input-id');
        else expect(params).not.toHaveProperty('originMessageId');
        const attempts = [...loadTranscript(join(agentHome, 'sessions', `${sessionId}.jsonl`))
          .byId.values()].filter(record => record.type === 'message')
          .filter(record => record.message.content === 'one submitted input');
        expect(attempts).toHaveLength(2);
        expect(new Set(attempts.map(record => record.id)).size).toBe(2);
        expect(attempts.map(record => record.messageId)).toEqual([messageId, messageId]);
        expect(sessionManager.getHistory({ sessionId }).items
          .filter(item => item.content === 'one submitted input')).toHaveLength(1);
        expect(requests.flatMap(request => request.messages)
          .some(message => 'messageId' in message || 'originMessageId' in message)).toBe(false);
        if (kind === 'child') {
          const copies = sessionManager.getHistory({ sessionId: MAIN_SESSION_ID }).items
            .filter(item => item.sourceSessionId === sessionId && item.content === 'one submitted input');
          expect(copies).toEqual([expect.objectContaining({
            messageId, sourceEntryId: attempts[0]?.id,
          })]);
        }
      },
    );

    it('handles simple text response', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Hello!' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient, sessionManager, onEvent: event => events.push(event),
      });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: 'You are helpful.',
        turnId: 'test-turn',
        originMessageId: 'user-message',
      });

      expect(result.text).toBe('Hello!');
      expect(result.stopReason).toBe('end_turn');
      expect(result.usage.inputTokens).toBe(10);
      expect(result.toolRounds).toBe(0);
      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(records[0]?.messageId).toBe('user-message');
      const assistant = records.find(record => record.message.role === 'assistant');
      expect(assistant?.messageId).toEqual(expect.any(String));
      expect(assistant?.messageId).not.toBe(assistant?.id);
      expect(assistant?.llmRound).toBe(0);
      expect(assistant?.message).not.toHaveProperty('llmRound');
      expect(events.filter(event => event.type === 'text_delta' || event.type === 'llm_call'))
        .toEqual([
          expect.objectContaining({ type: 'llm_call', messageId: assistant?.messageId }),
          expect.objectContaining({ type: 'text_delta', messageId: assistant?.messageId }),
        ]);
    });

    it('passes one resolved reasoning policy to normal calls and persists the raw preference', async () => {
      const requests: ModelInvocationRequest[] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push({
            ...request,
            messages: structuredClone(request.messages),
          });
          yield { type: 'message_start' };
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        async chat() {
          throw new Error('Not used.');
        },
      };
      const runner = new AgentRunner({ llmClient, sessionManager });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'reason',
        model: 'test',
        systemPrompt: '',
        turnId: 'reasoning-turn',
        reasoningPreference: { effort: 'high' },
        reasoningPolicy: { effort: 'high' },
      });

      expect(requests).toHaveLength(1);
      expect(requests[0]?.reasoning).toEqual({ effort: 'high' });
      expect(requests[0]?.messages).toEqual([
        { role: 'user', content: 'reason' },
      ]);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)[0]?.message.reasoning)
        .toEqual({ effort: 'high' });
    });

    it('emits Thinking lifecycle events while removing replay state from RunResult', async () => {
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          const invocationId = request.invocationId!;
          yield {
            type: 'message_start',
            invocation: {
              id: invocationId,
              source: {
                providerId: 'test',
                connectionId: 'test',
                requestModelId: request.model,
                wireProtocol: 'openai-responses',
              },
            },
          };
          yield { type: 'thinking_start', blockId: 'thinking-0' };
          yield { type: 'thinking_delta', blockId: 'thinking-0', text: 'working' };
          yield {
            type: 'thinking_end',
            blockId: 'thinking-0',
            completion: {
              status: 'complete',
              text: 'working',
              replay: {
                format: 'provider.reasoning.v1',
                payload: { opaque: 'private state' },
              },
            },
          };
          yield { type: 'text_delta', text: 'done' };
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 2, outputTokens: 3 },
          };
        },
        async chat() {
          throw new Error('Not used');
        },
      };
      const events: AgentEvent[] = [];
      const result = await new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (event) => events.push(event),
      }).run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 'thinking-turn',
      });

      const thinkingEvents = events.filter((event) => event.type.startsWith('thinking_'));
      const persistedAssistant = sessionManager.getMessages(MAIN_SESSION_ID)
        .find(record => record.message.role === 'assistant');
      for (const event of thinkingEvents) {
        expect(event).toHaveProperty('messageId', persistedAssistant?.messageId);
      }
      expect(thinkingEvents).toEqual([
        expect.objectContaining({ type: 'thinking_start', thinkingId: expect.any(String) }),
        expect.objectContaining({ type: 'thinking_delta', text: 'working' }),
        expect.objectContaining({ type: 'thinking_end', text: 'working', status: 'complete' }),
      ]);
      expect(result.content).toEqual([
        expect.objectContaining({
          type: 'thinking',
          text: 'working',
          status: 'complete',
        }),
        { type: 'text', text: 'done' },
      ]);
      expect(JSON.stringify(result)).not.toContain('private state');
      expect(JSON.stringify(sessionManager.getMessages(MAIN_SESSION_ID))).toContain('private state');
    });

    it('persists opaque-only Thinking without emitting an empty presentation block', async () => {
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          const invocationId = request.invocationId!;
          yield {
            type: 'message_start',
            invocation: {
              id: invocationId,
              source: {
                providerId: 'test',
                connectionId: 'test',
                requestModelId: request.model,
                wireProtocol: 'openai-responses',
              },
            },
          };
          yield { type: 'thinking_start', blockId: 'thinking-0' };
          yield {
            type: 'thinking_end',
            blockId: 'thinking-0',
            completion: {
              status: 'complete',
              text: '',
              replay: {
                format: 'provider.reasoning.v1',
                payload: { opaque: 'private state' },
              },
            },
          };
          yield { type: 'text_delta', text: 'done' };
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 2, outputTokens: 3 },
          };
        },
        async chat() {
          throw new Error('Not used');
        },
      };
      const events: AgentEvent[] = [];
      const result = await new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (event) => events.push(event),
      }).run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 'opaque-thinking-turn',
      });

      expect(events.filter((event) => event.type.startsWith('thinking_'))).toEqual([]);
      expect(result.content).toEqual([{ type: 'text', text: 'done' }]);
      expect(JSON.stringify(sessionManager.getMessages(MAIN_SESSION_ID))).toContain('private state');
    });

    it('preserves multi-turn conversation history', async () => {
      let capturedMessages: ModelInvocationRequest['messages'] = [];

      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          capturedMessages = params.messages.map(m => ({ ...m }));
          yield { type: 'message_start' } as ModelStreamEvent;
          yield { type: 'text_delta', text: 'Response' } as ModelStreamEvent;
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } as ModelStreamEvent;
        },
        async chat() { throw new Error('Not used'); },
      };

      const runner = new AgentRunner({ llmClient, sessionManager });

      // First Turn.
      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'First', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      // The second Turn should see the first Turn's history.
      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Second', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      // Expected: user(First) + assistant(Response) + user(Second).
      expect(capturedMessages[0]!.content).toBe('First');
      expect(capturedMessages[capturedMessages.length - 1]!.content).toBe('Second');
      // The assistant response remains between the user messages.
      const assistantMsg = capturedMessages.find(m => m.role === 'assistant');
      expect(assistantMsg).toBeDefined();
    });

    it.each([
      ['another Provider', 'other', 'test', 'test'],
      ['another model', 'test', 'other', 'test'],
      ['another connection', 'test', 'test', 'other'],
      ['the same source', 'test', 'test', 'test'],
    ])('projects Thinking from %s without changing persisted history', async (
      _label, providerId, requestModelId, connectionId,
    ) => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'Previous question' });
      const previous = await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            id: 'previous:thinking-0',
            status: 'complete',
            text: '',
            replay: { format: 'provider.reasoning.v1', payload: { opaque: 'private history' } },
          },
          { type: 'text', text: 'Previous answer' },
        ],
        invocation: {
          id: 'previous',
          source: { providerId, requestModelId, connectionId, wireProtocol: 'openai-responses' },
          completion: {
            status: 'complete',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        },
      });
      let capturedMessages: ChatMessage[] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          capturedMessages = structuredClone(request.messages);
          yield { type: 'message_start' };
          yield { type: 'text_delta', text: 'Next answer' };
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        async chat() { throw new Error('Not used'); },
      };
      await new AgentRunner({ llmClient, sessionManager }).run({
        sessionId: MAIN_SESSION_ID,
        message: 'Next question',
        model: 'test',
        systemPrompt: '',
        turnId: 'next-turn',
      });
      const projected = capturedMessages.find((message) => message.role === 'assistant');
      const compatible = providerId === 'test' && requestModelId === 'test' && connectionId === 'test';
      expect(projected?.content).toEqual(
        compatible ? previous.message.content : [{ type: 'text', text: 'Previous answer' }],
      );
      const reloaded = new SessionManager(agentHome);
      expect(reloaded.getMessages(MAIN_SESSION_ID).find((record) => record.id === previous.id))
        .toEqual(previous);
    });

    it('keeps newly generated Thinking in the current Turn tool loop', async () => {
      const requests: ChatMessage[][] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push(structuredClone(request.messages));
          yield {
            type: 'message_start',
            invocation: {
              id: request.invocationId!,
              source: {
                providerId: 'test',
                requestModelId: request.model,
                connectionId: 'test',
                wireProtocol: 'openai-responses',
              },
            },
          };
          if (requests.length === 1) {
            yield { type: 'thinking_start', blockId: 'thinking-0' };
            yield {
              type: 'thinking_end',
              blockId: 'thinking-0',
              completion: {
                status: 'complete',
                text: 'thinking '.repeat(600),
                replay: { format: 'provider.reasoning.v1', payload: { opaque: 'current state' } },
              },
            };
            yield {
              type: 'tool_call',
              call: { callId: 'lookup-1', name: 'lookup', input: { state: 'ready', value: {} } },
            };
          } else {
            yield { type: 'text_delta', text: 'Done' };
          }
          yield {
            type: 'message_end',
            stopReason: requests.length === 1 ? 'tool_use' : 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        async chat() { throw new Error('Not used'); },
      };
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'Found' }),
      });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Look up a value',
        model: 'test',
        systemPrompt: '',
        turnId: 'tool-turn',
        contextWindowTokens: 10_000,
        tools: [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object' } }],
      });
      expect(result.text).toBe('Done');
      expect(requests).toHaveLength(2);
      expect(requests[1]?.find((message) => message.role === 'assistant')?.content)
        .toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: 'thinking',
            replay: { format: 'provider.reasoning.v1', payload: { opaque: 'current state' } },
          }),
          expect.objectContaining({ type: 'tool_use', id: 'lookup-1' }),
        ]));
    });

    it('uses measured input before a continuation when heuristic history would fit', async () => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'Older question '.repeat(5) }, 'old-turn');
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'Older answer '.repeat(5) }, 'old-turn');
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'lookup-1', name: 'lookup', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 950, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 3 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Finished.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 3 } },
        ],
      ]);
      const toolExecutor = vi.fn(async () => ({ content: 'Found' }));
      const runner = new AgentRunner({ llmClient, sessionManager, toolExecutor });
      const compact = vi.fn();
      runner.on('before_compaction', compact);
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Look up',
        model: 'test',
        systemPrompt: '',
        turnId: 'dense-input-turn',
        contextWindowTokens: 4096,
        inputTokenLimit: 1000,
        tools: [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object' } }],
        compaction: {
          enabled: true, reserveTokens: 0, keepRecentTurns: 1, toolResultContextShare: 0.5,
          toolResultHeadChars: 100, toolResultTailChars: 100, timeoutSeconds: 30,
        },
      });

      expect(result.text).toBe('Finished.');
      expect(result.compacted).toBe(true);
      expect(compact).toHaveBeenCalledTimes(1);
      expect(toolExecutor).toHaveBeenCalledTimes(1);
    });

    it('does not compact a completed answer merely because its output exceeds the next-call budget', async () => {
      const answer = 'a'.repeat(4000);
      const llmClient = createMockLLMClient([[
        { type: 'message_start' },
        { type: 'text_delta', text: answer },
        { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1000 } },
      ]]);
      const runner = new AgentRunner({ llmClient, sessionManager });
      const compact = vi.fn();
      runner.on('before_compaction', compact);

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Answer',
        model: 'test',
        systemPrompt: '',
        turnId: 'final-answer-turn',
        contextWindowTokens: 1000,
      });

      expect(result.text).toBe(answer);
      expect(result.compacted).toBe(false);
      expect(compact).not.toHaveBeenCalled();
    });

    it('handles empty response', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 0 } },
        ],
      ]);

      const runner = new AgentRunner({ llmClient, sessionManager });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      expect(result.text).toBe('');
      expect(result.content).toHaveLength(0);
    });
  });

  // ── Tool use loop ──────────────────────────────────

  describe('tool use loop', () => {
    it('executes single tool call and continues', async () => {
      const events: AgentEvent[] = [];
      const llmClient = createMockLLMClient([
        // First round: the LLM requests a tool.
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'get_weather', input: { city: 'Tokyo' } },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 20, outputTokens: 10 } },
        ],
        // Second round: the LLM responds after receiving the tool result.
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'The weather in Tokyo is sunny.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 15 } },
        ],
      ]);

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'Sunny, 25°C' }),
        onEvent: event => events.push(event),
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Weather?',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
        tools: [{ name: 'get_weather', description: 'Get weather', inputSchema: {} }],
      });

      expect(result.text).toBe('The weather in Tokyo is sunny.');
      expect(result.toolRounds).toBe(1);
      expect(result.usage.inputTokens).toBe(50);
      expect(result.usage.outputTokens).toBe(25);
      const assistants = sessionManager.getMessages(MAIN_SESSION_ID)
        .filter(record => record.message.role === 'assistant');
      expect(assistants).toHaveLength(2);
      expect(assistants.map(record => record.llmRound)).toEqual([0, 1]);
      expect(new Set(assistants.map(record => record.messageId)).size).toBe(2);
      const callIds = events.filter(event => event.type === 'llm_call')
        .map(event => event.messageId);
      expect(callIds).toEqual(assistants.map(record => record.messageId));
      expect(events.find(event => event.type === 'tool_call_requested'))
        .toHaveProperty('messageId', assistants[0]?.messageId);
    });

    it('handles multiple tool rounds', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'tool_a', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_02', name: 'tool_b', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
        ],
      ]);

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async (name) => ({ content: `Result of ${name}` }),
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Do tasks',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      expect(result.text).toBe('Done.');
      expect(result.toolRounds).toBe(2);
    });

    it('passes ToolExecutionContext (sessionId/turnId/callId) to the test executor', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_ctx_42', name: 'inspect', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'ok' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]);

      const seen: Array<{ name: string; ctx: unknown }> = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async (name, _input, ctx) => {
          seen.push({ name, ctx });
          return { content: 'noted' };
        },
      });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'inspect ctx',
        model: 'test',
        systemPrompt: '',
        turnId: 'turn-ctx-99',
      });

      expect(seen).toHaveLength(1);
      expect(seen[0]!.name).toBe('inspect');
      expect(seen[0]!.ctx).toEqual(expect.objectContaining({
        sessionId: MAIN_SESSION_ID,
        turnId: 'turn-ctx-99',
        callId: 'tool_ctx_42',
        subagentDepth: 0,
        signal: expect.any(AbortSignal),
        executionId: expect.any(String),
      }));
    });

    it('respects maxLlmCalls limit', async () => {
      // The LLM returns tool_use on every call.
      const infiniteToolResponses = Array.from({ length: 20 }, (_, index) => [
        { type: 'message_start' as const },
        { type: 'tool_use' as const, id: `tool_${index}`, name: 'loop_tool', input: {} },
        { type: 'message_end' as const, stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
      ]);

      const llmClient = createMockLLMClient(infiniteToolResponses);
      const toolExecutor = vi.fn(async () => ({ content: 'result' }));

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor,
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Loop',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
        maxLlmCalls: 3,
      });

      // maxLlmCalls=3 limits this run to three LLM calls.
      expect(result.toolRounds).toBe(3);
      expect(result.stopReason).toBe('max_llm_calls');
      expect(result.text).toBe('');
      expect(toolExecutor).toHaveBeenCalledTimes(2);
      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(records.at(-2)).toEqual(expect.objectContaining({
        turnStopReason: 'max_llm_calls',
        message: expect.objectContaining({ role: 'assistant' }),
      }));
      expect(records.at(-1)?.message).toEqual({
        role: 'toolResult',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool_2',
          content: 'Tool "loop_tool" was not executed because the Model-call limit left no completion call.',
          status: 'error',
        }],
      });
    });

    it('recovers persisted executions without replay or duplicate Host completion', async () => {
      await sessionManager.appendMessage(MAIN_SESSION_ID, {
        turnId: 'interrupted-turn',
        role: 'user',
        content: 'Run both',
      });
      await sessionManager.appendMessage(MAIN_SESSION_ID, {
        turnId: 'interrupted-turn',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'recovery-1', name: 'first_tool', input: {} },
          { type: 'tool_use', id: 'recovery-2', name: 'second_tool', input: {} },
        ],
      });
      await sessionManager.appendToolExecutionAccepted(MAIN_SESSION_ID, {
        turnId: 'interrupted-turn',
        callId: 'recovery-1',
        executionId: 'execution-recovery-1',
        toolName: 'first_tool',
      });
      await sessionManager.appendToolExecutionAccepted(MAIN_SESSION_ID, {
        turnId: 'interrupted-turn',
        callId: 'recovery-2',
        executionId: 'execution-recovery-2',
        toolName: 'second_tool',
      });
      const terminal = {
        executionId: 'execution-recovery-1',
        outcome: 'success' as const,
        content: 'persisted result',
      };
      await sessionManager.appendToolExecutionTerminal(MAIN_SESSION_ID, terminal);
      expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).some(record => record.type === 'host_task_completion'))
        .toBe(false);
      await sessionManager.close();
      sessionManager = new SessionManager(agentHome);
      await sessionManager.initialize();

      const requests: ModelInvocationRequest['messages'][] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          requests.push(params.messages.map((message) => ({ ...message })));
          yield { type: 'message_start' } as ModelStreamEvent;
          yield { type: 'text_delta', text: 'Recovered' } as ModelStreamEvent;
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          } as ModelStreamEvent;
        },
        async chat() { throw new Error('Not used'); },
      };
      const toolExecutor = vi.fn(async () => ({ content: 'must not run' }));
      const runner = new AgentRunner({ llmClient, sessionManager, toolExecutor });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Continue',
        model: 'test',
        systemPrompt: '',
        turnId: 'recovery-turn-1',
      });
      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Continue again',
        model: 'test',
        systemPrompt: '',
        turnId: 'recovery-turn-2',
      });

      expect(toolExecutor).not.toHaveBeenCalled();
      const lifecycle = sessionManager.getAsyncToolRecords(MAIN_SESSION_ID);
      expect(lifecycle.filter((record) => record.type === 'tool_execution_terminal')).toHaveLength(2);
      expect(lifecycle.filter((record) => record.type === 'host_task_completion')).toHaveLength(2);
      expect(lifecycle).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'tool_execution_terminal',
          executionId: 'execution-recovery-2',
          outcome: 'outcome_unknown',
          reason: 'host_recovery',
        }),
        expect.objectContaining({
          type: 'host_task_completion',
          completion: expect.objectContaining({
            executionId: 'execution-recovery-1',
            status: 'success',
          }),
        }),
        expect.objectContaining({
          type: 'host_task_completion',
          completion: expect.objectContaining({
            executionId: 'execution-recovery-2',
            status: 'outcome_unknown',
            reason: 'host_recovery',
          }),
        }),
      ]));
      expect(requests[0]).toContainEqual({
        role: 'user',
        content: [
          {
            type: 'execution_accepted',
            tool_use_id: 'recovery-1',
            execution_id: 'execution-recovery-1',
          },
          {
            type: 'execution_accepted',
            tool_use_id: 'recovery-2',
            execution_id: 'execution-recovery-2',
          },
        ],
      });
      expect(requests[0]).toContainEqual(expect.objectContaining({
        role: 'user',
        origin: 'host',
        content: expect.stringContaining('persisted result'),
      }));
    });

    it('repairs a max-call Tool exchange with unavailable results and never executes it', async () => {
      await sessionManager.appendMessage(MAIN_SESSION_ID, {
        turnId: 'limited-turn',
        role: 'user',
        content: 'Run later',
      });
      await sessionManager.appendMessage(MAIN_SESSION_ID, {
        turnId: 'limited-turn',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'limited-1', name: 'limited_tool', input: {} },
          { type: 'tool_use', id: 'limited-2', name: 'limited_tool', input: {} },
        ],
        turnStopReason: 'max_llm_calls',
      });

      let captured: ModelInvocationRequest['messages'] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          captured = params.messages.map((message) => ({ ...message }));
          yield { type: 'message_start' } as ModelStreamEvent;
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          } as ModelStreamEvent;
        },
        async chat() { throw new Error('Not used'); },
      };
      const toolExecutor = vi.fn(async () => ({ content: 'must not run' }));
      const runner = new AgentRunner({ llmClient, sessionManager, toolExecutor });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Next turn',
        model: 'test',
        systemPrompt: '',
        turnId: 'after-limited-turn',
      });

      expect(toolExecutor).not.toHaveBeenCalled();
      const repaired = sessionManager.getMessages(MAIN_SESSION_ID).find(
        (record) => record.message.role === 'toolResult',
      );
      expect(repaired?.message.content).toEqual([
        {
          type: 'tool_result',
          tool_use_id: 'limited-1',
          content: 'Tool "limited_tool" was not executed because the Model-call limit left no completion call.',
          status: 'error',
        },
        {
          type: 'tool_result',
          tool_use_id: 'limited-2',
          content: 'Tool "limited_tool" was not executed because the Model-call limit left no completion call.',
          status: 'error',
        },
      ]);
      expect(captured).toContainEqual({
        role: 'user',
        content: repaired?.message.content,
      });
    });

    it('has no Model-call count limit when maxLlmCalls is omitted', async () => {
      const responses = [
        ...Array.from({ length: 13 }, (_, index) => [
          { type: 'message_start' as const },
          {
            type: 'tool_use' as const,
            id: `tool_${index}`,
            name: 'loop_tool',
            input: {},
          },
          {
            type: 'message_end' as const,
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 5 },
          },
        ]),
        [
          { type: 'message_start' as const },
          { type: 'text_delta' as const, text: 'done' },
          {
            type: 'message_end' as const,
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5 },
          },
        ],
      ];
      const runner = new AgentRunner({
        llmClient: createMockLLMClient(responses),
        sessionManager,
        toolExecutor: async () => ({ content: 'result' }),
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Loop past the retired default',
        model: 'test',
        systemPrompt: '',
        turnId: 'unlimited-turn',
      });

      expect(result.toolRounds).toBe(13);
      expect(result.stopReason).toBe('end_turn');
      expect(result.text).toBe('done');
    });

    it('returns error when no toolExecutor and LLM requests tool', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Sorry, I cannot search.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } },
        ],
      ]);

      const runner = new AgentRunner({ llmClient, sessionManager });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Search something',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      expect(result.text).toBe('Sorry, I cannot search.');
      expect(result.toolRounds).toBe(1);
    });

    it('handles tool execution error gracefully', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'failing_tool', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'The tool failed.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } },
        ],
      ]);

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => { throw new Error('Connection timeout'); },
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Try tool',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      expect(result.text).toBe('The tool failed.');
    });

    it('CH-13 returns Provider error stopReason with reported usage after one call', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Error occurred' },
          { type: 'message_end', stopReason: 'error', usage: { inputTokens: 5, outputTokens: 3 } },
        ],
      ]);
      const chatStream = vi.spyOn(llmClient, 'chatStream');

      const runner = new AgentRunner({ llmClient, sessionManager });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toBe('Error occurred');
      expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 3 });
      expect(chatStream).toHaveBeenCalledTimes(1);
    });

    it('injects steering messages between tool iterations', async () => {
      const capturedCalls: ModelInvocationRequest['messages'][] = [];
      let callIndex = 0;
      let injected = false;

      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          capturedCalls.push(params.messages.map((m) => ({ ...m })));

          if (callIndex === 0) {
            callIndex++;
            yield { type: 'message_start' } as ModelStreamEvent;
            yield {
              type: 'tool_call',
              call: {
                callId: 'tool_01',
                name: 'search',
                input: { state: 'ready', value: { input: {} } },
              },
            } as ModelStreamEvent;
            yield {
              type: 'message_end',
              stopReason: 'tool_use',
              usage: { inputTokens: 10, outputTokens: 5 },
            } as ModelStreamEvent;
            return;
          }

          yield { type: 'message_start' } as ModelStreamEvent;
          yield { type: 'text_delta', text: 'done' } as ModelStreamEvent;
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 12, outputTokens: 6 },
          } as ModelStreamEvent;
        },
        async chat() {
          throw new Error('Not used');
        },
      };

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'ok' }),
      });
      const claimSteeringMessages = vi.fn(() => {
        if (injected) return [];
        injected = true;
        return [{
          role: 'user' as const,
          content: 'interrupt now',
          messageId: 'steering-message',
          reasoning: { effort: 'high' as const },
        }];
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'start',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
        steeringSource: testSteeringSource(claimSteeringMessages),
        prepareSteeringMessages: async messages => messages.map(message => ({
          ...message, userPrompt: `model context\n\n${message.content}`,
        })),
      });

      expect(result.text).toBe('done');
      expect(capturedCalls).toHaveLength(3);
      expect(capturedCalls[1]!.some((m) =>
        m.role === 'user' && m.content === 'model context\n\ninterrupt now')).toBe(true);
      expect(capturedCalls[2]!).toContainEqual(expect.objectContaining({
        role: 'user',
        origin: 'host',
      }));
      expect(capturedCalls.flat().some((message) => 'reasoning' in message)).toBe(false);
      expect(capturedCalls.flat().some((message) => 'messageId' in message)).toBe(false);
      expect(capturedCalls.flat().some((message) => 'llmRound' in message)).toBe(false);
      expect(capturedCalls.flat().some((message) => 'userPrompt' in message)).toBe(false);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)
        .find(({ message }) => message.content === 'interrupt now')?.messageId)
        .toBe('steering-message');
      expect(sessionManager.getMessages(MAIN_SESSION_ID)
        .find(({ message }) => message.role === 'user' && message.content === 'interrupt now')
        ?.message.reasoning).toEqual({ effort: 'high' });
      expect(claimSteeringMessages).toHaveBeenCalled();
    });

    it.each(['preemptive', 'overflow'])('preserves claimed steering and its prepared prompt across %s compaction', async (trigger) => {
      for (const [index, role] of ['user', 'assistant', 'user', 'assistant'].entries()) {
        await appendPersistedMessage(sessionManager, {
          role: role === 'user' ? 'user' : 'assistant',
          content: String(index).repeat(500),
        }, `older-turn-${Math.floor(index / 2)}`);
      }
      const delegate = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Draft.' },
          {
            type: 'message_end', stopReason: 'end_turn',
            usage: { inputTokens: trigger === 'preemptive' ? 750 : 10, outputTokens: 2 },
          },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 3 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Final JSON.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 3 } },
        ],
      ]);
      const requests: ChatMessage[][] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push(structuredClone(request.messages));
          if (trigger === 'overflow' && requests.length === 2) {
            throw new ContextOverflowError('Provider rejected the steering request', 'overflow');
          }
          yield* delegate.chatStream(request);
        },
        chat: delegate.chat,
      };
      let claimed = false;
      const claimReady = vi.fn(() => {
        if (claimed) return [];
        claimed = true;
        return [{ role: 'user' as const, content: 'Use JSON only', messageId: 'steering-json' }];
      });
      const preparedPrompt = `${'model context '.repeat(50)}Use JSON only`;
      const prepareSteeringMessages = vi.fn(async (messages: SteeringMessage[]) =>
        messages.map(message => ({ ...message, userPrompt: preparedPrompt })));
      const runner = new AgentRunner({ llmClient, sessionManager });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Original request',
        originMessageId: 'original-request',
        model: 'test',
        systemPrompt: '',
        turnId: 'steering-compaction',
        contextWindowTokens: 4096,
        inputTokenLimit: 1000,
        steeringSource: testSteeringSource(claimReady),
        prepareSteeringMessages,
        compaction: {
          enabled: true, reserveTokens: 0, keepRecentTurns: 1, toolResultContextShare: 0.5,
          toolResultHeadChars: 100, toolResultTailChars: 100, timeoutSeconds: 30,
        },
      });

      expect(result.compacted).toBe(true);
      expect(result.text).toBe('Final JSON.');
      expect(requests).toHaveLength(trigger === 'preemptive' ? 3 : 4);
      expect(requests.at(-1)?.filter(message => message.content === preparedPrompt)).toHaveLength(1);
      expect(requests.at(-1)?.at(-1)?.content).toBe(preparedPrompt);
      expect(prepareSteeringMessages).toHaveBeenCalledTimes(1);
      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(records.filter(record => record.messageId === 'original-request')).toHaveLength(1);
      expect(records.find(record => record.messageId === 'steering-json')?.message.content).toBe('Use JSON only');
      expect(JSON.stringify(records)).not.toContain('model context');
    });

    it('spike: resumes the parent through an interruptible task and wait tool sequence', async () => {
      const deferred = <T = void>() => {
        let resolve!: (value: T | PromiseLike<T>) => void;
        const promise = new Promise<T>((settle) => {
          resolve = settle;
        });
        return { promise, resolve };
      };

      const capturedCalls: ModelInvocationRequest['messages'][] = [];
      const events: AgentEvent[] = [];
      const taskStarted = deferred();
      const steeringAvailable = deferred();
      const waitStarted = deferred();
      const childTerminal = deferred();
      const queuedMessages: ChatMessage[] = [];
      let callIndex = 0;

      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          capturedCalls.push(params.messages.map((message) => ({
            ...message,
            content: Array.isArray(message.content)
              ? message.content.map((block) => ({ ...block }))
              : message.content,
          })));

          yield { type: 'message_start' } as ModelStreamEvent;
          if (callIndex === 0) {
            callIndex++;
            yield {
              type: 'tool_call',
              call: {
                callId: 'task-call',
                name: 'task_spike',
                input: { state: 'ready', value: { input: {} } },
              },
            } as ModelStreamEvent;
            yield {
              type: 'message_end',
              stopReason: 'tool_use',
              usage: { inputTokens: 10, outputTokens: 5 },
            } as ModelStreamEvent;
            return;
          }

          if (callIndex === 1) {
            callIndex++;
            yield { type: 'text_delta', text: 'The child is still running.' } as ModelStreamEvent;
            yield {
              type: 'tool_call',
              call: {
                callId: 'wait-call',
                name: 'scope_control_spike',
                input: { state: 'ready', value: { input: { action: 'wait' } } },
              },
            } as ModelStreamEvent;
            yield {
              type: 'message_end',
              stopReason: 'tool_use',
              usage: { inputTokens: 12, outputTokens: 6 },
            } as ModelStreamEvent;
            return;
          }

          yield { type: 'text_delta', text: 'The child completed successfully.' } as ModelStreamEvent;
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 14, outputTokens: 7 },
          } as ModelStreamEvent;
        },
        async chat() {
          throw new Error('Not used');
        },
      };

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (event) => events.push(event),
        toolExecutor: async (toolName) => {
          if (toolName === 'task_spike') {
            taskStarted.resolve();
            await steeringAvailable.promise;
            return { content: 'scope_state=running; wake_reason=parent_steering' };
          }

          if (toolName === 'scope_control_spike') {
            waitStarted.resolve();
            await childTerminal.promise;
            return { content: 'scope_state=completed; aggregate=verified' };
          }

          return { content: `Unexpected tool: ${toolName}`, isError: true };
        },
      });

      const claimSteeringMessages = vi.fn(() => queuedMessages.splice(0));
      const runPromise = runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'start delegated work',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
        tools: [
          {
            name: 'task_spike',
            description: 'Start an interruptible child scope.',
            inputSchema: permissiveValidator.schema,
          },
          {
            name: 'scope_control_spike',
            description: 'Wait for the active child scope.',
            inputSchema: permissiveValidator.schema,
          },
        ],
        steeringSource: testSteeringSource(claimSteeringMessages),
        prepareSteeringMessages: async messages => messages.map(message => ({
          ...message, userPrompt: `model context\n\n${message.content}`,
        })),
      });

      await taskStarted.promise;
      queuedMessages.push({ role: 'user', content: 'What is the current progress?' });
      steeringAvailable.resolve();

      await waitStarted.promise;
      expect(events).toContainEqual(expect.objectContaining({
        type: 'text_delta',
        text: 'The child is still running.',
      }));

      let runSettled = false;
      void runPromise.finally(() => {
        runSettled = true;
      });
      await Promise.resolve();
      expect(runSettled).toBe(false);

      childTerminal.resolve();
      const result = await runPromise;

      expect(result.text).toBe('The child completed successfully.');
      expect(capturedCalls).toHaveLength(3);

      const secondCall = capturedCalls[1]!;
      const taskAcceptedIndex = secondCall.findIndex((message) =>
        Array.isArray(message.content)
        && message.content.some((block) =>
          block.type === 'execution_accepted'
          && block.tool_use_id === 'task-call'));
      const taskCompletionIndex = secondCall.findIndex((message) =>
        message.origin === 'host'
        && typeof message.content === 'string'
        && message.content.includes('scope_state=running'));
      const steeringIndex = secondCall.findIndex((message) =>
        message.role === 'user' && message.content === 'model context\n\nWhat is the current progress?');
      expect(taskAcceptedIndex).toBeGreaterThanOrEqual(0);
      expect(taskCompletionIndex).toBe(-1);
      expect(steeringIndex).toBeGreaterThan(taskAcceptedIndex);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)
        .some(record => record.message.content === 'What is the current progress?')).toBe(true);

      const thirdCall = capturedCalls[2]!;
      expect(thirdCall).toContainEqual(expect.objectContaining({
        role: 'assistant',
        content: expect.arrayContaining([
          { type: 'text', text: 'The child is still running.' },
          expect.objectContaining({
            type: 'tool_use',
            id: 'wait-call',
            name: 'scope_control_spike',
          }),
        ]),
      }));
      expect(thirdCall).toContainEqual(expect.objectContaining({
        role: 'user',
        content: expect.arrayContaining([
          expect.objectContaining({
            type: 'execution_accepted',
            tool_use_id: 'wait-call',
          }),
        ]),
      }));
      expect(thirdCall).toContainEqual(expect.objectContaining({
        role: 'user',
        origin: 'host',
        content: expect.stringContaining('scope_state=running; wake_reason=parent_steering'),
      }));
      expect(thirdCall).toContainEqual(expect.objectContaining({
        role: 'user',
        origin: 'host',
        content: expect.stringContaining('scope_state=completed; aggregate=verified'),
      }));
      expect(claimSteeringMessages).toHaveBeenCalledTimes(2);
    });
  });

  // ── Event callbacks ─────────────────────────────────

  describe('events', () => {
    it('CH-02 correlates run_start with the origin message and run_end', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Hi' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (e) => events.push(e),
      });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
        originMessageId: 'message-1',
      });

      expect(events[0]).toMatchObject({
        type: 'run_start',
        sessionId: MAIN_SESSION_ID,
        turnId: 'test-turn',
        originMessageId: 'message-1',
      });
      expect(events[events.length - 1]).toMatchObject({
        type: 'run_end',
        sessionId: MAIN_SESSION_ID,
        turnId: 'test-turn',
      });
    });

    it('emits text_delta events for streaming', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Hello' },
          { type: 'text_delta', text: ' world' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 4 } },
        ],
      ]);

      const textDeltas: string[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (e) => { if (e.type === 'text_delta') textDeltas.push(e.text); },
      });

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Hi', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      expect(textDeltas).toEqual(['Hello', ' world']);
    });

    it('emits tool_use and tool_result events', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: { q: 'test' } },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Found it.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'search result' }),
        onEvent: (e) => events.push(e),
      });

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Search', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      const toolUseEvent = events.find((e) => e.type === 'tool_use');
      const toolResultEvent = events.find((e) => e.type === 'tool_result');
      expect(toolUseEvent).toBeDefined();
      expect(toolResultEvent).toBeDefined();
      if (toolResultEvent?.type === 'tool_result') {
        expect(toolResultEvent.result.content).toBe('search result');
      }
    });

    it('emits llm_call with round number', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'tool', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const llmCalls: number[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'ok' }),
        onEvent: (e) => { if (e.type === 'llm_call') llmCalls.push(e.round); },
      });

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Go', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      expect(llmCalls).toEqual([0, 1]);
    });

    it('preserves the parent run\'s emit context when a tool re-enters run() (nested subagent regression)', async () => {
      // Simulates the subagent path: the parent's toolExecutor invokes
      // runner.run(...) for a CHILD turn with a different sessionId/turnId,
      // then control returns to the parent. If currentParams were reset to
      // null after the nested call, the parent's subsequent emit() events
      // (tool_result, second llm_call, run_end) would all be dropped.
      const llmClient = createMockLLMClient([
        // Parent round 1: emit tool_use.
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tu-1', name: 'nested', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        // Child run (triggered from inside toolExecutor).
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'child' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ],
        // Parent round 2 (after tool result).
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'parent-final' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 7 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (e) => events.push(e),
        toolExecutor: async () => {
          // Re-enter run() with a different sessionId, mirroring Child execution.
          await createEmptyTestSession(sessionManager, CHILD_SESSION_ID).catch(() => undefined);
          await runner.run({
            sessionId: CHILD_SESSION_ID,
            message: 'child-msg',
            model: 'test',
            systemPrompt: '',
            turnId: 'child-turn',
          });
          return { content: 'tool-output' };
        },
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Parent kicks off',
        model: 'test',
        systemPrompt: '',
        turnId: 'parent-turn',
      });

      // Parent-only assertions: post-nested events must reach onEvent with
      // the parent's sessionId/turnId.
      expect(result.text).toBe('parent-final');
      const parentEvents = events.filter((e) => e.sessionId === MAIN_SESSION_ID);
      const parentTypes = parentEvents.map((e) => e.type);
      expect(parentTypes).toContain('tool_result');
      expect(parentTypes.filter((t) => t === 'llm_call').length).toBe(2);
      expect(parentTypes).toContain('run_end');
      // Confirm tagging: every parent event carries the parent's turnId.
      for (const e of parentEvents) {
        if (e.type === 'user_message') continue;
        expect(e.turnId).toBe('parent-turn');
      }
    });

    // These regression tests pin down the Current Runner invariant:
    // turnCtx is sourced from the
    // current run()'s call frame, not any instance state — so neither
    // sequential runs nor concurrent runs can pollute each other's events.

    it('tags emits with the active run\'s turnCtx — sequential runs do not leak ctx into each other', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'A' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'B' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (e) => events.push(e),
      });

      await runner.run({
        sessionId: MAIN_SESSION_ID, message: 'first', model: 'test', systemPrompt: '', turnId: 'turn-A',
      });
      await createEmptyTestSession(sessionManager, OTHER_SESSION_ID);
      await runner.run({
        sessionId: OTHER_SESSION_ID, message: 'second', model: 'test', systemPrompt: '', turnId: 'turn-B',
      });

      const aEvents = events.filter((e) => e.sessionId === MAIN_SESSION_ID);
      const bEvents = events.filter((e) => e.sessionId === OTHER_SESSION_ID);
      expect(aEvents.length).toBeGreaterThan(0);
      expect(bEvents.length).toBeGreaterThan(0);
      for (const e of aEvents) {
        if (e.type === 'user_message') continue;
        expect(e.turnId).toBe('turn-A');
      }
      for (const e of bEvents) {
        if (e.type === 'user_message') continue;
        expect(e.turnId).toBe('turn-B');
      }
    });

    it('concurrent runs on the same AgentRunner instance do not interleave each other\'s turnCtx', async () => {
      // Two independent runs in flight on the SAME runner instance. The mock
      // LLM yields control between message_start and text_delta via a real
      // await, forcing the two runs to interleave inside the same event loop.
      let resolveLatch!: () => void;
      const latch = new Promise<void>((r) => { resolveLatch = r; });

      const llmClient: ModelInvocationPort = {
        chatStream: (() => {
          let call = 0;
          return async function* () {
            const which = call++;
            yield { type: 'message_start' } as ModelStreamEvent;
            if (which === 0) {
              // First run: park here until the second run has also started.
              await latch;
            } else {
              // Second run: release the first.
              resolveLatch();
            }
            yield { type: 'text_delta', text: which === 0 ? 'A' : 'B' } as ModelStreamEvent;
            yield {
              type: 'message_end',
              stopReason: 'end_turn',
              usage: { inputTokens: 1, outputTokens: 1 },
            } as ModelStreamEvent;
          };
        })(),
        async chat(): Promise<ModelInvocationResponse> { throw new Error('Not used in this test'); },
      };

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (e) => events.push(e),
      });
      await createEmptyTestSession(sessionManager, CONCURRENT_SESSION_ID);

      await Promise.all([
        runner.run({
          sessionId: MAIN_SESSION_ID, message: 'p-A', model: 'test', systemPrompt: '', turnId: 'turn-A',
        }),
        runner.run({
          sessionId: CONCURRENT_SESSION_ID, message: 'p-B', model: 'test', systemPrompt: '', turnId: 'turn-B',
        }),
      ]);

      // Every event must carry the (sessionId, turnId) pair of the run that
      // produced it. If the pre-refactor instance-state design were in place,
      // run A's text_delta (emitted AFTER B set currentParams) would carry
      // run B's tag.
      const a = events.filter((e) => e.sessionId === MAIN_SESSION_ID);
      const b = events.filter((e) => e.sessionId === CONCURRENT_SESSION_ID);
      expect(a.length).toBeGreaterThan(0);
      expect(b.length).toBeGreaterThan(0);
      for (const e of a) {
        if (e.type === 'user_message') continue;
        expect(e.turnId).toBe('turn-A');
      }
      for (const e of b) {
        if (e.type === 'user_message') continue;
        expect(e.turnId).toBe('turn-B');
      }
    });
  });

  // ── Session persistence ─────────────────────────────

  describe('session persistence', () => {
    it('saves user and assistant messages', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Reply' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 3 } },
        ],
      ]);

      const runner = new AgentRunner({ llmClient, sessionManager });
      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Hello', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      const messages = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(messages).toHaveLength(2);
      expect(messages[0]!.message.role).toBe('user');
      expect(messages[0]!.message.content).toBe('Hello');
      expect(messages[1]!.message.role).toBe('assistant');
    });

    it('persists accepted execution facts without a terminal ToolResult message', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'result' }),
      });

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Search', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      const messages = sessionManager.getMessages(MAIN_SESSION_ID);
      // accepted and Host completion are structural records, not terminal ToolResult messages.
      expect(messages).toHaveLength(3);
      expect(messages[0]!.message.role).toBe('user');
      expect(messages[1]!.message.role).toBe('assistant');
      expect(messages[2]!.message.role).toBe('assistant');
      expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toEqual([
        expect.objectContaining({ type: 'tool_execution_accepted', callId: 'tool_01' }),
        expect.objectContaining({ type: 'tool_execution_terminal', outcome: 'success' }),
        expect.objectContaining({
          type: 'host_task_completion',
          completion: expect.objectContaining({ status: 'success', content: 'result' }),
        }),
      ]);
    });

    it.each([
      {
        label: 'unknown tool',
        toolName: 'missing',
        executor: async (toolName) => ({
          content: `Tool "${toolName}" not found`,
          isError: true,
        }),
        expectedError: 'not found',
      },
      {
        label: 'executor-reported invalid input',
        toolName: 'validate',
        executor: async () => ({ content: 'Invalid input: value is required', isError: true }),
        expectedError: 'Invalid input',
      },
      {
        label: 'executor throw',
        toolName: 'explode',
        executor: async () => { throw new Error('executor boom'); },
        expectedError: 'executor boom',
      },
    ] satisfies Array<{
      label: string;
      toolName: string;
      executor: ToolExecutor;
      expectedError: string;
    }>)('CH-03 persists an accepted terminal failure for $label', async ({ toolName, executor, expectedError }) => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool-error', name: toolName, input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Handled.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);
      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: executor,
        onEvent: (event) => events.push(event),
      });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Use a tool',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      const messages = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(messages.map(({ message }) => message.role)).toEqual([
        'user',
        'assistant',
        'assistant',
      ]);
      const assistantBlocks = messages[1]!.message.content as ChatContentBlock[];
      expect(assistantBlocks).toContainEqual(
        expect.objectContaining({ type: 'tool_use', id: 'tool-error', name: toolName }),
      );
      expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID)).toEqual([
        expect.objectContaining({
          type: 'tool_execution_accepted',
          callId: 'tool-error',
        }),
        expect.objectContaining({
          type: 'tool_execution_terminal',
          outcome: 'failed',
          content: expect.stringContaining(expectedError),
        }),
        expect.objectContaining({
          type: 'host_task_completion',
          completion: expect.objectContaining({
            status: 'failed',
            content: expect.stringContaining(expectedError),
          }),
        }),
      ]);
      const requestedEventIndex = events.findIndex(
        (event) => event.type === 'tool_call_requested',
      );
      const useEventIndex = events.findIndex((event) => event.type === 'tool_use');
      const resultEventIndex = events.findIndex((event) => event.type === 'tool_result');
      expect(requestedEventIndex).toBeGreaterThanOrEqual(0);
      expect(useEventIndex).toBeGreaterThan(requestedEventIndex);
      expect(resultEventIndex).toBeGreaterThan(useEventIndex);
      expect(events[requestedEventIndex]).toEqual(expect.objectContaining({
        callId: 'tool-error',
        name: toolName,
      }));
      expect(events[useEventIndex]).toEqual(expect.objectContaining({
        callId: 'tool-error',
        executionId: expect.any(String),
      }));
      const resultEvent = events.find((event) => event.type === 'tool_result');
      expect(resultEvent?.type === 'tool_result' && resultEvent.result.status).toBe('error');
      expect(resultEvent).toEqual(expect.objectContaining({
        callId: 'tool-error',
        executionId: expect.any(String),
      }));
    });
  });

  // ── Error handling ──────────────────────────────────

  describe('error handling', () => {
    it('projects missing-model errors through the execution wrapper without retrying', async () => {
      const llmClient = createMockLLMClient([[
        { type: 'error', error: new ModelInvocationError('model_not_found') },
      ]]);
      const calls = vi.spyOn(llmClient, 'chatStream');
      const events: AgentEvent[] = [];
      const runner = new AgentRunner({ llmClient, sessionManager, onEvent: e => events.push(e) });
      await expect(runner.run({
        sessionId: MAIN_SESSION_ID, message: 'Hi', model: 'test',
        systemPrompt: '', turnId: 'missing-model-turn',
      })).rejects.toThrow();
      expect(events).toContainEqual(expect.objectContaining({ type: 'error', category: 'model_not_found' }));
      expect(calls).toHaveBeenCalledTimes(1);
    });
    it('CH-13 emits error event and throws after one Provider stream call', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'error', error: new Error('API error') },
        ],
      ]);
      const chatStream = vi.spyOn(llmClient, 'chatStream');

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (e) => events.push(e),
      });

      await expect(
        runner.run({ sessionId: MAIN_SESSION_ID, message: 'Hi', model: 'test', systemPrompt: '', turnId: 'test-turn' }),
      ).rejects.toThrow('API error');

      expect(events.some((e) => e.type === 'error')).toBe(true);
      expect(chatStream).toHaveBeenCalledTimes(1);
    });

    it('carries accumulated usage when execution fails after a successful call', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool-1', name: 'search', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 11, outputTokens: 7 } },
        ],
        [
          { type: 'message_start' },
          { type: 'error', error: new Error('second call failed') },
        ],
      ]);
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: vi.fn(async () => ({ content: 'result' })),
      });

      const failure = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(AgentExecutionFailure);
      expect(failure).toEqual(expect.objectContaining({
        kind: 'agent_execution_failure',
        message: 'second call failed',
        usage: { inputTokens: 11, outputTokens: 7 },
      }));
    });
  });

  describe('caller input budget', () => {
    const disabledCompaction = {
      enabled: false, reserveTokens: 0, keepRecentTurns: 1,
      toolResultContextShare: 0.5, toolResultHeadChars: 100, toolResultTailChars: 100,
      timeoutSeconds: 30,
    };
    const enabledCompaction = {
      enabled: true, reserveTokens: 0, keepRecentTurns: 1,
      toolResultContextShare: 0.5, toolResultHeadChars: 100, toolResultTailChars: 100,
      timeoutSeconds: 30,
    };

    function successfulClient(requests: ModelInvocationRequest[], text = 'Done.'): ModelInvocationPort {
      return {
        async *chatStream(request) {
          requests.push({ ...request, messages: structuredClone(request.messages) });
          yield { type: 'message_start' };
          yield { type: 'text_delta', text };
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } };
        },
        async chat() { throw new Error('Not used'); },
      };
    }

    it('tightens the model-derived input budget and leaves rejected input unpersisted', async () => {
      const requests: ModelInvocationRequest[] = [];
      const runner = new AgentRunner({ llmClient: successfulClient(requests), sessionManager });
      const message = 'x'.repeat(400);

      await expect(runner.run({
        sessionId: MAIN_SESSION_ID, message, model: 'test', systemPrompt: '',
        turnId: 'tight-budget', inputTokenLimit: 50, compaction: disabledCompaction,
      })).rejects.toThrow('Model input exceeds the effective input token limit and compaction is disabled.');
      expect(requests).toHaveLength(0);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)).toHaveLength(0);

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID, message, model: 'test', systemPrompt: '',
        turnId: 'no-caller-budget', compaction: disabledCompaction,
      });
      expect(result.text).toBe('Done.');
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty('inputTokenLimit');
      expect(requests[0]).not.toHaveProperty('outputTokenLimit');
    });

    it('does not let an oversized caller cap enlarge the model-derived input budget', async () => {
      const requests: ModelInvocationRequest[] = [];
      const runner = new AgentRunner({ llmClient: successfulClient(requests), sessionManager });

      await expect(runner.run({
        sessionId: MAIN_SESSION_ID, message: 'x'.repeat(4000), model: 'test', systemPrompt: '',
        turnId: 'oversized-budget', contextWindowTokens: 1000,
        inputTokenLimit: 500_000, compaction: disabledCompaction,
      })).rejects.toThrow('Model input exceeds the effective input token limit and compaction is disabled.');
      expect(requests).toHaveLength(0);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)).toHaveLength(0);
    });

    it('enforces the caller budget before a tool-round continuation', async () => {
      const requests: ModelInvocationRequest[] = [];
      const delegate = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 20, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Should not be requested.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } },
        ],
      ]);
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push({ ...request, messages: structuredClone(request.messages) });
          yield* delegate.chatStream(request);
        },
        async chat() { throw new Error('Not used'); },
      };
      const toolExecutor = vi.fn(async () => ({ content: 'R'.repeat(4000) }));
      const runner = new AgentRunner({ llmClient, sessionManager, toolExecutor });

      await expect(runner.run({
        sessionId: MAIN_SESSION_ID, message: 'start', model: 'test', systemPrompt: '',
        turnId: 'tool-budget', inputTokenLimit: 200, compaction: disabledCompaction,
        tools: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }],
      })).rejects.toThrow('Model input exceeds the effective input token limit and compaction is disabled.');
      expect(toolExecutor).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(1);
      expect(sessionManager.getMessages(MAIN_SESSION_ID).filter(record => record.message.role === 'assistant'))
        .toHaveLength(1);
    });

    it('reuses the effective budget after preemptive Compaction without limiting the summary call', async () => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'A'.repeat(800) });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'B'.repeat(800) });
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'recent question' });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'recent answer' });
      const requests: ModelInvocationRequest[] = [];
      const base = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Condensed summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done after summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push({ ...request, messages: structuredClone(request.messages) });
          yield* base.chatStream(request);
        },
        chat: base.chat.bind(base),
      };
      const runner = new AgentRunner({ llmClient, sessionManager });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID, message: 'Continue', model: 'test', systemPrompt: '',
        turnId: 'compaction-budget', inputTokenLimit: 300, compaction: enabledCompaction,
      });

      expect(result).toMatchObject({ text: 'Done after summary.', compacted: true });
      expect(requests).toHaveLength(2);
      expect(requests[0]?.messages).toEqual([{
        role: 'user', content: expect.stringContaining('Please provide a concise summary'),
      }]);
      expect(JSON.stringify(requests[0]?.messages).length).toBeGreaterThan(1000);
      expect(requests[0]).not.toHaveProperty('inputTokenLimit');
      // Summary capacity comes from the model; only its completion request is
      // tightened to leave positive room inside this very small main budget.
      expect(requests[0]?.outputTokenLimit).toBeGreaterThan(0);
      expect(requests[0]?.outputTokenLimit).toBeLessThanOrEqual(2048);
      expect(requests[1]?.messages).toContainEqual({
        role: 'user', content: expect.stringContaining('[Previous conversation summary]'),
      });
      expect(requests[1]).not.toHaveProperty('inputTokenLimit');
    });

    it('fails after bounded Compaction retries without sending an over-budget request', async () => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'A'.repeat(800) });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'B'.repeat(800) });
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'recent question' });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'recent answer' });
      const requests: ModelInvocationRequest[] = [];
      const responses = Array.from({ length: 3 }, () => [
        { type: 'message_start' as const },
        { type: 'text_delta' as const, text: 'Condensed summary.' },
        { type: 'message_end' as const, stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
      ]);
      const base = createMockLLMClient(responses);
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push({ ...request, messages: structuredClone(request.messages) });
          yield* base.chatStream(request);
        },
        chat: base.chat.bind(base),
      };
      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (event) => { events.push(event); },
      });

      const failure = await runner.run({
        sessionId: MAIN_SESSION_ID, message: 'Continue', model: 'test',
        systemPrompt: 'S'.repeat(2000), turnId: 'exhausted-budget',
        inputTokenLimit: 300, compaction: enabledCompaction,
      }).catch((error: unknown) => error);

      // The fixed System prompt cannot fit B_main even with zero retained
      // recent turns, so planning fails before spending a summary call.
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('Compaction cannot fit the summary wrapper');
      expect(requests).toHaveLength(0);
      expect(sessionManager.getMessages(MAIN_SESSION_ID).map(record => record.message.role))
        .toEqual(['user', 'assistant', 'user', 'assistant']);
      // Planning precedes compaction_start; the propagated failure reaches the
      // existing error event and never looks like started or committed work.
      expect(events.filter(event => event.type === 'compaction_start')).toHaveLength(0);
      expect(events.filter(event => event.type === 'compaction_end')).toHaveLength(0);
      expect(events.find(event => event.type === 'error')?.error).toBe(failure);
      expect(sessionManager.getLastCompactionRecord(MAIN_SESSION_ID)).toBeNull();
    });

    it('sends compatible complete reasoning replay under a numeric caller budget', async () => {
      const replay = { format: 'test.replay.v1', payload: { state: 'opaque' } };
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [
          { type: 'thinking', id: 'reasoning-1', status: 'complete', text: 'prior reasoning', replay },
          { type: 'text', text: 'prior answer' },
        ],
        invocation: {
          id: 'invoke-prior',
          source: {
            providerId: 'test', connectionId: 'test', requestModelId: 'test', wireProtocol: 'openai-responses',
          },
          completion: {
            status: 'complete', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 },
          },
        },
      });
      const requests: ModelInvocationRequest[] = [];
      const runner = new AgentRunner({ llmClient: successfulClient(requests, 'Replay answer.'), sessionManager });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID, message: 'Continue', model: 'test', systemPrompt: '',
        turnId: 'replay-caller', inputTokenLimit: 100_000, compaction: disabledCompaction,
      });

      expect(result).toMatchObject({ text: 'Replay answer.', stopReason: 'end_turn' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty('inputTokenLimit');
      expect(requests[0]?.messages).toContainEqual(expect.objectContaining({
        role: 'assistant',
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'thinking', status: 'complete', replay }),
          { type: 'text', text: 'prior answer' },
        ]),
      }));
    });

    it('fails ordinary overflow when complete replay exceeds a caller budget with Compaction disabled', async () => {
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [
          {
            type: 'thinking', id: 'reasoning-1', status: 'complete', text: 'short',
            replay: { format: 'test.replay.v1', payload: { state: 's'.repeat(3000) } },
          },
        ],
        invocation: {
          id: 'invoke-prior',
          source: {
            providerId: 'test', connectionId: 'test', requestModelId: 'test', wireProtocol: 'openai-responses',
          },
          completion: {
            status: 'complete', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 },
          },
        },
      });
      const requests: ModelInvocationRequest[] = [];
      const runner = new AgentRunner({ llmClient: successfulClient(requests), sessionManager });

      await expect(runner.run({
        sessionId: MAIN_SESSION_ID, message: 'Continue', model: 'test', systemPrompt: '',
        turnId: 'replay-overflow', inputTokenLimit: 50, compaction: disabledCompaction,
      })).rejects.toThrow('Model input exceeds the effective input token limit and compaction is disabled.');
      expect(requests).toHaveLength(0);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)).toHaveLength(1);
    });

    it('compacts older complete reasoning replay that exceeds a numeric caller budget', async () => {
      const opaque = 's'.repeat(30_000);
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'Old question' });
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [
          {
            type: 'thinking', id: 'reasoning-old', status: 'complete', text: 'old reasoning',
            replay: { format: 'test.replay.v1', payload: { state: opaque } },
          },
          { type: 'text', text: 'Old answer' },
        ],
        invocation: {
          id: 'invoke-old',
          source: {
            providerId: 'test', connectionId: 'test', requestModelId: 'test', wireProtocol: 'openai-responses',
          },
          completion: {
            status: 'complete', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 },
          },
        },
      });
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'Recent question' });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'Recent answer' });
      const requests: ModelInvocationRequest[] = [];
      const base = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Condensed summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done after summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          requests.push({ ...request, messages: structuredClone(request.messages) });
          yield* base.chatStream(request);
        },
        chat: base.chat.bind(base),
      };
      const runner = new AgentRunner({ llmClient, sessionManager });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID, message: 'Continue', model: 'test', systemPrompt: '',
        turnId: 'replay-compaction', inputTokenLimit: 1000, compaction: enabledCompaction,
      });

      expect(result).toMatchObject({ text: 'Done after summary.', compacted: true });
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[0]?.messages)).not.toContain('s'.repeat(100));
      expect(JSON.stringify(requests[1]?.messages)).not.toContain('s'.repeat(100));
      expect(requests[1]?.messages).toContainEqual({
        role: 'user', content: expect.stringContaining('[Previous conversation summary]'),
      });
      expect(requests[1]?.messages.at(-1)).toEqual({ role: 'user', content: 'Continue' });
    });
  });

  // ── Hook on() API ───────────────────────────────────────

  describe('hooks', () => {
    it('CH-04 awaits before_tool_call before executing the Tool', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);
      const hookEntered = createDeferred();
      const releaseHook = createDeferred();
      const hookCompleted = createDeferred();
      const toolExecutor = vi.fn(async () => ({ content: 'result' }));
      const runner = new AgentRunner({ llmClient, sessionManager, toolExecutor });
      runner.on('before_tool_call', async () => {
        hookEntered.resolve();
        await releaseHook.promise;
        hookCompleted.resolve();
        return { action: 'allow' };
      });

      const runPromise = runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Search',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      await hookEntered.promise;
      try {
        expect(toolExecutor).not.toHaveBeenCalled();
      } finally {
        releaseHook.resolve();
      }
      await runPromise;
      await hookCompleted.promise;
      expect(toolExecutor).toHaveBeenCalledTimes(1);
    });

    it('before_tool_call allow passes through', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: { q: 'test' } },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const executedTools: string[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async (name) => { executedTools.push(name); return { content: 'ok' }; },
      });
      const controller = new AbortController();
      let hookSignal: AbortSignal | undefined;
      runner.on('before_tool_call', async ({ signal }) => {
        hookSignal = signal;
        return { action: 'allow' };
      });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Search',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
        signal: controller.signal,
      });

      expect(executedTools).toEqual(['search']);
      expect(hookSignal).toBe(controller.signal);
    });

    it('CH-03 persists a paired error tool result when before_tool_call denies execution', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'exec', input: { cmd: 'rm -rf /' } },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Tool was blocked.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const executedTools: string[] = [];
      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async (name) => { executedTools.push(name); return { content: 'ok' }; },
        onEvent: (e) => events.push(e),
      });
      runner.on('before_tool_call', async () => ({ action: 'deny', reason: 'dangerous command' }));

      const result = await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Run it', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      expect(executedTools).toHaveLength(0);
      expect(result.text).toBe('Tool was blocked.');
      const toolResult = events.find((e) => e.type === 'tool_result');
      expect(toolResult?.type === 'tool_result' && toolResult.result.status).toBe('denied');
      expect(events.filter((event) => event.type === 'tool_call_requested')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(0);
      expect(toolResult).toEqual(expect.objectContaining({
        callId: 'tool_01',
      }));
      expect(toolResult).not.toHaveProperty('executionId');
      const messages = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(messages.map(({ message }) => message.role)).toEqual([
        'user',
        'assistant',
        'toolResult',
        'assistant',
      ]);
      const assistantBlocks = messages[1]!.message.content as ChatContentBlock[];
      expect(assistantBlocks).toContainEqual(
        expect.objectContaining({ type: 'tool_use', id: 'tool_01', name: 'exec' }),
      );
      expect(messages[2]!.message.content).toEqual([
        {
          type: 'tool_result',
          tool_use_id: 'tool_01',
          content: 'Tool blocked: dangerous command',
          status: 'denied',
        },
      ]);
    });

    it('before_tool_call modifies input', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: { q: 'original' } },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const capturedInputs: Record<string, unknown>[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async (_, input) => { capturedInputs.push(input); return { content: 'ok' }; },
      });
      runner.on('before_tool_call', async ({ input }) => ({
        action: 'allow',
        input: { ...input, q: 'modified' },
      }));

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Search', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      expect(capturedInputs[0]?.q).toBe('modified');
    });

    it('awaits after_tool_call settlement before continuing the Turn', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const hookEntered = createDeferred();
      const releaseHook = createDeferred();
      const hookCompleted = createDeferred();
      const afterPayloads: { toolName: string; durationMs?: number }[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'result' }),
      });
      runner.on('after_tool_call', async ({ toolName, durationMs }) => {
        afterPayloads.push({ toolName, durationMs });
        hookEntered.resolve();
        await releaseHook.promise;
        hookCompleted.resolve();
      });

      const runPromise = runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Search',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
      });

      await hookEntered.promise;
      releaseHook.resolve();
      const result = await runPromise;
      await hookCompleted.promise;

      expect(result.stopReason).toBe('end_turn');
      expect(afterPayloads).toHaveLength(1);
      expect(afterPayloads[0]?.toolName).toBe('search');
      expect(afterPayloads[0]?.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('awaits bounded compaction observers before summary and after commit', async () => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'A'.repeat(800) });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'B'.repeat(800) });
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'recent question' });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'recent answer' });

      const baseLlmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Condensed summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done after compaction.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);
      const compactionRequests: ModelInvocationRequest[] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          compactionRequests.push({
            ...request,
            messages: structuredClone(request.messages),
          });
          yield* baseLlmClient.chatStream(request);
        },
        chat: baseLlmClient.chat.bind(baseLlmClient),
      };

      const beforeHookEntered = createDeferred();
      const releaseBeforeHook = createDeferred();
      const beforeHookCompleted = createDeferred();
      const afterHookEntered = createDeferred();
      const releaseAfterHook = createDeferred();
      const afterHookCompleted = createDeferred();
      const beforePayloads: Array<{ trigger: string; estimatedTokens: number }> = [];
      const afterPayloads: Array<{ trigger: string; tokensBefore: number; tokensAfter: number; droppedMessages: number }> = [];
      const runner = new AgentRunner({ llmClient, sessionManager });
      runner.on('before_compaction', async ({ trigger, estimatedTokens }) => {
        beforePayloads.push({ trigger, estimatedTokens });
        beforeHookEntered.resolve();
        await releaseBeforeHook.promise;
        beforeHookCompleted.resolve();
      });
      runner.on('after_compaction', async ({ trigger, tokensBefore, tokensAfter, droppedMessages }) => {
        afterPayloads.push({ trigger, tokensBefore, tokensAfter, droppedMessages });
        afterHookEntered.resolve();
        await releaseAfterHook.promise;
        afterHookCompleted.resolve();
      });

      const runPromise = runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Continue',
        model: 'test',
        systemPrompt: '',
        turnId: 'test-turn',
        reasoningPreference: { effort: 'high' },
        reasoningPolicy: { effort: 'high' },
        contextWindowTokens: 4096,
        inputTokenLimit: 120,
        compaction: {
          enabled: true,
          reserveTokens: 0,
          keepRecentTurns: 1,
          toolResultContextShare: 0.5,
          toolResultHeadChars: 100,
          toolResultTailChars: 100,
          timeoutSeconds: 30,
        },
      });

      await beforeHookEntered.promise;
      releaseBeforeHook.resolve();
      await beforeHookCompleted.promise;
      await afterHookEntered.promise;
      releaseAfterHook.resolve();
      const result = await runPromise;
      await Promise.all([beforeHookCompleted.promise, afterHookCompleted.promise]);

      expect(result.compacted).toBe(true);
      expect(beforePayloads).toHaveLength(1);
      expect(beforePayloads[0]?.trigger).toBe('preemptive');
      expect(beforePayloads[0]?.estimatedTokens).toBeGreaterThan(120);
      expect(afterPayloads).toHaveLength(1);
      expect(afterPayloads[0]?.trigger).toBe('preemptive');
      expect(afterPayloads[0]?.tokensBefore).toBeGreaterThan(afterPayloads[0]?.tokensAfter ?? 0);
      // The current user message is appended only after preflight. Preemptive
      // compaction therefore sees four seeded messages, keeps the latest Turn,
      // and drops the first two without including the current prompt.
      expect(afterPayloads[0]?.droppedMessages).toBe(2);
      expect(compactionRequests).toHaveLength(2);
      expect(compactionRequests[0]).not.toHaveProperty('reasoning');
      expect(compactionRequests[1]?.reasoning).toEqual({ effort: 'high' });
    });

    it('CH-11 uses persisted compaction history on the next turn', async () => {
      const persistedImageData = 'AAAA'.repeat(500);
      await appendPersistedMessage(sessionManager, {
        role: 'user',
        content: [
          { type: 'text', text: `OLD_QUESTION_${'A'.repeat(800)}` },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: persistedImageData },
            dimensions: { width: 200, height: 200 },
          },
        ],
      });
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: `OLD_ANSWER_${'B'.repeat(800)}`,
      });
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'recent question' });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'recent answer' });

      const compactingDelegate = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Persisted summary.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'First result.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4 } },
        ],
      ]);
      const compactionRequests: ModelInvocationRequest[] = [];
      const compactingClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          compactionRequests.push(params);
          yield* compactingDelegate.chatStream(params);
        },
        chat: compactingDelegate.chat,
      };
      const compactingRunner = new AgentRunner({
        llmClient: compactingClient,
        sessionManager,
      });

      const firstResult = await compactingRunner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'first current question',
        model: 'test',
        systemPrompt: '',
        turnId: 'first-turn',
        contextWindowTokens: 4096,
        inputTokenLimit: 120,
        compaction: {
          enabled: true,
          reserveTokens: 0,
          keepRecentTurns: 1,
          toolResultContextShare: 0.5,
          toolResultHeadChars: 100,
          toolResultTailChars: 100,
          timeoutSeconds: 30,
        },
      });
      expect(firstResult.compacted).toBe(true);
      expect(compactionRequests.length).toBeGreaterThanOrEqual(2);
      expect(compactionRequests.every((request) => request.sessionId === MAIN_SESSION_ID)).toBe(true);
      const summaryRequest = JSON.stringify(compactionRequests[0]?.messages);
      expect(summaryRequest).toContain('OLD_QUESTION_');
      expect(compactionRequests[0]?.messages).toEqual([{ role: 'user', content: expect.any(String) }]);
      expect(summaryRequest).not.toContain(persistedImageData);

      let nextTurnMessages: ModelInvocationRequest['messages'] = [];
      const reloadedSessionManager = new SessionManager(agentHome);
      expect(JSON.stringify(reloadedSessionManager.getMessages(MAIN_SESSION_ID))).toContain(persistedImageData);
      const nextTurnClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          expect(params.sessionId).toBe(MAIN_SESSION_ID);
          nextTurnMessages = params.messages.map((message) => ({ ...message }));
          yield { type: 'message_start' } as ModelStreamEvent;
          yield { type: 'text_delta', text: 'Second result.' } as ModelStreamEvent;
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 8, outputTokens: 3 },
          } as ModelStreamEvent;
        },
        async chat() {
          throw new Error('Not used');
        },
      };
      const nextRunner = new AgentRunner({
        llmClient: nextTurnClient,
        sessionManager: reloadedSessionManager,
      });

      await nextRunner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'second current question',
        model: 'test',
        systemPrompt: '',
        turnId: 'second-turn',
        compaction: {
          enabled: false,
          reserveTokens: 0,
          keepRecentTurns: 1,
          toolResultContextShare: 0.5,
          toolResultHeadChars: 100,
          toolResultTailChars: 100,
          timeoutSeconds: 30,
        },
      });

      const contents = nextTurnMessages.map((message) => message.content);
      const serializedNextTurn = JSON.stringify(nextTurnMessages);
      expect(String(contents[0])).toContain('Persisted summary.');
      expect(serializedNextTurn).not.toContain('OLD_QUESTION_');
      expect(serializedNextTurn).not.toContain('OLD_ANSWER_');
      expect(serializedNextTurn).not.toContain(persistedImageData);
      expect(contents).toContain('recent question');
      expect(contents).toContain('recent answer');
      expect(contents).toContain('first current question');
      expect(nextTurnMessages.some(
        (message) => message.role === 'assistant' &&
          JSON.stringify(message.content).includes('First result.'),
      )).toBe(true);
      expect(contents.filter((content) => content === 'second current question')).toHaveLength(1);
    });

    it('priority: higher priority hook runs first', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tool_01', name: 'search', input: { q: 'original' } },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'Done.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } },
        ],
      ]);

      const order: number[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'ok' }),
      });
      runner
        .on('before_tool_call', async () => { order.push(1); return { action: 'allow' }; }, { priority: 1 })
        .on('before_tool_call', async () => { order.push(10); return { action: 'allow' }; }, { priority: 10 });

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'Go', model: 'test', systemPrompt: '', turnId: 'test-turn' });

      expect(order).toEqual([10, 1]);
    });
  });

  // ── sanitizeSessionTail / trailing user cleanup ──────

  describe('sanitizeSessionTail', () => {
    it('user 消息已下沉到 runAttempt: run() 不再于入口立即 append', async () => {
      // Force an LLM error after runAttempt persists the user following preflight.
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'error', error: new Error('boom') },
        ],
      ]);

      const runner = new AgentRunner({ llmClient, sessionManager });
      await expect(
        runner.run({ sessionId: MAIN_SESSION_ID, message: 'Hello', model: 'test', systemPrompt: '', turnId: 'test-turn' }),
      ).rejects.toThrow('boom');

      // The user remains persisted when the LLM fails after preflight.
      const messages = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(messages.length).toBeGreaterThanOrEqual(1);
      expect(messages[0]!.message.role).toBe('user');
      expect(messages[0]!.message.content).toBe('Hello');
    });

    it('启动时若末尾存在孤立 trailing user, runAttempt 入口将其从内存视图剥离', async () => {
      // Seed an orphan user message left by a failed previous Turn.
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'orphan' });
      const beforeCount = sessionManager.getMessages(MAIN_SESSION_ID).length;
      expect(beforeCount).toBe(1);

      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'ok' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } },
        ],
      ]);

      let capturedMessages: ModelInvocationRequest['messages'] = [];
      const sniffer: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          capturedMessages = params.messages.map(m => ({ ...m }));
          yield* llmClient.chatStream(params);
        },
        async chat() { throw new Error('Not used'); },
      };

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient: sniffer,
        sessionManager,
        onEvent: (e) => events.push(e),
      });

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'real', model: 'test', systemPrompt: '', turnId: 't1' });

      // Provider input contains the real message, not the orphan.
      const userMsgs = capturedMessages.filter(m => m.role === 'user');
      expect(userMsgs).toHaveLength(1);
      expect(userMsgs[0]!.content).toBe('real');

      // The active Session branch contains user(real) and assistant only.
      const afterMessages = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(afterMessages).toHaveLength(2);
      expect(afterMessages[0]!.message.content).toBe('real');
      expect(afterMessages[1]!.message.role).toBe('assistant');

      // A session_tail_sanitized event is emitted.
      const sanitized = events.find(e => e.type === 'session_tail_sanitized');
      expect(sanitized).toBeDefined();
      expect((sanitized as { discardedRole: string }).discardedRole).toBe('user');
    });

    it('空 session: sanitize 不报错也不 emit', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'ok' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } },
        ],
      ]);
      const events: AgentEvent[] = [];
      const runner = new AgentRunner({ llmClient, sessionManager, onEvent: (e) => events.push(e) });

      await runner.run({ sessionId: MAIN_SESSION_ID, message: 'first', model: 'test', systemPrompt: '', turnId: 't1' });

      expect(events.find(e => e.type === 'session_tail_sanitized')).toBeUndefined();
    });

    it('末尾为 assistant 时不触发清洗', async () => {
      // Complete one normal Turn ending with an assistant message.
      const llmClient1 = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'reply1' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } },
        ],
      ]);
      const runner1 = new AgentRunner({ llmClient: llmClient1, sessionManager });
      await runner1.run({ sessionId: MAIN_SESSION_ID, message: 'q1', model: 'test', systemPrompt: '', turnId: 't1' });
      const tail = sessionManager.getMessages(MAIN_SESSION_ID).slice(-1)[0];
      expect(tail!.message.role).toBe('assistant');

      // Sanitization is a no-op on the second Turn.
      const events: AgentEvent[] = [];
      const llmClient2 = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'reply2' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } },
        ],
      ]);
      const runner2 = new AgentRunner({ llmClient: llmClient2, sessionManager, onEvent: (e) => events.push(e) });
      await runner2.run({ sessionId: MAIN_SESSION_ID, message: 'q2', model: 'test', systemPrompt: '', turnId: 't2' });

      expect(events.find(e => e.type === 'session_tail_sanitized')).toBeUndefined();

      // Full sequence: user(q1), assistant(reply1), user(q2), assistant(reply2).
      const all = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(all).toHaveLength(4);
      expect(all.map(r => r.message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    });

    it('旧 session 中的空 aborted assistant 不进入 Provider history', async () => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'old request' });
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [],
        abortMeta: { partial: true, stopReason: 'aborted' },
      });
      await appendPersistedMessage(sessionManager, { role: 'user', content: 'later request' });
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [{ type: 'text', text: 'later reply' }],
      });

      let capturedMessages: ModelInvocationRequest['messages'] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          capturedMessages = params.messages.map((message) => ({ ...message }));
          yield { type: 'message_start' };
          yield { type: 'text_delta', text: 'current reply' };
          yield {
            type: 'message_end',
            stopReason: 'end_turn',
            usage: { inputTokens: 5, outputTokens: 2 },
          };
        },
        async chat() { throw new Error('Not used'); },
      };
      const runner = new AgentRunner({ llmClient, sessionManager });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'current request',
        model: 'test',
        systemPrompt: '',
        turnId: 't-legacy-empty-abort',
      });

      expect(capturedMessages).not.toContainEqual({ role: 'assistant', content: [] });
      expect(capturedMessages).toEqual([
        { role: 'user', content: 'old request' },
        { role: 'user', content: 'later request' },
        { role: 'assistant', content: [{ type: 'text', text: 'later reply' }] },
        { role: 'user', content: 'current request' },
      ]);
      expect(sessionManager.getMessages(MAIN_SESSION_ID)).toContainEqual(
        expect.objectContaining({
          message: {
            role: 'assistant',
            content: [],
            abortMeta: { partial: true, stopReason: 'aborted' },
          },
        }),
      );
    });
  });

  // ── Abort（core-abort-spec.md §7） ──────────────────

  describe('abort', () => {
    // Abort before run starts returns immediately.
    it('abort before run starts → 立即返回 aborted，无 LLM 调用', async () => {
      const controller = new AbortController();
      controller.abort();

      let llmCalled = false;
      const llmClient: ModelInvocationPort = {
        async *chatStream() {
          llmCalled = true;
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
        },
        async chat() { throw new Error('Not used'); },
      };

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({ llmClient, sessionManager, onEvent: (e) => events.push(e) });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-early-abort',
        signal: controller.signal,
      });

      expect(result.stopReason).toBe('aborted');
      expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
      expect(result.toolRounds).toBe(0);
      expect(llmCalled).toBe(false);
      expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
        record => record.type === 'turn_aborted' && record.turnId === 't-early-abort',
      )).toHaveLength(1);
      // The run_start and run_end event pair remains complete.
      expect(events.find(e => e.type === 'run_start')).toBeDefined();
      expect(events.find(e => e.type === 'run_end')).toBeDefined();

      const requests: ModelInvocationRequest[] = [];
      const nextRunner = new AgentRunner({
        sessionManager,
        llmClient: {
          async *chatStream(request) {
            requests.push(request);
            yield { type: 'message_start' };
            yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
          },
          async chat() { throw new Error('Not used'); },
        },
      });
      await nextRunner.run({
        sessionId: MAIN_SESSION_ID, message: 'Continue', model: 'test',
        systemPrompt: '', turnId: 'after-early-abort',
      });
      expect(requests[0]?.messages).toContainEqual(expect.objectContaining({
        origin: 'host', content: expect.stringContaining('t-early-abort'),
      }));
    });

    it('projects abort facts only from retained active history', async () => {
      await sessionManager.appendTurnAborted(MAIN_SESSION_ID, 'before-compaction');
      const base = await appendPersistedMessage(sessionManager, { role: 'user', content: 'base' });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'abandoned branch' });
      await sessionManager.appendTurnAborted(MAIN_SESSION_ID, 'abandoned-abort');
      sessionManager.branch(MAIN_SESSION_ID, base.id);
      const retained = await appendPersistedMessage(sessionManager, { role: 'assistant', content: 'active branch' });
      await sessionManager.appendTurnAborted(MAIN_SESSION_ID, 'active-abort');
      await sessionManager.appendCompactionRecord(MAIN_SESSION_ID, {
        type: 'compaction', id: 'compaction-test', timestamp: new Date().toISOString(),
        summary: 'Earlier history.', tokensBefore: 100, tokensAfter: 10,
        trigger: 'manual', droppedMessages: 1,
      }, { kind: 'messages', firstKeptEntryId: retained.id });

      const requests: ModelInvocationRequest[] = [];
      const runner = new AgentRunner({
        sessionManager,
        llmClient: {
          async *chatStream(request) {
            requests.push(request);
            yield { type: 'message_start' };
            yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
          },
          async chat() { throw new Error('Not used'); },
        },
      });
      await runner.run({
        sessionId: MAIN_SESSION_ID, message: 'Continue', model: 'test',
        systemPrompt: '', turnId: 'after-compaction',
      });
      const history = JSON.stringify(requests[0]?.messages);
      expect(history).toContain('active-abort');
      expect(history).not.toContain('abandoned-abort');
      expect(history).not.toContain('before-compaction');
    });

    // Abort during streaming persists a partial assistant with abort metadata.
    it('abort during LLM stream → stopReason=aborted, partial assistant 带 abortMeta 写入', async () => {
      const controller = new AbortController();
      const events: AgentEvent[] = [];

      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          yield { type: 'message_start' };
          yield { type: 'text_delta', text: 'partial reply…' };
          // Trigger external abort, then simulate the SDK AbortError.
          controller.abort();
          if (params.signal?.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
          }
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } };
        },
        async chat() { throw new Error('Not used'); },
      };

      const runner = new AgentRunner({
        llmClient, sessionManager, onEvent: event => events.push(event),
      });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-stream-abort',
        signal: controller.signal,
      });

      expect(result.stopReason).toBe('aborted');
      expect(result.text).toBe('partial reply…');
      expect(sessionManager.getAsyncToolRecords(MAIN_SESSION_ID).filter(
        record => record.type === 'turn_aborted' && record.turnId === 't-stream-abort',
      )).toHaveLength(1);

      // The final assistant record carries abort metadata.
      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      const last = records[records.length - 1]!;
      expect(last.message.role).toBe('assistant');
      expect(last.message.abortMeta).toEqual({ partial: true, stopReason: 'aborted' });
      expect(last.llmRound).toBe(0);
      expect(last.messageId).toEqual(expect.any(String));
      expect(events.find(event => event.type === 'text_delta'))
        .toHaveProperty('messageId', last.messageId);
    });

    it('abort before first model content → 不持久化空 assistant', async () => {
      const controller = new AbortController();
      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          yield { type: 'message_start' };
          controller.abort();
          if (params.signal?.aborted) {
            const error = new Error('aborted before content');
            error.name = 'AbortError';
            throw error;
          }
        },
        async chat() { throw new Error('Not used'); },
      };
      const runner = new AgentRunner({ llmClient, sessionManager });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'Hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-abort-before-content',
        signal: controller.signal,
      });

      expect(result.stopReason).toBe('aborted');
      expect(result.content).toEqual([]);
      expect(sessionManager.getMessages(MAIN_SESSION_ID).map(({ message }) => message.role))
        .toEqual(['user']);
    });

    // ③ abort during tool loop → current Turn closes every emitted Tool Call pair
    it('closes remaining Tool Calls as not_executed after abort between calls', async () => {
      const controller = new AbortController();

      // The LLM returns two tool_use blocks.
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tu-1', name: 'echo', input: { msg: 'a' } },
          { type: 'tool_use', id: 'tu-2', name: 'echo', input: { msg: 'b' } },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 3 } },
        ],
      ]);

      let toolCallCount = 0;
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async (_name, input) => {
          toolCallCount++;
          // Abort after the first tool; the second must not start.
          if (toolCallCount === 1) {
            controller.abort();
          }
          return { content: `echoed ${(input as { msg: string }).msg}` };
        },
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'run tools',
        model: 'test',
        systemPrompt: '',
        turnId: 't-tool-loop-abort',
        signal: controller.signal,
      });

      expect(result.stopReason).toBe('aborted');
      // The first tool completes and the second does not start.
      expect(toolCallCount).toBe(1);
      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(records.map(({ message }) => message.role)).toEqual(['user', 'assistant']);
      const assistantBlocks = records[1]!.message.content as ChatContentBlock[];
      expect(assistantBlocks.filter((block) => block.type === 'tool_use').map((block) => block.id)).toEqual([
        'tu-1',
        'tu-2',
      ]);

      const repairEvents: AgentEvent[] = [];
      const recoveryRunner = new AgentRunner({
        llmClient: createMockLLMClient([[
          { type: 'message_start' },
          { type: 'text_delta', text: 'Recovered.' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ]]),
        sessionManager,
        onEvent: (event) => repairEvents.push(event),
      });
      await recoveryRunner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'continue',
        model: 'test',
        systemPrompt: '',
        turnId: 't-after-tool-loop-abort',
      });

      const recoveredRecords = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(recoveredRecords.map(({ message }) => message.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
      ]);
      const lifecycle = sessionManager.getAsyncToolRecords(MAIN_SESSION_ID);
      expect(lifecycle).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'tool_execution_terminal',
            outcome: 'success',
            content: 'echoed a',
          }),
          expect.objectContaining({
            type: 'tool_execution_terminal',
            outcome: 'aborted',
            reason: 'start_interrupted',
          }),
          expect.objectContaining({ type: 'turn_aborted', turnId: 't-tool-loop-abort' }),
        ]),
      );
      const abortedIndex = lifecycle.findIndex((record) => record.type === 'turn_aborted');
      const firstCompletionIndex = lifecycle.findIndex(
        (record) => record.type === 'host_task_completion',
      );
      expect(abortedIndex).toBeGreaterThanOrEqual(0);
      expect(firstCompletionIndex).toBeGreaterThan(abortedIndex);
      expect(repairEvents).not.toContainEqual(
        expect.objectContaining({ type: 'orphan_tool_results_repaired' }),
      );
    });

    // Orphan repair at Turn start with an abort source.
    it('orphan repair: abort 造孤儿 → 下一 turn 起点写 aborted 内容 + emit source:abort', async () => {
      // Seed an assistant tool_use with abort metadata from a previous Turn.
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [
          { type: 'text', text: 'starting…' },
          { type: 'tool_use', id: 'orphan-1', name: 'echo', input: { msg: 'x' } },
        ],
        abortMeta: { partial: true, stopReason: 'aborted' },
      });

      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'continue' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({ llmClient, sessionManager, onEvent: (e) => events.push(e) });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'retry',
        model: 'test',
        systemPrompt: '',
        turnId: 't-repair-abort',
      });

      // repair emit
      const repairEvent = events.find(e => e.type === 'orphan_tool_results_repaired');
      expect(repairEvent).toBeDefined();
      expect((repairEvent as { count: number; source: string }).count).toBe(1);
      expect((repairEvent as { source: string }).source).toBe('abort');

      // session：assistant(with tool_use) → toolResult(synthetic aborted) → user(retry) → assistant(continue)
      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      const toolResultRecord = records.find(r => r.message.role === 'toolResult');
      expect(toolResultRecord).toBeDefined();
      const trContent = toolResultRecord!.message.content as Array<{ type: string; tool_use_id: string; content: string }>;
      expect(trContent[0]!.tool_use_id).toBe('orphan-1');
      // Content stays neutral; source distinguishes abort from recovery.
      expect(trContent[0]!.content).toBe('[tool call interrupted; session recovered]');
    });

    // Orphan repair for a non-abort recovery source.
    it('orphan repair: 无 abortMeta 孤儿（模拟崩溃恢复）→ 写 recovered 内容 + emit source:recovered', async () => {
      // Seed an orphan assistant tool_use without abort metadata to mimic a crash.
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'crash-1', name: 'echo', input: { msg: 'y' } },
        ],
      });

      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'ok' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const runner = new AgentRunner({ llmClient, sessionManager, onEvent: (e) => events.push(e) });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-repair-recovered',
      });

      const repairEvent = events.find(e => e.type === 'orphan_tool_results_repaired');
      expect(repairEvent).toBeDefined();
      expect((repairEvent as { source: string }).source).toBe('recovered');

      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      const toolResultRecord = records.find(r => r.message.role === 'toolResult');
      const trContent = toolResultRecord!.message.content as Array<{ tool_use_id: string; content: string }>;
      expect(trContent[0]!.content).toBe('[tool call interrupted; session recovered]');
    });

    // Orphan-repair no-op.
    it('orphan repair: 干净 session（无孤儿）→ 不写盘、不 emit', async () => {
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'ok' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ],
      ]);

      const events: AgentEvent[] = [];
      const appendSpy = vi.spyOn(sessionManager, 'appendMessage');

      const runner = new AgentRunner({ llmClient, sessionManager, onEvent: (e) => events.push(e) });
      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-no-orphan',
      });

      // No orphan_tool_results_repaired event is emitted.
      expect(events.find(e => e.type === 'orphan_tool_results_repaired')).toBeUndefined();
      // No toolResult is appended because no real tool_use exists.
      const toolResultCalls = appendSpy.mock.calls.filter(c => (c[1] as { role: string }).role === 'toolResult');
      expect(toolResultCalls).toHaveLength(0);
    });

    // Orphan-repair write failure does not crash the Turn.
    it('orphan repair: write 失败 → log warn，turn 继续启动（不 rethrow）', async () => {
      // Seed an orphan.
      await appendPersistedMessage(sessionManager, {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'x-1', name: 'echo', input: {} }],
      });

      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'still ok' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ],
      ]);

      // Fail appendMessage only for the repair toolResult.
      const originalAppend = sessionManager.appendMessage.bind(sessionManager);
      const appendSpy = vi.spyOn(sessionManager, 'appendMessage').mockImplementation(async (key, msg) => {
        if (msg.role === 'toolResult') {
          throw new Error('disk full');
        }
        return originalAppend(key, msg);
      });

      const runner = new AgentRunner({ llmClient, sessionManager });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-repair-fail',
      });

      // The Turn completes normally.
      expect(result.stopReason).toBe('end_turn');
      expect(result.text).toBe('still ok');
      appendSpy.mockRestore();
    });

    // Persisted-state recovery when writing a partial assistant fails.
    it('orphan repair: partial-assistant 写盘失败 → 磁盘无 assistant → 下轮 repair no-op', async () => {
      const controller = new AbortController();

      // Simulate a disk-full error while writing the assistant.
      const originalAppend = sessionManager.appendMessage.bind(sessionManager);
      const appendSpy = vi.spyOn(sessionManager, 'appendMessage').mockImplementation(async (key, msg) => {
        if (msg.role === 'assistant') {
          throw new Error('disk full');
        }
        return originalAppend(key, msg);
      });

      // First Turn aborts midstream and enters partial-assistant persistence.
      const llmClient1: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          yield { type: 'message_start' };
          yield { type: 'text_delta', text: 'partial' };
          controller.abort();
          if (params.signal?.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
          }
        },
        async chat() { throw new Error('Not used'); },
      };

      const runner1 = new AgentRunner({ llmClient: llmClient1, sessionManager });
      const result1 = await runner1.run({
        sessionId: MAIN_SESSION_ID,
        message: 'hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-partial-fail',
        signal: controller.signal,
      });

      // The section 4 fallback preserves the never-throws abort result.
      expect(result1.stopReason).toBe('aborted');

      // Only the user is persisted, so there is no tool-use orphan.
      const recordsAfterAbort = sessionManager.getMessages(MAIN_SESSION_ID);
      expect(recordsAfterAbort.map(r => r.message.role)).toEqual(['user']);

      appendSpy.mockRestore();

      // Repair is a no-op at the start of the second Turn.
      const events: AgentEvent[] = [];
      const llmClient2 = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'text_delta', text: 'retry' },
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } },
        ],
      ]);
      const runner2 = new AgentRunner({ llmClient: llmClient2, sessionManager, onEvent: (e) => events.push(e) });
      await runner2.run({
        sessionId: MAIN_SESSION_ID,
        message: 'retry',
        model: 'test',
        systemPrompt: '',
        turnId: 't-partial-fail-retry',
      });

      expect(events.find(e => e.type === 'orphan_tool_results_repaired')).toBeUndefined();
    });

    // R2 cumulative usage.
    it('R2 usage 累计: abort 前跑过 3 轮 tool → 返回 usage 累计值，非 0/0', async () => {
      const controller = new AbortController();
      let round = 0;

      // Each chatStream call reports mock usage {100, 50}.
      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          round++;
          yield { type: 'message_start' };
          if (round < 4) {
            // The first three rounds request a tool and continue.
            yield {
              type: 'tool_call',
              call: {
                callId: `tu-${round}`,
                name: 'echo',
                input: { state: 'ready', value: {} },
              },
            };
            yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 100, outputTokens: 50 } };
          } else {
            // The fourth round aborts in the partial-stream branch.
            yield { type: 'text_delta', text: 'partial' };
            controller.abort();
            if (params.signal?.aborted) {
              const err = new Error('aborted');
              err.name = 'AbortError';
              throw err;
            }
          }
        },
        async chat() { throw new Error('Not used'); },
      };

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => ({ content: 'ok' }),
      });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'go',
        model: 'test',
        systemPrompt: '',
        turnId: 't-usage-accum',
        signal: controller.signal,
      });

      expect(result.stopReason).toBe('aborted');
      // Three tool rounds plus zero reported usage from the partial stream.
      expect(result.usage).toEqual({ inputTokens: 300, outputTokens: 150 });
      expect(result.toolRounds).toBe(3);
    });

    // R8 partial tool_use integrity.
    it('R8 partial tool_use: stream 到 tool_use 之前 abort → assistant 内容不含残缺 tool_use', async () => {
      const controller = new AbortController();

      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          yield { type: 'message_start' };
          yield { type: 'text_delta', text: 'thinking…' };
          // Abort before AnthropicClient would yield a complete tool_use.
          controller.abort();
          if (params.signal?.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
          }
        },
        async chat() { throw new Error('Not used'); },
      };

      const runner = new AgentRunner({ llmClient, sessionManager });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-r8',
        signal: controller.signal,
      });

      expect(result.stopReason).toBe('aborted');
      // The assistant record contains text only and no tool_use.
      const records = sessionManager.getMessages(MAIN_SESSION_ID);
      const assistant = records.find(r => r.message.role === 'assistant')!;
      const content = assistant.message.content as Array<{ type: string }>;
      expect(content.every(b => b.type === 'text')).toBe(true);
      expect(content.some(b => b.type === 'tool_use')).toBe(false);
    });

    // R11 isAbortError fallback diagnostics.
    it('R11 fallback: NetworkError + signal.aborted → 走 abort 分支 + log.warn 命中', async () => {
      const controller = new AbortController();
      const agentLogger = (await import('../../platform/logger/index.js')).Logger.get('AgentRunner');
      const warnSpy = vi.spyOn(agentLogger, 'warn');

      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          yield { type: 'message_start' };
          controller.abort();
          // Simulate an SDK that reports NetworkError while the signal is aborted.
          if (params.signal?.aborted) {
            const err = new Error('network broken');
            err.name = 'NetworkError';
            throw err;
          }
        },
        async chat() { throw new Error('Not used'); },
      };

      const runner = new AgentRunner({ llmClient, sessionManager });
      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-r11',
        signal: controller.signal,
      });

      expect(result.stopReason).toBe('aborted');
      // The warning includes errName='NetworkError'.
      const swallowedCall = warnSpy.mock.calls.find(
        c => c[0] === 'non-abort error swallowed by abort fallback',
      );
      expect(swallowedCall).toBeDefined();
      expect((swallowedCall![1] as { errName: string }).errName).toBe('NetworkError');
      warnSpy.mockRestore();
    });

    // A real AbortError does not trigger the fallback warning.
    it('R11 对照组: 真 AbortError 名字 → 不触发 fallback warn log', async () => {
      const controller = new AbortController();
      const agentLogger = (await import('../../platform/logger/index.js')).Logger.get('AgentRunner');
      const warnSpy = vi.spyOn(agentLogger, 'warn');

      const llmClient: ModelInvocationPort = {
        async *chatStream(params: ModelInvocationRequest) {
          yield { type: 'message_start' };
          controller.abort();
          if (params.signal?.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError'; // Matches the primary name predicate.
            throw err;
          }
        },
        async chat() { throw new Error('Not used'); },
      };

      const runner = new AgentRunner({ llmClient, sessionManager });
      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'hi',
        model: 'test',
        systemPrompt: '',
        turnId: 't-r11-ctrl',
        signal: controller.signal,
      });

      const swallowedCall = warnSpy.mock.calls.find(
        c => c[0] === 'non-abort error swallowed by abort fallback',
      );
      expect(swallowedCall).toBeUndefined();
      warnSpy.mockRestore();
    });

    it('does not claim after Abort is observed following Tool execution', async () => {
      const controller = new AbortController();
      const agentLogger = (await import('../../platform/logger/index.js')).Logger.get('AgentRunner');
      const infoSpy = vi.spyOn(agentLogger, 'info');

      // The Tool aborts the Turn before the next safe claim point.
      let round = 0;
      const llmClient = createMockLLMClient([
        [
          { type: 'message_start' },
          { type: 'tool_use', id: 'tu-1', name: 'echo', input: {} },
          { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 3 } },
        ],
      ]);

      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        toolExecutor: async () => {
          round++;
          // Abort after the tool so the next iteration hits the signal check.
          controller.abort();
          return { content: 'ok' };
        },
      });

      await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'go',
        model: 'test',
        systemPrompt: '',
        turnId: 't-pending-steering',
        signal: controller.signal,
        steeringSource: testSteeringSource(vi.fn(() => [])),
      });

      expect(round).toBe(1);
      expect(infoSpy).not.toHaveBeenCalledWith(
        'dropped pending steering on abort',
        expect.anything(),
      );
      infoSpy.mockRestore();
    });

    it('returns aborted when cancellation occurs during the final steering claim', async () => {
      const controller = new AbortController();
      const llmClient = createMockLLMClient([[
        { type: 'message_start' },
        { type: 'text_delta', text: 'done' },
        {
          type: 'message_end',
          stopReason: 'end_turn',
          usage: { inputTokens: 5, outputTokens: 3 },
        },
      ]]);
      const runner = new AgentRunner({ llmClient, sessionManager });

      const result = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'go',
        model: 'test',
        systemPrompt: '',
        turnId: 't-final-steering-abort',
        signal: controller.signal,
        steeringSource: testSteeringSource(() => {
          controller.abort();
          return [];
        }),
      });

      expect(result.stopReason).toBe('aborted');
    });
  });

  describe('budget-aware Compaction integration', () => {
    const budgetedCompaction = {
      enabled: true,
      reserveTokens: 0,
      toolResultContextShare: 0.5,
      toolResultHeadChars: 100,
      toolResultTailChars: 100,
      timeoutSeconds: 30,
    };

    it('propagates actual candidate verification failure after the tighter rewrite without writing a summary', async () => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: `Old question ${'q'.repeat(700)}` });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: `Old answer ${'a'.repeat(700)}` });
      const summaryLimits: number[] = [];
      const llmClient: ModelInvocationPort = {
        async *chatStream(request) {
          summaryLimits.push(request.outputTokenLimit!);
          expect(request.outputTokenLimit).toBeGreaterThan(0);
          expect(request.outputTokenLimit).toBeLessThanOrEqual(200);
          yield { type: 'text_delta', text: 'V'.repeat(4000) };
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 500 } };
        },
        async chat() { throw new Error('Not used'); },
      };
      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (event) => { events.push(event); },
      });

      const failure = await runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'pending short input',
        model: 'test',
        systemPrompt: '',
        turnId: 'verification-failure',
        contextWindowTokens: 4096,
        inputTokenLimit: 200,
        compaction: { ...budgetedCompaction, keepRecentTurns: 0 },
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('Compaction verification failed');
      expect(summaryLimits).toHaveLength(2);
      expect(summaryLimits[1]).toBe(1);
      expect(summaryLimits[0]).toBeGreaterThan(1);
      expect(events.filter(event => event.type === 'compaction_start')).toHaveLength(1);
      expect(events.filter(event => event.type === 'compaction_end')).toHaveLength(0);
      expect(events.find(event => event.type === 'error')?.error).toBe(failure);
      expect(sessionManager.getLastCompactionRecord(MAIN_SESSION_ID)).toBeNull();
      expect(sessionManager.getMessages(MAIN_SESSION_ID)).toHaveLength(2);
    });

    it('keeps refusing zero-retained Runner commits until the remaining S3 settlement is wired', async () => {
      await appendPersistedMessage(sessionManager, { role: 'user', content: `Old question ${'q'.repeat(700)}` });
      await appendPersistedMessage(sessionManager, { role: 'assistant', content: `Old answer ${'a'.repeat(700)}` });
      const anchorAtCommit = sessionManager.getLeafId(MAIN_SESSION_ID);
      const oldIds = new Set(sessionManager.getMessages(MAIN_SESSION_ID).map(record => record.id));
      const llmClient: ModelInvocationPort = {
        async *chatStream() {
          yield { type: 'text_delta', text: 'Tight summary.' };
          yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3 } };
        },
        async chat() { throw new Error('Not used'); },
      };
      const events: AgentEvent[] = [];
      const runner = new AgentRunner({
        llmClient,
        sessionManager,
        onEvent: (event) => { events.push(event); },
      });

      await expect(runner.run({
        sessionId: MAIN_SESSION_ID,
        message: 'pending short input',
        model: 'test',
        systemPrompt: '',
        turnId: 'zero-boundary',
        contextWindowTokens: 4096,
        inputTokenLimit: 300,
        compaction: { ...budgetedCompaction, keepRecentTurns: 1 },
      })).rejects.toThrow('no retained messages');

      expect(events.filter(event => event.type === 'compaction_start')).toHaveLength(1);
      expect(events.filter(event => event.type === 'compaction_end')).toHaveLength(0);
      expect(events.find(event => event.type === 'error')?.error).toBeInstanceOf(Error);
      expect(sessionManager.getLastCompactionRecord(MAIN_SESSION_ID)).toBeNull();
      expect(sessionManager.getMessages(MAIN_SESSION_ID).map(record => record.id))
        .toEqual([...oldIds]);
      expect(sessionManager.getLeafId(MAIN_SESSION_ID)).toBe(anchorAtCommit);
    });
  });
});
