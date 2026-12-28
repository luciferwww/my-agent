import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { loadTranscript, resolveLinearPath, appendToTranscript, findLastCompaction } from './transcript.js';
import { SessionDataError } from './store.js';
import type { MessageRecord, SessionRecord, CompactionRecord, TranscriptEntry } from './types.js';

describe('transcript', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'transcript-test-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('loadTranscript', () => {
    it.each([
      { version: 1, role: 'assistant', llmRound: 0 },
      { version: 2, role: 'assistant', llmRound: 0 },
      { version: 3, role: 'user', llmRound: 0 },
      { version: 3, role: 'toolResult', llmRound: 0 },
      { version: 3, role: 'assistant', llmRound: -1 },
      { version: 3, role: 'assistant', llmRound: 0.5 },
      { version: 3, role: 'assistant', llmRound: '0' },
      { version: 3, role: 'assistant', llmRound: null },
    ])('rejects invalid native LLM hints %j', async ({ version, role, llmRound }) => {
      const path = join(dir, 'invalid-llm-round.jsonl');
      await writeFile(path, [
        { type: 'session', id: 's1', parentId: null, version },
        { type: 'message', id: 'm1', parentId: 's1', turnId: 't1', llmRound,
          message: { role, content: '' } },
      ].map(record => JSON.stringify(record)).join('\n'));
      expect(() => loadTranscript(path)).toThrow('invalid llmRound');
    });

    it.each([
      { version: 2 },
      { parentId: 's1' },
      { sourceSessionId: 'not-canonical' },
      { sourceEntryId: '' },
      { body: { type: 'unsupported' } },
      { body: { type: 'message', turnId: 't1', role: 'assistant', content: '', llmRound: -1 } },
      { body: { type: 'message', turnId: 't1', role: 'user', content: '', llmRound: 0 } },
      { body: { type: 'message', turnId: 't1', role: 'assistant',
        content: [{ type: 'text', text: 'text', replay: {} }] } },
      { body: { type: 'message', turnId: 't1', role: 'assistant', content: 'text', invocation: {} } },
      { body: { type: 'message', turnId: 't1', role: 'assistant', content: [
        { type: 'thinking', id: 'thought', text: 'text', status: 'complete', replay: {} },
      ] } },
    ])('rejects invalid presentation envelopes or non-presentation payloads %j', async changes => {
      const { version = 3, ...overrides } = changes;
      const path = join(dir, 'invalid-presentation.jsonl');
      await writeFile(path, [
        { type: 'session', id: 's1', parentId: null, version },
        { type: 'message', id: 'm1', parentId: 's1', turnId: 't1',
          message: { role: 'assistant', content: 'parent' } },
        { type: 'presentation', id: 'p1', parentId: 'm1',
          sourceSessionId: '11111111-1111-4111-8111-111111111111', sourceEntryId: 'source',
          body: { type: 'message', turnId: 'child-turn', role: 'assistant', content: 'child' },
          ...overrides },
      ].map(record => JSON.stringify(record)).join('\n'));
      expect(() => loadTranscript(path)).toThrow(SessionDataError);
    });

    it('rejects duplicate source facts even when their local record IDs differ', async () => {
      const path = join(dir, 'duplicate-presentation.jsonl');
      const copy = {
        type: 'presentation', parentId: 'm1',
        sourceSessionId: '11111111-1111-4111-8111-111111111111', sourceEntryId: 'source',
        body: { type: 'message', turnId: 'child-turn', role: 'assistant', content: 'child' },
      };
      await writeFile(path, [
        { type: 'session', id: 's1', parentId: null, version: 3 },
        { type: 'message', id: 'm1', parentId: 's1', turnId: 't1',
          message: { role: 'assistant', content: 'parent' } },
        { ...copy, id: 'p1' }, { ...copy, id: 'p2' },
      ].map(record => JSON.stringify(record)).join('\n'));
      expect(() => loadTranscript(path)).toThrow(/duplicates a source fact/);
    });

    it.each([
      [3, 'live-message', true],
      [3, '', false],
      [3, '   ', false],
      [3, 42, false],
      [2, 'live-message', false],
      [1, 'live-message', false],
    ])('validates messageId %j/%j in persisted data', async (version, messageId, valid) => {
      const filePath = join(dir, 'message-identity.jsonl');
      await writeFile(filePath, [
        { type: 'session', id: 's1', parentId: null, version },
        {
          type: 'message', id: 'm1', parentId: 's1', turnId: 't1', messageId,
          message: { role: 'assistant', content: 'answer' },
        },
      ].map(record => JSON.stringify(record)).join('\n'));
      if (valid) {
        expect(loadTranscript(filePath).byId.get('m1')).toMatchObject({ messageId });
      } else {
        expect(() => loadTranscript(filePath)).toThrow(SessionDataError);
      }
    });

    it('rejects a missing persisted Transcript', () => {
      expect(() => loadTranscript(join(dir, 'nonexistent.jsonl')))
        .toThrowError(SessionDataError);
    });

    it('rejects malformed JSON instead of silently dropping records', async () => {
      const filePath = join(dir, 'messy.jsonl');
      const content = [
        JSON.stringify({ type: 'session', id: 's1', parentId: null, timestamp: '2026-04-02T00:00:00Z', version: 1 }),
        '',
        'not valid json',
        JSON.stringify({ type: 'message', id: 'm1', parentId: 's1', timestamp: '2026-04-02T00:00:01Z', message: { role: 'user', content: 'hi' } }),
        '   ',
      ].join('\n');
      await writeFile(filePath, content, 'utf-8');

      expect(() => loadTranscript(filePath)).toThrowError(SessionDataError);
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['blank', '   '],
    ])('rejects a message with a %s Turn identity', async (_case, turnId) => {
      const filePath = join(dir, `invalid-turn-${_case}.jsonl`);
      const message = {
        type: 'message',
        id: 'm1',
        parentId: 's1',
        timestamp: '2026-04-02T00:00:01Z',
        ...(turnId === undefined ? {} : { turnId }),
        message: { role: 'user', content: 'hi' },
      };
      await writeFile(filePath, [
        JSON.stringify({ type: 'session', id: 's1', parentId: null, timestamp: '2026-04-02T00:00:00Z', version: 1 }),
        JSON.stringify(message),
      ].join('\n'), 'utf-8');

      expect(() => loadTranscript(filePath))
        .toThrowError(new SessionDataError('Session Transcript message "m1" has an invalid Turn identity.'));
    });

    it.each([
      ['user message', 2, 'user'],
      ['v1 assistant message', 1, 'assistant'],
    ])('rejects invocation metadata on a %s with string content', async (_label, version, role) => {
      const filePath = join(dir, `invalid-invocation-${version}-${role}.jsonl`);
      await writeFile(filePath, [
        JSON.stringify({
          type: 'session',
          id: 's1',
          parentId: null,
          timestamp: '2026-04-02T00:00:00Z',
          version,
        }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: 's1',
          timestamp: '2026-04-02T00:00:01Z',
          turnId: 'turn-1',
          message: {
            role,
            content: 'text',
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
                usage: { inputTokens: 1, outputTokens: 1 },
              },
            },
          },
        }),
      ].join('\n'), 'utf8');

      expect(() => loadTranscript(filePath)).toThrow(
        'message "m1" has invalid invocation metadata',
      );
    });

    it('loads the async Tool lifecycle record shapes', async () => {
      const filePath = join(dir, 'async-tool-records.jsonl');
      const records = [
        { type: 'session', id: 's1', parentId: null, timestamp: '2026-10-01T00:00:00Z', version: 1 },
        {
          type: 'tool_execution_accepted',
          id: 'accepted',
          parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z',
          turnId: 'turn-1',
          callId: 'call-1',
          executionId: 'execution-1',
          toolName: 'demo',
        },
        {
          type: 'tool_execution_terminal',
          id: 'terminal',
          parentId: 'accepted',
          timestamp: '2026-10-01T00:00:02Z',
          executionId: 'execution-1',
          outcome: 'success',
          content: 'done',
        },
        {
          type: 'host_task_completion',
          id: 'completion',
          parentId: 'terminal',
          timestamp: '2026-10-01T00:00:03Z',
          turnId: 'turn-1',
          completion: {
            executionId: 'execution-1',
            toolName: 'demo',
            status: 'success',
            content: 'done',
          },
        },
        {
          type: 'turn_aborted',
          id: 'aborted',
          parentId: 'completion',
          timestamp: '2026-10-01T00:00:04Z',
          turnId: 'turn-1',
        },
      ];
      await writeFile(filePath, records.map((record) => JSON.stringify(record)).join('\n'), 'utf-8');

      const state = loadTranscript(filePath);

      expect([...state.byId.keys()]).toEqual([
        's1',
        'accepted',
        'terminal',
        'completion',
        'aborted',
      ]);
      expect(state.leafId).toBe('s1');
    });

    it.each([
      { status: 'outcome_unknown', reason: 'host_recovery' },
      { status: 'aborted' },
    ])('loads current and legacy unknown Host completions: %j', async (completion) => {
      const filePath = join(dir, 'unknown-host-completion.jsonl');
      const records = [
        { type: 'session', id: 's1', parentId: null, timestamp: '2026-10-01T00:00:00Z', version: 1 },
        {
          type: 'tool_execution_accepted', id: 'accepted', parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z', turnId: 'turn-1',
          callId: 'call-1', executionId: 'execution-1', toolName: 'demo',
        },
        {
          type: 'tool_execution_terminal', id: 'terminal', parentId: 'accepted',
          timestamp: '2026-10-01T00:00:02Z', executionId: 'execution-1',
          outcome: 'outcome_unknown', reason: 'host_recovery', content: 'unknown',
        },
        {
          type: 'host_task_completion', id: 'completion', parentId: 'terminal',
          timestamp: '2026-10-01T00:00:03Z', turnId: 'turn-1',
          completion: { executionId: 'execution-1', toolName: 'demo', content: 'unknown', ...completion },
        },
      ];
      await writeFile(filePath, records.map(record => JSON.stringify(record)).join('\n'), 'utf-8');

      expect(loadTranscript(filePath).byId.get('completion')).toMatchObject({ completion });
    });

    it('rejects an accepted record without an execution identity', async () => {
      const filePath = join(dir, 'invalid-accepted.jsonl');
      await writeFile(filePath, [
        JSON.stringify({ type: 'session', id: 's1', parentId: null, timestamp: '2026-10-01T00:00:00Z', version: 1 }),
        JSON.stringify({
          type: 'tool_execution_accepted',
          id: 'accepted',
          parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z',
          turnId: 'turn-1',
          callId: 'call-1',
          toolName: 'demo',
        }),
      ].join('\n'), 'utf-8');

      expect(() => loadTranscript(filePath)).toThrow(
        'accepted execution "accepted" execution identity is invalid',
      );
    });

    it('accepts max_llm_calls only on an Assistant message', async () => {
      const assistantPath = join(dir, 'assistant-stop.jsonl');
      const userPath = join(dir, 'user-stop.jsonl');
      const root = JSON.stringify({
        type: 'session',
        id: 's1',
        parentId: null,
        timestamp: '2026-10-01T00:00:00Z',
        version: 1,
      });
      await writeFile(assistantPath, [
        root,
        JSON.stringify({
          type: 'message',
          id: 'assistant',
          parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z',
          turnId: 'turn-1',
          turnStopReason: 'max_llm_calls',
          message: { role: 'assistant', content: '' },
        }),
      ].join('\n'), 'utf-8');
      await writeFile(userPath, [
        root,
        JSON.stringify({
          type: 'message',
          id: 'user',
          parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z',
          turnId: 'turn-1',
          turnStopReason: 'max_llm_calls',
          message: { role: 'user', content: 'continue' },
        }),
      ].join('\n'), 'utf-8');

      expect(loadTranscript(assistantPath).byId.get('assistant')).toMatchObject({
        turnStopReason: 'max_llm_calls',
      });
      expect(() => loadTranscript(userPath)).toThrow(
        'message "user" has an invalid Turn stop reason',
      );
    });

    it('rejects an invalid Host completion status', async () => {
      const filePath = join(dir, 'invalid-host-completion.jsonl');
      await writeFile(filePath, [
        JSON.stringify({ type: 'session', id: 's1', parentId: null, timestamp: '2026-10-01T00:00:00Z', version: 1 }),
        JSON.stringify({
          type: 'host_task_completion',
          id: 'completion',
          parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z',
          turnId: 'turn-1',
          completion: {
            executionId: 'execution-1',
            toolName: 'demo',
            status: 'not-a-status',
            content: 'unknown',
          },
        }),
      ].join('\n'), 'utf-8');

      expect(() => loadTranscript(filePath)).toThrow(
        'Host completion "completion" has an invalid status',
      );
    });

    it('rejects a terminal fact without a prior accepted record', async () => {
      const filePath = join(dir, 'terminal-without-accepted.jsonl');
      await writeFile(filePath, [
        JSON.stringify({ type: 'session', id: 's1', parentId: null, timestamp: '2026-10-01T00:00:00Z', version: 1 }),
        JSON.stringify({
          type: 'tool_execution_terminal',
          id: 'terminal',
          parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z',
          executionId: 'execution-1',
          outcome: 'success',
          content: 'done',
        }),
      ].join('\n'), 'utf-8');

      expect(() => loadTranscript(filePath)).toThrow(
        'terminal execution "terminal" has no accepted record',
      );
    });

    it('rejects duplicate accepted identity mappings', async () => {
      const filePath = join(dir, 'duplicate-accepted.jsonl');
      const accepted = {
        type: 'tool_execution_accepted',
        parentId: 's1',
        timestamp: '2026-10-01T00:00:01Z',
        turnId: 'turn-1',
        callId: 'call-1',
        executionId: 'execution-1',
        toolName: 'demo',
      };
      await writeFile(filePath, [
        JSON.stringify({ type: 'session', id: 's1', parentId: null, timestamp: '2026-10-01T00:00:00Z', version: 1 }),
        JSON.stringify({ ...accepted, id: 'accepted-1' }),
        JSON.stringify({ ...accepted, id: 'accepted-2', parentId: 'accepted-1' }),
      ].join('\n'), 'utf-8');

      expect(() => loadTranscript(filePath)).toThrow(
        'accepted execution "accepted-2" conflicts with an existing mapping',
      );
    });

    it('rejects a Host completion that conflicts with its terminal fact', async () => {
      const filePath = join(dir, 'conflicting-host-completion.jsonl');
      await writeFile(filePath, [
        JSON.stringify({ type: 'session', id: 's1', parentId: null, timestamp: '2026-10-01T00:00:00Z', version: 1 }),
        JSON.stringify({
          type: 'tool_execution_accepted',
          id: 'accepted',
          parentId: 's1',
          timestamp: '2026-10-01T00:00:01Z',
          turnId: 'turn-1',
          callId: 'call-1',
          executionId: 'execution-1',
          toolName: 'demo',
        }),
        JSON.stringify({
          type: 'tool_execution_terminal',
          id: 'terminal',
          parentId: 'accepted',
          timestamp: '2026-10-01T00:00:02Z',
          executionId: 'execution-1',
          outcome: 'success',
          content: 'done',
        }),
        JSON.stringify({
          type: 'host_task_completion',
          id: 'completion',
          parentId: 'terminal',
          timestamp: '2026-10-01T00:00:03Z',
          turnId: 'turn-1',
          completion: {
            executionId: 'execution-1',
            toolName: 'demo',
            status: 'failed',
            content: 'done',
          },
        }),
      ].join('\n'), 'utf-8');

      expect(() => loadTranscript(filePath)).toThrow(
        'Host completion "completion" conflicts with its execution facts',
      );
    });
  });

  describe('resolveLinearPath', () => {
    it('returns empty array when leafId is null', () => {
      const state = { byId: new Map(), leafId: null };
      const path = resolveLinearPath(state, null);
      expect(path).toEqual([]);
    });

    it('returns linear path from leaf to root (messages only)', () => {
      const session: SessionRecord = { type: 'session', id: 's1', parentId: null, timestamp: '2026-04-02T00:00:00Z', version: 1 };
      const m1: MessageRecord = { type: 'message', id: 'm1', parentId: 's1', timestamp: '2026-04-02T00:00:01Z', turnId: 'turn-1', message: { role: 'user', content: 'hi' } };
      const m2: MessageRecord = { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-04-02T00:00:02Z', turnId: 'turn-1', message: { role: 'assistant', content: 'hello' } };

      const byId = new Map<string, any>([['s1', session], ['m1', m1], ['m2', m2]]);
      const path = resolveLinearPath({ byId, leafId: 'm2' }, 'm2');

      expect(path).toHaveLength(2);
      expect((path[0] as MessageRecord).id).toBe('m1');
      expect((path[1] as MessageRecord).id).toBe('m2');
    });

    it('resolves correct branch when there are multiple branches', () => {
      const session: SessionRecord = { type: 'session', id: 's1', parentId: null, timestamp: '2026-04-02T00:00:00Z', version: 1 };
      const m1: MessageRecord = { type: 'message', id: 'm1', parentId: 's1', timestamp: '2026-04-02T00:00:01Z', turnId: 'turn-1', message: { role: 'user', content: 'hi' } };
      const m2a: MessageRecord = { type: 'message', id: 'm2a', parentId: 'm1', timestamp: '2026-04-02T00:00:02Z', turnId: 'turn-a', message: { role: 'assistant', content: 'branch A' } };
      const m2b: MessageRecord = { type: 'message', id: 'm2b', parentId: 'm1', timestamp: '2026-04-02T00:00:03Z', turnId: 'turn-b', message: { role: 'assistant', content: 'branch B' } };

      const byId = new Map<string, any>([['s1', session], ['m1', m1], ['m2a', m2a], ['m2b', m2b]]);

      const pathA = resolveLinearPath({ byId, leafId: 'm2a' }, 'm2a');
      expect(pathA).toHaveLength(2);
      expect((pathA[1] as MessageRecord).message.content).toBe('branch A');

      const pathB = resolveLinearPath({ byId, leafId: 'm2b' }, 'm2b');
      expect(pathB).toHaveLength(2);
      expect((pathB[1] as MessageRecord).message.content).toBe('branch B');
    });
  });

  describe('appendToTranscript', () => {
    it('appends a record to file', async () => {
      const filePath = join(dir, 'append.jsonl');
      await writeFile(filePath, '', 'utf-8');

      const record: MessageRecord = {
        type: 'message',
        id: 'm1',
        parentId: null,
        timestamp: '2026-04-02T00:00:00Z',
        turnId: 'turn-1',
        message: { role: 'user', content: 'hello' },
      };

      await appendToTranscript(filePath, record);

      const raw = await readFile(filePath, 'utf-8');
      const lines = raw.trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!).id).toBe('m1');
    });

    it('handles concurrent appends in order', async () => {
      const filePath = join(dir, 'concurrent.jsonl');
      await writeFile(filePath, '', 'utf-8');

      const records = Array.from({ length: 5 }, (_, i) => ({
        type: 'message' as const,
        id: `m${i}`,
        parentId: i === 0 ? null : `m${i - 1}`,
        timestamp: new Date().toISOString(),
        turnId: `turn-${i}`,
        message: { role: 'user' as const, content: `msg-${i}` },
      }));

      await Promise.all(records.map((r) => appendToTranscript(filePath, r)));

      const raw = await readFile(filePath, 'utf-8');
      const lines = raw.trim().split('\n');
      expect(lines).toHaveLength(5);
    });
  });

  // ── findLastCompaction ────────────────────────────────────

  describe('findLastCompaction', () => {
    function makeCompactionRecord(id: string, timestamp: string): CompactionRecord {
      return {
        type: 'compaction',
        id,
        parentId: null,
        timestamp,
        summary: `Summary from ${id}`,
        firstKeptEntryId: 'm1',
        tokensBefore: 1000,
        tokensAfter: 200,
        trigger: 'overflow',
        droppedMessages: 5,
      };
    }

    it('returns null when byId contains no compaction records', () => {
      const session: SessionRecord = {
        type: 'session', id: 's1', parentId: null,
        timestamp: '2026-04-01T00:00:00Z', version: 1,
      };
      const m1: MessageRecord = {
        type: 'message', id: 'm1', parentId: 's1',
        timestamp: '2026-04-01T00:00:01Z',
        turnId: 'turn-1',
        message: { role: 'user', content: 'hi' },
      };
      const state = {
        byId: new Map<string, TranscriptEntry>([['s1', session], ['m1', m1]]),
        leafId: 'm1',
      };

      expect(findLastCompaction(state)).toBeNull();
    });

    it('returns the single compaction record when only one exists', () => {
      const c1 = makeCompactionRecord('c1', '2026-04-01T10:00:00Z');
      const state = { byId: new Map([['c1', c1]]), leafId: null };

      const result = findLastCompaction(state);
      expect(result).not.toBeNull();
      expect(result!.id).toBe('c1');
      expect(result!.summary).toBe('Summary from c1');
    });

    it('returns the most recent compaction record when multiple exist', () => {
      const c1 = makeCompactionRecord('c1', '2026-04-01T08:00:00Z');
      const c2 = makeCompactionRecord('c2', '2026-04-01T12:00:00Z');
      const state = { byId: new Map([['c1', c1], ['c2', c2]]), leafId: null };

      const result = findLastCompaction(state);
      expect(result!.id).toBe('c2');
    });

    it('uses ISO 8601 string comparison (lexicographic order)', () => {
      const c1 = makeCompactionRecord('c1', '2026-04-01T23:59:59Z');
      const c2 = makeCompactionRecord('c2', '2026-04-02T00:00:01Z');
      const state = { byId: new Map([['c1', c1], ['c2', c2]]), leafId: null };

      expect(findLastCompaction(state)!.id).toBe('c2');
    });

    it('ignores non-compaction records (message, session)', () => {
      const session: SessionRecord = {
        type: 'session', id: 's1', parentId: null,
        timestamp: '2026-04-01T00:00:00Z', version: 1,
      };
      const m1: MessageRecord = {
        type: 'message', id: 'm1', parentId: 's1',
        timestamp: '2026-04-01T00:00:01Z',
        turnId: 'turn-1',
        message: { role: 'user', content: 'hi' },
      };
      const c1 = makeCompactionRecord('c1', '2026-04-01T10:00:00Z');
      const state = {
        byId: new Map<string, TranscriptEntry>([['s1', session], ['m1', m1], ['c1', c1]]),
        leafId: 'm1',
      };

      const result = findLastCompaction(state);
      expect(result!.id).toBe('c1');
      expect(result!.type).toBe('compaction');
    });

    it('persists compaction record to JSONL and can be reloaded', async () => {
      const filePath = join(dir, 'with-compaction.jsonl');
      const session: SessionRecord = {
        type: 'session', id: 's1', parentId: null,
        timestamp: '2026-04-01T00:00:00Z', version: 1,
      };
      const c1 = {
        ...makeCompactionRecord('c1', '2026-04-01T10:00:00Z'),
        parentId: 's1',
      };

      await appendToTranscript(filePath, session);
      await appendToTranscript(filePath, c1);

      const loaded = loadTranscript(filePath);
      const result = findLastCompaction(loaded);
      expect(result).not.toBeNull();
      expect(result!.id).toBe('c1');
      expect(result!.trigger).toBe('overflow');
      expect(result!.droppedMessages).toBe(5);
    });
  });
});
