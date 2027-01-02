import type {
  ExecutionTerminalFact,
  HostTaskCompletion,
} from '../tools/execution.js';
import type {
  AssistantInvocation,
  ChatContentBlock,
  PresentationThinkingBlock,
  ReasoningPreference,
} from '../model-invocation/index.js';
import type { SubagentTerminalFailure, SubagentTerminalResult } from '../subagent/types.js';
import type { ToolAuthorizationMetadata } from '../approval/index.js';
import type { ToolAuthorizationOperation } from '../tools/operation-authorization.js';
import type { SupportedImageMime } from '../media/constants.js';

// Session metadata stored in sessions.json.

export interface SessionEntry {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  title?: string;
  archivedAt?: number;
  forkedFromSessionId?: string;
}

export interface SubagentSessionEntry {
  readonly sessionId: string;
  readonly callerSessionId: string;
  readonly createdAt: number;
}

export type SubagentSessionOutcome =
  | 'ok'
  | 'max_llm_calls'
  | 'aborted'
  | 'error'
  | 'interrupted';

export interface SubagentSessionStoreEntry extends SubagentSessionEntry {
  readonly kind: 'subagent';
  updatedAt: number;
  completedAt?: number;
  expiresAt?: number;
  outcome?: SubagentSessionOutcome;
}

export type SessionStoreEntry = SessionEntry | SubagentSessionStoreEntry;

export type ResolvedSession =
  | {
      readonly sessionId: string;
      readonly kind: 'chat';
      readonly entry?: SessionEntry;
    }
  | {
      readonly sessionId: string;
      readonly kind: 'subagent';
      readonly entry?: SubagentSessionEntry;
    };

export interface UpdateSessionInput {
  title?: string | null;
}

// Transcript record types, one record per JSONL line.

/** Fields shared by every Transcript record. */
export interface TranscriptEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

/** Transcript root record, stored as the first JSONL line. */
export interface SessionRecord extends TranscriptEntryBase {
  type: 'session';
  version: number;
  cwd?: string;
  provenance?: {
    type: 'subagent';
    callerSessionId: string;
  };
}

/** Persisted conversation message. */
export interface MessageRecord extends TranscriptEntryBase {
  type: 'message';
  messageId?: string;
  llmRound?: number;
  turnId: string;
  turnStopReason?: 'max_llm_calls';
  message: {
    role: 'user' | 'assistant' | 'toolResult';
    content: string | ContentBlock[];
    invocation?: AssistantInvocation;
    reasoning?: ReasoningPreference;
    /**
      * Abort metadata is persisted unchanged for diagnostics, auditing, and UI
      * rendering. AgentRunner.loadHistory() does not send it to the model; it
      * only uses it to filter empty aborted assistant records.
     */
    abortMeta?: {
      partial: boolean;
      stopReason: 'aborted';
    };
  };
}

/** Durable Host ownership of one admitted Tool invocation. */
export interface ToolExecutionAcceptedRecord extends TranscriptEntryBase {
  type: 'tool_execution_accepted';
  turnId: string;
  callId: string;
  executionId: string;
  toolName: string;
  authorization?: ToolAuthorizationMetadata;
}

/** Captured request scope, not a recorded grant or execution result. */
export interface ToolAuthorizationRequestRecord extends TranscriptEntryBase {
  type: 'tool_authorization_request';
  requestId: string;
  executionId: string;
  operations: readonly ToolAuthorizationOperation[];
}

export interface ToolAuthorizationResultRecord extends TranscriptEntryBase {
  type: 'tool_authorization_result';
  requestId: string;
  executionId: string;
  result:
    | { readonly code: 'approved'; readonly source: import('../tools/operation-authorization.js').AuthorizationSource }
    | { readonly code: import('../tools/operation-authorization.js').ToolAuthorizationErrorCode };
}

/** Immutable terminal fact for one accepted Tool invocation. */
export type ToolExecutionTerminalRecord = TranscriptEntryBase & {
  type: 'tool_execution_terminal';
  executionId: string;
} & ExecutionTerminalFact;

/** Trusted Host-origin completion queued for Model delivery. */
export interface HostTaskCompletionRecord extends TranscriptEntryBase {
  type: 'host_task_completion';
  turnId: string;
  completion: HostTaskCompletion;
}

/** Records intentional non-consumption of trailing completions after Root Abort. */
export interface TurnAbortedRecord extends TranscriptEntryBase {
  type: 'turn_aborted';
  turnId: string;
}

export type AsyncToolTranscriptRecord =
  | ToolExecutionAcceptedRecord
  | ToolAuthorizationRequestRecord
  | ToolAuthorizationResultRecord
  | ToolExecutionTerminalRecord
  | HostTaskCompletionRecord
  | TurnAbortedRecord;

/**
 * Explicit retained-message boundary at a Compaction checkpoint.
 * `none` retains no message through the marker's parent, which is the active
 * message leaf captured at commit; messages appended afterwards still replay.
 */
