import { PassThrough } from 'node:stream';
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { AgentEvent } from '../../../core/runner/types.js';
import type {
  ChannelRuntimeCapabilities,
  DefaultModelSelection,
  TurnAbortCapability,
} from '../../../core/channel/index.js';
import { CliChannel } from './CliChannel.js';

// Strip ANSI escape sequences so assertions don't fight color codes.
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const CLI_SESSION_ID = '123e4567-e89b-42d3-a456-426614174000';
const MANUAL_PERMISSION = {
  sessionId: CLI_SESSION_ID,
  mode: 'manual' as const,
  changedAt: 1,
};
function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

function makeChannel(approval = false): { channel: CliChannel; captured: () => string } {
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (c: Buffer) => chunks.push(c));
  const channel = new CliChannel({
    input: new PassThrough(),
    output: output as unknown as NodeJS.WritableStream,
    approval,
  });
  return {
    channel,
    captured: () => stripAnsi(Buffer.concat(chunks).toString('utf-8')),
  };
}

describe('CliChannel user_message rendering', () => {
  it('WS-origin message: renders [user @clientp] hello', () => {
    const { channel, captured } = makeChannel();
    const event: AgentEvent = {
      type: 'user_message',
      sessionId: 'main',
      messageId: 'msg-1',
      content: 'hello there',
      originClientId: 'client-prefix-suffix',
      timestamp: Date.now(),
    };
    channel.send(event);
    const out = captured();
    // client id is truncated to 6 chars in the tag
    expect(out).toContain('[user @client]');
    expect(out).toContain('hello there');
  });

  it('null-origin message (CLI / library entry): no output', () => {
    const { channel, captured } = makeChannel();
    channel.send({
      type: 'user_message',
      sessionId: 'main',
      messageId: 'msg-2',
      content: 'from cli',
      originClientId: null,
      timestamp: Date.now(),
    });
    expect(captured()).toBe('');
  });

  it('single attachment: appends (+1 attachment) hint', () => {
    const { channel, captured } = makeChannel();
    channel.send({
      type: 'user_message',
      sessionId: 'main',
      messageId: 'msg-3',
      content: 'look',
      attachmentSummaries: [{ type: 'image', mime: 'image/png', bytes: 1024 }],
      originClientId: 'abcdef123',
      timestamp: Date.now(),
    });
    const out = captured();
    expect(out).toContain('look');
    expect(out).toContain('(+1 attachment)');
  });

  it('multiple attachments: pluralizes to (+N attachments)', () => {
    const { channel, captured } = makeChannel();
    channel.send({
      type: 'user_message',
      sessionId: 'main',
      messageId: 'msg-4',
      content: 'many',
      attachmentSummaries: [
        { type: 'image' },
        { type: 'image' },
        { type: 'other' },
      ],
      originClientId: 'abcdef123',
      timestamp: Date.now(),
    });
    expect(captured()).toContain('(+3 attachments)');
  });

  it('breaks streaming text with a newline before rendering user_message', () => {
    const { channel, captured } = makeChannel();
    channel.send({ type: 'text_delta', sessionId: 'main', turnId: 't1', text: 'streaming...' });
    channel.send({
      type: 'user_message',
      sessionId: 'main',
      messageId: 'msg-5',
      content: 'inject',
      originClientId: 'abcdef123',
      timestamp: Date.now(),
    });
    const out = captured();
    // must contain a newline between the delta and the [user ...] tag
    expect(out).toMatch(/streaming\.\.\.\n\[user @abcdef\] inject/);
  });

  it('never leaks raw attachment bytes/mime into the rendered line', () => {
    const { channel, captured } = makeChannel();
    channel.send({
      type: 'user_message',
      sessionId: 'main',
      messageId: 'msg-6',
      content: 'x',
      attachmentSummaries: [
        { type: 'image', mime: 'image/png', bytes: 999999, name: 'secret.png' },
      ],
      originClientId: 'abcdef123',
      timestamp: Date.now(),
    });
    const out = captured();
    expect(out).not.toContain('secret.png');
    expect(out).not.toContain('999999');
    expect(out).not.toContain('image/png');
  });
});

describe('CliChannel Thinking rendering', () => {
  it('renders Thinking separately and restores normal text output', () => {
    const { channel, captured } = makeChannel();
    const base = { sessionId: 'main', turnId: 't1', requestId: 'r1' };

    channel.send({ ...base, type: 'thinking_start', thinkingId: 'thinking-1' });
    channel.send({
      ...base,
      type: 'thinking_delta',
      thinkingId: 'thinking-1',
      text: 'considering',
    });
    channel.send({
      ...base,
      type: 'thinking_end',
      thinkingId: 'thinking-1',
      text: 'considering',
      status: 'complete',
    });
    channel.send({ ...base, type: 'text_delta', text: 'answer' });

    expect(captured()).toBe('[thinking]\nconsidering\nanswer');
  });
});

