import type { ToolAuthorizationRequest } from './operation-authorization.js';
import type { ChatContentBlock } from '../model-invocation/types.js';

export type ToolModelImage = Extract<ChatContentBlock, { type: 'image' }>;

/**
 * Tool execution context, passed to every tool invocation.
 *
 * Required fields (`sessionId`, `turnId`, `callId`) identify the run-time
 * origin of the call and are used by approval hooks, audit logs, and the
 * `task` subagent tool (which sets `parentToolUseId = ctx.callId`).
 *
 * `signal` carries user abort / turn timeout / shutdown interrupts. Whether
 * a tool actually responds is decided per tool (see field JSDoc). Abort's
 * invariant is "stop the LOOP (no next tool starts)"; in-flight tool calls
 * are NOT guaranteed to terminate immediately. See core-abort-spec.md §6.2.
 */
export interface ToolExecutionContext {
  /** Tool run's owning sessionId; used by approval hooks / routing / logs. */
  readonly sessionId: string;
  /** Owning agent's explicit Subagent nesting depth. */
  readonly subagentDepth: number;
  /** Tool run's owning turnId; same purpose as `sessionId`. */
  readonly turnId: string;
  /**
   * The id of the LLM `tool_use` block that triggered this invocation.
  * The `task` tool reads this to populate Parent correlation on delegation.
   */
  readonly callId: string;
  /** Host execution identity allocated after admission. */
  readonly executionId: string;
  /** Registers a synchronous in-memory snapshot provider while execution is active. */
  registerSnapshot(provider: ToolSnapshotProvider): void;
  /** Reports newly produced text for live presentation, without waiting for delivery. */
  reportOutput?(text: string): void;
  /**
   * User abort / turn timeout / shutdown interrupt signal.
   *
   * Contract: my-agent guarantees a valid signal is passed, but whether the
   * tool responds is **decided by each tool**. Abort's invariant is "stop the
   * LOOP (no next tool starts)"; it does **not** guarantee in-flight calls
   * terminate. Reason: MCP / third-party tools are heterogeneous and cannot
   * be forced to implement signal handling.
   *
   * Builtin external-effect tools observe this signal during authorization
   * and access. Third-party response remains implementation-owned.
   *
   * Third-party tool authors: for long operations (>500ms) please check
   * `if (ctx.signal?.aborted)` around await points and throw `AbortError`.
   */
  readonly signal: AbortSignal;
  authorize(request: ToolAuthorizationRequest): Promise<void>;
}

export type ToolResultStatus = 'success' | 'error' | 'denied' | 'aborted';

/** Public terminal event/presentation result shape. */
export interface ToolResult {
  readonly content: string;
  readonly status: ToolResultStatus;
}

/** Canonical output reported by a Tool implementation. */
export interface ToolExecutionOutput {
  readonly outcome: 'success' | 'failed';
  readonly content: string;
  /** Optional visual input for the active model turn; never a public or persisted result. */
  readonly modelImage?: ToolModelImage;
}

export type ToolResultOutcome =
  | 'success'
  | 'unknown_tool'
  | 'denied'
  | 'invalid_input'
  | 'unavailable'
  | 'failed'
  | 'aborted'
  | 'not_executed'
  | 'outcome_unknown';

export type ToolCallInput =
  | { readonly state: 'ready'; readonly value: Readonly<Record<string, unknown>> }
  | { readonly state: 'invalid'; readonly reason: 'malformed_json' | 'not_an_object' };

export interface ToolCall {
  readonly callId: string;
  readonly name: string;
  readonly input: ToolCallInput;
}

export interface CanonicalToolResult {
  readonly callId: string;
  readonly outcome: ToolResultOutcome;
  readonly content: string;
}

export type ToolSnapshotProvider = () => string | undefined;

export interface ToolCapabilities {
  readonly yield?: boolean;
  readonly snapshot?: { readonly represents: string };
}

/** Tool definition. */
export interface Tool {
  /** Tool name, used as the unique identifier exposed to the LLM. */
  readonly name: string;
  /** Tool description, used to help the LLM decide when to call it. */
  readonly description: string;
  /** Business input schema, validated and projected by the Host. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly capabilities?: ToolCapabilities;
  /** Tool implementation. */
  execute: (
    params: Readonly<Record<string, unknown>>,
    context: ToolExecutionContext,
  ) => Promise<ToolExecutionOutput>;
}

/** Tool definition sent to the LLM, without the execute function. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export type { SessionPermissionMode } from '../approval/index.js';

export interface ApplicationToolPolicy {
  isDenied(toolName: string): boolean;
}
