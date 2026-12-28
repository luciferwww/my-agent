import { randomUUID } from 'node:crypto';
import { access, appendFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_RAW_MAX_BYTES } from '../media/constants.js';
import { SessionError } from './errors.js';
import { withFileLock } from './lock.js';
import { SessionManager } from './SessionManager.js';
import { loadTranscript } from './transcript.js';
import * as sessionStore from './store.js';

describe('SessionManager lifecycle persistence', () => {
  let agentHome: string;
  let manager: SessionManager;
  let now: number;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'session-manager-lifecycle-test-'));
    now = 200;
    manager = new SessionManager(agentHome, { now: () => now });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await manager.close().catch(() => undefined);
    await rm(agentHome, { recursive: true, force: true });
  });

  async function materialize(title?: string): Promise<string> {
    const sessionId = randomUUID();
    await manager.materializeSession({
      sessionId,
      createdAt: 100,
      ...(title === undefined ? {} : { title }),
    });
    await manager.appendMessage(sessionId, {
      turnId: 'turn-materialize',
      role: 'user',
      content: 'hello',
    });
    return sessionId;
  }

  async function createChild(): Promise<string> {
    const callerSessionId = await materialize('Caller');
    const input = { sessionId: randomUUID(), callerSessionId, createdAt: 250 };
    manager.registerPreparingSubagentSession(input);
    await manager.createTransientSubagentTranscript(input);
    return input.sessionId;
  }

  it('prepares the same exchange repeatedly for a persisted root, but not for a Child or deleted root', async () => {
    const root = await materialize();
    const child = await createChild();
    const signal = new AbortController().signal;
    const exchange = join(await realpath(agentHome), 'work', root, 'files', 'exchange');

    const [first, second] = await Promise.all([
      manager.prepareExchangeDirectory(root, signal),
      manager.prepareExchangeDirectory(root, signal),
    ]);
    expect(first.path).toBe(exchange);
    expect(second).toEqual(first);
    await expect(readdir(exchange)).resolves.toEqual([]);
    await expect(manager.prepareExchangeDirectory(child, signal)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await manager.deleteSession(root);
    await expect(manager.prepareExchangeDirectory(root, signal)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  });

  it('stores image bytes under the owning Session and persists only a typed relative reference', async () => {
    const sessionId = await materialize();
    const messageId = randomUUID();
    const bytes = Buffer.from('session-owned image bytes');
    const [reference] = await manager.storeSessionImages(sessionId, messageId, [{
      bytes,
      mediaType: 'image/png',
      dimensions: { width: 4, height: 3 },
    }]);
    if (!reference) throw new Error('Session image write returned no reference.');

    await manager.appendMessage(sessionId, {
      messageId,
      turnId: 'image-turn',
      role: 'user',
      content: [reference],
    });

    expect(reference).toEqual({
      type: 'image_file',
      path: `work/${sessionId}/files/attachments/${messageId}-1.png`,
      mediaType: 'image/png',
      byteLength: bytes.byteLength,
      dimensions: { width: 4, height: 3 },
    });
    await expect(manager.readSessionWorkFile(
      sessionId, `attachments/${messageId}-1.png`, new AbortController().signal,
    )).resolves.toEqual(bytes);

    const transcript = await readFile(join(agentHome, 'sessions', `${sessionId}.jsonl`), 'utf8');
    expect(transcript).toContain(JSON.stringify(reference));
    expect(transcript).not.toContain(bytes.toString('base64'));
    expect(manager.getMessages(sessionId).at(-1)?.message.content).toEqual([reference]);
  });

  it('keeps Fork image references owned by and readable from their source Session', async () => {
    const sourceSessionId = await materialize();
    const messageId = randomUUID();
    const bytes = Buffer.from('source-owned image');
    const [reference] = await manager.storeSessionImages(sourceSessionId, messageId, [{
      bytes,
      mediaType: 'image/png',
      dimensions: { width: 2, height: 2 },
    }]);
    if (!reference) throw new Error('Session image write returned no reference.');
    const message = await manager.appendMessage(sourceSessionId, {
      messageId,
      turnId: 'source-image-turn',
      role: 'user',
      content: [reference],
    });

    const fork = await manager.forkSession(sourceSessionId, message.id);

    expect(manager.getMessages(fork.sessionId).at(-1)?.message.content).toEqual([reference]);
    await expect(manager.readSessionImageFile(reference, new AbortController().signal)).resolves.toEqual(bytes);
    await expect(manager.deleteSession(sourceSessionId)).rejects.toMatchObject({ code: 'SESSION_HAS_DESCENDANTS' });
  });

  it('rejects a linked ancestor without creating an exchange at its target', async () => {
    const root = await materialize();
    const rootWork = join(agentHome, 'work', root);
    const outside = join(agentHome, 'outside');
    await mkdir(rootWork, { recursive: true });
    await mkdir(outside);
    await symlink(outside, join(rootWork, 'files'), process.platform === 'win32' ? 'junction' : 'dir');

    await expect(manager.prepareExchangeDirectory(root, new AbortController().signal))
      .rejects.toMatchObject({ code: 'SESSION_PERSISTENCE_FAILED' });
    await expect(readdir(outside)).resolves.toEqual([]);
  });

  it('rejects a linked attachments directory before writing image bytes', async () => {
    const sessionId = await materialize();
    const files = await manager.prepareSessionWorkDirectory(sessionId, new AbortController().signal);
    const outside = join(agentHome, 'outside-attachments');
    await mkdir(outside);
    await symlink(outside, join(files, 'attachments'), process.platform === 'win32' ? 'junction' : 'dir');

    await expect(manager.storeSessionImages(sessionId, randomUUID(), [{
      bytes: Buffer.from('not written'),
      mediaType: 'image/png',
      dimensions: { width: 1, height: 1 },
    }])).rejects.toMatchObject({ code: 'SESSION_PERSISTENCE_FAILED' });
    await expect(readdir(outside)).resolves.toEqual([]);
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')('reads bounded Session bytes without following directory links', async () => {
    const sessionId = await materialize();
    const signal = new AbortController().signal;
    const work = join(agentHome, 'work', sessionId);
    const files = join(work, 'files');
    const sibling = join(agentHome, 'sibling');
    const source = join(files, 'fixture.bin');
    // Each Host uses its own fixtures: a directory link type and its own separator.
    const separator = process.platform === 'win32' ? '\\' : '/';
    const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
    await mkdir(files, { recursive: true });
    await mkdir(sibling);
    await writeFile(join(sibling, 'fixture.bin'), 'other');
    await symlink(sibling, join(files, 'alias'), directoryLink);
    const bytes = Buffer.alloc(ATTACHMENT_RAW_MAX_BYTES, 17);
    await writeFile(source, bytes);
    expect((await manager.readSessionWorkFile(sessionId, 'fixture.bin', signal)).equals(bytes)).toBe(true);
    await expect(manager.readSessionWorkFile(sessionId, `alias${separator}fixture.bin`, signal)).rejects.toThrow('open rejected');
    await expect(manager.readSessionWorkFile(sessionId, `..${separator}fixture.bin`, signal)).rejects.toThrow('relative path');
    await expect(manager.readSessionWorkFile(sessionId, 'fixture.bin', AbortSignal.abort())).rejects.toThrow();
    await writeFile(source, Buffer.alloc(ATTACHMENT_RAW_MAX_BYTES + 1));
    await expect(manager.readSessionWorkFile(sessionId, 'fixture.bin', signal)).rejects.toThrow('byte limit');
    await rename(files, join(work, 'old-files'));
    await symlink(sibling, files, directoryLink);
    await expect(manager.readSessionWorkFile(sessionId, 'fixture.bin', signal)).rejects.toThrow('open rejected');
    await manager.deleteSession(sessionId);
    await expect(manager.readSessionWorkFile(sessionId, 'fixture.bin', signal)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  });

  it.skipIf(process.platform !== 'linux')('rejects a symbolic link or a second link as the source', async () => {
    const sessionId = await materialize();
    const signal = new AbortController().signal;
    const files = join(agentHome, 'work', sessionId, 'files');
    await mkdir(files, { recursive: true });
    await writeFile(join(files, 'fixture.bin'), 'bytes');
    await symlink('fixture.bin', join(files, 'link.bin'));
    await expect(manager.readSessionWorkFile(sessionId, 'link.bin', signal)).rejects.toThrow('open rejected');
    await link(join(files, 'fixture.bin'), join(files, 'second.bin'));
    await expect(manager.readSessionWorkFile(sessionId, 'fixture.bin', signal)).rejects.toThrow('one link');
    await manager.deleteSession(sessionId);
  });

  it('reclaims only orphaned work directories after the owning execution tree settles', async () => {
    const signal = new AbortController().signal;
    await expect(manager.sweepOrphanedWorkDirectories(signal, () => false)).resolves.toBeUndefined();
    const active = await materialize();
    const retained = await materialize();
    const child = await createChild();
    const workDir = join(agentHome, 'work');
    const exchange = join(workDir, active, 'files', 'exchange');
    const marker = join(exchange, 'result.txt');
    const childWork = join(workDir, child, 'files');
    const linkId = randomUUID();
    const link = join(workDir, linkId);
    const other = join(workDir, 'not-a-session-id');
    await mkdir(exchange, { recursive: true });
    await writeFile(marker, 'result');
    await mkdir(childWork, { recursive: true });
    await mkdir(join(workDir, retained));
    await mkdir(other);
    await symlink(other, link, 'junction');
    await manager.deleteSession(active);
    await manager.retainTransientSubagentTranscript(child, 'ok');
    now = 250 + 24 * 60 * 60 * 1000;

    await manager.sweepExpiredSubagentTranscripts(signal);
    await manager.sweepOrphanedWorkDirectories(signal, sessionId => sessionId === active);
    expect(await readFile(marker, 'utf8')).toBe('result');
    await expect(access(childWork)).rejects.toMatchObject({ code: 'ENOENT' });

    await manager.sweepOrphanedWorkDirectories(signal, () => false);
    expect((await readdir(workDir)).sort()).toEqual([retained, 'not-a-session-id', linkId].sort());
  });

  it.each(['missing', 'invalid'])('keeps orphaned work when the index is %s', async (state) => {
    const work = join(agentHome, 'work', randomUUID());
    await mkdir(work, { recursive: true });
    if (state === 'invalid') {
      await materialize();
      await writeFile(join(agentHome, 'sessions', 'sessions.json'), '{');
    }

    await expect(manager.sweepOrphanedWorkDirectories(new AbortController().signal, () => false))
      .rejects.toMatchObject({ code: state === 'invalid' ? 'SESSION_DATA_INVALID' : 'ENOENT' });
    await expect(access(work)).resolves.toBeUndefined();
  });

  it('preserves a Subagent file, cache and expiry when deletion cannot commit', async () => {
    const sessionId = await createChild();
    await manager.appendMessage(sessionId, { turnId: 'child-turn', role: 'assistant', content: 'result' });
    await manager.retainTransientSubagentTranscript(sessionId, 'ok');
    const transcriptPath = join(agentHome, 'sessions', `${sessionId}.jsonl`);
    const storePath = join(agentHome, 'sessions', 'sessions.json');
    const before = await readFile(storePath, 'utf8');
    const failure = Object.assign(new Error('rename failed'), { code: 'EPERM' });
    vi.spyOn(sessionStore, 'updateStore').mockRejectedValueOnce(failure);

    await expect(manager.deleteTransientSubagentTranscript(sessionId)).rejects.toBe(failure);
    expect(await readFile(storePath, 'utf8')).toBe(before);
    await expect(access(transcriptPath)).resolves.toBeUndefined();
    expect(manager.resolveSession(sessionId)?.kind).toBe('subagent');
    expect(manager.getMessages(sessionId)[0]?.message.content).toBe('result');
    now = 250 + 24 * 60 * 60 * 1000;
    await manager.sweepExpiredSubagentTranscripts(new AbortController().signal);
    expect(manager.resolveSession(sessionId)).toBeUndefined();
    await expect(access(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps deletion committed when file cleanup fails and reclaims the orphan on restart', async () => {
    const sessionId = await createChild();
    const transcriptPath = join(agentHome, 'sessions', `${sessionId}.jsonl`);
    const backup = `${transcriptPath}.backup`;
    await rename(transcriptPath, backup);
    await mkdir(transcriptPath);
    try {
      await expect(manager.deleteTransientSubagentTranscript(sessionId)).rejects.toMatchObject({
        syscall: 'unlink',
      });
      expect(sessionStore.loadStore(join(agentHome, 'sessions', 'sessions.json')).sessions[sessionId])
        .toBeUndefined();
      expect(manager.resolveSession(sessionId)).toBeUndefined();
      expect(() => manager.getMessages(sessionId)).toThrowError(SessionError);
      await expect(manager.appendMessage(sessionId, {
        turnId: 'late-turn', role: 'user', content: 'must not resurrect',
      })).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    } finally {
      await rmdir(transcriptPath);
      await rename(backup, transcriptPath);
    }

    await manager.close();
    manager = new SessionManager(agentHome, { now: () => now });
    await manager.initialize();
    await expect(access(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(manager.resolveSession(sessionId)).toBeUndefined();
  });

  it('queues writes behind deletion and rejects them after the Store commit', async () => {
    const sessionId = await createChild();
    const updateStore = sessionStore.updateStore;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(sessionStore, 'updateStore').mockImplementationOnce(async (...args) => {
      entered();
      await blocked;
      return updateStore(...args);
    });

    const deletion = manager.deleteTransientSubagentTranscript(sessionId);
    await started;
    const write = manager.appendMessage(sessionId, {
      turnId: 'late-turn', role: 'user', content: 'must not resurrect',
    });
    const rejected = expect(write).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    release();
    await deletion;
    await rejected;
    await expect(access(join(agentHome, 'sessions', `${sessionId}.jsonl`)))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not delete an expired Child if shutdown starts before its Store mutation', async () => {
    const sessionId = await createChild();
    await manager.retainTransientSubagentTranscript(sessionId);
    now = 250 + 24 * 60 * 60 * 1000;
    const controller = new AbortController();
    const storePath = join(agentHome, 'sessions', 'sessions.json');
    const updateStore = sessionStore.updateStore;
    vi.spyOn(sessionStore, 'updateStore').mockImplementationOnce((...args) => {
      controller.abort();
      return updateStore(...args);
    });

    await manager.sweepExpiredSubagentTranscripts(controller.signal);

    expect(controller.signal.aborted).toBe(true);
    expect(manager.resolveSession(sessionId)?.kind).toBe('subagent');
    expect(sessionStore.loadStore(storePath).sessions[sessionId]).toBeDefined();
    await expect(access(join(agentHome, 'sessions', `${sessionId}.jsonl`))).resolves.toBeUndefined();
  });

  it('materializes metadata and a Transcript root without writing a user message', async () => {
    const sessionId = randomUUID();
    await manager.materializeSession({ sessionId, createdAt: 100, title: 'First' });

    expect(manager.getPersistedSession(sessionId)).toEqual({
      sessionId,
      title: 'First',
      createdAt: 100,
      updatedAt: 200,
    });
    expect(manager.getMessages(sessionId)).toEqual([]);

    const transcript = await readFile(
      join(agentHome, 'sessions', `${sessionId}.jsonl`),
      'utf8',
    );
    expect(transcript.trim().split('\n')).toHaveLength(1);
  });

  it('lists active and archived Sessions separately and deterministically', async () => {
    const firstId = await materialize('Same title');
    now = 300;
    const secondId = await materialize('Same title');
    await manager.archiveSession(secondId);

    expect(manager.listSessions().map((entry) => entry.sessionId)).toEqual([firstId]);
    expect(manager.listSessions({ archived: true }).map((entry) => entry.sessionId)).toEqual([
      secondId,
    ]);

    now = 400;
    await manager.unarchiveSession(secondId);
    expect(manager.listSessions().map((entry) => entry.sessionId)).toEqual([
      secondId,
      firstId,
    ]);
  });

  it('keeps a transient Subagent Transcript out of Session discovery', async () => {
    const callerSessionId = await materialize('Caller');
    const childSessionId = randomUUID();

    manager.registerPreparingSubagentSession({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    expect(manager.resolveSession(childSessionId)).toEqual({
      kind: 'subagent',
      sessionId: childSessionId,
    });
    await manager.createTransientSubagentTranscript({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });

    expect(manager.getPersistedSession(childSessionId)).toBeUndefined();
    expect(manager.resolveSession(childSessionId)).toEqual({
      kind: 'subagent',
      sessionId: childSessionId,
      entry: { sessionId: childSessionId, callerSessionId, createdAt: 250 },
    });
    expect(manager.listSessions().map((entry) => entry.sessionId)).toEqual([callerSessionId]);
    expect(manager.getMessages(childSessionId)).toEqual([]);
    const store = JSON.parse(await readFile(
      join(agentHome, 'sessions', 'sessions.json'),
      'utf8',
    ));
    expect(store.sessions[childSessionId]).toEqual({
      kind: 'subagent',
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
      updatedAt: 250,
    });

    await manager.appendMessage(childSessionId, {
      turnId: 'child-turn',
      role: 'user',
      content: 'delegated work',
    });
    expect(manager.getMessages(childSessionId)[0]?.message.content).toBe('delegated work');

    const transcriptPath = join(agentHome, 'sessions', `${childSessionId}.jsonl`);
    const [root] = (await readFile(transcriptPath, 'utf8')).trim().split('\n');
    expect(JSON.parse(root!)).toMatchObject({
      type: 'session',
      provenance: { type: 'subagent', callerSessionId },
    });

    await manager.appendMessage(childSessionId, {
      turnId: 'child-turn',
      role: 'assistant',
      content: 'done',
    });
    expect(manager.getMessages(childSessionId)).toHaveLength(2);

    await manager.deleteTransientSubagentTranscript(childSessionId);
    await expect(access(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(() => manager.getMessages(childSessionId)).toThrowError(SessionError);
  });

  it('retains a terminal Subagent Transcript for 24 hours without extending on reads', async () => {
    const callerSessionId = await materialize('Caller');
    const childSessionId = randomUUID();
    manager.registerPreparingSubagentSession({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.createTransientSubagentTranscript({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.appendMessage(childSessionId, {
      turnId: 'child-turn',
      role: 'assistant',
      content: 'retained result',
    });

    await manager.retainTransientSubagentTranscript(childSessionId);
    const sweep = () => manager.sweepExpiredSubagentTranscripts(new AbortController().signal);
    now = 250 + 12 * 60 * 60 * 1000;
    await sweep();
    expect(manager.resolveSession(childSessionId)?.kind).toBe('subagent');
    expect(manager.getMessages(childSessionId)[0]?.message.content).toBe('retained result');
    await manager.retainTransientSubagentTranscript(childSessionId);

    now = 250 + 24 * 60 * 60 * 1000 - 1;
    await sweep();
    expect(manager.resolveSession(childSessionId)?.kind).toBe('subagent');

    now++;
    expect(manager.resolveSession(childSessionId)?.kind).toBe('subagent');
    await sweep();
    expect(manager.resolveSession(childSessionId)).toBeUndefined();
    expect(() => manager.getMessages(childSessionId)).toThrowError(SessionError);
  });

  it('removes a retained Subagent Transcript immediately when deleted explicitly', async () => {
    const callerSessionId = await materialize('Caller');
    const childSessionId = randomUUID();
    manager.registerPreparingSubagentSession({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.createTransientSubagentTranscript({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.retainTransientSubagentTranscript(childSessionId);

    await manager.deleteTransientSubagentTranscript(childSessionId);
    expect(manager.resolveSession(childSessionId)).toBeUndefined();
    await expect(access(join(agentHome, 'sessions', `${childSessionId}.jsonl`)))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const store = JSON.parse(await readFile(
      join(agentHome, 'sessions', 'sessions.json'),
      'utf8',
    ));
    expect(store.sessions[childSessionId]).toBeUndefined();
  });

  it('restores an unexpired retained Subagent after the manager restarts', async () => {
    const callerSessionId = await materialize('Caller');
    const childSessionId = randomUUID();
    manager.registerPreparingSubagentSession({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.createTransientSubagentTranscript({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.appendMessage(childSessionId, {
      turnId: 'child-turn',
      role: 'assistant',
      content: 'retained across restart',
    });
    now = 1_000;
    await manager.retainTransientSubagentTranscript(childSessionId, 'ok');
    const storedBeforeRestart = JSON.parse(
      await readFile(join(agentHome, 'sessions', 'sessions.json'), 'utf8'),
    );
    const expiresAt = storedBeforeRestart.sessions[childSessionId].expiresAt as number;

    await manager.close();

    expect(manager.resolveSession(childSessionId)).toBeUndefined();
    await expect(access(join(agentHome, 'sessions', `${childSessionId}.jsonl`))).resolves
      .toBeUndefined();

    now = expiresAt - 1;
    manager = new SessionManager(agentHome, { now: () => now });
    await manager.initialize();
    expect(manager.resolveSession(childSessionId)?.kind).toBe('subagent');
    expect(manager.getMessages(childSessionId)[0]?.message.content).toBe(
      'retained across restart',
    );

    now++;
    await manager.sweepExpiredSubagentTranscripts(new AbortController().signal);
    expect(manager.resolveSession(childSessionId)).toBeUndefined();
  });

  it('marks a nonterminal Subagent interrupted when the manager restarts', async () => {
    const callerSessionId = await materialize('Caller');
    const childSessionId = randomUUID();
    manager.registerPreparingSubagentSession({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.createTransientSubagentTranscript({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.appendMessage(childSessionId, {
      turnId: 'child-turn',
      role: 'assistant',
      content: 'partial result',
    });

    await manager.close();
    now = 500;
    manager = new SessionManager(agentHome, { now: () => now });
    await manager.initialize();

    expect(manager.resolveSession(childSessionId)?.kind).toBe('subagent');
    expect(manager.getMessages(childSessionId)[0]?.message.content).toBe('partial result');
    const store = JSON.parse(await readFile(
      join(agentHome, 'sessions', 'sessions.json'),
      'utf8',
    ));
    expect(store.sessions[childSessionId]).toMatchObject({
      kind: 'subagent',
      completedAt: 500,
      outcome: 'interrupted',
    });
    expect(store.sessions[childSessionId].expiresAt).toBe(500 + 24 * 60 * 60 * 1000);
  });

  it('recovers expired Subagents until the first sweep but removes missing entries at initialization', async () => {
    const callerSessionId = await materialize('Caller');
    const expiredSessionId = randomUUID();
    const missingSessionId = randomUUID();
    for (const childSessionId of [expiredSessionId, missingSessionId]) {
      manager.registerPreparingSubagentSession({
        sessionId: childSessionId,
        callerSessionId,
        createdAt: 250,
      });
      await manager.createTransientSubagentTranscript({
        sessionId: childSessionId,
        callerSessionId,
        createdAt: 250,
      });
      now = 300;
      await manager.retainTransientSubagentTranscript(childSessionId, 'ok');
    }
    const expiredPath = join(agentHome, 'sessions', `${expiredSessionId}.jsonl`);
    const missingPath = join(agentHome, 'sessions', `${missingSessionId}.jsonl`);
    await manager.close();
    await rm(missingPath);

    now = 300 + 24 * 60 * 60 * 1000;
    manager = new SessionManager(agentHome, { now: () => now });
    await manager.initialize();

    expect(manager.resolveSession(expiredSessionId)?.kind).toBe('subagent');
    expect(manager.resolveSession(missingSessionId)).toBeUndefined();
    await expect(access(expiredPath)).resolves.toBeUndefined();
    await manager.sweepExpiredSubagentTranscripts(new AbortController().signal);
    expect(manager.resolveSession(expiredSessionId)).toBeUndefined();
    await expect(access(expiredPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const store = JSON.parse(await readFile(
      join(agentHome, 'sessions', 'sessions.json'),
      'utf8',
    ));
    expect(store.sessions[expiredSessionId]).toBeUndefined();
    expect(store.sessions[missingSessionId]).toBeUndefined();
  });

  it('rejects Chat lifecycle operations for a persisted Subagent entry', async () => {
    const callerSessionId = await materialize('Caller');
    const childSessionId = randomUUID();
    manager.registerPreparingSubagentSession({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.createTransientSubagentTranscript({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    const transcriptPath = join(agentHome, 'sessions', `${childSessionId}.jsonl`);
    const transcriptBeforeConflict = await readFile(transcriptPath, 'utf8');

    await expect(manager.materializeSession({
      sessionId: childSessionId,
      createdAt: 300,
    })).rejects.toMatchObject({ code: 'SESSION_PERSISTENCE_FAILED' });
    await expect(manager.renameSession(childSessionId, { title: 'Child' })).rejects
      .toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await expect(manager.archiveSession(childSessionId)).rejects
      .toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await expect(manager.deleteSession(childSessionId)).rejects
      .toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await expect(manager.forkSession(childSessionId)).rejects
      .toMatchObject({ code: 'SESSION_NOT_FOUND' });
    expect(await readFile(transcriptPath, 'utf8')).toBe(transcriptBeforeConflict);
  });

  it('does not touch the Session Store when appending to a transient Transcript', async () => {
    const callerSessionId = await materialize('Caller');
    const childSessionId = randomUUID();
    manager.registerPreparingSubagentSession({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });
    await manager.createTransientSubagentTranscript({
      sessionId: childSessionId,
      callerSessionId,
      createdAt: 250,
    });

    await writeFile(join(agentHome, 'sessions', 'sessions.json'), '{invalid');
    await manager.appendMessage(childSessionId, {
      turnId: 'child-turn',
      role: 'user',
      content: 'delegated work',
    });

    expect(manager.getMessages(childSessionId)[0]?.message.content).toBe('delegated work');
  });

  it('renames and clears a title without exposing arbitrary metadata updates', async () => {
    const sessionId = await materialize();
    now = 300;

    await expect(manager.renameSession(sessionId, { title: '   ' })).rejects.toMatchObject({
      code: 'SESSION_TITLE_INVALID',
    });
    expect(await manager.renameSession(sessionId, { title: '  Renamed  ' })).toMatchObject({
      title: 'Renamed',
      updatedAt: 300,
    });
    expect(await manager.renameSession(sessionId, { title: null })).not.toHaveProperty('title');
  });

  it('rejects unknown or malformed identities without creating resources', async () => {
    await expect(manager.renameSession(randomUUID(), { title: 'Nope' })).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND',
    });
    await expect(manager.materializeSession({
      sessionId: '../outside',
      createdAt: 100,
    })).rejects.toBeInstanceOf(SessionError);
    expect(manager.listSessions()).toEqual([]);
  });

  it('forks selected linear history and protects the source from deletion', async () => {
    const sourceId = await materialize('Source');
    await manager.appendMessage(sourceId, {
      turnId: 'turn-reply',
      role: 'assistant',
      content: 'reply',
    });

    const laterMessageId = (await manager.appendMessage(sourceId, {
      turnId: 'turn-later',
      role: 'user',
      content: 'later',
      reasoning: { effort: 'high' },
    })).id;

    const fork = await manager.forkSession(sourceId, laterMessageId);

    expect(fork).toMatchObject({ forkedFromSessionId: sourceId, title: 'Source' });
    expect(manager.getMessages(fork.sessionId).map((message) => message.message.content)).toEqual([
      'hello',
      'reply',
      'later',
    ]);
    expect(manager.getMessages(fork.sessionId).at(-1)?.message.reasoning)
      .toEqual({ effort: 'high' });
    await expect(manager.deleteSession(sourceId)).rejects.toMatchObject({
      code: 'SESSION_HAS_DESCENDANTS',
    });
  });

  it('preserves internal Thinking replay across forks while keeping History safe', async () => {
    const sourceId = await materialize('Thinking history');
    const assistantId = (await manager.appendMessage(sourceId, {
      turnId: 'thinking-turn',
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
      }, {
        type: 'text',
        text: 'answer',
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
    })).id;

    const fork = await manager.forkSession(sourceId, assistantId);
    const forkedMessage = manager.getMessages(fork.sessionId).at(-1)?.message;
    expect(forkedMessage).toMatchObject({
      invocation: { id: 'invocation-1' },
      content: [{
        type: 'thinking',
        replay: { payload: { opaque: 'private replay state' } },
      }, {
        type: 'text',
        text: 'answer',
      }],
    });

    const history = manager.getHistory({ sessionId: fork.sessionId });
    expect(history.items.at(-1)?.content).toEqual([{
      type: 'thinking',
      id: 'invocation-1:thinking-0',
      status: 'complete',
      text: 'visible summary',
    }, {
      type: 'text',
      text: 'answer',
    }]);
    expect(JSON.stringify(history)).not.toContain('private replay state');
  });

  it('projects terminal Tool status into History and preserves it across a fork', async () => {
    const sourceId = await materialize('Tool history');
    const assistantId = (await manager.appendMessage(sourceId, {
      turnId: 'tool-turn',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call-1', name: 'demo', input: {} }],
    })).id;
    await manager.appendToolExecutionAccepted(sourceId, {
      turnId: 'tool-turn',
      callId: 'call-1',
      executionId: 'execution-1',
      toolName: 'demo',
    });
    await manager.appendToolExecutionTerminal(sourceId, {
      executionId: 'execution-1',
      outcome: 'failed',
      content: 'demo failed',
    });
    await manager.appendHostTaskCompletion(sourceId, {
      turnId: 'tool-turn',
      completion: {
        executionId: 'execution-1',
        toolName: 'demo',
        status: 'failed',
        content: 'demo failed',
      },
    });

    const expected = [{
      type: 'tool_use',
      id: 'call-1',
      name: 'demo',
      input: {},
      execution_id: 'execution-1',
      status: 'error',
      result_content: 'demo failed',
    }];
    expect(manager.getHistory({ sessionId: sourceId }).items.at(-1)?.content).toEqual(expected);

    const fork = await manager.forkSession(sourceId, assistantId);
    expect(manager.getHistory({ sessionId: fork.sessionId }).items.at(-1)?.content)
      .toEqual(expected);

    const nestedFork = await manager.forkSession(fork.sessionId);
    expect(manager.getHistory({ sessionId: nestedFork.sessionId }).items.at(-1)?.content)
      .toEqual(expected);
  });

  it('reloads independent authorization scopes and minimal final results without altering the Tool result', async () => {
    const sessionId = await materialize();
    await manager.appendToolExecutionAccepted(sessionId, {
      turnId: 'turn', callId: 'call', executionId: 'execution', toolName: 'read_file',
    });
    const operations = [{ action: 'read' as const, targets: [{ type: 'file' as const, path: join(agentHome, 'file.txt') }] }];
    for (const requestId of ['denied', 'approved']) {
      await manager.appendToolAuthorizationRequest(sessionId, { requestId, executionId: 'execution', operations });
      await manager.finalizeToolAuthorization(sessionId, { requestId, executionId: 'execution' }, record => {
        record(requestId === 'approved'
          ? { code: 'approved', source: 'smart_reviewer', message: 'Do not persist Reviewer details.' }
          : { code: 'user_denied', message: 'Do not persist this message.' });
        return true;
      });
    }
    await manager.appendToolExecutionTerminal(sessionId, {
      executionId: 'execution', outcome: 'success', content: 'Tool handled the first rejection.',
    });
    const reloaded = new SessionManager(agentHome);
    try {
      await reloaded.initialize();
      expect(reloaded.getAsyncToolRecords(sessionId)).toEqual(manager.getAsyncToolRecords(sessionId));
      const text = await readFile(join(agentHome, 'sessions', `${sessionId}.jsonl`), 'utf8');
      expect(text).not.toContain('Do not persist');
      expect(reloaded.getAsyncToolRecords(sessionId).filter(record => record.type === 'tool_authorization_result')
        .map(record => record.result)).toEqual([
        { code: 'user_denied' }, { code: 'approved', source: 'smart_reviewer' },
      ]);
    } finally {
      await reloaded.close();
    }
  });

  it('rejects authorization without acceptance, duplicate finalization and approval after execution ends', async () => {
    const sessionId = await materialize();
    const scope = {
      requestId: 'request', executionId: 'execution',
      operations: [{ action: 'read' as const, targets: [{ type: 'file' as const, path: join(agentHome, 'file.txt') }] }],
    };
    await expect(manager.appendToolAuthorizationRequest(sessionId, scope)).rejects.toThrow(/accepted execution/);
    await manager.appendToolExecutionAccepted(sessionId, {
      turnId: 'turn', callId: 'call', executionId: 'execution', toolName: 'read_file',
    });
    await manager.appendToolAuthorizationRequest(sessionId, scope);
    await manager.appendToolExecutionTerminal(sessionId, { executionId: 'execution', outcome: 'success', content: 'done' });
    await expect(manager.finalizeToolAuthorization(sessionId, scope, record => {
      record({ code: 'approved', source: 'user' });
      return true;
    })).rejects.toThrow(/has ended/);
    await manager.finalizeToolAuthorization(sessionId, scope, record => {
      record({ code: 'aborted', message: 'Execution ended.' });
      return true;
    });
    await expect(manager.finalizeToolAuthorization(sessionId, scope, () => true)).rejects.toThrow(/already finalized/);
  });

  it('writes flat exec authorization facts and rejects legacy variants on write and read', async () => {
    const sessionId = await materialize();
    await manager.appendToolExecutionAccepted(sessionId, {
      turnId: 'turn', callId: 'call', executionId: 'execution', toolName: 'exec',
    });
    const operation = { action: 'exec' as const, command: 'test', cwd: agentHome, env: {} };
    const legacy = { ...operation, mode: 'yield', yieldMs: 25 };
    await expect(manager.appendToolAuthorizationRequest(sessionId, {
      requestId: 'legacy', executionId: 'execution', operations: [legacy],
    })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(manager.getAsyncToolRecords(sessionId)).not.toContainEqual(expect.objectContaining({
      type: 'tool_authorization_request',
    }));
    await manager.appendToolAuthorizationRequest(sessionId, {
      requestId: 'current', executionId: 'execution', operations: [operation],
    });
    const transcriptFile = join(agentHome, 'sessions', `${sessionId}.jsonl`);
    const authorization = [...loadTranscript(transcriptFile).byId.values()]
      .find(entry => entry.type === 'tool_authorization_request');
    expect(authorization).toMatchObject({ operations: [operation] });

    await appendFile(transcriptFile, JSON.stringify({
      ...authorization, id: randomUUID(), requestId: 'legacy', operations: [legacy],
    }) + '\n', 'utf8');
    expect(() => loadTranscript(transcriptFile)).toThrow(/invalid operations/);
  });

  it('removes temporary and unindexed Transcript artifacts at initialization', async () => {
    const indexedId = await materialize();
    const orphanId = randomUUID();
    const sessionsDir = join(agentHome, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(join(sessionsDir, `${orphanId}.jsonl`), 'orphan\n');
    await writeFile(join(sessionsDir, `${orphanId}.${randomUUID()}.tmp`), 'temporary\n');

    await manager.initialize();

    expect(await readdir(sessionsDir)).toEqual(expect.arrayContaining([
      `${indexedId}.jsonl`,
      'sessions.json',
    ]));
    expect(await readdir(sessionsDir)).not.toEqual(expect.arrayContaining([
      `${orphanId}.jsonl`,
    ]));
    expect((await readdir(sessionsDir)).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('leaves no visible Session after Store commit failure and permits retry', async () => {
    const sessionId = randomUUID();
    const sessionsDir = join(agentHome, 'sessions');
    const storePath = join(sessionsDir, 'sessions.json');
    const transcriptPath = join(sessionsDir, `${sessionId}.jsonl`);
    await mkdir(sessionsDir);

    let materialization!: Promise<unknown>;
    await withFileLock(storePath, async () => {
      materialization = manager.materializeSession({
        sessionId,
        createdAt: 100,
      });
      await waitForPath(transcriptPath);
      await mkdir(storePath);
    });

    await expect(materialization).rejects.toMatchObject({ code: 'SESSION_PERSISTENCE_FAILED' });
    await rm(storePath, { recursive: true });
    expect(manager.getPersistedSession(sessionId)).toBeUndefined();
    await expect(access(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(manager.materializeSession({
      sessionId,
      createdAt: 100,
    })).resolves.toMatchObject({ sessionId });
    expect(manager.getMessages(sessionId)).toHaveLength(0);
  });
});

async function waitForPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  throw new Error(`Timed out waiting for ${path}.`);
}