describe('CliChannel run completion rendering', () => {
  it('shows a Root Turn-end observation without displaying descendant events', () => {
    const { channel, captured } = makeChannel();
    const event: AgentEvent = {
      type: 'background_executions', sessionId: 'main', turnId: 'turn', requestId: 'request', count: 2,
    };
    channel.send(event);
    channel.send(event, { rootTurnId: 'root', ancestorSessionIds: ['root-session'] });
    expect(captured()).toBe('[at Turn end: 2 background executions still running]\n');
  });

  it('renders a generic notice when the configured Model-call limit is reached', () => {
    const { channel, captured } = makeChannel();

    channel.send({
      type: 'run_end',
      sessionId: CLI_SESSION_ID,
      turnId: 'turn-limit',
      requestId: 'request-limit',
      result: {
        text: 'partial',
        content: [{ type: 'text', text: 'partial' }],
        stopReason: 'max_llm_calls',
        usage: { inputTokens: 10, outputTokens: 5 },
        toolRounds: 2,
      },
    });

    expect(captured()).toContain('[configured model call limit reached]');
  });

  it('does not add the limit notice for normal completion', () => {
    const { channel, captured } = makeChannel();

    channel.send({
      type: 'run_end',
      sessionId: CLI_SESSION_ID,
      turnId: 'turn-complete',
      requestId: 'request-complete',
      result: {
        text: 'done',
        content: [{ type: 'text', text: 'done' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
        toolRounds: 0,
      },
    });

    expect(captured()).not.toContain('model call limit');
  });
});

describe('CliChannel lifecycle', () => {
  it('waits for the configured input readiness gate before opening the prompt', async () => {
    const existingSigIntListeners = process.listeners('SIGINT');
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk));
    let releaseInput!: () => void;
    const interactionReady = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });
    const channel = new CliChannel({ input, output, interactionReady });
    channel.onMessage(async () => undefined);

    try {
      await channel.start();
      await Promise.resolve();
      expect(stripAnsi(Buffer.concat(chunks).toString('utf8'))).not.toContain('> ');

      releaseInput();
      await vi.waitFor(() => {
        expect(stripAnsi(Buffer.concat(chunks).toString('utf8'))).toContain('> ');
      });
    } finally {
      await channel.stop();
      process.removeAllListeners('SIGINT');
      for (const listener of existingSigIntListeners) {
        process.on('SIGINT', listener);
      }
    }
  });

  it('stops cleanly while waiting for input readiness', async () => {
    const existingSigIntListeners = process.listeners('SIGINT');
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk));
    const channel = new CliChannel({
      input: new PassThrough(),
      output,
      interactionReady: new Promise<void>(() => undefined),
    });
    channel.onMessage(async () => undefined);

    try {
      await channel.start();
      await channel.stop();

      await expect(channel.completion).resolves.toEqual({
        outcome: 'closed',
        reason: 'stopped',
      });
      expect(stripAnsi(Buffer.concat(chunks).toString('utf8'))).not.toContain('> ');
    } finally {
      process.removeAllListeners('SIGINT');
      for (const listener of existingSigIntListeners) {
        process.on('SIGINT', listener);
      }
    }
  });

  it('reports readiness before natural input closure settles completion', async () => {
    const existingSigIntListeners = process.listeners('SIGINT');
    const input = new PassThrough();
    const channel = new CliChannel({
      input,
      output: new PassThrough(),
    });
    channel.onMessage(async () => undefined);
    let completed = false;
    void channel.completion.then(() => {
      completed = true;
    });

    try {
      await channel.start();
      await Promise.resolve();
      expect(completed).toBe(false);

      input.end();
      await expect(channel.completion).resolves.toEqual({
        outcome: 'closed',
        reason: 'input_closed',
      });
    } finally {
      await channel.stop();
      process.removeAllListeners('SIGINT');
      for (const listener of existingSigIntListeners) {
        process.on('SIGINT', listener);
      }
    }
  });
});

