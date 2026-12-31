import type {
  ChatMessage,
  PresentationContentBlock,
  ReasoningPreference,
  ResolvedReasoningPolicy,
  TokenUsage,
} from '../model-invocation/index.js';
import type { ResolvedModel } from '../model-resolution/index.js';
import type { CurrentCallApprovalCapability } from '../approval/index.js';
import type { ToolAuthorizationMetadata } from '../approval/index.js';
import type { SessionPermissionMode } from '../approval/index.js';
import type { HookProjection, ToolProjection } from '../registry/index.js';
import type { ApplicationToolPolicy, ToolResult } from '../tools/types.js';
import type { ReviewerUsage, ToolAuthorizationPort } from '../tools/authorization.js';
import type { CompactionConfig } from './compaction-config.js';
import type { ContentBlock } from '../session/types.js';
import type { ExecutionGenerationLease } from './async-tools/contracts.js';
import type { ExecutionTerminalFact, HostTaskCompletion } from '../tools/execution.js';

export type { ToolResult };

export interface SteeringMessage extends Omit<ChatMessage, 'content'> {
  readonly content: string | ContentBlock[];
  /** Model-only input; content remains the original message saved in Session. */
  readonly userPrompt?: string | ContentBlock[];
  readonly messageId?: string;
  readonly reasoning?: ReasoningPreference;
}

export type SessionInput = SteeringMessage | {
  readonly kind: 'hostCompletion';
  readonly completion: HostTaskCompletion;
};

export interface SteeringMessageSource {
  readonly includesHostCompletions?: boolean;
  claimReady(): SessionInput[];
  waitUntilPotentiallyReady(signal: AbortSignal): Promise<void>;
}
export type SteeringMessagePreparer = (
  messages: SteeringMessage[],
) => Promise<SteeringMessage[]>;

/**
 * Minimal context required to identify events during one run.
 *
 * AgentRunner passes this explicitly to every emit() call instead of storing
 * RunParams on the instance. This keeps event tagging stateless, reentrant,
 * concurrency-safe, and required by the type checker.
 *
 * This deliberately contains only identities, rather than the much larger RunParams.
 */
export interface TurnContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly requestId: string;
}

/** AgentRunner constructor parameters. */
export interface AgentRunnerConfig {
  /** Session manager. */
  sessionManager: import('../session/SessionManager.js').SessionManager;
  /** Runtime-wide Tool execution slots and quarantine ownership. */
  toolExecutionRuntimeState?: import('./async-tools/index.js').ToolExecutionRuntimeState;
  /** Shared Session-owned Tool execution records. */
  sessionExecutions?: import('./async-tools/index.js').SessionExecutions;
  /** Runtime event callback. */
  onEvent?: (event: AgentEvent) => void;
}

/** Parameters for one run. */
interface RunParamsBase {
  /** Session key */
  sessionId: string;
  /** Subagent nesting depth; root Turns default to zero. */
  subagentDepth?: number;
  /** Model-only input built by the caller; defaults to message and is not persisted. */
  userPrompt?: string | ContentBlock[];
  /** Model, invocation port, facts, and limits fixed for this Turn. */
  resolvedModel: ResolvedModel;
  /** Original message-level selection, persisted on the user message when present. */
  reasoningPreference?: ReasoningPreference;
  /** Normalized policy fixed for this Turn and all of its normal Model calls. */
  reasoningPolicy?: ResolvedReasoningPolicy;
  /** Optional caller input cap; can only tighten the model-derived input budget. */
  inputTokenLimit?: number;
  /** System prompt built by the caller through prompt-builder. */
  systemPrompt: string;
  /** Unique Turn ID generated and passed by RuntimeApp. */
  turnId: string;
  /** Root request identity shared by every node in the execution tree. */
  requestId?: string;
  /** Retains the admitting Runtime generation for an execution. */
  retainExecutionGeneration?: () => ExecutionGenerationLease;
  /** Tool and Hook projections plus Application policy fixed for this Turn. */
  toolProjection: ToolProjection;
  hookProjection: HookProjection;
  toolPolicy: ApplicationToolPolicy;
  toolAuthorization?: ToolAuthorizationPort;
  /** Approval capability of this caller; requires-approval fails closed when absent. */
  approvalCapability?: CurrentCallApprovalCapability;
  /** Known interaction availability, checked only after Smart review needs user fallback. */
  canRequestToolApproval?: () => boolean;
  /** Live Runtime-owned permission mode reader, evaluated for every Tool call. */
  getSessionPermissionMode?: () => SessionPermissionMode;
  /** Maximum LLM calls for one run; omitted means no count limit. */
  maxLlmCalls?: number;
  /** Wakes without claiming, then atomically claims at a steering safe point. */
  steeringSource?: SteeringMessageSource;
  /** Builds userPrompt after claiming, preserving original content and identity. */
  prepareSteeringMessages?: SteeringMessagePreparer;
  /** Compaction configuration supplied by RuntimeApp. */
  compaction?: CompactionConfig;
  /**
   * Identity of the initial input, independent of Agent kind. Runtime passes
   * user_message.messageId when available; Runner otherwise assigns one before
   * run_start and reuses it across every compaction retry of this run.
   */
  originMessageId?: string;
  /**
  * Carries user aborts, Turn timeouts, shutdown, and similar cancellation.
  * AgentRunner forwards it to chatStream and ToolExecutionContext. An
  * AbortError returns RunResult.stopReason='aborted' instead of throwing.
  * See core-abort-spec.md section 6.1.
   */
  signal?: AbortSignal;
}