export type CompactionBoundary =
  | { readonly kind: 'messages'; readonly firstKeptEntryId: string }
  | { readonly kind: 'none' };

/** Persisted Compaction summary record (Transcript v4+). */
export interface CompactionRecord extends TranscriptEntryBase {
  type: 'compaction';
  /** Model-generated history summary, or a fallback summary on failure. */
  summary: string;
  /** Explicit retained boundary; never inferred from a missing or made-up ID. */
  boundary: CompactionBoundary;
  /** Estimated token count before Compaction, including the safety margin. */
  tokensBefore: number;
  /** Estimated token count after Compaction, including the safety margin. */
  tokensAfter: number;
  /**
  * Trigger source: preflight budget check, overflow recovery, or an explicit
  * manual request.
   */
  trigger: 'preemptive' | 'overflow' | 'manual';
  /**
  * Number of messages replaced by the summary. This is audit data and does
  * not participate in Runtime decisions.
   */
  droppedMessages: number;
}

export interface SubagentPresentationIdentity {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callerSessionId: string;
  readonly parentTurnId: string;
  readonly parentToolUseId: string;
  readonly runId: string;
  readonly depth: number;
  readonly subagentType: string;
}

export type SubagentPresentationEnd = SubagentPresentationIdentity & {
  readonly outcome: SubagentTerminalResult['outcome'];
  readonly failure?: SubagentTerminalFailure;
  readonly usage: SubagentTerminalResult['usage'];
  readonly durationMs: number;
};

export type PresentationBody =
  | ({ readonly type: 'message' } & Pick<
      SessionHistoryMessage, 'turnId' | 'role' | 'content' | 'messageId' | 'llmRound' | 'reasoning' | 'abortMeta'
    >)
  | Omit<ToolExecutionAcceptedRecord, 'id' | 'parentId' | 'timestamp'>
  | Omit<ToolExecutionTerminalRecord, 'id' | 'parentId' | 'timestamp'>
  | ({ readonly type: 'subagent_start' } & SubagentPresentationIdentity)
  | ({ readonly type: 'subagent_end' } & SubagentPresentationEnd);

export interface PresentationRecord extends TranscriptEntryBase {
  type: 'presentation';
  sourceSessionId: string;
  sourceEntryId: string;
  body: PresentationBody;
}

/** Union of all persisted Transcript records. */
export type TranscriptEntry =
  | SessionRecord
  | MessageRecord
  | CompactionRecord
  | PresentationRecord
  | AsyncToolTranscriptRecord;

export interface ImageFileReference {
  readonly type: 'image_file';
  readonly path: string;
  readonly mediaType: SupportedImageMime;
  readonly byteLength: number;
  readonly dimensions: { readonly width: number; readonly height: number };
}

export interface SessionImageUpload {
  readonly bytes: Uint8Array;
  readonly mediaType: SupportedImageMime;
  readonly dimensions: { readonly width: number; readonly height: number };
}

// Persisted attachments have no Provider payload.

export type ContentBlock = ChatContentBlock | ImageFileReference;

export type SessionHistoryContentBlock =
  | Exclude<ContentBlock, { type: 'tool_use' } | { type: 'thinking' }>
  | PresentationThinkingBlock
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: Record<string, unknown>;
      execution_id?: string;
      status?: import('../tools/types.js').ToolResultStatus;
      result_content?: string;
      authorization?: ToolAuthorizationMetadata;
    };

export interface SessionHistoryQuery {
  readonly sessionId: string;
  readonly beforeEntryId?: string;
  readonly limit?: number;
}

export interface SessionHistoryMessage {
  readonly entryId: string;
  readonly messageId?: string;
  readonly llmRound?: number;
  readonly sourceSessionId?: string;
  readonly sourceEntryId?: string;
  readonly turnId: string;
  readonly timestamp: string;
  readonly role: MessageRecord['message']['role'];
  readonly content: string | readonly SessionHistoryContentBlock[];
  readonly reasoning?: ReasoningPreference;
  readonly abortMeta?: MessageRecord['message']['abortMeta'];
}

export interface SessionHistoryPage {
  readonly sessionId: string;
  readonly items: readonly SessionHistoryMessage[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly scopes?: readonly SessionHistoryScope[];
}

export type SessionHistoryScope = SubagentPresentationIdentity & {
  readonly status: 'running' | 'terminal' | 'unknown';
  readonly outcome?: SubagentTerminalResult['outcome'];
  readonly failure?: SubagentTerminalFailure;
};

// Session Store.

export interface SessionStore {
  sessions: Record<string, SessionStoreEntry>;
}

// In-memory Transcript state.

export interface TranscriptState {
  /** Transcript root schema version. */
  version?: 1 | 2 | 3 | 4;
  /** Record index by ID. */
  byId: Map<string, TranscriptEntry>;
  /** Active branch leaf. */
  leafId: string | null;
}