describe('CliChannel model commands', () => {
  function catalogCapabilities(
    defaultSelection: DefaultModelSelection = {
      state: 'available',
      reference: { providerId: 'relay', modelId: 'model-a' },
    },
    createSession: ChannelRuntimeCapabilities['chatSessions']['createSession'] = async () => ({
      sessionId: CLI_SESSION_ID,
      permission: MANUAL_PERMISSION,
    }),
  ): ChannelRuntimeCapabilities {
    return {
      settings: { execute: async () => { throw new Error('Unexpected Settings action.'); } },
      approvals: { getPending: () => [] },
      backgroundTools: { list: () => [], onChanged: () => () => undefined, abort: async () => false },
      modelCatalog: {
        getSnapshot: async () => ({
          generation: 7,
          defaultSelection,
          providers: [{
            providerId: 'relay',
            displayName: 'Relay <Local>',
            models: [
              {
                modelId: 'model-a',
                displayName: 'Model A',
                capabilities: {
                  reasoning: {
                    thinking: ['on', 'off'],
                    efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
                  },
                },
              },
              {
                modelId: 'model-b',
                displayName: 'Model B',
                capabilities: {
                  reasoning: {
                    thinking: ['off'],
                    efforts: ['none', 'low'],
                  },
                },
              },
              { modelId: ' model/vendor:v1?x=1\n\u0000 ', displayName: 'Opaque\nModel' },
              { modelId: '', displayName: 'Empty ID' },
            ],
          }],
        }),
      },
      abort: {
        querySessionsNeedingAbort: () => [],
        abortTurn: () => ({ aborted: false, dropped: 0 }),
      },
      sandbox: { getMode: () => 'off', onModeChanged: () => () => undefined },
      chatSessions: {
        createSession,
        listSessions: async () => [],
        renameSession: async (sessionId, title) => ({
          sessionId,
          createdAt: 1,
          updatedAt: 1,
          ...(title === null ? {} : { title }),
        }),
        archiveSession: async (sessionId) => ({
          sessionId,
          createdAt: 1,
          updatedAt: 1,
          archivedAt: 1,
        }),
        unarchiveSession: async (sessionId) => ({ sessionId, createdAt: 1, updatedAt: 1 }),
        deleteSession: async () => undefined,
        forkSession: async () => ({
          sessionId: CLI_SESSION_ID,
          createdAt: 1,
          updatedAt: 1,
        }),
        getPermissionMode: () => MANUAL_PERMISSION,
        validatePermissionMode: () => undefined,
        setPermissionMode: ({ sessionId, mode, originClientId }) => ({
          sessionId,
          mode,
          changedAt: 2,
          ...(originClientId ? { changedByClientId: originClientId } : {}),
        }),
        onPermissionModeChanged: () => () => undefined,
      },
      sessionObservation: {
        resolveSession: async (sessionId) => ({
          kind: 'chat',
          sessionId,
          entry: { sessionId, createdAt: 1, updatedAt: 1 },
        }),
        getHistory: async ({ sessionId }) => ({
          sessionId, items: [], nextCursor: null, hasMore: false,
        }),
      },
    };
  }

  async function startInteractive(
    defaultSelection?: DefaultModelSelection,
    capabilityOverride?: ChannelRuntimeCapabilities,
    approval = false,
  ) {
    const existingSigIntListeners = process.listeners('SIGINT');
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk));
    const handler = vi.fn(async () => undefined);
    const channel = new CliChannel({ input, output, approval });
    channel.bindRuntimeCapabilities(capabilityOverride ?? catalogCapabilities(defaultSelection));
    channel.onMessage(handler);
    await channel.start();
    return {
      channel,
      input,
      handler,
      captured: () => stripAnsi(Buffer.concat(chunks).toString('utf-8')),
      async close() {
        input.end();
        await channel.completion;
        await channel.stop();
        process.removeAllListeners('SIGINT');
        for (const listener of existingSigIntListeners) process.on('SIGINT', listener);
      },
    };
  }

  async function waitForOrdinaryPrompt(channel: CliChannel): Promise<void> {
    await vi.waitFor(() => expect(
      (channel as unknown as { pendingPromptKind?: string }).pendingPromptKind,
    ).toBe('ordinary'));
  }

  it('lists grouped models, marks default/override, and keeps commands out of Runtime', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/models\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('Relay <Local> (relay)'));
      expect(fixture.captured()).toContain('Model A (model-a) [default]');

      fixture.input.write('/model relay "model-b"\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('override set to relay/model-b'));
      fixture.input.write('/models\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('Model B (model-b) [override]'));
      fixture.input.write('hello\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'hello',
        modelReference: { providerId: 'relay', modelId: 'model-b' },
      }));
      expect(fixture.handler).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it('selects an arbitrary opaque Model ID from JSON without mutating it', async () => {
    const modelId = ' model/vendor:v1?x=1\n\u0000 ';
    const fixture = await startInteractive();
    try {
      fixture.input.write('/models\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('Opaque\\u000aModel'));
      expect(fixture.captured()).toContain(JSON.stringify(modelId));

      fixture.input.write(`/model relay ${JSON.stringify(modelId)}\n`);
      await vi.waitFor(() => expect(fixture.captured()).toContain('override set'));
      fixture.input.write('hello\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'hello',
        modelReference: { providerId: 'relay', modelId },
      }));
    } finally {
      await fixture.close();
    }
  });

  it('selects an empty string Model ID through the JSON command grammar', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/model relay ""\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('override set to relay/""'));
      fixture.input.write('hello\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'hello',
        modelReference: { providerId: 'relay', modelId: '' },
      }));
    } finally {
      await fixture.close();
    }
  });

  it('shows unavailable default, rejects unknown selection, and clears override', async () => {
    const fixture = await startInteractive({
      state: 'unavailable',
      reference: { providerId: 'missing', modelId: 'gone' },
      reason: 'provider_unregistered',
    });
    try {
      fixture.input.write('/model\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        'Runtime default (missing/gone, unavailable) [current]',
      ));
      fixture.input.write('\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[model] unchanged.'));

      fixture.input.write('/model relay "missing"\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('is not in generation 7'));
      fixture.input.write('/model relay "model-a"\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('override set to relay/model-a'));
      fixture.input.write('/model default\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('override cleared'));
      expect(fixture.handler).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('reuses presentation within 60 seconds and refreshes immediately after a missing-model event', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const { channel } = makeChannel();
      const capabilities = catalogCapabilities();
      const reads = vi.spyOn(capabilities.modelCatalog, 'getSnapshot');
      channel.bindRuntimeCapabilities(capabilities);
      const commands = channel as unknown as { handleModelCommand(input: string): Promise<boolean> };
      await commands.handleModelCommand('/models');
      now.mockReturnValue(59_999);
      await commands.handleModelCommand('/models');
      expect(reads).toHaveBeenCalledTimes(1);
      now.mockReturnValue(60_000);
      await commands.handleModelCommand('/models');
      expect(reads).toHaveBeenCalledTimes(2);
      await channel.send({
        type: 'error', sessionId: CLI_SESSION_ID, requestId: 'request', turnId: 'turn',
        error: new Error('gone'), category: 'model_not_found',
      });
      expect(reads).toHaveBeenCalledTimes(3);
    } finally { now.mockRestore(); }
  });

  it('recovers after a synchronous catalog failure once the presentation interval expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const capabilities = catalogCapabilities();
    const reads = vi.spyOn(capabilities.modelCatalog, 'getSnapshot')
      .mockImplementationOnce(() => { throw new Error('Runtime not ready'); });
    const fixture = await startInteractive(undefined, capabilities);
    try {
      fixture.input.write('/models\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('Runtime Model Catalog query failed.'));
      now.mockReturnValue(60_000);
      fixture.input.write('/models\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('Relay <Local> (relay)'));
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      await fixture.close();
    }
  });

  it('rechecks a stale override before ordinary input', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    let current = (await catalogCapabilities().modelCatalog.getSnapshot());
    const capabilities = catalogCapabilities();
    capabilities.modelCatalog.getSnapshot = async () => current;
    const fixture = await startInteractive(undefined, capabilities);
    try {
      fixture.input.write('/model relay "model-b"\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('override set to relay/model-b'));

      current = { ...current, generation: 8, providers: [] };
      now.mockReturnValue(60_000);
      fixture.input.write('must not dispatch\n');

      await vi.waitFor(() => expect(fixture.captured()).toContain(
        '[model unavailable] relay/model-b is not in the current Catalog.',
      ));
      expect(fixture.handler).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
      await fixture.close();
    }
  });

  it('reports local unavailability when capabilities are not bound', async () => {
    const { channel, captured } = makeChannel();
    const handled = (channel as unknown as {
      handleModelCommand(input: string): Promise<boolean>;
    }).handleModelCommand('/models');
    await expect(handled).resolves.toBe(true);
    expect(captured()).toContain('Runtime Model Catalog is not bound');
  });

  it('creates one Session only when the first ordinary message is sent', async () => {
    const createSession = vi.fn(async () => ({
      sessionId: CLI_SESSION_ID,
      permission: MANUAL_PERMISSION,
    }));
    const fixture = await startInteractive(undefined, catalogCapabilities(undefined, createSession));
    try {
      fixture.input.write('/models\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('Relay <Local> (relay)'));
      expect(createSession).not.toHaveBeenCalled();

      fixture.input.write('first\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'first',
      }));
      fixture.input.write('second\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'second',
      }));
      expect(createSession).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it('supports create, first send, list/get/select, rename, and delete', async () => {
    let entry = {
      sessionId: CLI_SESSION_ID,
      createdAt: 1,
      updatedAt: 2,
      title: 'First message',
    };
    const createSession = vi.fn(async () => ({
      sessionId: CLI_SESSION_ID,
      permission: MANUAL_PERMISSION,
    }));
    const listSessions = vi.fn(async () => [entry]);
    const resolveSession = vi.fn(async () => ({
      kind: 'chat' as const,
      sessionId: entry.sessionId,
      entry,
    }));
    const renameSession = vi.fn(async (_sessionId: string, title: string | null) => {
      entry = {
        ...entry,
        updatedAt: 3,
        title: title ?? '',
      };
      return entry;
    });
    const deleteSession = vi.fn(async () => undefined);
    const baseCapabilities = catalogCapabilities(undefined, createSession);
    const getHistory = vi.fn(baseCapabilities.sessionObservation.getHistory);
    const runtimeCapabilities: ChannelRuntimeCapabilities = {
      ...baseCapabilities,
      chatSessions: {
        ...baseCapabilities.chatSessions,
        listSessions,
        renameSession,
        deleteSession,
      },
      sessionObservation: {
        ...baseCapabilities.sessionObservation,
        resolveSession,
        getHistory,
      },
    };
    const fixture = await startInteractive(undefined, runtimeCapabilities);
    try {
      fixture.input.write('First message\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'First message',
      }));

      fixture.input.write('/sessions\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        `${CLI_SESSION_ID} [current] First message`,
      ));
      fixture.input.write('/session new\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        '[session] new; the first message will create it.',
      ));
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(getHistory).not.toHaveBeenCalled();

      fixture.input.write(`/session use ${CLI_SESSION_ID}\n`);
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        `[session] current ${CLI_SESSION_ID} First message.`,
      ));
      fixture.input.write('/session\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select session]'));
      fixture.input.write('\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[session] unchanged.'));
      fixture.input.write('/session rename "Renamed"\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        `[session] renamed ${CLI_SESSION_ID} Renamed.`,
      ));
      fixture.input.write('/session delete\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        `[session] deleted ${CLI_SESSION_ID}.`,
      ));

      expect(listSessions).toHaveBeenCalledTimes(2);
      expect(getHistory).toHaveBeenCalledTimes(1);
      expect(renameSession).toHaveBeenCalledWith(CLI_SESSION_ID, 'Renamed');
      expect(deleteSession).toHaveBeenCalledWith(CLI_SESSION_ID);
      expect(fixture.handler).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it('shows permission mode, strongly confirms Allow All, and switches back to manual', async () => {
    let mode: 'manual' | 'smart' | 'allow_all' = 'manual';
    const baseCapabilities = catalogCapabilities();
    const setPermissionMode = vi.fn(({ sessionId, mode: nextMode }: {
      sessionId: string;
      mode: 'manual' | 'smart' | 'allow_all';
    }) => {
      mode = nextMode;
      return { sessionId, mode, changedAt: 2 };
    });
    const fixture = await startInteractive(undefined, {
      ...baseCapabilities,
      chatSessions: {
        ...baseCapabilities.chatSessions,
        getPermissionMode: (sessionId) => ({ sessionId, mode, changedAt: 1 }),
        setPermissionMode,
      },
    });
    try {
      fixture.input.write('create me\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledTimes(1));

      fixture.input.write('/permission\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select permission]'));
      expect(fixture.captured()).toContain('manual (individual approvals required) [current]');
      fixture.input.write('\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[permission] unchanged.'));

      fixture.input.write('/permission allow_all\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        'every non-denied tool without asking',
      ));
      expect(setPermissionMode).not.toHaveBeenCalled();
      fixture.input.write('ALLOW ALL\n');
      await vi.waitFor(() => expect(setPermissionMode).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        mode: 'allow_all',
      }));
      expect(fixture.captured()).toContain('Allow all for this Session');

      fixture.input.write('/permission manual\n');
      await vi.waitFor(() => expect(setPermissionMode).toHaveBeenLastCalledWith({
        sessionId: CLI_SESSION_ID,
        mode: 'manual',
      }));
      expect(fixture.captured()).toContain('individual approvals required');
      fixture.input.write('/permission smart\n');
      await vi.waitFor(() => expect(setPermissionMode).toHaveBeenLastCalledWith({
        sessionId: CLI_SESSION_ID, mode: 'smart',
      }));
      expect(fixture.captured()).toContain('review Exec; retain other Tool permissions');
    } finally {
      await fixture.close();
    }
  });

  it('renders grouped help without dispatching a message', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/help\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[help]'));
      expect(fixture.captured()).toContain('Model');
      expect(fixture.captured()).toContain('Reasoning');
      expect(fixture.captured()).toContain('Sessions');
      expect(fixture.captured()).toContain('Permissions');
      expect(fixture.captured()).toContain('Ctrl+C');
      expect(fixture.handler).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('supports numbered Model, Thinking, and effort selectors', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/model\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select model]'));
      fixture.input.write('2\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        'override set to relay/model-a',
      ));

      fixture.input.write('/thinking\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select thinking]'));
      fixture.input.write('2\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[thinking] on'));

      fixture.input.write('/effort\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select effort]'));
      fixture.input.write('6\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[effort] high'));

      fixture.input.write('hello\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'hello',
        modelReference: { providerId: 'relay', modelId: 'model-a' },
        reasoning: { thinking: 'on', effort: 'high' },
      }));
    } finally {
      await fixture.close();
    }
  });

  it('supports direct reasoning commands and reports combined status', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/thinking off\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[thinking] off'));
      fixture.input.write('/effort none\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[effort] none'));
      fixture.input.write('/reasoning\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[reasoning]'));
      expect(fixture.captured()).toContain('Model: relay/model-a');
      expect(fixture.captured()).toContain('Thinking: off');
      expect(fixture.captured()).toContain('Effort: none');

      fixture.input.write('hello\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'hello',
        reasoning: { thinking: 'off', effort: 'none' },
      }));
    } finally {
      await fixture.close();
    }
  });

  it('rejects invalid and unsupported reasoning selections without mutation', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/effort none\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[effort] none'));
      fixture.input.write('/thinking on\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        'thinking=on cannot be combined with effort=none',
      ));

      fixture.input.write('/model relay "model-b"\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        'override set to relay/model-b',
      ));
      fixture.input.write('/thinking on\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        'on is not supported by the effective Model',
      ));

      fixture.input.write('/reasoning\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('Model: relay/model-b'));
      expect(fixture.captured()).toContain('Thinking: default');
      expect(fixture.captured()).toContain('Effort: none');
      expect(fixture.handler).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('reconciles stale reasoning selections before dispatch', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const capabilities = catalogCapabilities();
    let snapshot = (await capabilities.modelCatalog.getSnapshot());
    capabilities.modelCatalog.getSnapshot = async () => snapshot;
    const fixture = await startInteractive(undefined, capabilities);
    try {
      fixture.input.write('/thinking on\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[thinking] on'));
      fixture.input.write('/effort high\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[effort] high'));

      snapshot = {
        ...snapshot,
        generation: 8,
        providers: snapshot.providers.map((provider) => ({
          ...provider,
          models: provider.models.map((model) => ({
            ...model,
            capabilities: undefined,
          })),
        })),
      };
      now.mockReturnValue(60_000);
      fixture.input.write('after catalog change\n');

      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'after catalog change',
      }));
      expect(fixture.captured()).toContain('thinking reset from on to default');
      expect(fixture.captured()).toContain('effort reset from high to default');
    } finally {
      now.mockRestore();
      await fixture.close();
    }
  });

  it('cancels or rejects numbered selection without changing the Model', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/model\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select model]'));
      fixture.input.write('\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[model] unchanged.'));

      fixture.input.write('/model\n');
      await vi.waitFor(() => {
        const matches = fixture.captured().match(/\[select model\]/g) ?? [];
        expect(matches).toHaveLength(2);
      });
      fixture.input.write('99\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        '[model error] Selection is out of range.',
      ));

      fixture.input.write('/model\n');
      await vi.waitFor(() => {
        const matches = fixture.captured().match(/\[select model\]/g) ?? [];
        expect(matches).toHaveLength(3);
      });
      fixture.input.write('not-a-number\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        '[model error] Selection must be a listed number.',
      ));

      fixture.input.write('hello\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'hello',
      }));
    } finally {
      await fixture.close();
    }
  });

  it('lets an Approval preempt a selector and resumes ordinary input afterward', async () => {
    const fixture = await startInteractive(undefined, undefined, true);
    const responseHandler = vi.fn();
    fixture.channel.interaction?.onInteractionResponse(responseHandler);
    try {
      fixture.input.write('/model\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select model]'));

      expect(fixture.channel.interaction?.sendInteractionRequest({
        id: 'approval-selector',
        kind: 'approval',
        callId: 'call-selector',
        toolName: 'write_file',
        executionId: `execution-${'call-selector'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: { path: 'example.txt' } }],
        sessionId: CLI_SESSION_ID,
        turnId: 'turn-selector',
      })).toEqual({ status: 'accepted' });
      await vi.waitFor(() => expect(fixture.captured()).toContain('approve? (y/n)>'));
      fixture.input.write('y\n');

      await vi.waitFor(() => expect(responseHandler).toHaveBeenCalledWith({
        id: 'approval-selector',
        kind: 'approval',
        outcome: 'submitted',
        decision: 'allow',
      }));
      fixture.input.write('hello\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'hello',
      }));
      expect(fixture.captured()).not.toContain('[error]');
    } finally {
      await fixture.close();
    }
  });

  it('selects a Session from the picker and renders safe bounded recent history', async () => {
    const baseCapabilities = catalogCapabilities();
    const getHistory = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      items: [
        {
          entryId: 'entry-1',
          turnId: 'turn-1',
          timestamp: '2026-10-08T00:00:00.000Z',
          role: 'user' as const,
          content: 'first user message',
        },
        {
          entryId: 'child-copy', sourceSessionId: 'child', sourceEntryId: 'child-source',
          turnId: 'child-turn', timestamp: '2026-10-08T00:00:00.500Z',
          role: 'assistant' as const, content: 'descendant content must not impersonate the parent',
        },
        {
          entryId: 'entry-2',
          turnId: 'turn-1',
          timestamp: '2026-10-08T00:00:01.000Z',
          role: 'assistant' as const,
          content: [
            { type: 'text' as const, text: 'assistant answer' },
            {
              type: 'thinking' as const,
              id: 'thinking-1',
              text: 'private reasoning',
              status: 'complete' as const,
            },
            {
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                media_type: 'image/png',
                data: 'SECRET_BASE64',
              },
              dimensions: { width: 640, height: 480 },
            },
          ],
        },
      ],
      nextCursor: 'entry-1',
      hasMore: true,
    }));
    const fixture = await startInteractive(undefined, {
      ...baseCapabilities,
      chatSessions: {
        ...baseCapabilities.chatSessions,
        listSessions: async () => [{
          sessionId: CLI_SESSION_ID,
          createdAt: 1,
          updatedAt: 2,
          title: 'Existing',
        }],
      },
      sessionObservation: {
        ...baseCapabilities.sessionObservation,
        resolveSession: async (sessionId) => ({
          kind: 'chat',
          sessionId,
          entry: { sessionId, createdAt: 1, updatedAt: 2, title: 'Existing' },
        }),
        getHistory,
      },
    });
    try {
      fixture.input.write('/session\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select session]'));
      fixture.input.write('2\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[Recent session history]'));

      const output = fixture.captured();
      expect(getHistory).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        limit: 20,
      });
      expect(output.indexOf('first user message')).toBeLessThan(
        output.indexOf('assistant answer'),
      );
      expect(output).toContain('[Earlier session history not shown]');
      expect(output).toContain('[thinking: complete] private reasoning');
      expect(output).toContain('[image: image/png 640x480]');
      expect(output).not.toContain('SECRET_BASE64');
      expect(output).not.toContain('descendant content must not impersonate the parent');
      expect(fixture.handler).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('bounds history output and preserves the newest records', async () => {
    const baseCapabilities = catalogCapabilities();
    const items = Array.from({ length: 20 }, (_, index) => ({
      entryId: `entry-${index}`,
      turnId: `turn-${index}`,
      timestamp: '2026-10-08T00:00:00.000Z',
      role: 'assistant' as const,
      content: Array.from(
        { length: 20 },
        (_line, line) => `record-${index}-line-${line}`,
      ).join('\n'),
    }));
    const fixture = await startInteractive(undefined, {
      ...baseCapabilities,
      sessionObservation: {
        ...baseCapabilities.sessionObservation,
        getHistory: async ({ sessionId }) => ({
          sessionId,
          items,
          nextCursor: null,
          hasMore: false,
        }),
      },
    });
    try {
      fixture.input.write(`/session use ${CLI_SESSION_ID}\n`);
      await vi.waitFor(() => expect(fixture.captured()).toContain('record-19-line-19'));
      const output = fixture.captured();
      expect(output).toContain('[Earlier session history not shown]');
      expect(output).toContain('record-19-line-0');
      expect(output).not.toContain('record-0-line-0');
    } finally {
      await fixture.close();
    }
  });

  it('keeps a selected Session active when recent history cannot be displayed', async () => {
    const baseCapabilities = catalogCapabilities();
    const fixture = await startInteractive(undefined, {
      ...baseCapabilities,
      sessionObservation: {
        ...baseCapabilities.sessionObservation,
        getHistory: async () => {
          throw new Error('history offline');
        },
      },
    });
    try {
      fixture.input.write(`/session use ${CLI_SESSION_ID}\n`);
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        'Unable to display recent history: history offline',
      ));
      fixture.input.write('continue here\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'continue here',
      }));
    } finally {
      await fixture.close();
    }
  });

  it('suspends ordinary input during a Turn and resumes with a fresh prompt', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('partial input');
      fixture.channel.send({
        type: 'run_start',
        sessionId: CLI_SESSION_ID,
        turnId: 'external-turn',
        requestId: 'external-request',
      });
      await vi.waitFor(() => expect(fixture.captured()).toContain(
        '[input paused while a Turn is running; Ctrl+C to abort]',
      ));

      fixture.input.write('must not dispatch\n');
      fixture.channel.send({
        type: 'text_delta',
        sessionId: CLI_SESSION_ID,
        turnId: 'external-turn',
        text: 'streaming answer',
      });
      await vi.waitFor(() => expect(fixture.captured()).toContain('streaming answer'));
      expect(fixture.handler).not.toHaveBeenCalled();

      fixture.channel.send({
        type: 'run_end',
        sessionId: CLI_SESSION_ID,
        turnId: 'external-turn',
        requestId: 'external-request',
        result: {
          text: 'streaming answer',
          content: [{ type: 'text', text: 'streaming answer' }],
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 },
          toolRounds: 0,
        },
      });
      await waitForOrdinaryPrompt(fixture.channel);
      fixture.input.write('after idle\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'after idle',
      }));
      expect(fixture.handler).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it('waits for the final unique Turn to end before accepting input', async () => {
    const fixture = await startInteractive();
    const start = (turnId: string) => fixture.channel.send({
      type: 'run_start' as const,
      sessionId: CLI_SESSION_ID,
      turnId,
      requestId: `request-${turnId}`,
    });

    const end = (turnId: string) => fixture.channel.send({
      type: 'run_end' as const,
      sessionId: CLI_SESSION_ID,
      turnId,
      requestId: `request-${turnId}`,
      result: {
        text: '',
        content: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
        toolRounds: 0,
      },
    });
    try {
      start('turn-a');
      start('turn-a');
      start('turn-b');
      end('missing-turn');
      end('turn-a');
      fixture.input.write('too early\n');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fixture.handler).not.toHaveBeenCalled();

      end('turn-b');
      await waitForOrdinaryPrompt(fixture.channel);
      fixture.input.write('after all turns\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'after all turns',
      }));
      expect(fixture.handler).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it('does not use descendant run lifecycle to lock root input or show a root call-limit warning', async () => {
    const fixture = await startInteractive();
    const routing = { rootTurnId: 'root-turn', ancestorSessionIds: [CLI_SESSION_ID] };
    try {
      fixture.channel.send({
        type: 'run_start', sessionId: 'child', turnId: 'child-turn', requestId: 'request',
      }, routing);
      await waitForOrdinaryPrompt(fixture.channel);
      fixture.input.write('root remains usable\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID, message: 'root remains usable',
      }));
      fixture.channel.send({
        type: 'run_end', sessionId: 'child', turnId: 'child-turn', requestId: 'request',
        result: { text: '', content: [], stopReason: 'max_llm_calls',
          usage: { inputTokens: 0, outputTokens: 0 }, toolRounds: 0 },
      }, routing);
      expect(fixture.captured()).not.toContain('[configured model call limit reached]');
    } finally {
      await fixture.close();
    }
  });

  it('does not apply a selector choice after a Turn suspends it', async () => {
    const fixture = await startInteractive();
    try {
      fixture.input.write('/model\n');
      await vi.waitFor(() => expect(fixture.captured()).toContain('[select model]'));
      fixture.channel.send({
        type: 'run_start',
        sessionId: CLI_SESSION_ID,
        turnId: 'selector-turn',
        requestId: 'selector-request',
      });
      fixture.input.write('3\n');
      fixture.channel.send({
        type: 'run_end',
        sessionId: CLI_SESSION_ID,
        turnId: 'selector-turn',
        requestId: 'selector-request',
        result: {
          text: '',
          content: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        },
      });
      await waitForOrdinaryPrompt(fixture.channel);
      fixture.input.write('after selector\n');

      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'after selector',
      }));
      expect(fixture.handler).not.toHaveBeenCalledWith(expect.objectContaining({
        modelReference: { providerId: 'relay', modelId: 'model-b' },
      }));
    } finally {
      await fixture.close();
    }
  });

  it('allows Approval while busy without reopening ordinary input early', async () => {
    const fixture = await startInteractive(undefined, undefined, true);
    const responseHandler = vi.fn();
    fixture.channel.interaction?.onInteractionResponse(responseHandler);
    try {
      fixture.channel.send({
        type: 'run_start',
        sessionId: CLI_SESSION_ID,
        turnId: 'approval-turn',
        requestId: 'approval-request',
      });
      expect(fixture.channel.interaction?.sendInteractionRequest({
        id: 'approval-busy',
        kind: 'approval',
        callId: 'call-busy',
        toolName: 'write_file',
        executionId: `execution-${'call-busy'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: { path: 'busy.txt' } }],
        sessionId: CLI_SESSION_ID,
        turnId: 'approval-turn',
      })).toEqual({ status: 'accepted' });
      await vi.waitFor(() => expect(fixture.captured()).toContain('approve? (y/n)>'));
      fixture.input.write('y\n');
      await vi.waitFor(() => expect(responseHandler).toHaveBeenCalledWith({
        id: 'approval-busy',
        kind: 'approval',
        outcome: 'submitted',
        decision: 'allow',
      }));

      fixture.input.write('still busy\n');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fixture.handler).not.toHaveBeenCalled();

      fixture.channel.send({
        type: 'run_end',
        sessionId: CLI_SESSION_ID,
        turnId: 'approval-turn',
        requestId: 'approval-request',
        result: {
          text: '',
          content: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        },
      });
      await waitForOrdinaryPrompt(fixture.channel);
      fixture.input.write('after approval turn\n');
      await vi.waitFor(() => expect(fixture.handler).toHaveBeenCalledWith({
        sessionId: CLI_SESSION_ID,
        message: 'after approval turn',
      }));
    } finally {
      await fixture.close();
    }
  });

  it('releases an idle waiter when the Channel stops', async () => {
    const fixture = await startInteractive();
    fixture.channel.send({
      type: 'run_start',
      sessionId: CLI_SESSION_ID,
      turnId: 'never-finishes',
      requestId: 'never-finishes-request',
    });

    await fixture.channel.stop();
    await expect(fixture.channel.completion).resolves.toEqual({
      outcome: 'closed',
      reason: 'stopped',
    });
    fixture.input.end();
  });
});

