import { randomUUID } from 'crypto';
import { appendFileSync } from 'fs';
import { lstat, mkdir, readdir, realpath, rename, rm, unlink, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { isDeepStrictEqual } from 'node:util';
import { SessionError, SessionWorkDirectoryError } from './errors.js';
import { withFileLock } from './lock.js';
import type { AuthorizationResult } from '../tools/operation-authorization.js';
import { isCanonicalSessionId, loadStore, loadStoreForMaintenance, updateStore } from './store.js';
import {
  loadTranscript,
  loadTranscriptForMaintenance,
  resolveLinearPath,
  appendToTranscript,
  findLastCompaction,
  replaceTranscript,
  assertImageAttachmentBlock,
  assertPresentationBody,
  assertTerminalArtifact,
} from './transcript.js';
import { createAttachmentId, type AttachmentStore, type ImageAttachmentReference } from '../media/attachment-store.js';
import type {
  ExecutionTerminalFact,
  HostTaskCompletion,
} from '../tools/execution.js';
import type {
  AsyncToolTranscriptRecord,
  ResolvedSession,
  SessionEntry,
  SessionStoreEntry,
  SubagentSessionEntry,
  SubagentSessionOutcome,
  SubagentSessionStoreEntry,
  TranscriptState,
  MessageRecord,
  SessionRecord,
  CompactionRecord,
  ContentBlock,
  SessionHistoryPage,
  SessionHistoryQuery,
  SessionHistoryArtifact,
  SessionHistoryContentBlock,
  TranscriptEntry,
  ToolExecutionAcceptedRecord,
  ToolAuthorizationRequestRecord,
  ToolAuthorizationResultRecord,
  ToolExecutionTerminalRecord,
  HostTaskCompletionRecord,
  TurnAbortedRecord,
  UpdateSessionInput,
  PresentationBody,
  PresentationRecord,
  SubagentPresentationIdentity,
  SubagentPresentationEnd,
  SessionHistoryScope,
} from './types.js';
import {
  normalizeReasoningPreference,
  projectThinkingText,
  type ReasoningPreference,
} from '../model-invocation/index.js';
import { Logger } from '../../platform/logger/index.js';
import { bindDirectory, type DirectoryBinding } from '../../platform/filesystem/directory-binding.js';
import { readWindowsConfinedFile } from '../../platform/filesystem/windows-confined-read.js';
import { ATTACHMENT_RAW_MAX_BYTES } from '../media/constants.js';

const SESSIONS_DIR = 'sessions';
const STORE_FILE = 'sessions.json';
const TRANSCRIPT_VERSION = 3;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 100;
const SUBAGENT_RETENTION_MS = 24 * 60 * 60 * 1000;
const CHILD_SWEEP_LIMIT = 32;
const WORK_SWEEP_LIMIT = 32;
const log = Logger.get('SessionManager');

async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function attachmentReferences(content: string | readonly (ContentBlock | SessionHistoryContentBlock)[]): ImageAttachmentReference[] {
  return typeof content === 'string' ? [] : content.filter(block => block.type === 'image_attachment');
}

function transcriptAttachments(record: TranscriptEntry): ImageAttachmentReference[] {
  if (record.type === 'message') return attachmentReferences(record.message.content);
  const fact = record.type === 'presentation' ? record.body : record;
  if (fact.type === 'message') return attachmentReferences(fact.content);
  if (fact.type === 'tool_execution_terminal' && fact.artifact) return [fact.artifact];
  return [];
}

function committedArtifact(record: TranscriptEntry): SessionHistoryArtifact | undefined {
  const terminal = record.type === 'presentation' ? record.body : record;
  if (terminal.type !== 'tool_execution_terminal' || terminal.outcome !== 'success' || !terminal.artifact) return undefined;
  return { entryId: record.id, reference: terminal.artifact };
}

function projectHistoryArtifact(
  record: TranscriptEntry | undefined,
  activeIds: ReadonlySet<string> | undefined,
): SessionHistoryArtifact | undefined {
  if (!record || record.parentId === null || !activeIds?.has(record.parentId)) return undefined;
  return committedArtifact(record);
}

/** SessionManager construction options. */
export interface SessionManagerOptions {
  attachmentStore?: Pick<AttachmentStore, 'publishReferences' | 'storeOriginal' | 'withPublication'>;
  /** Maximum number of leading tool-result characters to retain. */
  toolResultHeadChars?: number;
  /** Maximum number of trailing tool-result characters to retain. */
  toolResultTailChars?: number;
  now?: () => number;
}

export interface SessionMessageInput {
  turnId: string;
  messageId?: string;
  llmRound?: number;
  role: 'user' | 'assistant' | 'toolResult';
  content: string | ContentBlock[];
  invocation?: import('../model-invocation/index.js').AssistantInvocation;
  reasoning?: ReasoningPreference;
  abortMeta?: { partial: boolean; stopReason: 'aborted' };
  turnStopReason?: 'max_llm_calls';
}

export interface MaterializeSessionInput {
  sessionId: string;
  createdAt: number;
  title?: string;
}

export interface CreateTransientSubagentTranscriptInput {
  sessionId: string;
  callerSessionId: string;
  createdAt: number;
}

export interface ToolExecutionAcceptedInput {
  readonly turnId: string;
  readonly callId: string;
  readonly executionId: string;
  readonly toolName: string;
  readonly authorization?: ToolExecutionAcceptedRecord['authorization'];
}

export type ToolExecutionTerminalInput = {
  readonly executionId: string;
} & ExecutionTerminalFact;

type ToolExecutionTerminalSettlement = {
  readonly entryId: string;
  readonly followUp:
    | { readonly status: 'complete' }
    | { readonly status: 'failed'; readonly phase: 'source_metadata' | 'ancestor_presentation'; readonly error: unknown };
};

type NewArtifact = {
  readonly signal: AbortSignal;
  readonly save: () => Promise<ImageAttachmentReference>;
};

export interface HostTaskCompletionInput {
  readonly turnId: string;
  readonly completion: HostTaskCompletion;
}

/**
 * Owns persisted Session metadata and tree-structured Transcript operations.
 * Metadata is stored in <agentHome>/sessions/sessions.json and each Transcript
 * is derived as <agentHome>/sessions/<sessionId>.jsonl.
 */
export class SessionManager {
  private readonly sessionsDir: string;
  private readonly workDir: string;
  private readonly storePath: string;
  private readonly options: SessionManagerOptions;

  /** In-memory Transcript state keyed by canonical Session ID. */
  private transcripts = new Map<string, TranscriptState>();
  private preparingSubagentSessions = new Map<string, SubagentSessionEntry>();
  private transientSubagentSessions = new Map<string, SubagentSessionEntry>();
  private transcriptWriteTails = new Map<string, Promise<void>>();
  private presentationRoutes = new Map<string, {
    identity: SubagentPresentationIdentity;
    routing: {
      readonly rootTurnId: string;
      readonly ancestorSessionIds: readonly string[];
    };
    startEntryId: string;
    endEntryId: string;
    targets: readonly { sessionId: string; anchorId: string }[];
  }>();

  constructor(agentHome: string, options: SessionManagerOptions = {}) {
    this.sessionsDir = join(agentHome, SESSIONS_DIR);
    this.workDir = join(agentHome, 'work');
    this.storePath = join(this.sessionsDir, STORE_FILE);
    this.options = options;
  }

  async initialize(): Promise<void> {
    let fileNames: string[];
    try {
      fileNames = await readdir(this.sessionsDir);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return;
      throw error;
    }

    const transcriptSessionIds = new Set<string>();
    await Promise.all(fileNames.map(async (fileName) => {
      if (fileName.endsWith('.tmp')) {
        await unlink(join(this.sessionsDir, fileName));
        return;
      }
      const match = /^([0-9a-f-]+)\.jsonl$/.exec(fileName);
      if (match && isCanonicalSessionId(match[1])) {
        transcriptSessionIds.add(match[1]);
      }
    }));

    const now = this.now();
    const deleteTranscriptIds = new Set<string>();
    const recovered: SubagentSessionStoreEntry[] = [];
    await updateStore(this.storePath, (store) => {
      for (const [sessionId, entry] of Object.entries(store.sessions)) {
        if (!this.isSubagentStoreEntry(entry)) continue;
        if (!transcriptSessionIds.has(sessionId)) {
          delete store.sessions[sessionId];
          continue;
        }
        let retained = entry;
        if (retained.expiresAt === undefined) {
          const completedAt = Math.max(now, retained.createdAt);
          retained = {
            ...retained,
            updatedAt: completedAt,
            completedAt,
            expiresAt: completedAt + SUBAGENT_RETENTION_MS,
            outcome: 'interrupted',
          };
          store.sessions[sessionId] = retained;
        }
        const expiresAt = retained.expiresAt;
        if (expiresAt === undefined) {
          throw new SessionError(
            'SESSION_DATA_INVALID',
            `Subagent Session "${sessionId}" has no expiration.`,
          );
        }
        recovered.push(retained);
      }

      for (const sessionId of transcriptSessionIds) {
        if (!store.sessions[sessionId]) {
          deleteTranscriptIds.add(sessionId);
        }
      }
    });

    await Promise.all([...deleteTranscriptIds].map((sessionId) =>
      unlink(this.resolveTranscriptPathUnchecked(sessionId))));

    for (const entry of recovered) {
      this.transientSubagentSessions.set(entry.sessionId, this.toSubagentSessionEntry(entry));
    }
  }

  async close(): Promise<void> {
    this.preparingSubagentSessions.clear();
    this.transientSubagentSessions.clear();
    this.presentationRoutes.clear();
  }

  // ── Session CRUD ─────────────────────────────────────

  async materializeSession(input: MaterializeSessionInput): Promise<SessionEntry> {
    this.assertSessionId(input.sessionId);
    await mkdir(this.sessionsDir, { recursive: true });

    if (this.getSessionStoreEntry(input.sessionId)) {
      throw new SessionError(
        'SESSION_PERSISTENCE_FAILED',
        `Session "${input.sessionId}" is already materialized.`,
      );
    }

    const now = Math.max(input.createdAt, this.now());

    const entry: SessionEntry = {
      sessionId: input.sessionId,
      createdAt: input.createdAt,
      updatedAt: now,
      ...(input.title === undefined ? {} : { title: input.title }),
    };

    const sessionRecord: SessionRecord = {
      type: 'session',
      id: randomUUID(),
      parentId: null,
      timestamp: new Date(input.createdAt).toISOString(),
      version: TRANSCRIPT_VERSION,
    };

    await this.persistNewSession(entry, [sessionRecord]);

    return entry;
  }

  async createTransientSubagentTranscript(
    input: CreateTransientSubagentTranscriptInput,
  ): Promise<void> {
    this.assertSessionId(input.sessionId);
    this.requireTranscript(input.callerSessionId);
    await mkdir(this.sessionsDir, { recursive: true });

    const preparing = this.preparingSubagentSessions.get(input.sessionId);
    if (
      !preparing
      || preparing.callerSessionId !== input.callerSessionId
      || preparing.createdAt !== input.createdAt
    ) {
      throw new SessionError(
        'SESSION_PERSISTENCE_FAILED',
        `Subagent Session "${input.sessionId}" is not preparing.`,
      );
    }
    if (
      this.getSessionStoreEntry(input.sessionId)
      || this.transientSubagentSessions.has(input.sessionId)
    ) {
      throw new SessionError(
        'SESSION_PERSISTENCE_FAILED',
        `Transcript "${input.sessionId}" already exists.`,
      );
    }

    const sessionRecord: SessionRecord = {
      type: 'session',
      id: randomUUID(),
      parentId: null,
      timestamp: new Date(input.createdAt).toISOString(),
      version: TRANSCRIPT_VERSION,
      provenance: {
        type: 'subagent',
        callerSessionId: input.callerSessionId,
      },
    };

    let state: TranscriptState;
    let transcriptCreated = false;
    try {
      state = await this.writeNewTranscript(input.sessionId, [sessionRecord]);
      transcriptCreated = true;
      await updateStore(this.storePath, (store) => {
        if (store.sessions[input.sessionId]) {
          throw new SessionError(
            'SESSION_PERSISTENCE_FAILED',
            `Session "${input.sessionId}" already exists.`,
          );
        }
        store.sessions[input.sessionId] = {
          kind: 'subagent',
          sessionId: input.sessionId,
          callerSessionId: input.callerSessionId,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        };
      });
    } catch (error) {
      if (transcriptCreated) {
        await unlink(this.resolveTranscriptPathUnchecked(input.sessionId)).catch(() => undefined);
      }
      throw new SessionError(
        'SESSION_PERSISTENCE_FAILED',
        `Transcript "${input.sessionId}" could not be persisted.`,
        { cause: error },
      );
    }
    this.transientSubagentSessions.set(input.sessionId, preparing);
    this.preparingSubagentSessions.delete(input.sessionId);
    this.transcripts.set(input.sessionId, state);
  }

  registerPreparingSubagentSession(input: CreateTransientSubagentTranscriptInput): void {
    this.assertSessionId(input.sessionId);
    this.requireTranscript(input.callerSessionId);
    if (
      this.getSessionStoreEntry(input.sessionId)
      || this.preparingSubagentSessions.has(input.sessionId)
      || this.transientSubagentSessions.has(input.sessionId)
    ) {
      throw new SessionError(
        'SESSION_PERSISTENCE_FAILED',
        `Subagent Session "${input.sessionId}" already exists.`,
      );
    }
    this.preparingSubagentSessions.set(input.sessionId, Object.freeze({ ...input }));
  }

  clearPreparingSubagentSession(sessionId: string): void {
    this.assertSessionId(sessionId);
    this.preparingSubagentSessions.delete(sessionId);
  }

  async retainTransientSubagentTranscript(
    sessionId: string,
    outcome: SubagentSessionOutcome = 'error',
  ): Promise<void> {
    this.assertSessionId(sessionId);
    if (!this.transientSubagentSessions.has(sessionId)) {
      throw new SessionError('SESSION_NOT_FOUND', `Transcript "${sessionId}" was not found.`);
    }
    await updateStore(this.storePath, (store) => {
      const entry = store.sessions[sessionId];
      if (!this.isSubagentStoreEntry(entry)) {
        throw new SessionError('SESSION_NOT_FOUND', `Transcript "${sessionId}" was not found.`);
      }
      if (entry.expiresAt !== undefined) return;
      const completedAt = Math.max(this.now(), entry.createdAt);
      store.sessions[sessionId] = {
        ...entry,
        updatedAt: completedAt,
        completedAt,
        expiresAt: completedAt + SUBAGENT_RETENTION_MS,
        outcome,
      };
    });
  }

  /** Runs one bounded expiry pass; retention is based on expiresAt, not reference tracing. */
  async sweepExpiredSubagentTranscripts(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const cutoff = this.now();
    let remaining = CHILD_SWEEP_LIMIT;
    for (const entry of Object.values(loadStore(this.storePath).sessions)) {
      if (signal.aborted || remaining === 0) break;
      if (!this.isSubagentStoreEntry(entry) || entry.expiresAt === undefined || entry.expiresAt > cutoff) continue;
      remaining--;
      try {
        await this.deleteSubagentTranscript(entry.sessionId, { cutoff, signal });
      } catch (error) {
        log.warn('retained Subagent Transcript cleanup failed', {
          sessionId: entry.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async collectRetainedAttachments(retain: (id: string) => void, signal: AbortSignal): Promise<void> {
    const store = await loadStoreForMaintenance(this.storePath, signal);
    for (const sessionId of Object.keys(store.sessions)) {
      if (signal.aborted) return;
      const state = await loadTranscriptForMaintenance(this.resolveTranscriptPathUnchecked(sessionId), signal);
      for (const record of state.byId.values()) {
        for (const reference of transcriptAttachments(record)) retain(reference.attachmentId);
      }
    }
  }

  async sweepOrphanedWorkDirectories(
    signal: AbortSignal,
    hasActiveExecutionTree: (sessionId: string) => boolean,
  ): Promise<void> {
    if (signal.aborted) return;
    const root = await lstatIfPresent(this.workDir);
    if (!root) return;
    if (!root.isDirectory()) throw new Error('Session work root is not a directory.');

    // An unreadable index is not evidence that any work directory is orphaned.
    const initial = await loadStoreForMaintenance(this.storePath, signal);
    let remaining = WORK_SWEEP_LIMIT;
    for (const entry of await readdir(this.workDir, { withFileTypes: true })) {
      if (signal.aborted || remaining === 0) break;
      const sessionId = entry.name;
      if (!entry.isDirectory() || !isCanonicalSessionId(sessionId)
        || initial.sessions[sessionId] || hasActiveExecutionTree(sessionId)) continue;

      const target = join(this.workDir, sessionId);
      // The scan is only a candidate list; recheck before deleting.
      const current = await loadStoreForMaintenance(this.storePath, signal);
      if (current.sessions[sessionId]) continue;
      const currentRoot = await lstatIfPresent(this.workDir);
      if (!currentRoot?.isDirectory() || currentRoot.dev !== root.dev || currentRoot.ino !== root.ino) {
        throw new Error('Session work root changed during maintenance.');
      }
      const candidate = await lstatIfPresent(target);
      if (!candidate?.isDirectory() || signal.aborted || hasActiveExecutionTree(sessionId)) continue;

      remaining--;
      try {
        await rm(target, { recursive: true, force: true });
      } catch (error) {
        log.warn('Session work directory cleanup failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async prepareExchangeDirectory(rootSessionId: string, signal: AbortSignal): Promise<DirectoryBinding> {
    return this.prepareWorkDirectories(rootSessionId, signal, async files =>
      bindDirectory(join(files, 'exchange')), true);
  }

  prepareSessionWorkDirectory(sessionId: string, signal: AbortSignal): Promise<string> {
    return this.prepareWorkDirectories(sessionId, signal, files => files, false);
  }

  private prepareWorkDirectories<T>(
    sessionId: string, signal: AbortSignal, finish: (files: string) => T | Promise<T>, exchange: boolean,
  ): Promise<T> {
    this.assertSessionId(sessionId);
    return withFileLock(this.storePath, async () => {
      signal.throwIfAborted();
      const store = await loadStoreForMaintenance(this.storePath, signal);
      this.requireSession(store.sessions, sessionId);

      let files: string;
      try {
        const workDir = join(await realpath(dirname(this.workDir)), 'work');
        const root = join(workDir, sessionId);
        files = join(root, 'files');
        // Check each component before descending so an existing junction is never used as a parent.
        for (const directory of [workDir, root, files, ...(exchange ? [join(files, 'exchange')] : [])]) {
          signal.throwIfAborted();
          let entry = await lstatIfPresent(directory);
          if (!entry) {
            await mkdir(directory).catch((error: unknown) => {
              if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
            });
            entry = await lstat(directory);
          }
          if (!entry.isDirectory()) {
            throw new SessionWorkDirectoryError(`Session work path is not a regular directory: ${directory}`);
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error && 'syscall' in error)) throw error;
        throw new SessionWorkDirectoryError('Could not prepare the Session work directory.', { cause: error });
      }
      const result = await finish(files);
      signal.throwIfAborted();
      return result;
    });
  }

  /** Internal reader for a trusted, already-authorized Chat Session. Does not grant publication. */
  async readSessionWorkFile(sessionId: string, relativePath: string, signal: AbortSignal): Promise<Buffer> {
    this.assertSessionId(sessionId);
    return withFileLock(this.storePath, async () => {
      signal.throwIfAborted();
      const store = await loadStoreForMaintenance(this.storePath, signal);
      this.requireSession(store.sessions, sessionId);
      return readWindowsConfinedFile(
        join(this.workDir, sessionId, 'files'), relativePath, ATTACHMENT_RAW_MAX_BYTES, signal,
      );
    });
  }

  async deleteTransientSubagentTranscript(sessionId: string): Promise<void> {
    await this.deleteSubagentTranscript(sessionId);
  }

  private async deleteSubagentTranscript(
    sessionId: string,
    sweep?: { cutoff: number; signal: AbortSignal },
  ): Promise<void> {
    this.assertSessionId(sessionId);
    await this.withTranscriptWrite(sessionId, async () => {
      if (sweep?.signal.aborted) return;
      if (!this.transientSubagentSessions.has(sessionId)) {
        if (sweep) return;
        throw new SessionError('SESSION_NOT_FOUND', `Transcript "${sessionId}" was not found.`);
      }

      let deleted = false;
      await updateStore(this.storePath, (store) => {
        const entry = store.sessions[sessionId];
        if (sweep && (sweep.signal.aborted || !this.isSubagentStoreEntry(entry)
          || entry.expiresAt === undefined || entry.expiresAt > sweep.cutoff)) return;
        if (this.isSubagentStoreEntry(entry)) {
          delete store.sessions[sessionId];
        }
        deleted = true;
      });
      if (!deleted) return;

      // The Store commits logical deletion; leftover files are recovered at startup.
      this.transcripts.delete(sessionId);
      this.transientSubagentSessions.delete(sessionId);
      this.presentationRoutes.delete(sessionId);
      await unlink(this.resolveTranscriptPathUnchecked(sessionId)).catch((error: unknown) => {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      });
    });
  }

  getPersistedSession(sessionId: string): SessionEntry | undefined {
    const entry = this.getSessionStoreEntry(sessionId);
    return this.isSubagentStoreEntry(entry) ? undefined : entry;
  }

  resolveSession(sessionId: string): ResolvedSession | undefined {
    const persisted = this.getPersistedSession(sessionId);
    if (persisted) {
      return { kind: 'chat', sessionId, entry: persisted };
    }
    const subagent = this.transientSubagentSessions.get(sessionId);
    if (subagent) {
      return { kind: 'subagent', sessionId, entry: subagent };
    }
    if (this.preparingSubagentSessions.has(sessionId)) {
      return { kind: 'subagent', sessionId };
    }
    return undefined;
  }

  listSessions(input: { archived?: boolean } = {}): SessionEntry[] {
    const store = loadStore(this.storePath);
    const archived = input.archived ?? false;
    return Object.values(store.sessions)
      .filter((entry): entry is SessionEntry => !this.isSubagentStoreEntry(entry))
      .filter((entry) => (entry.archivedAt !== undefined) === archived)
      .sort((left, right) => right.updatedAt - left.updatedAt
        || left.sessionId.localeCompare(right.sessionId));
  }

  async renameSession(sessionId: string, input: UpdateSessionInput): Promise<SessionEntry> {
    const title = input.title === null ? undefined : input.title?.trim();
    if (input.title !== null && !title) {
      throw new SessionError('SESSION_TITLE_INVALID', 'Session title must not be empty.');
    }

    let updated!: SessionEntry;
    await updateStore(this.storePath, (store) => {
      const entry = this.requireSession(store.sessions, sessionId);
      if (title === undefined) delete entry.title;
      else entry.title = title;
      entry.updatedAt = this.nextTimestamp(entry.updatedAt);
      updated = { ...entry };
    });
    return updated;
  }

  async archiveSession(sessionId: string): Promise<SessionEntry> {
    let updated!: SessionEntry;
    await updateStore(this.storePath, (store) => {
      const entry = this.requireSession(store.sessions, sessionId);
      const now = this.nextTimestamp(entry.updatedAt);
      entry.archivedAt = now;
      entry.updatedAt = now;
      updated = { ...entry };
    });
    return updated;
  }

  async unarchiveSession(sessionId: string): Promise<SessionEntry> {
    let updated!: SessionEntry;
    await updateStore(this.storePath, (store) => {
      const entry = this.requireSession(store.sessions, sessionId);
      delete entry.archivedAt;
      entry.updatedAt = this.nextTimestamp(entry.updatedAt);
      updated = { ...entry };
    });
    return updated;
  }

  assertSessionDeletable(sessionId: string): void {
    const sessions = loadStore(this.storePath).sessions;
    this.requireSession(sessions, sessionId);
    if (Object.values(sessions).some(
      (entry) => !this.isSubagentStoreEntry(entry) && entry.forkedFromSessionId === sessionId,
    )) {
      throw new SessionError(
        'SESSION_HAS_DESCENDANTS',
        `Session "${sessionId}" has fork descendants.`,
      );
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    await updateStore(this.storePath, (store) => {
      this.requireSession(store.sessions, sessionId);
      if (Object.values(store.sessions).some(
        (entry) => !this.isSubagentStoreEntry(entry) && entry.forkedFromSessionId === sessionId,
      )) {
        throw new SessionError(
          'SESSION_HAS_DESCENDANTS',
          `Session "${sessionId}" has fork descendants.`,
        );
      }
      delete store.sessions[sessionId];
    });

    await unlink(this.resolveTranscriptPathUnchecked(sessionId)).catch((error: unknown) => {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    });
    this.transcripts.delete(sessionId);
  }

  async forkSession(sourceSessionId: string, entryId?: string): Promise<SessionEntry> {
    const source = this.requireExistingSession(sourceSessionId);
    const sourceState = this.ensureTranscriptLoaded(sourceSessionId);
    const selectedId = entryId ?? sourceState.leafId;
    const selected = selectedId ? sourceState.byId.get(selectedId) : undefined;
    if (!selected || selected.type !== 'message') {
      throw new SessionError(
        'SESSION_NOT_FOUND',
        `Transcript entry "${entryId ?? ''}" was not found.`,
      );
    }

    const sourceMessages = resolveLinearPath(sourceState, selected.id) as MessageRecord[];
    const sessionId = randomUUID();
    const now = this.now();
    const root: SessionRecord = {
      type: 'session',
      id: randomUUID(),
      parentId: null,
      timestamp: new Date(now).toISOString(),
      version: TRANSCRIPT_VERSION,
    };
    let parentId = root.id;
    const messages = sourceMessages.map((message): MessageRecord => {
      const copy = { ...message, parentId };
      parentId = copy.id;
      return copy;
    });
    const copiedMessageIds = new Set(messages.map((message) => message.id));
    const lifecycle = [...sourceState.byId.values()].filter(
      (record): record is AsyncToolTranscriptRecord => (
        (
          record.type === 'tool_execution_accepted'
          || record.type === 'tool_execution_terminal'
          || record.type === 'host_task_completion'
          || record.type === 'turn_aborted'
        )
        && record.parentId !== null
        && copiedMessageIds.has(record.parentId)
      ),
    );
    const entry: SessionEntry = {
      sessionId,
      createdAt: now,
      updatedAt: now,
      forkedFromSessionId: sourceSessionId,
      ...(source.title === undefined ? {} : { title: source.title }),
    };

    const sourceEntries = [...sourceState.byId.values()];
    const cut = entryId === undefined ? sourceEntries.length - 1
      : sourceEntries.findIndex(record => record.id === selected.id);
    const copiesById = new Map(messages.map(record => [record.id, record]));
    const lifecycleIds = new Set(lifecycle.map(record => record.id));
    const records = sourceEntries.flatMap((record, index): TranscriptEntry[] => {
      const message = copiesById.get(record.id);
      if (message) return [message];
      if (lifecycleIds.has(record.id)) {
        if (index > cut && record.type === 'tool_execution_terminal' && record.artifact) {
          // Keep the execution fact needed for recovery, but not an artifact published after the cut.
          const { artifact: _artifact, ...terminal } = record;
          return [terminal];
        }
        return [record];
      }
      if (index > cut || record.type !== 'presentation'
        || record.parentId === null || !copiedMessageIds.has(record.parentId)) return [];
      if ((record.body.type === 'subagent_start' || record.body.type === 'subagent_end')
        && record.body.callerSessionId === sourceSessionId) {
        return [{ ...record, body: { ...record.body, callerSessionId: sessionId } }];
      }
      return [record];
    });
    await this.publishAttachments(records.flatMap(transcriptAttachments), () =>
      this.persistNewSession(entry, [root, ...records]));
    return entry;
  }

  // Tree-structured message operations.

  async beginSubagentPresentation(input: SubagentPresentationIdentity): Promise<void> {
    const identity = this.presentationIdentity(input);
    assertPresentationBody({ type: 'subagent_start', ...identity }, identity.runId);
    if (this.presentationRoutes.has(identity.sessionId)
      || identity.sessionId === identity.callerSessionId) {
      throw this.lifecycleConflict(`Subagent "${identity.sessionId}" already has a presentation route.`);
    }
    const anchor = this.getMessages(identity.callerSessionId).reverse().find(record =>
      record.turnId === identity.parentTurnId && record.message.role === 'assistant'
      && Array.isArray(record.message.content)
      && record.message.content.some(block =>
        block.type === 'tool_use' && block.id === identity.parentToolUseId));
    if (!anchor) {
      throw this.lifecycleConflict(`Subagent "${identity.sessionId}" has no delegating message anchor.`);
    }
    const targets = [
      { sessionId: identity.callerSessionId, anchorId: anchor.id },
      ...(this.presentationRoutes.get(identity.callerSessionId)?.targets ?? []),
    ];
    const routing = Object.freeze({
      rootTurnId: this.presentationRoutes.get(identity.callerSessionId)?.routing.rootTurnId
        ?? identity.parentTurnId,
      ancestorSessionIds: Object.freeze(targets.map(target => target.sessionId)),
    });
    const route = { identity, targets, routing, startEntryId: randomUUID(), endEntryId: randomUUID() };
    this.presentationRoutes.set(identity.sessionId, route);
    await this.copyPresentationFact(identity.sessionId, route.startEntryId, {
      type: 'subagent_start', ...identity,
    });
  }

  async endSubagentPresentation(input: SubagentPresentationEnd): Promise<void> {
    const route = this.presentationRoutes.get(input.sessionId);
    if (!route || !isDeepStrictEqual(route.identity, this.presentationIdentity(input))) {
      throw this.lifecycleConflict(`Subagent "${input.sessionId}" has no matching presentation route.`);
    }
    await this.copyPresentationFact(input.sessionId, route.endEntryId, {
      type: 'subagent_end', ...route.identity, outcome: input.outcome,
      ...(input.failure === undefined ? {} : { failure: input.failure }),
      usage: input.usage, durationMs: input.durationMs,
    });
  }

  clearSubagentPresentation(sessionId: string): void {
    this.presentationRoutes.delete(sessionId);
  }

  getSubagentPresentationRoute(sessionId: string) {
    return this.presentationRoutes.get(sessionId)?.routing;
  }

  /** Appends a message to the active branch and returns the persisted record. */
  async appendMessage(
    sessionId: string,
    message: SessionMessageInput,
  ): Promise<MessageRecord> {
    return this.publishAttachments(attachmentReferences(message.content), async () => {
      const record = await this.withTranscriptWrite(
        sessionId,
        () => this.appendMessageUnlocked(sessionId, message),
      );
      await this.copySourceRecord(sessionId, record);
      return record;
    });
  }

  private publishAttachments<T>(references: readonly ImageAttachmentReference[], publish: () => Promise<T>): Promise<T> {
    return this.options.attachmentStore
      ? this.options.attachmentStore.publishReferences(references, publish)
      : publish();
  }
  private async appendMessageUnlocked(
    sessionId: string,
    message: SessionMessageInput,
  ): Promise<MessageRecord> {
    const state = this.ensureTranscriptLoaded(sessionId);
    const filePath = this.resolveTranscriptPath(sessionId);
    const { turnId, turnStopReason, messageId, llmRound, ...messagePayload } = message;
    if (messageId !== undefined && (typeof messageId !== 'string' || !messageId.trim())) {
      throw new TypeError('messageId must be a non-empty string.');
    }
    if (llmRound !== undefined && (
      !Number.isSafeInteger(llmRound) || llmRound < 0 || messagePayload.role !== 'assistant'
    )) {
      throw new TypeError('llmRound must be a non-negative safe integer on an Assistant message.');
    }
    if (turnStopReason !== undefined && messagePayload.role !== 'assistant') {
      throw new TypeError('turnStopReason can only be set on an Assistant message.');
    }
    if (messagePayload.reasoning !== undefined && messagePayload.role !== 'user') {
      throw new TypeError('reasoning can only be set on a User message.');
    }
    const reasoning = messagePayload.reasoning === undefined
      ? undefined
      : normalizeReasoningPreference(messagePayload.reasoning).preference;
    const normalizedMessagePayload = reasoning === undefined
      ? messagePayload
      : { ...messagePayload, reasoning };

    // Persist capped tool results so later history loads need no repeated trimming.
    const persistedMessage = normalizedMessagePayload.role === 'toolResult'
      ? {
          ...normalizedMessagePayload,
          content: this.capToolResults(normalizedMessagePayload.content as ContentBlock[]),
        }
      : normalizedMessagePayload;

    const record: MessageRecord = {
      type: 'message',
      id: randomUUID(),
      parentId: state.leafId,
      timestamp: new Date().toISOString(),
      turnId,
      ...(messageId === undefined ? {} : { messageId }),
      ...(llmRound === undefined ? {} : { llmRound }),
      ...(turnStopReason === undefined ? {} : { turnStopReason }),
      message: persistedMessage,
    };
    if (Array.isArray(persistedMessage.content)) {
      for (const block of persistedMessage.content) {
        if (block.type === 'image_attachment') assertImageAttachmentBlock({ ...block }, record.id);
      }
    }

    const requiresV2 = normalizedMessagePayload.invocation !== undefined
      || normalizedMessagePayload.reasoning !== undefined
      || (
        Array.isArray(normalizedMessagePayload.content)
        && normalizedMessagePayload.content.some((block) => block.type === 'thinking')
      );
    const requiredVersion = messageId !== undefined || llmRound !== undefined ? 3 : requiresV2 ? 2 : 1;
    await this.appendVersionedRecord(filePath, state, record, requiredVersion);
    state.leafId = record.id;
    await this.touchSession(sessionId);

    return record;
  }

  /** Returns the active branch in chronological order. */
  getMessages(key: string): MessageRecord[] {
    const state = this.ensureTranscriptLoaded(key);
    return resolveLinearPath(state, state.leafId) as MessageRecord[];
  }

  /** Resolves only references visible through the observing Session's active History. */
  findHistoryAttachment(
    sessionId: string,
    entryId: string,
    attachmentId: string,
  ): ImageAttachmentReference | undefined {
    const record = this.ensureTranscriptLoaded(sessionId).byId.get(entryId);
    if (!record) return undefined;
    const activeEntryId = record.type === 'message' ? record.id : record.parentId;
    if (activeEntryId === null || !this.getMessages(sessionId).some(message => message.id === activeEntryId)) {
      return undefined;
    }
    // Presentation belongs to the observer after it is copied; the source may be gone.
    const content = record.type === 'message' ? record.message.content
      : record.type === 'presentation' && record.body.type === 'message' ? record.body.content
      : undefined;
    return Array.isArray(content)
      ? content.find((block): block is ImageAttachmentReference =>
          block.type === 'image_attachment' && block.attachmentId === attachmentId)
      : undefined;
  }

  /** Resolves an Artifact by the observing Session's local terminal or Presentation entry ID. */
  findHistoryArtifact(sessionId: string, entryId: string, artifactId: string): ImageAttachmentReference | undefined {
    const state = this.ensureTranscriptLoaded(sessionId);
    const record = state.byId.get(entryId);
    if (!record) return undefined;
    const activeIds = new Set(resolveLinearPath(state, state.leafId).map(message => message.id));
    const artifact = projectHistoryArtifact(record, activeIds);
    if (!artifact || artifact.reference.attachmentId !== artifactId) return undefined;
    if (record.type === 'tool_execution_terminal') {
      // A pending execution can settle after the leaf moves to another branch.
      const hasVisibleCall = [...state.byId.values()].some(fact =>
        fact.type === 'tool_execution_accepted' && fact.executionId === record.executionId
        && fact.parentId !== null && activeIds.has(fact.parentId));
      if (!hasVisibleCall) return undefined;
    }
    return artifact.reference;
  }

  findPublishedArtifact(sessionId: string, entryId: string, artifactId: string): ImageAttachmentReference | undefined {
    const record = this.ensureTranscriptLoaded(sessionId).byId.get(entryId);
    const reference = record && committedArtifact(record)?.reference;
    return reference?.attachmentId === artifactId ? reference : undefined;
  }

  findActiveMessageAttachment(sessionId: string, messageId: string, attachmentId: string): ImageAttachmentReference | undefined {
    const record = this.getMessages(sessionId).find(item => item.messageId === messageId && item.message.role === 'user');
    const content = record?.message.content;
    return Array.isArray(content)
      ? content.find((block): block is ImageAttachmentReference =>
          block.type === 'image_attachment' && block.attachmentId === attachmentId)
      : undefined;
  }

  getHistory(query: SessionHistoryQuery): SessionHistoryPage {
    const limit = query.limit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
      throw new TypeError(`Session history limit must be an integer from 1 through ${MAX_HISTORY_LIMIT}.`);
    }

    const state = this.ensureTranscriptLoaded(query.sessionId);
    const messages = this.getMessages(query.sessionId);
    const activeIds = new Set(messages.map(record => record.id));
    const presentation = [...state.byId.values()].filter(
      (record): record is PresentationRecord => record.type === 'presentation'
        && record.parentId !== null && activeIds.has(record.parentId),
    );
    const candidates = [...state.byId.values()].flatMap((record): {
      record: MessageRecord | PresentationRecord;
      localTurnId: string;
    }[] => {
      if (record.type === 'message' && activeIds.has(record.id)) {
        return [{ record, localTurnId: record.turnId }];
      }
      if (record.type === 'presentation' && record.body.type === 'message'
        && record.parentId !== null && activeIds.has(record.parentId)) {
        const anchor = state.byId.get(record.parentId);
        if (anchor?.type === 'message') return [{ record, localTurnId: anchor.turnId }];
      }
      return [];
    });
    const turnIds = [...new Set(messages.map(record => record.turnId))];
    let end = turnIds.length;
    if (query.beforeEntryId !== undefined) {
      const cursor = candidates.find(item => item.record.id === query.beforeEntryId);
      if (!cursor || candidates.find(item => item.localTurnId === cursor.localTurnId) !== cursor) {
        throw new SessionError(
          'SESSION_HISTORY_CURSOR_INVALID',
          'The history cursor is not an active Turn boundary.',
        );
      }
      end = turnIds.indexOf(cursor.localTurnId);
    }
    let start = end;
    let count = 0;
    const counts = new Map<string, number>();
    for (const candidate of candidates) {
      counts.set(candidate.localTurnId, (counts.get(candidate.localTurnId) ?? 0) + 1);
    }
    while (start > 0 && count < limit) {
      count += counts.get(turnIds[--start]!) ?? 0;
    }
    const selectedTurns = new Set(turnIds.slice(start, end));
    const selected = [...selectedTurns].flatMap(turnId =>
      candidates.filter(item => item.localTurnId === turnId));
    const lifecycle = this.getAsyncToolRecords(query.sessionId);
    const items = selected.map(({ record }) => record.type === 'message'
      ? this.projectHistoryMessage(record, lifecycle, activeIds)
      : this.projectPresentationMessage(record, presentation, activeIds));
    const scopes = new Map<string, SessionHistoryScope>();
    for (const record of presentation) {
      const anchor = record.parentId === null ? undefined : state.byId.get(record.parentId);
      if (anchor?.type !== 'message' || !selectedTurns.has(anchor.turnId)) continue;
      const body = record.body;
      if (body.type === 'subagent_start') {
        const { type: _type, ...identity } = body;
        scopes.set(body.sessionId, {
          ...identity,
          status: this.presentationRoutes.get(body.sessionId)?.targets.some(target =>
            target.sessionId === query.sessionId && target.anchorId === record.parentId)
            ? 'running' : 'unknown',
        });
      } else if (body.type === 'subagent_end') {
        const { type: _type, usage: _usage, durationMs: _duration, ...scope } = body;
        scopes.set(body.sessionId, { ...scope, status: 'terminal' });
      }
    }
    const hasMore = start > 0;
    return {
      sessionId: query.sessionId,
      items,
      nextCursor: hasMore ? (items[0]?.entryId ?? null) : null,
      hasMore,
      ...(scopes.size === 0 ? {} : { scopes: [...scopes.values()] }),
    };
  }

  /** Moves the in-memory leaf so subsequent messages form a new branch. */
  branch(key: string, entryId: string): void {
    const state = this.ensureTranscriptLoaded(key);
    if (!state.byId.has(entryId)) {
      throw new Error(`Entry "${entryId}" not found in session "${key}"`);
    }
    state.leafId = entryId;
  }

  /** Returns the current active branch leaf. */
  getLeafId(key: string): string | null {
    const state = this.ensureTranscriptLoaded(key);
    return state.leafId;
  }

  async appendToolExecutionAccepted(
    sessionId: string,
    input: ToolExecutionAcceptedInput,
  ): Promise<string> {
    const id = await this.withTranscriptWrite(sessionId, async () => {
      const state = this.ensureTranscriptLoaded(sessionId);
      const acceptedRecords = this.asyncToolRecords(state)
        .filter((record): record is ToolExecutionAcceptedRecord => (
          record.type === 'tool_execution_accepted'
        ));
      const byExecution = acceptedRecords.find(
        (record) => record.executionId === input.executionId,
      );
      const byCall = acceptedRecords.find(
        (record) => record.turnId === input.turnId && record.callId === input.callId,
      );
      const existing = byExecution ?? byCall;
      if (existing) {
        if (
          existing.executionId === input.executionId
          && existing.turnId === input.turnId
          && existing.callId === input.callId
          && existing.toolName === input.toolName
        ) {
          return existing.id;
        }
        throw this.lifecycleConflict(
          `Tool execution acceptance conflicts with existing record "${existing.id}".`,
        );
      }

      const record: ToolExecutionAcceptedRecord = {
        type: 'tool_execution_accepted',
        id: randomUUID(),
        parentId: state.leafId,
        timestamp: this.nowIso(),
        ...input,
      };
      await this.appendAsyncToolRecord(sessionId, state, record);
      return record.id;
    });
    await this.copySourceRecord(sessionId, this.ensureTranscriptLoaded(sessionId).byId.get(id));
    return id;
  }

  async appendToolAuthorizationRequest(
    sessionId: string,
    input: Pick<ToolAuthorizationRequestRecord, 'requestId' | 'executionId' | 'operations'>,
  ): Promise<void> {
    await this.withTranscriptWrite(sessionId, async () => {
      const state = this.ensureTranscriptLoaded(sessionId);
      const records = this.asyncToolRecords(state);
      if (!records.some(record => record.type === 'tool_execution_accepted'
        && record.executionId === input.executionId)) {
        throw this.lifecycleConflict(`Authorization has no accepted execution "${input.executionId}".`);
      }
      if (records.some(record => record.type === 'tool_execution_terminal'
        && record.executionId === input.executionId)) {
        throw this.lifecycleConflict(`Authorization execution "${input.executionId}" has ended.`);
      }
      if (records.some(record => record.type === 'tool_authorization_request'
        && record.requestId === input.requestId)) {
        throw this.lifecycleConflict(`Authorization request "${input.requestId}" is already recorded.`);
      }
      await this.appendAsyncToolRecord(sessionId, state, {
        type: 'tool_authorization_request',
        id: randomUUID(),
        parentId: state.leafId,
        timestamp: this.nowIso(),
        ...input,
      });
    });
  }

  async finalizeToolAuthorization(
    sessionId: string,
    input: Pick<ToolAuthorizationResultRecord, 'requestId' | 'executionId'>,
    finalize: (record: (result: AuthorizationResult) => void) => boolean,
  ): Promise<boolean> {
    return this.withTranscriptWrite(sessionId, async () => {
      const state = this.ensureTranscriptLoaded(sessionId);
      const records = this.asyncToolRecords(state);
      if (!records.some(record => record.type === 'tool_authorization_request'
        && record.requestId === input.requestId && record.executionId === input.executionId)) {
        throw this.lifecycleConflict(`Authorization request "${input.requestId}" is not recorded.`);
      }
      if (records.some(record => record.type === 'tool_authorization_result' && record.requestId === input.requestId)) {
        throw this.lifecycleConflict(`Authorization request "${input.requestId}" is already finalized.`);
      }
      await this.touchSession(sessionId);
      const filePath = this.resolveTranscriptPath(sessionId);
      return withFileLock(filePath, async () => finalize(result => {
        if (result.code === 'approved' && records.some(record => record.type === 'tool_execution_terminal'
          && record.executionId === input.executionId)) {
          throw this.lifecycleConflict(`Authorization execution "${input.executionId}" has ended.`);
        }
        const record: ToolAuthorizationResultRecord = {
          type: 'tool_authorization_result', id: randomUUID(), parentId: state.leafId,
          timestamp: this.nowIso(), ...input,
          result: result.code === 'approved' ? { code: result.code, source: result.source } : { code: result.code },
        };
        // A small final fact must not yield between recording and permission settlement.
        appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
        state.byId.set(record.id, record);
      }));
    });
  }

  async appendToolExecutionTerminal(
    sessionId: string,
    input: ToolExecutionTerminalInput,
  ): Promise<string> {
    const settlement = await this.writeToolExecutionTerminal(sessionId, input, false);
    if (settlement.followUp.status === 'failed') throw settlement.followUp.error;
    return settlement.entryId;
  }

  /**
   * A confirmed source terminal remains committed even if metadata or ancestor fanout fails.
   * If this rejects, callers must not assume the terminal is absent from disk.
   */
  async settleToolExecutionTerminal(
    sessionId: string,
    input: ToolExecutionTerminalInput,
    artifact?: ImageAttachmentReference,
  ): Promise<ToolExecutionTerminalSettlement> {
    if (!artifact) return this.writeToolExecutionTerminal(sessionId, input, true);
    assertTerminalArtifact({ outcome: input.outcome, artifact }, input.executionId);
    const store = this.options.attachmentStore;
    if (!store) throw this.lifecycleConflict('Cannot settle an image artifact without an attachment store.');
    return store.publishReferences([artifact], () =>
      this.writeToolExecutionTerminal(sessionId, input, true, artifact));
  }

  /** Internal entry for already authorized and prepared image bytes; not a file reader or a retry API. */
  async publishToolExecutionArtifact(
    sessionId: string,
    input: ToolExecutionTerminalInput,
    snapshot: Pick<ImageAttachmentReference, 'mediaType' | 'dimensions'> & { readonly bytes: Uint8Array },
    signal: AbortSignal,
  ): Promise<ToolExecutionTerminalSettlement> {
    if (input.outcome !== 'success') throw this.lifecycleConflict('An image artifact requires a successful terminal.');
    signal.throwIfAborted();
    const store = this.options.attachmentStore;
    if (!store) throw this.lifecycleConflict('Cannot publish an image artifact without an attachment store.');
    const settlement = await store.withPublication(() => this.writeToolExecutionTerminal(sessionId, input, true, {
      signal,
      save: () => store.storeOriginal(createAttachmentId(), snapshot.bytes, snapshot),
    }));
    if (settlement.followUp.status === 'failed') {
      log.warn('Artifact committed but terminal follow-up failed', {
        sessionId, executionId: input.executionId, error: settlement.followUp.error,
      });
    }
    return settlement;
  }

  private async writeToolExecutionTerminal(
    sessionId: string,
    input: ToolExecutionTerminalInput,
    reconcileAppend: boolean,
    artifactInput?: ImageAttachmentReference | NewArtifact,
  ): Promise<ToolExecutionTerminalSettlement> {
    const source = await this.withTranscriptWrite(sessionId, async () => {
      const newArtifact = artifactInput && 'save' in artifactInput ? artifactInput : undefined;
      const existingArtifact = artifactInput && 'attachmentId' in artifactInput ? artifactInput : undefined;
      const state = this.ensureTranscriptLoaded(sessionId);
      const records = this.asyncToolRecords(state);
      const accepted = records.find(
        (record): record is ToolExecutionAcceptedRecord => (
          record.type === 'tool_execution_accepted'
          && record.executionId === input.executionId
        ),
      );
      if (!accepted) {
        throw this.lifecycleConflict(
          `Tool execution "${input.executionId}" has no accepted record.`,
        );
      }

      const existing = records.find(
        (record): record is ToolExecutionTerminalRecord => (
          record.type === 'tool_execution_terminal'
          && record.executionId === input.executionId
        ),
      );
      if (existing) {
        if (
          !newArtifact
          && existing.outcome === input.outcome
          && existing.content === input.content
          && existing.reason === input.reason
          && isDeepStrictEqual(existing.artifact, existingArtifact)
        ) {
          return { record: existing, followUp: { status: 'complete' } } as const;
        }
        throw this.lifecycleConflict(
          `Tool execution "${input.executionId}" already has a conflicting terminal fact.`,
        );
      }

      let artifact = existingArtifact;
      if (newArtifact) {
        // Check the terminal under its write queue before allocating a snapshot.
        newArtifact.signal.throwIfAborted();
        artifact = await newArtifact.save();
        assertTerminalArtifact({ outcome: input.outcome, artifact }, input.executionId);
        // Once the append starts, reconcile its durable outcome rather than racing cancellation.
        newArtifact.signal.throwIfAborted();
      }
      const record: ToolExecutionTerminalRecord = {
        type: 'tool_execution_terminal',
        id: randomUUID(),
        parentId: state.leafId,
        timestamp: this.nowIso(),
        ...input,
        ...(artifact === undefined ? {} : { artifact }),
      };
      try {
        await this.appendAsyncToolFact(sessionId, state, record);
      } catch (error) {
        if (!reconcileAppend) throw error;
        try {
          this.confirmTranscriptWrite(this.resolveTranscriptPath(sessionId), record, error);
        } catch (confirmationError) {
          // A later write must not rely on a cached Transcript that may be missing this terminal.
          this.transcripts.delete(sessionId);
          throw confirmationError;
        }
        state.byId.set(record.id, record);
        log.warn('Source terminal append confirmed after write error', { sessionId, entryId: record.id });
      }
      try {
        await this.touchSession(sessionId);
      } catch (error) {
        return { record, followUp: { status: 'failed', phase: 'source_metadata', error } } as const;
      }
      return { record, followUp: { status: 'complete' } } as const;
    });
    const entryId = source.record.id;
    if (source.followUp.status === 'failed') return { entryId, followUp: source.followUp };
    try {
      await this.copySourceRecord(sessionId, source.record, reconcileAppend);
    } catch (error) {
      return { entryId, followUp: { status: 'failed', phase: 'ancestor_presentation', error } };
    }
    return { entryId, followUp: { status: 'complete' } };
  }

  async appendHostTaskCompletion(
    sessionId: string,
    input: HostTaskCompletionInput,
  ): Promise<string> {
    return this.withTranscriptWrite(sessionId, async () => {
      const state = this.ensureTranscriptLoaded(sessionId);
      const records = this.asyncToolRecords(state);
      const accepted = records.find(
        (record): record is ToolExecutionAcceptedRecord => (
          record.type === 'tool_execution_accepted'
          && record.executionId === input.completion.executionId
        ),
      );
      const terminal = records.find(
        (record): record is ToolExecutionTerminalRecord => (
          record.type === 'tool_execution_terminal'
          && record.executionId === input.completion.executionId
        ),
      );
      if (!accepted || !terminal) {
        throw this.lifecycleConflict(
          `Host completion "${input.completion.executionId}" has no terminal execution fact.`,
        );
      }
      if (
        accepted.turnId !== input.turnId
        || accepted.toolName !== input.completion.toolName
        || this.hostCompletionStatus(terminal.outcome) !== input.completion.status
        || terminal.content !== input.completion.content
      ) {
        throw this.lifecycleConflict(
          `Host completion "${input.completion.executionId}" conflicts with its execution facts.`,
        );
      }

      const existing = records.find(
        (record): record is HostTaskCompletionRecord => (
          record.type === 'host_task_completion'
          && record.completion.executionId === input.completion.executionId
        ),
      );
      if (existing) {
        if (
          existing.turnId === input.turnId
          && existing.completion.toolName === input.completion.toolName
          && existing.completion.status === input.completion.status
          && existing.completion.content === input.completion.content
        ) {
          return existing.id;
        }
        throw this.lifecycleConflict(
          `Tool execution "${input.completion.executionId}" already has a conflicting Host completion.`,
        );
      }

      const record: HostTaskCompletionRecord = {
        type: 'host_task_completion',
        id: randomUUID(),
        parentId: state.leafId,
        timestamp: this.nowIso(),
        turnId: input.turnId,
        completion: { ...input.completion },
      };
      await this.appendAsyncToolRecord(sessionId, state, record);
      return record.id;
    });
  }

  async appendTurnAborted(sessionId: string, turnId: string): Promise<string> {
    return this.withTranscriptWrite(sessionId, async () => {
      const state = this.ensureTranscriptLoaded(sessionId);
      const existing = this.asyncToolRecords(state).find(
        (record): record is TurnAbortedRecord => (
          record.type === 'turn_aborted' && record.turnId === turnId
        ),
      );
      if (existing) return existing.id;

      const record: TurnAbortedRecord = {
        type: 'turn_aborted',
        id: randomUUID(),
        parentId: state.leafId,
        timestamp: this.nowIso(),
        turnId,
      };
      await this.appendAsyncToolRecord(sessionId, state, record);
      return record.id;
    });
  }

  getAsyncToolRecords(sessionId: string): readonly AsyncToolTranscriptRecord[] {
    const records = this.asyncToolRecords(this.ensureTranscriptLoaded(sessionId));
    return records.map((record) => (
      record.type === 'host_task_completion'
        ? { ...record, completion: { ...record.completion } }
        : { ...record }
    ));
  }

  // Compaction record operations.

  /**
   * Appends a Compaction marker without moving the active message leaf.
   * parentId records the leaf at Compaction time, while firstKeptEntryId marks
   * the retained-history boundary used by loadHistory().
   */
  async appendCompactionRecord(
    sessionId: string,
    record: Omit<CompactionRecord, 'parentId' | 'firstKeptEntryId'>,
    firstKeptEntryId: string,
  ): Promise<void> {
    await this.withTranscriptWrite(sessionId, async () => {
      const state = this.ensureTranscriptLoaded(sessionId);
      const filePath = this.resolveTranscriptPath(sessionId);

      const fullRecord: CompactionRecord = {
        ...record,
        parentId: state.leafId,
        firstKeptEntryId,
      };

      await appendToTranscript(filePath, fullRecord);

      state.byId.set(fullRecord.id, fullRecord);

      // Compaction statistics remain authoritative in the Transcript record.
      await this.touchSession(sessionId);
    });
  }

  /** Returns the latest Compaction summary, or null when none exists. */
  getLastCompactionSummary(key: string): string | null {
    const state = this.ensureTranscriptLoaded(key);
    const record = findLastCompaction(state);
    return record?.summary ?? null;
  }

  /** Returns the latest Compaction record used to rebuild model history. */
  getLastCompactionRecord(key: string): CompactionRecord | null {
    const state = this.ensureTranscriptLoaded(key);
    return findLastCompaction(state);
  }

  // Internal helpers.

  private presentationIdentity(input: SubagentPresentationIdentity): SubagentPresentationIdentity {
    return {
      sessionId: input.sessionId, turnId: input.turnId, callerSessionId: input.callerSessionId,
      parentTurnId: input.parentTurnId, parentToolUseId: input.parentToolUseId,
      runId: input.runId, depth: input.depth, subagentType: input.subagentType,
    };
  }

  private async copySourceRecord(
    sessionId: string,
    record: TranscriptEntry | undefined,
    reconcileAppend = false,
  ): Promise<void> {
    if (!this.presentationRoutes.has(sessionId)) return;
    if (!record) throw this.lifecycleConflict(`Presentation source record is missing in "${sessionId}".`);
    if (record.type === 'message') {
      const { entryId: _entryId, timestamp: _timestamp, ...message } = this.projectHistoryMessage(record, []);
      await this.copyPresentationFact(sessionId, record.id, { type: 'message', ...message });
    } else if (record.type === 'tool_execution_accepted' || record.type === 'tool_execution_terminal') {
      const { id, parentId: _parentId, timestamp: _timestamp, ...body } = record;
      await this.copyPresentationFact(sessionId, id, body, reconcileAppend);
    }
  }

  private async copyPresentationFact(
    sourceSessionId: string,
    sourceEntryId: string,
    body: PresentationBody,
    reconcileAppend = false,
  ): Promise<void> {
    assertPresentationBody(body, sourceEntryId);
    const targets = this.presentationRoutes.get(sourceSessionId)?.targets;
    if (!targets) throw this.lifecycleConflict(`Presentation route is missing for "${sourceSessionId}".`);
    for (const target of targets) {
      let phase: 'validate_target' | 'append_transcript' | 'update_metadata' = 'validate_target';
      try {
        await this.withTranscriptWrite(target.sessionId, async () => {
          const state = this.ensureTranscriptLoaded(target.sessionId);
          const existing = [...state.byId.values()].find(record =>
            record.type === 'presentation' && record.sourceSessionId === sourceSessionId
            && (record.sourceEntryId === sourceEntryId
              || (body.type === 'message' && body.role === 'user' && body.messageId !== undefined
                && record.body.type === 'message' && record.body.role === 'user'
                && record.body.turnId === body.turnId && record.body.messageId === body.messageId)
              || (record.body.type === body.type
                && (body.type === 'subagent_start' || body.type === 'subagent_end'))));
          if (existing) {
            if (existing.type !== 'presentation' || existing.parentId !== target.anchorId
              || !isDeepStrictEqual(existing.body, body)) {
              throw this.lifecycleConflict(`Presentation fact "${sourceEntryId}" conflicts with its copy.`);
            }
            return;
          }
          const anchor = state.byId.get(target.anchorId);
          if (anchor?.type !== 'message') {
            throw this.lifecycleConflict(`Presentation anchor "${target.anchorId}" is missing.`);
          }
          const record: PresentationRecord = {
            type: 'presentation', id: randomUUID(), parentId: target.anchorId,
            timestamp: this.nowIso(), sourceSessionId, sourceEntryId, body,
          };
          phase = 'append_transcript';
          const path = this.resolveTranscriptPath(target.sessionId);
          try {
            await this.appendVersionedRecord(path, state, record, 3);
          } catch (error) {
            if (!reconcileAppend) throw error;
            const confirmed = this.confirmTranscriptWrite(path, record, error);
            // A failed acknowledgement can also follow a version upgrade. Reload the root and version with the copy.
            this.transcripts.set(target.sessionId, confirmed);
            log.warn('Ancestor presentation append confirmed after write error', {
              sourceSessionId, sourceEntryId, targetSessionId: target.sessionId,
            });
          }
          phase = 'update_metadata';
          await this.touchSession(target.sessionId);
        });
      } catch (error) {
        log.error('ancestor presentation persistence failed', {
          sourceSessionId,
          sourceEntryId,
          targetSessionId: target.sessionId,
          phase,
          error: error instanceof Error ? error.message : 'Non-Error value thrown.',
          ...(error instanceof Error ? { errorName: error.name } : {}),
          ...(error instanceof Error && 'code' in error && typeof error.code === 'string'
            ? { errorCode: error.code } : {}),
          ...(error instanceof Error && 'syscall' in error && typeof error.syscall === 'string'
            ? { syscall: error.syscall } : {}),
        });
        throw new SessionError('SESSION_PERSISTENCE_FAILED',
          `Presentation "${sourceSessionId}/${sourceEntryId}" could not be saved to "${target.sessionId}".`,
          { cause: error });
      }
    }
  }

  private confirmTranscriptWrite(filePath: string, record: TranscriptEntry, writeError: unknown): TranscriptState {
    let persisted: TranscriptState;
    try {
      persisted = loadTranscript(filePath);
    } catch (readError) {
      throw new AggregateError([writeError, readError], 'Could not confirm the Transcript write.');
    }
    // Compare the JSON record, which omits optional fields whose value was undefined.
    if (JSON.stringify(persisted.byId.get(record.id)) !== JSON.stringify(record)) throw writeError;
    return persisted;
  }

  private async appendVersionedRecord(
    filePath: string,
    state: TranscriptState,
    record: TranscriptEntry,
    requiredVersion: 1 | 2 | 3,
  ): Promise<void> {
    if ((state.version ?? 1) < requiredVersion) {
      const entries = [...state.byId.values()];
      const root = entries[0];
      if (root?.type !== 'session') throw this.lifecycleConflict('Transcript has no root.');
      const upgradedRoot: SessionRecord = { ...root, version: requiredVersion };
      await replaceTranscript(filePath, [upgradedRoot, ...entries.slice(1), record]);
      state.byId.set(root.id, upgradedRoot);
      state.version = requiredVersion;
    } else {
      await appendToTranscript(filePath, record);
    }
    state.byId.set(record.id, record);
  }

  private async withTranscriptWrite<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const prior = this.transcriptWriteTails.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.catch(() => undefined).then(() => current);
    this.transcriptWriteTails.set(sessionId, tail);
    await prior.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.transcriptWriteTails.get(sessionId) === tail) {
        this.transcriptWriteTails.delete(sessionId);
      }
    }
  }

  private async appendAsyncToolRecord(
    sessionId: string,
    state: TranscriptState,
    record: AsyncToolTranscriptRecord,
  ): Promise<void> {
    await this.appendAsyncToolFact(sessionId, state, record);
    await this.touchSession(sessionId);
  }

  private async appendAsyncToolFact(
    sessionId: string,
    state: TranscriptState,
    record: AsyncToolTranscriptRecord,
  ): Promise<void> {
    await appendToTranscript(this.resolveTranscriptPath(sessionId), record);
    state.byId.set(record.id, record);
  }

  private async touchSession(sessionId: string): Promise<void> {
    if (this.transientSubagentSessions.has(sessionId)) return;

    await updateStore(this.storePath, (store) => {
      const entry = store.sessions[sessionId];
      if (entry) entry.updatedAt = this.nextTimestamp(entry.updatedAt);
    });
  }

  private asyncToolRecords(state: TranscriptState): AsyncToolTranscriptRecord[] {
    return [...state.byId.values()].filter(
      (record): record is AsyncToolTranscriptRecord => (
        record.type === 'tool_execution_accepted'
        || record.type === 'tool_authorization_request'
        || record.type === 'tool_authorization_result'
        || record.type === 'tool_execution_terminal'
        || record.type === 'host_task_completion'
        || record.type === 'turn_aborted'
      ),
    );
  }

  private hostCompletionStatus(
    outcome: ToolExecutionTerminalRecord['outcome'],
  ): HostTaskCompletion['status'] {
    if (outcome === 'success' || outcome === 'failed') return outcome;
    return 'aborted';
  }

  private lifecycleConflict(message: string): SessionError {
    return new SessionError('SESSION_DATA_INVALID', message);
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Caps persisted tool-result blocks when both head and tail limits are set. */
  private capToolResults(blocks: ContentBlock[]): ContentBlock[] {
    const { toolResultHeadChars, toolResultTailChars } = this.options;
    if (!toolResultHeadChars || !toolResultTailChars) {
      return blocks;
    }

    const maxChars = toolResultHeadChars + toolResultTailChars;
    return blocks.map((block) => {
      if (block.type !== 'tool_result' || block.content.length <= maxChars) {
        return block;
      }
      const head = block.content.slice(0, toolResultHeadChars);
      const tail = block.content.slice(-toolResultTailChars);
      const capped = `${head}\n\n...\n\n${tail}`
        + `\n\n[Tool result trimmed: kept first ${toolResultHeadChars} and last ${toolResultTailChars}`
        + ` of ${block.content.length} chars]`;
      return { ...block, content: capped };
    });
  }

  private projectHistoryMessage(
    record: MessageRecord,
    lifecycle: readonly AsyncToolTranscriptRecord[],
    activeIds?: ReadonlySet<string>,
  ): import('./types.js').SessionHistoryMessage {
    const content = typeof record.message.content === 'string'
      ? record.message.content
      : record.message.content.flatMap((block): SessionHistoryContentBlock[] => {
          if (block.type === 'thinking') {
            const text = projectThinkingText(block);
            return text
              ? [{
                  type: 'thinking',
                  id: block.id,
                  text,
                  status: block.status,
                }]
              : [];
          }
          switch (block.type) {
            case 'text':
              return [{ type: 'text', text: block.text }];
            case 'tool_result':
              return [{
                type: 'tool_result', tool_use_id: block.tool_use_id,
                content: block.content, status: block.status,
              }];
            case 'execution_accepted':
              return [{
                type: 'execution_accepted', tool_use_id: block.tool_use_id,
                execution_id: block.execution_id,
              }];
            case 'image':
              return [];
            case 'image_attachment':
              return [block];
          }
          const tool: Extract<SessionHistoryContentBlock, { type: 'tool_use' }> = {
            type: 'tool_use', id: block.id, name: block.name, input: block.input,
          };
          const accepted = lifecycle.find(
            (candidate): candidate is ToolExecutionAcceptedRecord => (
              candidate.type === 'tool_execution_accepted'
              && candidate.parentId === record.id
              && candidate.callId === block.id
            ),
          );
          if (!accepted) return [tool];
          const terminal = lifecycle.find(
            (candidate): candidate is ToolExecutionTerminalRecord => (
              candidate.type === 'tool_execution_terminal'
              && candidate.executionId === accepted.executionId
            ),
          );
          return [this.projectToolHistory(tool, accepted, terminal, projectHistoryArtifact(terminal, activeIds))];
        });
    return {
      entryId: record.id,
      ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
      ...(record.llmRound === undefined ? {} : { llmRound: record.llmRound }),
      turnId: record.turnId,
      timestamp: record.timestamp,
      role: record.message.role,
      content,
      ...(record.message.reasoning === undefined
        ? {}
        : { reasoning: record.message.reasoning }),
      ...(record.message.abortMeta === undefined ? {} : {
        abortMeta: {
          partial: record.message.abortMeta.partial, stopReason: record.message.abortMeta.stopReason,
        },
      }),
    };
  }

  private projectPresentationMessage(
    record: PresentationRecord,
    facts: readonly PresentationRecord[],
    activeIds: ReadonlySet<string>,
  ): import('./types.js').SessionHistoryMessage {
    const body = record.body;
    if (body.type !== 'message') throw this.lifecycleConflict('History candidate is not a message.');
    const content = typeof body.content === 'string' ? body.content : body.content.filter(block => block.type !== 'image').map(block => {
      if (block.type !== 'tool_use') return block;
      const accepted = facts.find(fact => fact.sourceSessionId === record.sourceSessionId
        && fact.body.type === 'tool_execution_accepted'
        && fact.body.turnId === body.turnId && fact.body.callId === block.id)?.body;
      if (accepted?.type !== 'tool_execution_accepted') return block;
      const terminal = facts.find(fact => fact.sourceSessionId === record.sourceSessionId
        && fact.body.type === 'tool_execution_terminal'
        && fact.body.executionId === accepted.executionId);
      return this.projectToolHistory(block, accepted,
        terminal?.body.type === 'tool_execution_terminal' ? terminal.body : undefined,
        projectHistoryArtifact(terminal, activeIds));
    });
    const { type: _type, ...message } = body;
    return {
      ...message, content, entryId: record.id, timestamp: record.timestamp,
      sourceSessionId: record.sourceSessionId, sourceEntryId: record.sourceEntryId,
    };
  }

  private projectToolHistory(
    block: Extract<SessionHistoryContentBlock, { type: 'tool_use' }>,
    accepted: Pick<ToolExecutionAcceptedRecord, 'executionId' | 'authorization'>,
    terminal: Pick<ToolExecutionTerminalRecord, 'outcome' | 'content'> | undefined,
    artifact: SessionHistoryArtifact | undefined,
  ): SessionHistoryContentBlock {
    return {
      ...block, execution_id: accepted.executionId,
      ...(accepted.authorization === undefined ? {} : { authorization: accepted.authorization }),
      ...(terminal === undefined ? {} : {
        status: terminal.outcome === 'success' ? 'success' as const
          : terminal.outcome === 'failed' ? 'error' as const : 'aborted' as const,
        result_content: terminal.content,
      }),
      ...(artifact === undefined ? {} : { artifact }),
    };
  }

  /** Loads and caches a persisted Transcript on first access. */
  private ensureTranscriptLoaded(sessionId: string): TranscriptState {
    let state = this.transcripts.get(sessionId);
    if (state) return state;

    this.requireTranscript(sessionId);

    const filePath = this.resolveTranscriptPathUnchecked(sessionId);
    state = loadTranscript(filePath);
    this.transcripts.set(sessionId, state);
    return state;
  }

  /** Resolves the Transcript path from a validated Session ID. */
  private resolveTranscriptPath(sessionId: string): string {
    this.requireTranscript(sessionId);
    return this.resolveTranscriptPathUnchecked(sessionId);
  }

  private resolveTranscriptPathUnchecked(sessionId: string): string {
    this.assertSessionId(sessionId);
    return join(this.sessionsDir, `${sessionId}.jsonl`);
  }

  private requireExistingSession(sessionId: string): SessionEntry {
    const entry = this.getPersistedSession(sessionId);
    if (!entry) {
      throw new SessionError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
    return entry;
  }

  private requireTranscript(sessionId: string): void {
    this.assertSessionId(sessionId);
    if (!this.transientSubagentSessions.has(sessionId)) {
      this.requireExistingSession(sessionId);
    }
  }

  private requireSession(
    sessions: Record<string, SessionStoreEntry>,
    sessionId: string,
  ): SessionEntry {
    this.assertSessionId(sessionId);
    const entry = sessions[sessionId];
    if (!entry || this.isSubagentStoreEntry(entry)) {
      throw new SessionError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
    return entry;
  }

  private getSessionStoreEntry(sessionId: string): SessionStoreEntry | undefined {
    return loadStore(this.storePath).sessions[sessionId];
  }

  private isSubagentStoreEntry(
    entry: SessionStoreEntry | undefined,
  ): entry is SubagentSessionStoreEntry {
    return entry !== undefined && 'kind' in entry && entry.kind === 'subagent';
  }

  private toSubagentSessionEntry(entry: SubagentSessionStoreEntry): SubagentSessionEntry {
    return Object.freeze({
      sessionId: entry.sessionId,
      callerSessionId: entry.callerSessionId,
      createdAt: entry.createdAt,
    });
  }

  private assertSessionId(sessionId: string): void {
    if (!isCanonicalSessionId(sessionId)) {
      throw new SessionError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
  }

  private nextTimestamp(previous: number): number {
    return Math.max(this.now(), previous + 1);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async persistNewSession(
    entry: SessionEntry,
    records: TranscriptEntry[],
  ): Promise<void> {
    const finalPath = this.resolveTranscriptPathUnchecked(entry.sessionId);
    let state: TranscriptState;

    try {
      state = await this.writeNewTranscript(entry.sessionId, records);
      await updateStore(this.storePath, (store) => {
        if (store.sessions[entry.sessionId]) {
          throw new SessionError(
            'SESSION_PERSISTENCE_FAILED',
            `Session "${entry.sessionId}" is already materialized.`,
          );
        }
        store.sessions[entry.sessionId] = entry;
      });
    } catch (error) {
      await unlink(finalPath).catch(() => undefined);
      this.transcripts.delete(entry.sessionId);
      if (error instanceof SessionError) throw error;
      throw new SessionError(
        'SESSION_PERSISTENCE_FAILED',
        `Session "${entry.sessionId}" could not be persisted.`,
        { cause: error },
      );
    }

    this.transcripts.set(entry.sessionId, state);
  }

  private async writeNewTranscript(
    sessionId: string,
    records: TranscriptEntry[],
  ): Promise<TranscriptState> {
    const finalPath = this.resolveTranscriptPathUnchecked(sessionId);
    const temporaryPath = join(this.sessionsDir, `${sessionId}.${randomUUID()}.tmp`);
    const serialized = records.map((record) => JSON.stringify(record)).join('\n') + '\n';

    try {
      await unlink(finalPath).catch((error: unknown) => {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      });
      await writeFile(temporaryPath, serialized, { encoding: 'utf-8', flag: 'wx' });
      await rename(temporaryPath, finalPath);
    } catch (error) {
      await Promise.all([
        unlink(temporaryPath).catch(() => undefined),
        unlink(finalPath).catch(() => undefined),
      ]);
      throw error;
    }

    let leafId: string | null = null;
    for (const record of records) {
      if (record.type === 'session' || record.type === 'message') {
        leafId = record.id;
      }
    }

    return {
      version: TRANSCRIPT_VERSION,
      byId: new Map(records.map((record) => [record.id, record])),
      leafId,
    };
  }
}