export type RunParams = RunParamsBase & (
  | { message: string | ContentBlock[]; hostCompletion?: never }
  | { message?: never; hostCompletion: HostTaskCompletion }
);

/** Result of one run. */
export interface RunResult {
  /** Final assistant response text. */
  text: string;
  /** Complete assistant response content blocks. */
  content: PresentationContentBlock[];
  /** stop reason */
  stopReason: string;
  /** Cumulative token usage across all LLM calls. */
  usage: TokenUsage;
  /** Independent authorization requests, included in total usage but not maxLlmCalls. */
  reviewer?: ReviewerUsage;
  /** Total tool-use rounds across all outer iterations. */
  toolRounds: number;
  /** Whether this run triggered compaction. */
  compacted?: boolean;
}

/**
 * Attachment summary for user-message broadcasts. Original bytes still use
 * the Transcript and LLM path. See channel-multi-client-user-message-spec section 5.1 D8.
 */
export interface AttachmentSummary {
  /** Minimum type required for the UI placeholder; future types are additive. */
  type: 'image' | 'other';
  /** File name, when available. */
  name?: string;
  /** Original byte count, when available. */
  bytes?: number;
  /** MIME type, when available. */
  mime?: string;
  /** Session-owned file path, when available. */
  path?: string;
}

interface ToolOutputIdentity {
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly callId: string;
}

/** Live Channel projections; not Runner notifications or Model input. */
export type ToolOutputPresentationEvent = ToolOutputIdentity & (
  | { readonly type: 'tool_output_delta'; readonly seq: number; readonly text: string; readonly truncated?: true }
  | ({ readonly type: 'tool_output_terminal' } & ExecutionTerminalFact)
);