describe('CliChannel approval lifecycle', () => {
  function approvalFixture(enabled = true) {
    const { channel, captured } = makeChannel(enabled);
    let questionSignal: AbortSignal | undefined;
    let answerQuestion: ((answer: string) => void) | undefined;
    const redrawPrompt = vi.fn();
    (channel as unknown as {
      rl: {
        question(
          prompt: string,
          options: { signal: AbortSignal },
          callback: (answer: string) => void,
        ): void;
        prompt(preserveCursor?: boolean): void;
      };
    }).rl = {
      question(_prompt, options, callback) {
        questionSignal = options.signal;
        answerQuestion = callback;
      },
      prompt: redrawPrompt,
    };
    const responseHandler = vi.fn();
    channel.interaction.onInteractionResponse(responseHandler);
    const request = {
      id: 'approval-1',
      kind: 'approval' as const,
      callId: 'call-1',
      toolName: 'write_file',
      executionId: `execution-${'call-1'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
      sessionId: 'main',
      turnId: 'turn-1',
    };
    return {
      channel,
      captured,
      request,
      responseHandler,
      redrawPrompt,
      signal: () => questionSignal,
      answer: (value: string) => answerQuestion?.(value),
    };
  }

  it('cancels the underlying readline question when approval closes', async () => {
    const { channel, request, responseHandler, signal, answer } = approvalFixture();

    expect(channel.interaction.sendInteractionRequest(request)).toEqual({ status: 'accepted' });
    expect(signal()?.aborted).toBe(false);

    channel.interaction.sendInteractionClosed(request, {
      code: 'aborted',
      message: 'Turn aborted.',
    });
    expect(signal()?.aborted).toBe(true);
    answer('y');
    await Promise.resolve();
    expect(responseHandler).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { originChannelId: 'cli' },
    { originChannelId: 'cli', originClientId: 'disconnected-client' },
    { originClientId: 'other-client' },
  ])('accepts eligible approval source context without requiring an Origin Client: %j', (origin) => {
    const { channel, request, signal } = approvalFixture();
    expect(channel.interaction.sendInteractionRequest({ ...request, ...origin }))
      .toEqual({ status: 'accepted' });
    channel.interaction.sendInteractionClosed(request, { code: 'approved', source: 'user' });
    expect(signal()?.aborted).toBe(true);
  });

  it('rejects other Origin Channels and disabled Approval without opening a prompt', () => {
    const enabled = approvalFixture();
    const disabled = approvalFixture(false);
    expect(enabled.channel.interaction.canAcceptApproval?.({})).toBe(true);
    expect(enabled.channel.interaction.canAcceptApproval?.({ originChannelId: 'websocket' })).toBe(false);
    expect(disabled.channel.interaction.canAcceptApproval?.({})).toBe(false);
    expect(enabled.channel.interaction.sendInteractionRequest({
      ...enabled.request, originChannelId: 'websocket',
    })).toEqual({ status: 'unavailable', reason: 'delivery_failed' });
    expect(disabled.channel.interaction.sendInteractionRequest(disabled.request))
      .toEqual({ status: 'unavailable', reason: 'delivery_failed' });
    expect(enabled.signal()).toBeUndefined();
    expect(disabled.signal()).toBeUndefined();
    expect(enabled.captured()).toBe('');
    expect(disabled.captured()).toBe('');
  });

  it('explicitly rejects unsupported interaction kinds without presenting closure', () => {
    const { channel, captured } = approvalFixture(false);
    const request = {
      id: 'select-1', kind: 'select' as const,
      sessionId: 'main', turnId: 'turn-1', options: [],
    };
    expect(channel.interaction.sendInteractionRequest(request))
      .toEqual({ status: 'unavailable', reason: 'delivery_failed' });
    channel.interaction.sendInteractionClosed(request, {
      code: 'approval_unavailable', message: 'Delivery failed.',
    });
    expect(captured()).toBe('');
  });

  it('prompts concurrent requests FIFO and keeps answered IDs until their own closure', async () => {
    const { channel, request, signal, answer, responseHandler, captured, redrawPrompt } = approvalFixture();
    const second = { ...request, id: 'approval-2' };
    expect(channel.interaction.sendInteractionRequest(request)).toEqual({ status: 'accepted' });
    expect(captured()).toContain('(1 pending)');
    const firstSignal = signal();
    expect(channel.interaction.sendInteractionRequest(second)).toEqual({ status: 'accepted' });
    expect(signal()).toBe(firstSignal);
    expect(captured()).toContain('[approval] pending: 2');
    expect(redrawPrompt).toHaveBeenLastCalledWith(true);
    answer('y');
    await vi.waitFor(() => expect(signal()).not.toBe(firstSignal));
    expect(responseHandler).toHaveBeenNthCalledWith(1, {
      id: request.id, kind: 'approval', outcome: 'submitted', decision: 'allow',
    });
    const secondSignal = signal();
    channel.interaction.sendInteractionClosed(request, { code: 'approved', source: 'user' });
    expect(secondSignal?.aborted).toBe(false);
    expect(captured()).toContain('[approval] closed (approved) [approval-1] (1 pending)');
    answer('n');
    await vi.waitFor(() => expect(responseHandler).toHaveBeenCalledTimes(2));
    expect(responseHandler).toHaveBeenNthCalledWith(2, {
      id: second.id, kind: 'approval', outcome: 'submitted', decision: 'deny',
    });
    channel.interaction.sendInteractionClosed(second, { code: 'user_denied', message: 'User denied.' });
    expect(captured()).toContain('[approval] closed (user_denied) [approval-2] (0 pending)');
  });

  it('queues concurrent requests and closing a queued request does not interrupt the active prompt', async () => {
    const { channel, request, signal, answer, responseHandler, captured } = approvalFixture();
    const concurrent = { ...request, id: 'approval-2' };
    expect(channel.interaction.sendInteractionRequest(request)).toEqual({ status: 'accepted' });
    expect(channel.interaction.sendInteractionRequest(concurrent))
      .toEqual({ status: 'accepted' });
    channel.interaction.sendInteractionClosed(concurrent, {
      code: 'aborted', message: 'Execution ended.',
    });
    expect(signal()?.aborted).toBe(false);
    expect(captured()).toContain('[approval] pending: 2');
    expect(captured()).toContain('[approval] closed (aborted) [approval-2] (1 pending)');

    channel.send({
      type: 'run_start', sessionId: request.sessionId,
      turnId: request.turnId, requestId: 'busy-turn',
    });
    channel.interaction.sendInteractionClosed(request, { code: 'user_denied', message: 'User denied.' });
    expect(signal()?.aborted).toBe(true);
    expect(captured()).toContain('[approval] closed (user_denied) [approval-1]');
    answer('y');
    await Promise.resolve();
    expect(responseHandler).not.toHaveBeenCalled();
  });
});

// ── Ctrl+C / abort（core-abort-spec.md §12）─────────────────────────

describe('CliChannel Ctrl+C / abort handling', () => {
  // Invoke the private handler through a test bridge instead of triggering
  // Vitest's process-wide SIGINT listeners. This covers only the behavior matrix.
  type CliChannelInternal = { handleSigInt(): void };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeCapabilities(
    partial: Partial<TurnAbortCapability> = {},
  ): {
    capabilities: ChannelRuntimeCapabilities;
    abortTurn: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
  } {
    const abortTurn = vi.fn(
      partial.abortTurn ?? (() => ({ aborted: false, dropped: 0 })),
    );
    const query = vi.fn(partial.querySessionsNeedingAbort ?? (() => []));
    return {
      capabilities: {
        settings: { execute: async () => { throw new Error('Unexpected Settings action.'); } },
        approvals: { getPending: () => [] },
        backgroundTools: { list: () => [], onChanged: () => () => undefined, abort: async () => false },
        modelCatalog: {
          getSnapshot: async () => ({
            generation: 1,
            defaultSelection: { state: 'unset' },
            providers: [],
          }),
        },
        abort: { querySessionsNeedingAbort: query, abortTurn },
        sandbox: { getMode: () => 'off', onModeChanged: () => () => undefined },
        chatSessions: {
          createSession: async () => ({
            sessionId: CLI_SESSION_ID,
            permission: MANUAL_PERMISSION,
          }),
          listSessions: async () => [],
          renameSession: async (sessionId, title) => ({
            sessionId,
            createdAt: 1,
            updatedAt: 1,
            ...(title === null ? {} : { title }),
          }),
          archiveSession: async (sessionId) => ({
            sessionId,
            createdAt: 1,
            updatedAt: 1,
            archivedAt: 1,
          }),
          unarchiveSession: async (sessionId) => ({ sessionId, createdAt: 1, updatedAt: 1 }),
          deleteSession: async () => undefined,
          forkSession: async () => ({
            sessionId: CLI_SESSION_ID,
            createdAt: 1,
            updatedAt: 1,
          }),
          getPermissionMode: () => MANUAL_PERMISSION,
          validatePermissionMode: () => undefined,
          setPermissionMode: ({ sessionId, mode }) => ({ sessionId, mode, changedAt: 2 }),
          onPermissionModeChanged: () => () => undefined,
        },
        sessionObservation: {
          resolveSession: async (sessionId) => ({
            kind: 'chat',
            sessionId,
            entry: { sessionId, createdAt: 1, updatedAt: 1 },
          }),
          getHistory: async ({ sessionId }) => ({
            sessionId, items: [], nextCursor: null, hasMore: false,
          }),
        },
      },
      abortTurn,
      query,
    };
  }

  it('single Ctrl+C with an active turn → calls abort capability and renders "[⚠ aborted N turn(s)]"', () => {
    const { channel, captured } = makeChannel();
    const { capabilities, abortTurn, query } = makeCapabilities({
      querySessionsNeedingAbort: () => ['main'],
      abortTurn: () => ({ aborted: true, dropped: 0 }),
    });
    channel.bindRuntimeCapabilities(capabilities);

    (channel as unknown as CliChannelInternal).handleSigInt();

    expect(query).toHaveBeenCalledTimes(1);
    expect(abortTurn).toHaveBeenCalledTimes(1);
    expect(abortTurn).toHaveBeenCalledWith('main');
    const out = captured();
    expect(out).toContain('aborted 1 turn(s)');
    // No "dropped ..." fragment because dropped === 0
    expect(out).not.toMatch(/dropped \d+ queued message/);
    // Does not enter "press again to exit" hint path
    expect(out).not.toContain('press Ctrl+C again');
  });

  it('double Ctrl+C within 1s closes CLI input without owning process exit', () => {
    const { channel, captured } = makeChannel();
    // Hooks bound but nothing to abort — makes the FIRST Ctrl+C fall into
    // the "press again to exit" branch (arms lastCtrlCAt) instead of the
    // abort path. Second Ctrl+C then trips the double-tap exit.
    channel.bindRuntimeCapabilities(makeCapabilities().capabilities);

    const exitSpy = vi.spyOn(process, 'exit');

    const internal = channel as unknown as CliChannelInternal;
    internal.handleSigInt(); // first — arms lastCtrlCAt
    expect(exitSpy).not.toHaveBeenCalled();

    expect(() => internal.handleSigInt()).not.toThrow();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(captured()).toContain('[exiting]');
  });

  it('hooks not bound (standalone CLI) → Ctrl+C renders exit hint and never crashes', () => {
    const { channel, captured } = makeChannel();

    // No capability binding — standalone behavior remains available.
    expect(() =>
      (channel as unknown as CliChannelInternal).handleSigInt(),
    ).not.toThrow();

    const out = captured();
    expect(out).toContain('press Ctrl+C again within 1s to exit');
    expect(out).not.toMatch(/aborted \d+ turn/);
    expect(out).not.toMatch(/dropped \d+ queued/);
  });

  it('no active turn + non-empty queue → renders "dropped 3 queued message(s)" and omits "aborted N turn(s)"', () => {
    const { channel, captured } = makeChannel();
    const { capabilities, abortTurn } = makeCapabilities({
      // querySessionsNeedingAbort returns sessions with queued msgs even
      // when there's no active turn (spec §12 note (ii)).
      querySessionsNeedingAbort: () => ['main'],
      // Runtime side: no active abort but 3 dropped messages.
      abortTurn: () => ({ aborted: false, dropped: 3 }),
    });
    channel.bindRuntimeCapabilities(capabilities);

    (channel as unknown as CliChannelInternal).handleSigInt();

    expect(abortTurn).toHaveBeenCalledWith('main');
    const out = captured();
    expect(out).toContain('dropped 3 queued message(s)');
    // Critically: no "aborted 0 turn(s)" or "aborted N turn(s)" fragment
    // when totalAborted === 0.
    expect(out).not.toMatch(/aborted \d+ turn/);
  });
});
