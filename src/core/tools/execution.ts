import type { ToolExecutionContext, ToolExecutionOutput } from './types.js';

const turnAuthoritySignals = new WeakMap<ToolExecutionContext, AbortSignal>();

export const MAX_TOOL_EXECUTION_SLOTS = 8;
export const TOOL_TOTAL_TIMEOUT_MS = 60 * 60 * 1_000;
export const TOOL_CANCELLATION_GRACE_MS = 10 * 1_000;

export type ExecutionOutcome =
  | 'success'
  | 'failed'
  | 'aborted'
  | 'outcome_unknown';

export type ExecutionCancelReason =
  | 'total_timeout'
  | 'root_abort'
  | 'tool_ctl'
  | 'channel_abort'
  | 'generation_retirement'
  | 'shutdown';

export type ExecutionTerminalReason =
  | 'cancelled'
  | 'start_interrupted'
  | 'cancellation_grace_expired'
  | 'host_recovery';

export type ExecutionTerminalFact =
  | {
      readonly outcome: 'success' | 'failed';
      readonly content: string;
      readonly reason?: never;
    }
  | {
      readonly outcome: 'aborted';
      readonly content: string;
      readonly reason: 'cancelled' | 'start_interrupted';
    }
  | {
      readonly outcome: 'outcome_unknown';
      readonly content: string;
      readonly reason: 'cancellation_grace_expired' | 'host_recovery';
    };

/** Internal result from a Tool that observed cancellation settle. */
export class ConfirmedToolCancellation extends Error {
  constructor(readonly content: string) {
    super('Tool cancellation confirmed.');
    this.name = 'ConfirmedToolCancellation';
  }
}

export interface ExecutionAcceptedReceipt {
  readonly executionId: string;
  readonly status: 'accepted';
}

export interface HostTaskCompletion {
  readonly executionId: string;
  readonly toolName: string;
  readonly status: ExecutionOutcome;
  readonly content: string;
  readonly reason?: ExecutionTerminalReason;
}

export function hostCompletionMatchesTerminal(
  completion: { readonly status: unknown; readonly content: unknown; readonly reason?: unknown },
  terminal: ExecutionTerminalFact,
  allowLegacy = false,
): boolean {
  // Older transcripts folded unknown outcomes into aborted and omitted reasons.
  const statusMatches = completion.status === terminal.outcome
    || (allowLegacy && terminal.outcome === 'outcome_unknown'
      && completion.status === 'aborted' && completion.reason === undefined);
  return statusMatches
    && completion.content === terminal.content
    && (completion.reason === terminal.reason || (allowLegacy && completion.reason === undefined));
}

/**
 * Internal execution context used by the async framework. The public Tool
 * interface moves to this context with the Extension API migration.
 */
export type SupervisedToolExecutionContext = ToolExecutionContext;

export function bindToolTurnAuthority<T extends ToolExecutionContext>(
  context: T,
  turnSignal: AbortSignal,
): T {
  turnAuthoritySignals.set(context, turnSignal);
  return context;
}

export function getToolTurnAuthority(context: ToolExecutionContext): AbortSignal {
  return turnAuthoritySignals.get(context) ?? context.signal;
}

export function unbindToolTurnAuthority(context: ToolExecutionContext): void {
  turnAuthoritySignals.delete(context);
}

export type SupervisedToolExecute = (
  params: Readonly<Record<string, unknown>>,
  context: SupervisedToolExecutionContext,
) => Promise<ToolExecutionOutput>;