/** Runtime events. */
export type AgentEvent =
  | ToolOutputPresentationEvent
  | {
      type: 'run_start';
      sessionId: string;
      turnId: string;
      requestId: string;
      /** Initial input identity, preserved from intake or assigned by Runner. */
      originMessageId?: string;
    }
  /**
   * User-input broadcast emitted after assembly and before FIFO append,
   * keeping multiple clients for one Session consistent.
   *
   * Independent of turnId because binding happens later.
   * See channel-multi-client-user-message-spec section 5.3.
   */
  | {
      type: 'user_message';
      sessionId: string;
      /** UUID generated when emitted; run_start correlates through originMessageId. */
      messageId: string;
      /** Text extracted and joined from the assembled user input. */
      content: string;
      /** Attachment summaries, omitted when there are no attachments. */
      attachmentSummaries?: AttachmentSummary[];
      /** Original structured generation policy submitted with this message. */
      reasoning?: ReasoningPreference;
      /** WebSocket client ID, or null for CLI and library channels. */
      originClientId: string | null;
      /** ms since epoch */
      timestamp: number;
    }
  | {
      type: 'user_message_bound';
      messageId: string;
      sessionId: string;
      turnId: string;
      binding: 'steering';
    }
  | { type: 'text_delta'; sessionId: string; turnId: string; messageId?: string; text: string }
  | {
      type: 'thinking_start';
      messageId?: string;
      sessionId: string;
      turnId: string;
      thinkingId: string;
    }
  | {
      type: 'thinking_delta';
      messageId?: string;
      sessionId: string;
      turnId: string;
      thinkingId: string;
      text: string;
    }
  | {
      type: 'thinking_end';
      messageId?: string;
      sessionId: string;
      turnId: string;
      thinkingId: string;
      text: string;
      status: 'partial' | 'complete';
    }
  | {
      type: 'tool_call_requested';
      messageId?: string;
      sessionId: string;
      turnId: string;
      callId: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: 'tool_use';
      sessionId: string;
      turnId: string;
      callId: string;
      executionId: string;
      name: string;
      input: Record<string, unknown>;
      authorization?: ToolAuthorizationMetadata;
    }
  | {
      type: 'tool_result';
      sessionId: string;
      turnId: string;
      callId: string;
      executionId?: string;
      name: string;
      result: ToolResult;
    }
  | { type: 'llm_call'; sessionId: string; turnId: string; messageId?: string; round: number }
    | { type: 'run_end'; sessionId: string; turnId: string; requestId: string; result: RunResult }
  /** Live Root Turn-end observation, not a persisted completion or resume hint. */
  | {
      type: 'background_executions';
      sessionId: string;
      turnId: string;
      requestId: string;
      count: number;
    }
  | {
      type: 'error';
      sessionId: string;
      turnId: string;
      requestId: string;
      error: Error;
      category?: import('../model-resolution/index.js').ResolutionFailureCategory | 'model_not_found';
      originMessageId?: string;
    }
  | {
      type: 'request_end';
      requestId: string;
      sessionId?: never;
      turnId?: never;
      originMessageId?: string;
      outcome: 'cancelled';
      reason: 'abort_queue_drop' | 'shutdown';
    }
  /** Emitted when a tool result is pruned individually at Layer 1. */
  | {
      type: 'tool_result_pruned';
      sessionId: string;
      turnId: string;
      toolUseId: string;
      originalChars: number;
      prunedChars: number;
    }
  | {
      type: 'history_images_omitted';
      sessionId: string;
      turnId: string;
      count: number;
    }
  /** Compaction start, before LLM summarization. */
  | {
      type: 'compaction_start';
      sessionId: string;
      turnId: string;
      trigger: 'preemptive' | 'overflow' | 'manual';
      estimatedTokens: number;
    }
  /** Compaction end, after the summary is persisted. */
  | {
      type: 'compaction_end';
      sessionId: string;
      turnId: string;
      tokensBefore: number;
      tokensAfter: number;
      droppedMessages: number;
    }
  /**
  * The Session tail was sanitized after runAttempt or compactHistory found an
  * orphan trailing user message. branch(parentId) moves the in-memory leaf;
  * the discarded entry remains in JSONL for audit.
   */
  | {
      type: 'session_tail_sanitized';
      sessionId: string;
      turnId: string;
      discardedEntryId: string;
      discardedRole: 'user';
    }
  /**
  * Orphan tool_use repair found missing tool_result blocks in the trailing
  * assistant/user pair and persisted synthetic results.
  * source='abort' identifies this project's abort path; source='recovered'
  * covers crashes, kills, bugs, and other causes. See core-abort-spec.md section 7.3.
   */
  | {
      type: 'orphan_tool_results_repaired';
      sessionId: string;
      turnId: string;
      /** Number of synthetic tool_result blocks persisted. */
      count: number;
      source: 'abort' | 'recovered';
    }
  | {
      type: 'subagent_start';
      requestId: string;
      /** Run ID generated by the orchestrator for one Subagent execution. */
      runId: string;
      /** Child Agent UUID. */
      sessionId: string;
      /** Child Agent's first Turn ID, matching its run_start.turnId. */
      turnId: string;
      /** Explicit Subagent nesting depth. */
      depth: number;
      /** 'general-purpose' or the named profile.id supplied by the caller. */
      subagentType: string;
      lifecycle: 'blocking';
      callerSessionId: string;
      parentTurnId: string;
      parentToolUseId: string;
    }
  | {
      type: 'subagent_end';
      requestId: string;
      runId: string;
      sessionId: string;
      turnId: string;
      depth: number;
      subagentType: string;
      lifecycle: 'blocking';
      callerSessionId: string;
      parentTurnId: string;
      parentToolUseId: string;
      /** Parent tree signal interrupted Child execution. */
      outcome: 'ok' | 'error' | 'aborted' | 'max_llm_calls';
      failure?:
        | { readonly phase: 'setup'; readonly message: string }
        | {
            readonly phase: 'resolution';
            readonly category: import('../model-resolution/index.js').ResolutionFailureCategory;
            readonly message: string;
          }
        | { readonly phase: 'execution'; readonly message: string };
      /** Cumulative usage for the Child and all descendants. */
      usage: TokenUsage;
      durationMs: number;
    };
