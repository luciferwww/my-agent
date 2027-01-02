import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionManager } from './SessionManager.js';
import type { SessionMessageInput } from './SessionManager.js';

describe('SessionManager transcript behavior', () => {
  let agentHome: string;
  let manager: SessionManager;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'session-manager-test-'));
    manager = new SessionManager(agentHome);
  });

  afterEach(async () => {
    await rm(agentHome, { recursive: true, force: true });
  });

  function appendMessage(
    sessionId: string,
    message: Omit<SessionMessageInput, 'turnId'>,
    target: SessionManager = manager,
  ) {
    return target.appendMessage(sessionId, { turnId: 'test-turn', ...message })
      .then((record) => record.id);
  }

  async function materialize(
    target: SessionManager = manager,
    content = 'initial message',
  ): Promise<string> {
    const sessionId = randomUUID();
    await target.materializeSession({
      sessionId,
      createdAt: Date.now(),
    });
    await appendMessage(sessionId, { role: 'user', content }, target);
    return sessionId;
  }

  function makeCompactionInput(overrides?: Record<string, unknown>) {
    return {
      type: 'compaction' as const,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      summary: 'Test summary.',
      tokensBefore: 2000,
      tokensAfter: 400,
      trigger: 'overflow' as const,
      droppedMessages: 4,
      ...overrides,
    };
  }

  it('appends and reloads a linear message chain', async () => {
    const sessionId = await materialize(manager, 'first');
    const assistantId = await appendMessage(sessionId, {
      role: 'assistant',
      content: 'second',
    });
    await appendMessage(sessionId, { role: 'user', content: 'third' });

    const reloaded = new SessionManager(agentHome);
    const messages = reloaded.getMessages(sessionId);
    expect(messages.map((message) => message.message.content)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(messages[1]?.id).toBe(assistantId);
    expect(messages[2]?.parentId).toBe(assistantId);
    expect(messages.every((message) => message.turnId === 'test-turn')).toBe(true);
    expect(messages.every((message) => !Object.hasOwn(message.message, 'turnId'))).toBe(true);
  });

  it('rejects inline bytes in a Session image reference before persisting', async () => {
    const sessionId = await materialize();
    const messageId = randomUUID();
    const reference = {
      type: 'image_file',
      path: `work/${sessionId}/files/attachments/${messageId}-1.png`,
      mediaType: 'image/png',
      byteLength: 123,
      dimensions: { width: 16, height: 12 },
      data: 'inline',
    } as const;
    await expect(appendMessage(sessionId, { role: 'user', content: [reference] }))
      .rejects.toThrow('invalid Session image file');
    expect(new SessionManager(agentHome).getMessages(sessionId)).toHaveLength(1);
  });

  it('rejects a Session image path that escapes the owning work directory', async () => {
    const sessionId = await materialize();
    const reference = {
      type: 'image_file',
      path: `work/${sessionId}/files/attachments/../outside.png`,
      mediaType: 'image/png',
      byteLength: 123,
      dimensions: { width: 16, height: 12 },
    } as const;
    await expect(appendMessage(sessionId, { role: 'user', content: [reference] }))
      .rejects.toThrow('invalid Session image file');
    expect(new SessionManager(agentHome).getMessages(sessionId)).toHaveLength(1);
  });

  it('preserves abort metadata across reload', async () => {
    const sessionId = await materialize();
    await appendMessage(sessionId, {
      role: 'assistant',
      content: [{ type: 'text', text: 'partial…' }],
      abortMeta: { partial: true, stopReason: 'aborted' },
    });

    const messages = new SessionManager(agentHome).getMessages(sessionId);
    expect(messages.at(-1)?.message.abortMeta).toEqual({
      partial: true,
      stopReason: 'aborted',
    });
  });

  it.each([1, 2])('upgrades v%s for message identity without changing record IDs', async version => {
    const sessionId = await materialize();
    const transcriptPath = join(agentHome, 'sessions', `${sessionId}.jsonl`);
    const lines = (await readFile(transcriptPath, 'utf8')).trimEnd().split('\n');
    const root = JSON.parse(lines[0]!) as { version: number };
    root.version = version;
    await writeFile(transcriptPath, [JSON.stringify(root), ...lines.slice(1)].join('\n') + '\n');
    const reloaded = new SessionManager(agentHome);
    const oldIds = reloaded.getMessages(sessionId).map(record => record.id);
    const record = await reloaded.appendMessage(sessionId, {
      turnId: 'identity-turn', messageId: 'live-message', role: 'assistant', content: 'answer',
    });

    expect(record.id).not.toBe('live-message');
    expect(record.message).not.toHaveProperty('messageId');
    const restored = new SessionManager(agentHome);
    expect(restored.getMessages(sessionId).map(item => item.id)).toEqual([...oldIds, record.id]);
    expect(restored.getHistory({ sessionId }).items.at(-1)).toMatchObject({
      entryId: record.id, messageId: 'live-message', content: 'answer',
    });
    expect(restored.getMessages(sessionId)[0]).not.toHaveProperty('messageId');
    expect(JSON.parse((await readFile(transcriptPath, 'utf8')).split('\n')[0]!).version).toBe(3);
    const fork = await restored.forkSession(sessionId);
    expect(new SessionManager(agentHome).getMessages(fork.sessionId).at(-1))
      .toMatchObject({ id: record.id, messageId: 'live-message' });
  });

  it.each(['', '   '])('rejects invalid message identity %j before writing', async messageId => {
    const sessionId = await materialize();
    const oldIds = manager.getMessages(sessionId).map(record => record.id);
    await expect(manager.appendMessage(sessionId, {
      turnId: 'identity-turn', messageId, role: 'assistant', content: 'answer',
    })).rejects.toThrow('messageId must be a non-empty string');
    expect(manager.getMessages(sessionId).map(record => record.id)).toEqual(oldIds);
  });

  it('preserves omitted, empty, and explicit-default reasoning shapes in History and reload', async () => {
    const sessionId = await materialize(manager, 'omitted');
    await appendMessage(sessionId, {
      role: 'user',
      content: 'empty',
      reasoning: {},
    });
    await appendMessage(sessionId, {
      role: 'user',
      content: 'explicit',
      reasoning: { effort: 'default' },
    });

    const reloaded = new SessionManager(agentHome);
    const messages = reloaded.getMessages(sessionId);
    expect(messages.map((message) => message.message.reasoning)).toEqual([
      undefined,
      {},
      { effort: 'default' },
    ]);
    expect(reloaded.getHistory({ sessionId }).items.map((message) => message.reasoning))
      .toEqual([undefined, {}, { effort: 'default' }]);
    expect(messages[0]?.message).not.toHaveProperty('reasoning');
    expect(messages[1]?.message).toHaveProperty('reasoning');
  });

  it('rejects reasoning metadata on non-user messages', async () => {
    const sessionId = await materialize();
    await expect(appendMessage(sessionId, {
      role: 'assistant',
      content: 'invalid',
      reasoning: { effort: 'high' },
    } as never)).rejects.toThrow('reasoning can only be set on a User message');
  });

  it('persists Provider replay state while projecting only safe Thinking history', async () => {
    const sessionId = await materialize();
    await appendMessage(sessionId, {
      role: 'assistant',
      content: [{
        type: 'thinking',
        id: 'invocation-1:thinking-0',
        status: 'complete',
        text: 'visible summary',
        replay: {
          format: 'provider.reasoning.v1',
          payload: { opaque: 'private replay state' },
        },
      }],
      invocation: {
        id: 'invocation-1',
        source: {
          providerId: 'provider',
          connectionId: 'connection',
          requestModelId: 'model',
          wireProtocol: 'openai-responses',
        },
        completion: {
          status: 'complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 2 },
        },
      },
    });

    const reloaded = new SessionManager(agentHome);
    expect(reloaded.getMessages(sessionId).at(-1)?.message.content).toEqual([{
      type: 'thinking',
      id: 'invocation-1:thinking-0',
      status: 'complete',
      text: 'visible summary',
      replay: {
        format: 'provider.reasoning.v1',
        payload: { opaque: 'private replay state' },
      },
    }]);
    expect(reloaded.getHistory({ sessionId }).items.at(-1)?.content).toEqual([{
      type: 'thinking',
      id: 'invocation-1:thinking-0',
      status: 'complete',
      text: 'visible summary',
    }]);
    expect(JSON.stringify(reloaded.getHistory({ sessionId }))).not.toContain('private replay state');
  });

  it('atomically upgrades a v1 Transcript before appending Thinking state', async () => {
    const sessionId = await materialize();
    const transcriptPath = join(agentHome, 'sessions', `${sessionId}.jsonl`);
    const lines = (await readFile(transcriptPath, 'utf8')).trimEnd().split('\n');
    const root = JSON.parse(lines[0]!) as { version: number };
    root.version = 1;
    lines[0] = JSON.stringify(root);
    await writeFile(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const reloaded = new SessionManager(agentHome);
    await appendMessage(sessionId, {
      role: 'assistant',
      content: [{
        type: 'thinking',
        id: 'invocation-1:thinking-0',
        status: 'partial',
        text: 'partial summary',
      }],
      invocation: {
        id: 'invocation-1',
        source: {
          providerId: 'provider',
          connectionId: 'connection',
          requestModelId: 'model',
          wireProtocol: 'openai-responses',
        },
        completion: { status: 'partial', stopReason: 'aborted' },
      },
    }, reloaded);

    const upgraded = (await readFile(transcriptPath, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(upgraded[0]?.version).toBe(2);
    expect(upgraded.at(-1)).toMatchObject({
      type: 'message',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', status: 'partial', text: 'partial summary' }],
      },
    });
  });

  it.each([1, 2])('upgrades v%i for actual LLM hints without changing existing entry IDs or model payloads', async version => {
    const sessionId = await materialize();
    if (version === 2) {
      await appendMessage(sessionId, { role: 'user', content: 'reasoned', reasoning: { thinking: 'off' } });
    }
    const previousIds = manager.getMessages(sessionId).map(record => record.id);
    const path = join(agentHome, 'sessions', `${sessionId}.jsonl`);
    const lines = (await readFile(path, 'utf8')).trimEnd().split('\n');
    const header = JSON.parse(lines[0]);
    header.version = version;
    lines[0] = JSON.stringify(header);
    await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
    expect(JSON.parse((await readFile(path, 'utf8')).split('\n')[0]).version).toBe(version);
    const legacy = new SessionManager(agentHome);
    const record = await legacy.appendMessage(sessionId, {
      turnId: 'test-turn', role: 'assistant', content: 'actual call', llmRound: 0,
    });
    expect(record.llmRound).toBe(0);
    expect(record.message).not.toHaveProperty('llmRound');
    expect(JSON.parse((await readFile(path, 'utf8')).split('\n')[0]).version).toBe(3);
    const reloaded = new SessionManager(agentHome);
    expect(reloaded.getMessages(sessionId).slice(0, -1).map(entry => entry.id)).toEqual(previousIds);
    expect(reloaded.getHistory({ sessionId }).items.at(-1))
      .toMatchObject({ entryId: record.id, llmRound: 0 });
    await legacy.close();
    await reloaded.close();
  });

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid llmRound %s before writing', async llmRound => {
    const sessionId = await materialize();
    await expect(manager.appendMessage(sessionId, {
      turnId: 'test-turn', role: 'assistant', content: '', llmRound,
    })).rejects.toThrow('llmRound must be a non-negative safe integer on an Assistant message');
    expect(manager.getMessages(sessionId)).toHaveLength(1);
  });

  it.each(['user', 'toolResult'] as const)('rejects an LLM hint on %s messages', async role => {
    const sessionId = await materialize();
    await expect(manager.appendMessage(sessionId, {
      turnId: 'test-turn', role, content: '', llmRound: 0,
    })).rejects.toThrow('llmRound must be a non-negative safe integer on an Assistant message');
    expect(manager.getMessages(sessionId)).toHaveLength(1);
  });

  it('rejects max_llm_calls metadata on a non-Assistant message before persistence', async () => {
    const sessionId = await materialize();

    await expect(manager.appendMessage(sessionId, {
      turnId: 'test-turn',
      role: 'user',
      content: 'continue',
      turnStopReason: 'max_llm_calls',
    })).rejects.toThrow('turnStopReason can only be set on an Assistant message');

    expect(manager.getMessages(sessionId)).toHaveLength(1);
  });

  it('persists async Tool lifecycle facts idempotently across reload', async () => {
    const sessionId = await materialize();
    const accepted = {
      turnId: 'test-turn',
      callId: 'call-1',
      executionId: 'execution-1',
      toolName: 'demo',
      authorization: { source: 'smart_reviewer' as const, reason: 'Reviewed current request' },
    };

    const [firstAcceptedId, duplicateAcceptedId] = await Promise.all([
      manager.appendToolExecutionAccepted(sessionId, accepted),
      manager.appendToolExecutionAccepted(sessionId, accepted),
    ]);
    expect(duplicateAcceptedId).toBe(firstAcceptedId);

    const terminal = {
      executionId: 'execution-1',
      outcome: 'success' as const,
      content: 'done',
    };
    const firstTerminalId = await manager.appendToolExecutionTerminal(sessionId, terminal);
    const duplicateTerminalId = await manager.appendToolExecutionTerminal(sessionId, terminal);
    expect(duplicateTerminalId).toBe(firstTerminalId);

    const completion = {
      turnId: 'test-turn',
      completion: {
        executionId: 'execution-1',
        toolName: 'demo',
        status: 'success' as const,
        content: 'done',
      },
    };
    const firstCompletionId = await manager.appendHostTaskCompletion(sessionId, completion);
    const duplicateCompletionId = await manager.appendHostTaskCompletion(sessionId, completion);
    expect(duplicateCompletionId).toBe(firstCompletionId);

    const firstAbortedId = await manager.appendTurnAborted(sessionId, 'aborted-turn');
    const duplicateAbortedId = await manager.appendTurnAborted(sessionId, 'aborted-turn');
    expect(duplicateAbortedId).toBe(firstAbortedId);

    const reloaded = new SessionManager(agentHome);
    expect(reloaded.getAsyncToolRecords(sessionId)).toEqual([
      expect.objectContaining({
        type: 'tool_execution_accepted', executionId: 'execution-1',
        authorization: { source: 'smart_reviewer', reason: 'Reviewed current request' },
      }),
      expect.objectContaining({ type: 'tool_execution_terminal', outcome: 'success' }),
      expect.objectContaining({
        type: 'host_task_completion',
        completion: expect.objectContaining({ status: 'success' }),
      }),
      expect.objectContaining({ type: 'turn_aborted', turnId: 'aborted-turn' }),
    ]);
  });

  it('fails closed on missing or conflicting async Tool lifecycle facts', async () => {
    const sessionId = await materialize();

    await expect(manager.appendToolExecutionTerminal(sessionId, {
      executionId: 'execution-1',
      outcome: 'failed',
      content: 'failed',
    })).rejects.toMatchObject({ code: 'SESSION_DATA_INVALID' });

    await manager.appendToolExecutionAccepted(sessionId, {
      turnId: 'test-turn',
      callId: 'call-1',
      executionId: 'execution-1',
      toolName: 'demo',
    });
    await expect(manager.appendToolExecutionAccepted(sessionId, {
      turnId: 'test-turn',
      callId: 'call-2',
      executionId: 'execution-1',
      toolName: 'other',
    })).rejects.toMatchObject({ code: 'SESSION_DATA_INVALID' });

    await manager.appendToolExecutionTerminal(sessionId, {
      executionId: 'execution-1',
      outcome: 'success',
      content: 'done',
    });
    await expect(manager.appendToolExecutionTerminal(sessionId, {
      executionId: 'execution-1',
      outcome: 'failed',
      content: 'different',
    })).rejects.toMatchObject({ code: 'SESSION_DATA_INVALID' });

    await expect(manager.appendHostTaskCompletion(sessionId, {
      turnId: 'test-turn',
      completion: {
        executionId: 'execution-1',
        toolName: 'other',
        status: 'success',
        content: 'done',
      },
    })).rejects.toMatchObject({ code: 'SESSION_DATA_INVALID' });

    expect(manager.getAsyncToolRecords(sessionId)).toHaveLength(2);
  });

  it('persists outcome_unknown and its reason without folding it into aborted', async () => {
    const sessionId = await materialize();
    await manager.appendToolExecutionAccepted(sessionId, {
      turnId: 'test-turn',
      callId: 'call-1',
      executionId: 'execution-1',
      toolName: 'demo',
    });
    await manager.appendToolExecutionTerminal(sessionId, {
      executionId: 'execution-1',
      outcome: 'outcome_unknown',
      reason: 'host_recovery',
      content: 'Supervision was lost.',
    });

    await expect(manager.appendHostTaskCompletion(sessionId, {
      turnId: 'test-turn',
      completion: {
        executionId: 'execution-1',
        toolName: 'demo',
        status: 'failed',
        content: 'Supervision was lost.',
      },
    })).rejects.toMatchObject({ code: 'SESSION_DATA_INVALID' });

    await expect(manager.appendHostTaskCompletion(sessionId, {
      turnId: 'test-turn',
      completion: {
        executionId: 'execution-1',
        toolName: 'demo',
        status: 'aborted',
        content: 'Supervision was lost.',
      },
    })).rejects.toMatchObject({ code: 'SESSION_DATA_INVALID' });

    await expect(manager.appendHostTaskCompletion(sessionId, {
      turnId: 'test-turn',
      completion: {
        executionId: 'execution-1',
        toolName: 'demo',
        status: 'outcome_unknown',
        reason: 'host_recovery',
        content: 'Supervision was lost.',
      },
    })).resolves.toEqual(expect.any(String));
  });

  it('moves the active leaf to form an alternate branch', async () => {
    const sessionId = await materialize(manager, 'shared');
    const sharedId = manager.getMessages(sessionId)[0]!.id;
    await appendMessage(sessionId, { role: 'assistant', content: 'branch A' });

    manager.branch(sessionId, sharedId);
    await appendMessage(sessionId, { role: 'assistant', content: 'branch B' });

    expect(manager.getMessages(sessionId).map((message) => message.message.content)).toEqual([
      'shared',
      'branch B',
    ]);
    expect(() => manager.branch(sessionId, 'missing')).toThrow('not found');
  });

  it('returns chronological active-branch History pages with exclusive cursors', async () => {
    const sessionId = await materialize(manager, 'first');
    await manager.appendMessage(sessionId, { turnId: 'second-turn', role: 'assistant', content: 'second' });
    await manager.appendMessage(sessionId, { turnId: 'second-turn', role: 'user', content: 'third' });

    const latest = manager.getHistory({ sessionId, limit: 2 });
    expect(latest.items.map((item) => item.content)).toEqual(['second', 'third']);
    expect(latest.items.every((item) => item.turnId === 'second-turn')).toBe(true);
    expect(latest.hasMore).toBe(true);
    expect(latest.nextCursor).toBe(latest.items[0]?.entryId);

    const earlier = manager.getHistory({
      sessionId,
      beforeEntryId: latest.nextCursor!,
      limit: 2,
    });
    expect(earlier.items.map((item) => item.content)).toEqual(['first']);
    expect(earlier).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it('rejects off-branch History cursors and omits legacy inline image bytes without rewriting storage', async () => {
    const sessionId = await materialize(manager, 'shared');
    const sharedId = manager.getMessages(sessionId)[0]!.id;
    const abandonedId = await appendMessage(sessionId, {
      role: 'assistant',
      content: 'abandoned',
    });
    manager.branch(sessionId, sharedId);
    const image = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'secret' },
      dimensions: { width: 1280, height: 720 },
    } as const;
    await appendMessage(sessionId, { role: 'user', content: [image] });

    expect(() => manager.getHistory({ sessionId, beforeEntryId: abandonedId }))
      .toThrowError(expect.objectContaining({ code: 'SESSION_HISTORY_CURSOR_INVALID' }));
    expect(manager.getHistory({ sessionId }).items.at(-1)?.content).toEqual([]);
    expect(new SessionManager(agentHome).getMessages(sessionId).at(-1)?.message.content).toEqual([image]);
  });

  it('persists Compaction records without storing summary counters', async () => {
    const sessionId = await materialize();
    const firstMessageId = manager.getMessages(sessionId)[0]!.id;
    const leafBefore = manager.getLeafId(sessionId);
    await manager.appendCompactionRecord(
      sessionId,
      makeCompactionInput({ id: 'compaction-one' }),
      { kind: 'messages', firstKeptEntryId: firstMessageId },
    );

    expect(manager.getLeafId(sessionId)).toBe(leafBefore);
    const reloaded = new SessionManager(agentHome);
    expect(reloaded.getLastCompactionRecord(sessionId)).toMatchObject({
      id: 'compaction-one',
      boundary: { kind: 'messages', firstKeptEntryId: firstMessageId },
    });
    expect(reloaded.getLeafId(sessionId)).toBe(leafBefore);

    const store = JSON.parse(await readFile(
      join(agentHome, 'sessions', 'sessions.json'),
      'utf8',
    )) as { sessions: Record<string, Record<string, unknown>> };
    expect(store.sessions[sessionId]).not.toHaveProperty('compactionCount');
  });

  it('returns the most recent Compaction record', async () => {
    const sessionId = await materialize();
    const firstMessageId = manager.getMessages(sessionId)[0]!.id;
    await manager.appendCompactionRecord(
      sessionId,
      makeCompactionInput({ id: 'c1', timestamp: '2026-04-01T08:00:00Z' }),
      { kind: 'messages', firstKeptEntryId: firstMessageId },
    );
    await manager.appendCompactionRecord(
      sessionId,
      makeCompactionInput({ id: 'c2', timestamp: '2026-04-01T12:00:00Z' }),
      { kind: 'messages', firstKeptEntryId: firstMessageId },
    );

    expect(manager.getLastCompactionSummary(sessionId)).toBe('Test summary.');
    expect(manager.getLastCompactionRecord(sessionId)?.id).toBe('c2');
  });

  it('persists an explicit zero boundary and replays only later appends after reload', async () => {
    const sessionId = await materialize(manager, 'summarized');
    const anchor = manager.getLeafId(sessionId);
    await manager.appendCompactionRecord(
      sessionId,
      makeCompactionInput({ id: 'zero' }),
      { kind: 'none' },
    );

    expect(manager.getLeafId(sessionId)).toBe(anchor);
    expect(manager.getMessages(sessionId)).toHaveLength(1);
    expect(manager.getCompactedMessages(sessionId)).toMatchObject({
      record: { id: 'zero', parentId: anchor, boundary: { kind: 'none' } },
      messages: [],
    });

    const nextId = await appendMessage(sessionId, { role: 'user', content: 'after checkpoint' });
    const reloaded = new SessionManager(agentHome);
    expect(reloaded.getMessages(sessionId).map(message => message.id)).toEqual([anchor, nextId]);
    expect(reloaded.getCompactedMessages(sessionId)?.messages.map(message => message.id))
      .toEqual([nextId]);
  });

  it('does not apply a marker from an abandoned branch', async () => {
    const sessionId = await materialize(manager, 'shared');
    const shared = manager.getLeafId(sessionId)!;
    const abandoned = await appendMessage(sessionId, { role: 'assistant', content: 'abandoned' });
    await manager.appendCompactionRecord(
      sessionId,
      makeCompactionInput({ id: 'abandoned-marker' }),
      { kind: 'none' },
    );
    manager.branch(sessionId, shared);
    expect(manager.getLastCompactionRecord(sessionId)).toBeNull();
    expect(manager.getCompactedMessages(sessionId)).toBeNull();

    const active = await appendMessage(sessionId, { role: 'user', content: 'new branch' });
    expect(new SessionManager(agentHome).getCompactedMessages(sessionId)).toBeNull();
    expect(new SessionManager(agentHome).getMessages(sessionId).map(message => message.id))
      .toEqual([shared, active]);

    manager.branch(sessionId, abandoned);
    expect(manager.getLastCompactionRecord(sessionId)?.id).toBe('abandoned-marker');
  });

  it('rejects an off-branch retained boundary without writing a marker', async () => {
    const sessionId = await materialize(manager, 'shared');
    const shared = manager.getLeafId(sessionId)!;
    await appendMessage(sessionId, { role: 'assistant', content: 'abandoned' });
    manager.branch(sessionId, shared);

    await expect(manager.appendCompactionRecord(
      sessionId,
      makeCompactionInput({ id: 'invalid' }),
      { kind: 'messages', firstKeptEntryId: 'missing-or-abandoned' },
    )).rejects.toThrow('active branch');
    expect(manager.getLastCompactionRecord(sessionId)).toBeNull();
  });

  it('forks the selected message path without sharing the source Compaction marker', async () => {
    const sessionId = await materialize(manager, 'first');
    const second = await appendMessage(sessionId, { role: 'assistant', content: 'second' });
    await manager.appendCompactionRecord(
      sessionId,
      makeCompactionInput({ id: 'source-zero' }),
      { kind: 'none' },
    );

    const fork = await manager.forkSession(sessionId, second);
    const reloaded = new SessionManager(agentHome);
    expect(reloaded.getMessages(fork.sessionId).map(message => message.message.content))
      .toEqual(['first', 'second']);
    expect(reloaded.getLastCompactionRecord(fork.sessionId)).toBeNull();
    expect(reloaded.getCompactedMessages(fork.sessionId)).toBeNull();
  });

  it('does not cap tool results when limits are absent', async () => {
    const sessionId = await materialize();
    const longContent = 'A'.repeat(50_000);
    const messageId = await appendMessage(sessionId, {
      role: 'toolResult',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tool',
        content: longContent,
        status: 'success',
      }],
    });

    const record = new SessionManager(agentHome)
      .getMessages(sessionId)
      .find((message) => message.id === messageId);
    const block = (record!.message.content as Array<{ content: string }>)[0]!;
    expect(block.content).toBe(longContent);
  });

  it('caps configured tool results but leaves other blocks unchanged', async () => {
    const capped = new SessionManager(agentHome, {
      toolResultHeadChars: 100,
      toolResultTailChars: 50,
    });
    const sessionId = await materialize(capped);
    const longContent = 'H'.repeat(100) + 'M'.repeat(200) + 'T'.repeat(50);
    const longText = 'Z'.repeat(1000);
    await appendMessage(sessionId, {
      role: 'toolResult',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tool',
          content: longContent,
          status: 'success',
        },
        { type: 'text', text: longText },
      ],
    }, capped);

    const blocks = new SessionManager(agentHome).getMessages(sessionId).at(-1)!
      .message.content as Array<{ type: string; content?: string; text?: string }>;
    expect(blocks[0]?.content).toContain('[Tool result trimmed:');
    expect(blocks[0]?.content).toContain('H'.repeat(100));
    expect(blocks[0]?.content).toContain('T'.repeat(50));
    expect(blocks[0]?.content).not.toContain('M'.repeat(200));
    expect(blocks[1]?.text).toBe(longText);
  });

  it('does not cap tool results at or below the configured threshold', async () => {
    const capped = new SessionManager(agentHome, {
      toolResultHeadChars: 100,
      toolResultTailChars: 50,
    });
    const sessionId = await materialize(capped);
    const content = 'X'.repeat(150);
    await appendMessage(sessionId, {
      role: 'toolResult',
      content: [{ type: 'tool_result', tool_use_id: 'tool', content, status: 'success' }],
    }, capped);

    const block = new SessionManager(agentHome).getMessages(sessionId).at(-1)!
      .message.content as Array<{ content: string }>;
    expect(block[0]?.content).toBe(content);
  });
});