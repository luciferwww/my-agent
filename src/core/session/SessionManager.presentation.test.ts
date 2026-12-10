import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../platform/logger/index.js';
import { AttachmentStore, createAttachmentId, type ImageAttachmentReference } from '../media/attachment-store.js';
import { SessionManager } from './SessionManager.js';
import * as sessionStore from './store.js';
import * as transcript from './transcript.js';
import type { SubagentPresentationIdentity } from './types.js';

describe('ancestor presentation retention', () => {
  let directory: string;
  let manager: SessionManager;
  let attachmentStore: AttachmentStore;
  let root: string;

  function historyTool(observer: SessionManager, sessionId: string, callId: string) {
    const block = observer.getHistory({ sessionId }).items
      .flatMap(item => typeof item.content === 'string' ? [] : item.content)
      .find(block => block.type === 'tool_use' && block.id === callId);
    return block?.type === 'tool_use' ? block : undefined;
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ancestor-presentation-'));
    attachmentStore = new AttachmentStore(directory);
    manager = new SessionManager(directory, { attachmentStore });
    root = randomUUID();
    await manager.materializeSession({ sessionId: root, createdAt: 1 });
    await manager.appendMessage(root, {
      turnId: 'root-turn', role: 'assistant',
      content: [{ type: 'tool_use', id: 'root-task', name: 'task', input: {} }],
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function child(
    callerSessionId = root,
    parentTurnId = 'root-turn',
    parentToolUseId = 'root-task',
    depth = 1,
  ): Promise<SubagentPresentationIdentity> {
    const identity = {
      sessionId: randomUUID(), turnId: randomUUID(), callerSessionId,
      parentTurnId, parentToolUseId, runId: randomUUID(), depth, subagentType: 'test',
    };
    const registration = { sessionId: identity.sessionId, callerSessionId, createdAt: Date.now() };
    manager.registerPreparingSubagentSession(registration);
    await manager.beginSubagentPresentation(identity);
    await manager.createTransientSubagentTranscript(registration);
    return identity;
  }

  function copies(sessionId: string) {
    return [...transcript.loadTranscript(join(directory, 'sessions', `${sessionId}.jsonl`)).byId.values()]
      .filter(record => record.type === 'presentation');
  }

  it('retains each descendant once in every ancestor without changing Context or leaf', async () => {
    const parentLeaf = manager.getLeafId(root);
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, messageId: 'a-message', role: 'assistant', llmRound: 0,
      content: [{ type: 'tool_use', id: 'a-task', name: 'task', input: {} }],
    });
    const b = await child(a.sessionId, a.turnId, 'a-task', 2);
    expect(manager.getSubagentPresentationRoute(b.sessionId)).toEqual({
      rootTurnId: 'root-turn', ancestorSessionIds: [a.sessionId, root],
    });
    expect(Object.isFrozen(manager.getSubagentPresentationRoute(b.sessionId))).toBe(true);
    expect(Object.isFrozen(manager.getSubagentPresentationRoute(b.sessionId)?.ancestorSessionIds)).toBe(true);
    const message = await manager.appendMessage(b.sessionId, {
      turnId: b.turnId, messageId: 'b-message', role: 'assistant', content: 'B answer', llmRound: 0,
    });
    await manager.endSubagentPresentation({
      ...b, outcome: 'ok', durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 },
    });
    expect(copies(a.sessionId).filter(record => record.sourceEntryId === message.id)).toHaveLength(1);
    await manager.endSubagentPresentation({
      ...a, outcome: 'ok', durationMs: 2, usage: { inputTokens: 2, outputTokens: 2 },
    });
    await manager.deleteTransientSubagentTranscript(b.sessionId);
    await manager.deleteTransientSubagentTranscript(a.sessionId);
    expect(manager.getSubagentPresentationRoute(b.sessionId)).toBeUndefined();

    expect(manager.getLeafId(root)).toBe(parentLeaf);
    expect(manager.getMessages(root)).toHaveLength(1);
    expect(copies(root).filter(record => record.sourceEntryId === message.id)).toHaveLength(1);
    expect(copies(root).find(record => record.sourceEntryId === message.id)).toMatchObject({
      parentId: parentLeaf, sourceSessionId: b.sessionId,
      body: { type: 'message', messageId: 'b-message', content: 'B answer', llmRound: 0 },
    });
    const reloaded = new SessionManager(directory);
    expect(reloaded.getMessages(root)).toHaveLength(1);
    expect(reloaded.getHistory({ sessionId: root, limit: 1 })).toMatchObject({
      hasMore: false,
      items: expect.arrayContaining([expect.objectContaining({
        sourceSessionId: b.sessionId, sourceEntryId: message.id, messageId: 'b-message', llmRound: 0,
      })]),
      scopes: expect.arrayContaining([
        expect.objectContaining({ sessionId: a.sessionId, status: 'terminal', outcome: 'ok' }),
        expect.objectContaining({ sessionId: b.sessionId, status: 'terminal', outcome: 'ok' }),
      ]),
    });
    await reloaded.close();
  });

  it('resolves an ancestor image reference after deleting its source Child', async () => {
    const source = await child();
    const bytes = Buffer.from([1, 2, 3]);
    const reference = await attachmentStore.storeOriginal(createAttachmentId(), bytes, {
      mediaType: 'image/png', dimensions: { width: 16, height: 12 },
    });
    const message = await manager.appendMessage(source.sessionId, {
      turnId: source.turnId, role: 'user', content: [reference],
    });
    await manager.deleteTransientSubagentTranscript(source.sessionId);
    const orphan = await attachmentStore.storeOriginal(createAttachmentId(), bytes, reference);
    const failures = vi.fn();
    await attachmentStore.sweep(
      new AbortController().signal,
      (retain, signal) => manager.collectRetainedAttachments(retain, signal),
      failures,
    );
    expect(failures).not.toHaveBeenCalled();
    await expect(attachmentStore.readOriginal(reference)).resolves.toEqual(bytes);
    await expect(attachmentStore.readOriginal(orphan)).rejects.toMatchObject({ code: 'ENOENT' });

    const reloaded = new SessionManager(directory);
    const copy = reloaded.getHistory({ sessionId: root }).items.find(item => item.sourceEntryId === message.id);
    expect(copy?.content).toEqual([reference]);
    expect(reloaded.findHistoryAttachment(root, copy!.entryId, reference.attachmentId)).toEqual(reference);
    expect(reloaded.findHistoryAttachment(root, message.id, reference.attachmentId)).toBeUndefined();
  });

  it('copies immutable Tool facts idempotently and keeps the original delegation anchor', async () => {
    const anchor = manager.getLeafId(root);
    const a = await child();
    await manager.appendMessage(root, {
      turnId: 'root-turn', role: 'user', content: 'steering',
    });
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'work', input: {} }],
    });
    const input = {
      turnId: a.turnId, callId: 'call', executionId: 'execution', toolName: 'work',
    };
    const acceptedId = await manager.appendToolExecutionAccepted(a.sessionId, input);
    await manager.appendToolExecutionAccepted(a.sessionId, input);
    const terminal = { executionId: 'execution', outcome: 'success' as const, content: 'done' };
    const terminalId = await manager.appendToolExecutionTerminal(a.sessionId, terminal);
    await manager.appendToolExecutionTerminal(a.sessionId, terminal);

    expect(copies(root).filter(record => record.sourceEntryId === acceptedId)).toHaveLength(1);
    expect(copies(root).filter(record => record.sourceEntryId === terminalId)).toHaveLength(1);
    expect(copies(root).every(record => record.parentId === anchor)).toBe(true);
    expect(manager.getHistory({ sessionId: root }).items.find(item =>
      item.sourceSessionId === a.sessionId)?.content).toEqual([
      expect.objectContaining({ id: 'call', execution_id: 'execution', status: 'success', result_content: 'done' }),
    ]);
    const reloaded = new SessionManager(directory);
    expect(reloaded.getMessages(root).at(-1)?.message.content).toBe('steering');
    expect(reloaded.getHistory({ sessionId: root }).scopes?.[0]?.status).toBe('unknown');
    await reloaded.close();
  });

  it('isolates identical message, call and execution IDs in sibling sources', async () => {
    const children = [await child(), await child()];
    for (const [index, identity] of children.entries()) {
      await manager.appendMessage(identity.sessionId, {
        turnId: identity.turnId, messageId: 'same-message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'same-call', name: 'work', input: {} }],
      });
      await manager.appendToolExecutionAccepted(identity.sessionId, {
        turnId: identity.turnId, callId: 'same-call', executionId: 'same-execution', toolName: 'work',
      });
      await manager.appendToolExecutionTerminal(identity.sessionId, {
        executionId: 'same-execution', outcome: 'success', content: `result-${index}`,
      });
    }
    const page = manager.getHistory({ sessionId: root, limit: 1 });
    expect(page.items).toHaveLength(3);
    expect(page.items.slice(1).map(item => item.content)).toEqual([
      [expect.objectContaining({ result_content: 'result-0' })],
      [expect.objectContaining({ result_content: 'result-1' })],
    ]);
  });

  it('retains one input copy per source and Turn across concurrent retry writes in every ancestor', async () => {
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'a-task', name: 'task', input: {} }],
    });
    const b = await child(a.sessionId, a.turnId, 'a-task', 2);
    const input = {
      turnId: b.turnId, role: 'user' as const, messageId: 'input', content: 'submitted once',
    };
    const attempts = await Promise.all([
      manager.appendMessage(b.sessionId, input),
      manager.appendMessage(b.sessionId, input),
    ]);
    expect(attempts[0]?.id).not.toBe(attempts[1]?.id);
    for (const ancestor of [a.sessionId, root]) {
      expect(copies(ancestor).filter(record => record.body.type === 'message'
        && record.body.messageId === 'input')).toHaveLength(1);
    }
    await manager.appendMessage(b.sessionId, { ...input, turnId: 'other-turn' });
    await manager.appendMessage(a.sessionId, { ...input, turnId: a.turnId });
    await manager.appendMessage(b.sessionId, { ...input, role: 'assistant' });
    await manager.appendMessage(b.sessionId, { ...input, messageId: 'different-input' });
    for (let index = 0; index < 2; index++) {
      await manager.appendMessage(b.sessionId, {
        turnId: b.turnId, role: 'user', content: 'legacy input',
      });
    }
    const retained = manager.getHistory({ sessionId: root }).items;
    expect(retained.filter(item => item.messageId === 'input')).toHaveLength(4);
    expect(retained.filter(item => item.messageId === 'different-input')).toHaveLength(1);
    expect(retained.filter(item => item.content === 'legacy input')).toHaveLength(2);
    await manager.deleteTransientSubagentTranscript(b.sessionId);
    await manager.deleteTransientSubagentTranscript(a.sessionId);
    const reloaded = new SessionManager(directory);
    try {
      expect(reloaded.getHistory({ sessionId: root }).items).toEqual(retained);
    } finally {
      await reloaded.close();
    }
  });

  it('rejects conflicting content for an already copied input identity', async () => {
    const a = await child();
    const input = { turnId: a.turnId, role: 'user' as const, messageId: 'input', content: 'original' };
    await manager.appendMessage(a.sessionId, input);
    const logged = vi.spyOn(Logger.get('SessionManager'), 'error');
    await expect(manager.appendMessage(a.sessionId, { ...input, content: 'changed' }))
      .rejects.toMatchObject({ code: 'SESSION_PERSISTENCE_FAILED' });
    expect(logged).toHaveBeenCalledWith('ancestor presentation persistence failed', expect.objectContaining({
      sourceSessionId: a.sessionId,
      targetSessionId: root,
      phase: 'validate_target',
      errorCode: 'SESSION_DATA_INVALID',
      error: expect.stringContaining('conflicts with its copy'),
    }));
    expect(manager.getHistory({ sessionId: root }).items.filter(item => item.messageId === 'input'))
      .toEqual([expect.objectContaining({ content: 'original' })]);
  });

  it('retains submitted input after source-tail cleanup and only copies its retry once', async () => {
    const a = await child();
    const parentId = manager.getLeafId(a.sessionId)!;
    const input = { turnId: a.turnId, role: 'user' as const, messageId: 'input', content: 'submitted' };
    const first = await manager.appendMessage(a.sessionId, input);
    manager.branch(a.sessionId, parentId);
    expect(manager.getHistory({ sessionId: a.sessionId }).items).toHaveLength(0);
    expect(manager.getHistory({ sessionId: root }).items).toContainEqual(
      expect.objectContaining({ sourceEntryId: first.id, messageId: 'input' }),
    );
    const retry = await manager.appendMessage(a.sessionId, input);
    expect(manager.getHistory({ sessionId: a.sessionId }).items)
      .toEqual([expect.objectContaining({ entryId: retry.id, messageId: 'input' })]);
    await manager.deleteTransientSubagentTranscript(a.sessionId);
    const reloaded = new SessionManager(directory);
    try {
      expect(reloaded.getHistory({ sessionId: root }).items.filter(item => item.messageId === 'input'))
        .toEqual([expect.objectContaining({ sourceEntryId: first.id, messageId: 'input' })]);
    } finally {
      await reloaded.close();
    }
  });

  it('retains only presentation-safe Thinking and never provider replay metadata', async () => {
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant', messageId: 'thinking-message',
      invocation: {
        id: 'private-invocation', source: {
          providerId: 'test', connectionId: 'private-connection', requestModelId: 'test',
          wireProtocol: 'openai-responses',
        },
        completion: { status: 'complete', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
      },
      content: [
        { type: 'thinking', id: 'thought', text: 'visible', status: 'complete',
          replay: { format: 'test', payload: { secret: 'private-provider-state' } } },
        { type: 'text', text: 'answer' },
      ],
    });
    const raw = await readFile(join(directory, 'sessions', `${root}.jsonl`), 'utf8');
    expect(raw).toContain('visible');
    expect(raw).not.toContain('private-provider-state');
    expect(raw).not.toContain('"replay"');
    expect(raw).not.toContain('private-invocation');
    expect(raw).not.toContain('private-connection');
    expect(transcript.loadTranscript(join(directory, 'sessions', `${a.sessionId}.jsonl`)).version).toBe(3);
  });

  it.each([1, 2])('atomically upgrades a v%i ancestor without replacing native IDs', async version => {
    const path = join(directory, 'sessions', `${root}.jsonl`);
    const records = [...transcript.loadTranscript(path).byId.values()];
    const nativeIds = records.map(record => record.id);
    await manager.close();
    await writeFile(path, records.map(record => JSON.stringify(record.type === 'session'
      ? { ...record, version } : record)).join('\n') + '\n');
    manager = new SessionManager(directory);
    await child();
    const state = transcript.loadTranscript(path);
    expect(state.version).toBe(3);
    expect([...state.byId.keys()].slice(0, nativeIds.length)).toEqual(nativeIds);
  });

  it('forks current retained facts but excludes facts produced after an explicit cut', async () => {
    const cut = manager.getLeafId(root)!;
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant', content: 'retained child',
    });
    const snapshot = await manager.forkSession(root);
    expect(manager.getHistory({ sessionId: root }).scopes?.[0]?.status).toBe('running');
    expect(manager.getHistory({ sessionId: snapshot.sessionId }).scopes?.[0]?.status).toBe('unknown');
    await manager.endSubagentPresentation({
      ...a, outcome: 'ok', durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 },
    });
    const whole = await manager.forkSession(root);
    const earlier = await manager.forkSession(root, cut);
    await manager.deleteTransientSubagentTranscript(a.sessionId);
    expect(manager.getHistory({ sessionId: earlier.sessionId }).items).toHaveLength(1);
    expect(manager.getHistory({ sessionId: whole.sessionId }).items).toHaveLength(2);
    const reloaded = new SessionManager(directory);
    expect(reloaded.getHistory({ sessionId: whole.sessionId }).scopes?.[0]?.status).toBe('terminal');
    await reloaded.close();
  });

  it('excludes off-branch facts from History and forks', async () => {
    const original = manager.getLeafId(root)!;
    const abandoned = await manager.appendMessage(root, {
      turnId: 'abandoned', role: 'assistant',
      content: [{ type: 'tool_use', id: 'abandoned-task', name: 'task', input: {} }],
    });
    const a = await child(root, 'abandoned', 'abandoned-task');
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant', content: 'off-branch child',
    });
    manager.branch(root, original);
    await manager.appendMessage(root, { turnId: 'active', role: 'user', content: 'new branch' });
    expect(manager.getHistory({ sessionId: root }).items).toHaveLength(2);
    expect(() => manager.getHistory({ sessionId: root, beforeEntryId: abandoned.id }))
      .toThrow(expect.objectContaining({ code: 'SESSION_HISTORY_CURSOR_INVALID' }));
    const fork = await manager.forkSession(root);
    expect(copies(fork.sessionId)).toHaveLength(0);
  });

  it.each([false, true])('reparents direct fork scopes without changing source identities (terminal=%s)', async terminal => {
    const a = await child();
    const anchor = await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'a-task', name: 'task', input: {} }],
    });
    const b = await child(a.sessionId, a.turnId, 'a-task', 2);
    await manager.appendMessage(b.sessionId, {
      turnId: b.turnId, role: 'assistant', content: 'nested answer',
    });
    if (terminal) {
      for (const identity of [b, a]) {
        await manager.endSubagentPresentation({
          ...identity, outcome: 'ok', durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 },
        });
      }
    }
    const cut = await manager.appendMessage(root, {
      turnId: 'root-turn', role: 'assistant', content: 'before task completion',
    });
    const sourceCopies = copies(root);
    for (const entryId of [undefined, cut.id]) {
      const fork = await manager.forkSession(root, entryId);
      expect(copies(fork.sessionId)).toEqual(sourceCopies.map(record => ({
        ...record,
        body: (record.body.type === 'subagent_start' || record.body.type === 'subagent_end')
          && record.body.callerSessionId === root
          ? { ...record.body, callerSessionId: fork.sessionId } : record.body,
      })));
      const reloaded = new SessionManager(directory);
      try {
        const page = reloaded.getHistory({ sessionId: fork.sessionId });
        expect(page.scopes).toEqual(expect.arrayContaining([
          expect.objectContaining({ sessionId: a.sessionId, callerSessionId: fork.sessionId }),
          expect.objectContaining({ sessionId: b.sessionId, callerSessionId: a.sessionId }),
        ]));
        expect(page.items).toContainEqual(expect.objectContaining({
          sourceSessionId: a.sessionId, sourceEntryId: anchor.id,
        }));
      } finally {
        await reloaded.close();
      }
    }
    expect(manager.getHistory({ sessionId: root }).scopes).toContainEqual(
      expect.objectContaining({ sessionId: a.sessionId, callerSessionId: root }),
    );
    expect(copies(root)).toEqual(sourceCopies);
  });

  it.each([
    [15, 10, 25], [0, 50, 50], [0, 10, 10], [0, 105, 105],
  ])('accumulates complete Turns: older=%i latest=%i returns=%i', async (older, latest, expected) => {
    const total = older + latest;
    for (let index = 1; index < total; index++) {
      await manager.appendMessage(root, {
        turnId: older > 0 && index >= older ? 'latest-turn' : 'root-turn',
        role: 'user', content: `message-${index}`,
      });
    }
    const page = manager.getHistory({ sessionId: root, limit: 20 });
    expect(page.items).toHaveLength(expected);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    expect(() => manager.getHistory({ sessionId: root, beforeEntryId: page.items[1]!.entryId }))
      .toThrow(expect.objectContaining({ code: 'SESSION_HISTORY_CURSOR_INVALID' }));
  });

  it('surfaces ancestor write failures after source persistence and releases locks', async () => {
    const a = await child();
    const logged = vi.spyOn(Logger.get('SessionManager'), 'error');
    const path = join(directory, 'sessions', `${root}.jsonl`);
    const backup = `${path}.backup`;
    await rename(path, backup);
    await mkdir(path);
    try {
      await expect(manager.appendMessage(a.sessionId, {
        turnId: a.turnId, role: 'assistant', content: 'source survives',
      })).rejects.toMatchObject({
        code: 'SESSION_PERSISTENCE_FAILED',
        message: expect.stringContaining(root),
      });
      expect(manager.getMessages(a.sessionId).at(-1)?.message.content).toBe('source survives');
      expect(logged).toHaveBeenCalledWith('ancestor presentation persistence failed', expect.objectContaining({
        sourceSessionId: a.sessionId,
        targetSessionId: root,
        phase: 'append_transcript',
      }));
      expect(JSON.stringify(logged.mock.calls)).not.toContain('source survives');
    } finally {
      await rmdir(path);
      await rename(backup, path);
    }
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant', content: 'next write',
    });
    expect(await readFile(path, 'utf8')).toContain('next write');
  });

  it('retains a published artifact through an ancestor copy after the source is removed', async () => {
    const anchor = manager.getLeafId(root)!;
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'work', input: {} }],
    });
    await manager.appendToolExecutionAccepted(a.sessionId, {
      turnId: a.turnId, callId: 'call', executionId: 'execution', toolName: 'work',
    });
    const bytes = Buffer.from('snapshot');
    const failures = vi.fn();
    const sweep = () => attachmentStore.sweep(new AbortController().signal,
      (retain, signal) => manager.collectRetainedAttachments(retain, signal), failures);
    const terminal = { executionId: 'execution', outcome: 'success' as const, content: 'done' };
    const snapshot = { bytes, mediaType: 'image/png' as const, dimensions: { width: 1, height: 1 } };
    const signal = new AbortController().signal;
    const save = attachmentStore.storeOriginal.bind(attachmentStore);
    const saved = vi.spyOn(attachmentStore, 'storeOriginal').mockImplementationOnce(async (...args) => {
      const reference = await save(...args);
      await sweep();
      await expect(attachmentStore.readOriginal(reference)).resolves.toEqual(bytes);
      return reference;
    });
    const publication = manager.publishToolExecutionArtifact(a.sessionId, terminal, snapshot, signal);
    const duplicate = manager.publishToolExecutionArtifact(a.sessionId, terminal, snapshot, signal);
    await expect(duplicate).rejects.toThrow('conflicting terminal');
    const result = await publication;
    expect(saved).toHaveBeenCalledTimes(1);
    expect(result.followUp.status).toBe('complete');
    const copy = copies(root).find(record => record.sourceEntryId === result.entryId);
    if (copy?.body.type !== 'tool_execution_terminal' || !copy.body.artifact) {
      throw new Error('Expected an ancestor copy with an image artifact.');
    }
    const artifact = copy.body.artifact;
    expect(historyTool(manager, a.sessionId, 'call')).toMatchObject({
      status: 'success', result_content: 'done',
    });
    expect(historyTool(manager, a.sessionId, 'call')?.artifact).toEqual({
      entryId: result.entryId, reference: artifact,
    });
    expect(manager.findHistoryArtifact(a.sessionId, result.entryId, artifact.attachmentId)).toEqual(artifact);
    expect(manager.findHistoryArtifact(root, result.entryId, artifact.attachmentId)).toBeUndefined();
    expect(manager.findHistoryArtifact(root, copy.id, randomUUID())).toBeUndefined();
    const unrelated = await manager.materializeSession({ sessionId: randomUUID(), createdAt: 1 });
    expect(manager.findHistoryArtifact(unrelated.sessionId, copy.id, artifact.attachmentId)).toBeUndefined();
    await expect(manager.settleToolExecutionTerminal(a.sessionId, { ...terminal, outcome: 'failed' }, artifact))
      .rejects.toThrow('invalid image artifact');
    await expect(manager.settleToolExecutionTerminal(a.sessionId, terminal, artifact)).resolves.toEqual(result);
    const other = await attachmentStore.storeOriginal(createAttachmentId(), bytes, artifact);
    await expect(manager.settleToolExecutionTerminal(a.sessionId, terminal, other)).rejects.toThrow('conflicting terminal');
    await manager.deleteTransientSubagentTranscript(a.sessionId);

    await sweep();
    expect(failures).not.toHaveBeenCalled();
    await expect(attachmentStore.readOriginal(artifact)).resolves.toEqual(bytes);
    await expect(attachmentStore.readOriginal(other)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(manager.findHistoryArtifact(root, copy.id, artifact.attachmentId)).toEqual(artifact);
    await manager.appendMessage(root, { turnId: 'another-turn', role: 'user', content: 'continue' });
    const reloaded = new SessionManager(directory);
    try {
      expect(reloaded.findHistoryArtifact(root, copy.id, artifact.attachmentId)).toEqual(artifact);
      expect(historyTool(reloaded, root, 'call')?.artifact).toEqual({ entryId: copy.id, reference: artifact });
    } finally {
      await reloaded.close();
    }
    const before = await manager.forkSession(root, anchor);
    expect(manager.findHistoryArtifact(before.sessionId, copy.id, artifact.attachmentId)).toBeUndefined();
    expect(historyTool(manager, before.sessionId, 'call')).toBeUndefined();
    const after = await manager.forkSession(root);
    expect(manager.findHistoryArtifact(after.sessionId, copy.id, artifact.attachmentId)).toEqual(artifact);
    expect(historyTool(manager, after.sessionId, 'call')?.artifact).toEqual({ entryId: copy.id, reference: artifact });
    const rootRecord = transcript.loadTranscript(join(directory, 'sessions', `${root}.jsonl`)).byId.get(anchor);
    if (!rootRecord?.parentId) throw new Error('Expected an anchor with a parent.');
    manager.branch(root, rootRecord.parentId);
    expect(manager.findHistoryArtifact(root, copy.id, artifact.attachmentId)).toBeUndefined();
    expect(historyTool(manager, root, 'call')).toBeUndefined();
  });

  it.each([false, true])('resolves publication cancellation against the source append (committed: %s)', async committed => {
    await manager.appendToolExecutionAccepted(root, {
      turnId: 'root-turn', callId: 'root-task', executionId: 'execution', toolName: 'task',
    });
    const controller = new AbortController();
    const cancellation = new Error('cancelled');
    const bytes = Buffer.from('snapshot');
    const save = attachmentStore.storeOriginal.bind(attachmentStore);
    let snapshot: ImageAttachmentReference | undefined;
    vi.spyOn(attachmentStore, 'storeOriginal').mockImplementationOnce(async (...args) => {
      const reference = await save(...args);
      snapshot = reference;
      if (!committed) controller.abort(cancellation);
      return reference;
    });
    if (committed) {
      const append = transcript.appendToTranscript;
      vi.spyOn(transcript, 'appendToTranscript').mockImplementationOnce(async (path, record) => {
        await append(path, record);
        controller.abort(cancellation);
      });
    }
    const publication = manager.publishToolExecutionArtifact(root, {
      executionId: 'execution', outcome: 'success', content: 'done',
    }, { bytes, mediaType: 'image/png', dimensions: { width: 1, height: 1 } }, controller.signal);
    if (committed) {
      await expect(publication).resolves.toMatchObject({ followUp: { status: 'complete' } });
    } else {
      await expect(publication).rejects.toBe(cancellation);
    }
    expect(controller.signal.aborted).toBe(true);
    if (!snapshot) throw new Error('Expected a stored snapshot before cancellation.');
    const failures = vi.fn();
    await attachmentStore.sweep(new AbortController().signal,
      (retain, signal) => manager.collectRetainedAttachments(retain, signal), failures);
    expect(failures).not.toHaveBeenCalled();
    if (committed) {
      await expect(attachmentStore.readOriginal(snapshot)).resolves.toEqual(bytes);
    } else {
      await expect(attachmentStore.readOriginal(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('keeps the native terminal but not its later artifact in a fork at an explicit cut', async () => {
    const cut = manager.getLeafId(root)!;
    await manager.appendToolExecutionAccepted(root, {
      turnId: 'root-turn', callId: 'root-task', executionId: 'execution', toolName: 'task',
    });
    const artifact = await attachmentStore.storeOriginal(createAttachmentId(), Buffer.from('snapshot'), {
      mediaType: 'image/png', dimensions: { width: 1, height: 1 },
    });
    const result = await manager.settleToolExecutionTerminal(root, {
      executionId: 'execution', outcome: 'success', content: 'done',
    }, artifact);
    const before = await manager.forkSession(root, cut);
    const after = await manager.forkSession(root);
    const getTerminal = (sessionId: string) => transcript.loadTranscript(
      join(directory, 'sessions', `${sessionId}.jsonl`),
    ).byId.get(result.entryId);
    expect(getTerminal(before.sessionId)).toMatchObject({ outcome: 'success', content: 'done' });
    expect(getTerminal(before.sessionId)).not.toHaveProperty('artifact');
    expect(getTerminal(after.sessionId)).toMatchObject({ artifact });
    expect(manager.findHistoryArtifact(before.sessionId, result.entryId, artifact.attachmentId)).toBeUndefined();
    expect(manager.findHistoryArtifact(after.sessionId, result.entryId, artifact.attachmentId)).toEqual(artifact);
    expect(historyTool(manager, before.sessionId, 'root-task')).toMatchObject({ status: 'success', result_content: 'done' });
    expect(historyTool(manager, before.sessionId, 'root-task')).not.toHaveProperty('artifact');
    expect(historyTool(manager, after.sessionId, 'root-task')?.artifact).toEqual({ entryId: result.entryId, reference: artifact });
  });

  it('does not make an artifact visible on a branch where its tool call is absent', async () => {
    const shared = manager.getLeafId(root)!;
    const call = await manager.appendMessage(root, {
      turnId: 'tool-turn', role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'work', input: {} }],
    });
    await manager.appendToolExecutionAccepted(root, {
      turnId: 'tool-turn', callId: 'call', executionId: 'execution', toolName: 'work',
    });
    manager.branch(root, shared);
    const otherBranch = await manager.appendMessage(root, { turnId: 'other', role: 'user', content: 'other' });
    const { entryId } = await manager.publishToolExecutionArtifact(root, {
      executionId: 'execution', outcome: 'success', content: 'done',
    }, { bytes: Buffer.from('snapshot'), mediaType: 'image/png', dimensions: { width: 1, height: 1 } },
    new AbortController().signal);
    const terminal = transcript.loadTranscript(join(directory, 'sessions', `${root}.jsonl`)).byId.get(entryId);
    if (terminal?.type !== 'tool_execution_terminal' || !terminal.artifact) {
      throw new Error('Expected the persisted artifact terminal.');
    }
    expect(terminal.parentId).toBe(otherBranch.id);
    expect(manager.findHistoryArtifact(root, entryId, terminal.artifact.attachmentId)).toBeUndefined();
    expect(historyTool(manager, root, 'call')).toBeUndefined();
    manager.branch(root, call.id);
    expect(manager.findHistoryArtifact(root, entryId, terminal.artifact.attachmentId)).toBeUndefined();
    expect(historyTool(manager, root, 'call')).toMatchObject({ status: 'success', result_content: 'done' });
    expect(historyTool(manager, root, 'call')).not.toHaveProperty('artifact');
  });

  it('returns the persisted source terminal identity when source metadata fails', async () => {
    await manager.appendToolExecutionAccepted(root, {
      turnId: 'root-turn', callId: 'root-task', executionId: 'execution', toolName: 'task',
    });
    const terminal = { executionId: 'execution', outcome: 'success' as const, content: 'done' };
    const error = new Error('source metadata write failed');
    vi.spyOn(sessionStore, 'updateStore').mockRejectedValueOnce(error);

    const result = await manager.settleToolExecutionTerminal(root, terminal);
    expect(result.followUp).toEqual({ status: 'failed', phase: 'source_metadata', error });
    const path = join(directory, 'sessions', `${root}.jsonl`);
    expect(transcript.loadTranscript(path).byId.get(result.entryId)).toMatchObject(terminal);
    await expect(manager.settleToolExecutionTerminal(root, terminal)).resolves.toEqual({
      entryId: result.entryId, followUp: { status: 'complete' },
    });
    expect([...transcript.loadTranscript(path).byId.values()]
      .filter(record => record.type === 'tool_execution_terminal')).toHaveLength(1);
  });

  it('does not report a confirmed terminal when the source append rejects', async () => {
    await manager.appendToolExecutionAccepted(root, {
      turnId: 'root-turn', callId: 'root-task', executionId: 'execution', toolName: 'task',
    });
    const error = new Error('source append failed');
    vi.spyOn(transcript, 'appendToTranscript').mockRejectedValueOnce(error);
    const metadata = vi.spyOn(sessionStore, 'updateStore');

    await expect(manager.settleToolExecutionTerminal(root, {
      executionId: 'execution', outcome: 'success', content: 'done',
    })).rejects.toBe(error);
    expect(metadata).not.toHaveBeenCalled();
    expect(manager.getAsyncToolRecords(root).some(record => record.type === 'tool_execution_terminal')).toBe(false);
  });

  it('reconciles a source append that wrote the record before rejecting', async () => {
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'work', input: {} }],
    });
    await manager.appendToolExecutionAccepted(a.sessionId, {
      turnId: a.turnId, callId: 'call', executionId: 'execution', toolName: 'work',
    });
    const append = transcript.appendToTranscript;
    vi.spyOn(transcript, 'appendToTranscript').mockImplementationOnce(async (path, record) => {
      await append(path, record);
      throw new Error('source append did not acknowledge completion');
    });
    const terminal = { executionId: 'execution', outcome: 'success' as const, content: 'done' };

    const result = await manager.settleToolExecutionTerminal(a.sessionId, terminal);
    expect(result.followUp.status).toBe('complete');
    expect(copies(root).find(record => record.sourceEntryId === result.entryId)?.body).toMatchObject(terminal);
    await expect(manager.settleToolExecutionTerminal(a.sessionId, terminal)).resolves.toEqual(result);
    const records = transcript.loadTranscript(join(directory, 'sessions', `${a.sessionId}.jsonl`)).byId;
    expect([...records.values()].filter(record => record.type === 'tool_execution_terminal'))
      .toEqual([expect.objectContaining({ id: result.entryId, ...terminal })]);
  });

  it('does not republish when a committed append could not be confirmed', async () => {
    await manager.appendToolExecutionAccepted(root, {
      turnId: 'root-turn', callId: 'root-task', executionId: 'execution', toolName: 'task',
    });
    const appendError = new Error('source append reported failure');
    const readError = new Error('source transcript unreadable');
    const append = transcript.appendToTranscript;
    const appended = vi.spyOn(transcript, 'appendToTranscript').mockImplementationOnce(async (path, record) => {
      await append(path, record);
      throw appendError;
    });
    vi.spyOn(transcript, 'loadTranscript').mockImplementationOnce(() => { throw readError; });
    const metadata = vi.spyOn(sessionStore, 'updateStore');
    const saved = vi.spyOn(attachmentStore, 'storeOriginal');
    const signal = new AbortController().signal;
    const publish = () => manager.publishToolExecutionArtifact(root, {
      executionId: 'execution', outcome: 'success', content: 'done',
    }, { bytes: Buffer.from('snapshot'), mediaType: 'image/png', dimensions: { width: 1, height: 1 } }, signal);

    await expect(publish()).rejects.toMatchObject({ errors: [appendError, readError] });
    await expect(publish()).rejects.toThrow('conflicting terminal');
    expect(saved).toHaveBeenCalledTimes(1);
    expect(appended).toHaveBeenCalledTimes(1);
    expect(metadata).not.toHaveBeenCalled();
  });

  it.each([true, false])('reconciles an ancestor append error only if the copy exists (written: %s)', async (written) => {
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'work', input: {} }],
    });
    await manager.appendToolExecutionAccepted(a.sessionId, {
      turnId: a.turnId, callId: 'call', executionId: 'execution', toolName: 'work',
    });
    const append = transcript.appendToTranscript;
    const error = new Error('ancestor append failed');
    let attemptedCopyId: string | undefined;
    vi.spyOn(transcript, 'appendToTranscript').mockImplementation(async (path, record) => {
      if (record.type === 'presentation' && record.body.type === 'tool_execution_terminal') {
        attemptedCopyId = record.id;
        if (written) await append(path, record);
        throw error;
      }
      await append(path, record);
    });
    const terminal = { executionId: 'execution', outcome: 'success' as const, content: 'done' };
    const artifact = await attachmentStore.storeOriginal(createAttachmentId(), Buffer.from('snapshot'), {
      mediaType: 'image/png', dimensions: { width: 1, height: 1 },
    });
    const result = await manager.settleToolExecutionTerminal(a.sessionId, terminal, artifact);
    if (!attemptedCopyId) throw new Error('Expected an attempted ancestor copy.');
    expect(manager.findHistoryArtifact(root, attemptedCopyId, artifact.attachmentId)).toEqual(written ? artifact : undefined);
    const observedTool = historyTool(manager, root, 'call');
    expect(observedTool).toMatchObject({ execution_id: 'execution' });
    if (written) {
      expect(observedTool?.artifact).toEqual({ entryId: attemptedCopyId, reference: artifact });
    } else {
      expect(observedTool).not.toHaveProperty('artifact');
    }
    const copiesForTerminal = () => copies(root).filter(record => record.sourceEntryId === result.entryId);
    expect(copiesForTerminal()).toHaveLength(written ? 1 : 0);
    if (written) {
      expect(result.followUp.status).toBe('complete');
      await expect(manager.settleToolExecutionTerminal(a.sessionId, terminal, artifact)).resolves.toEqual(result);
      expect(copiesForTerminal()).toHaveLength(1);
    } else {
      expect(result.followUp).toMatchObject({ status: 'failed', phase: 'ancestor_presentation', error: { cause: error } });
    }
  });

  it.each(['legacy append', 'settlement'] as const)('%s diagnoses metadata failures after a durable ancestor copy', async (mode) => {
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'call', name: 'work', input: {} }],
    });
    await manager.appendToolExecutionAccepted(a.sessionId, {
      turnId: a.turnId, callId: 'call', executionId: 'execution', toolName: 'work',
    });
    const failure = Object.assign(new Error('EPERM: operation not permitted, rename sessions.json'), {
      code: 'EPERM', syscall: 'rename',
    });
    const logged = vi.spyOn(Logger.get('SessionManager'), 'error');
    vi.spyOn(sessionStore, 'updateStore').mockRejectedValueOnce(failure);
    const terminal = { executionId: 'execution', outcome: 'success' as const, content: 'private tool output' };

    const persistenceError = { code: 'SESSION_PERSISTENCE_FAILED', cause: failure };
    let confirmedEntryId: string | undefined;
    if (mode === 'legacy append') {
      await expect(manager.appendToolExecutionTerminal(a.sessionId, terminal)).rejects.toMatchObject(persistenceError);
    } else {
      const result = await manager.settleToolExecutionTerminal(a.sessionId, terminal);
      expect(result.followUp).toMatchObject({
        status: 'failed', phase: 'ancestor_presentation', error: persistenceError,
      });
      confirmedEntryId = result.entryId;
    }
    const retained = copies(root).filter(record => record.body.type === 'tool_execution_terminal');
    expect(retained).toHaveLength(1);
    const sourceEntryId = retained[0]!.sourceEntryId;
    if (mode === 'settlement') expect(confirmedEntryId).toBe(sourceEntryId);
    expect(manager.getAsyncToolRecords(a.sessionId)).toContainEqual(expect.objectContaining({
      id: sourceEntryId, type: 'tool_execution_terminal', ...terminal,
    }));
    expect(logged).toHaveBeenCalledExactlyOnceWith('ancestor presentation persistence failed', {
      sourceSessionId: a.sessionId,
      sourceEntryId,
      targetSessionId: root,
      phase: 'update_metadata',
      error: failure.message,
      errorName: 'Error',
      errorCode: 'EPERM',
      syscall: 'rename',
    });
    expect(JSON.stringify(logged.mock.calls)).not.toContain(terminal.content);

    expect(await manager.appendToolExecutionTerminal(a.sessionId, terminal)).toBe(sourceEntryId);
    expect(copies(root).filter(record => record.sourceEntryId === sourceEntryId)).toHaveLength(1);
  });

  it('replays a partially copied lifecycle using the same fact identity in every ancestor', async () => {
    const a = await child();
    await manager.appendMessage(a.sessionId, {
      turnId: a.turnId, role: 'assistant',
      content: [{ type: 'tool_use', id: 'nested-task', name: 'task', input: {} }],
    });
    const b = await child(a.sessionId, a.turnId, 'nested-task', 2);
    const terminal = { ...b, outcome: 'ok' as const, durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 } };
    const path = join(directory, 'sessions', `${root}.jsonl`);
    const backup = `${path}.backup`;
    await rename(path, backup);
    await mkdir(path);
    try {
      await expect(manager.endSubagentPresentation(terminal)).rejects.toMatchObject({
        code: 'SESSION_PERSISTENCE_FAILED',
      });
    } finally {
      await rmdir(path);
      await rename(backup, path);
    }
    await manager.endSubagentPresentation(terminal);
    const localEnds = copies(a.sessionId).filter(record => record.body.type === 'subagent_end');
    const rootEnds = copies(root).filter(record => record.body.type === 'subagent_end');
    expect(localEnds).toHaveLength(1);
    expect(rootEnds).toHaveLength(1);
    expect(rootEnds[0]?.sourceEntryId).toBe(localEnds[0]?.sourceEntryId);
  });

  it('serializes competing source and ancestor writes without holding cross-Session locks', async () => {
    const a = await child();
    const b = await child();
    await Promise.all([
      manager.appendMessage(a.sessionId, { turnId: a.turnId, role: 'assistant', content: 'A' }),
      manager.appendMessage(b.sessionId, { turnId: b.turnId, role: 'assistant', content: 'B' }),
      manager.appendMessage(root, { turnId: 'root-turn', role: 'user', content: 'steering' }),
    ]);
    expect(manager.getHistory({ sessionId: root }).items).toHaveLength(4);
    expect(manager.getMessages(root).at(-1)?.message.content).toBe('steering');
  });
});
