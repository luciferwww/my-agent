import type {
  ExecutionCancelReason,
  ExecutionTerminalFact,
  HostTaskCompletion,
  SupervisedToolExecute,
} from '../../tools/execution.js';
import type { ToolSnapshotProvider } from '../../tools/types.js';
import type { AdmittedToolCall, ExecutionGenerationLease, TurnExecutionEvent } from './contracts.js';
import type { ToolExecutionSlotLease } from './runtime-state.js';

export interface SessionExecution {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly subagentDepth: number;
  readonly unitId: string;
  readonly call: Omit<AdmittedToolCall, 'execute'>;
  execute?: SupervisedToolExecute;
  readonly controller: AbortController;
  readonly slot: ToolExecutionSlotLease;
  generationLease?: ExecutionGenerationLease;
  cancel(reason: ExecutionCancelReason): Promise<void>;
  location: 'turn' | 'quarantine' | 'detached' | 'done';
  admissionPending: boolean;
  retired: boolean;
  handedOff: boolean;
  implementationStarted: boolean;
  promiseSettled: boolean;
  yielded: boolean;
  yieldWaitElapsed: boolean;
  authorizationsInFlight: number;
  startedAt?: number;
  cancellationReason?: ExecutionCancelReason;
  yieldTimer?: ReturnType<typeof setTimeout>;
  totalTimer?: ReturnType<typeof setTimeout>;
  graceTimer?: ReturnType<typeof setTimeout>;
  terminalCandidate?: ExecutionTerminalFact;
  snapshotProvider?: ToolSnapshotProvider;
  snapshotCopy?: { readonly content: string; readonly contentTruncated?: true };
  pendingEvent?: TurnExecutionEvent;
  sealing: boolean;
}

/**
 * Tracks Session execution ownership across Runner attempts, from admission
 * through terminal handoff, for recovery and idle checks.
 */
export class SessionExecutions {
  private readonly executions = new Map<string, SessionExecution>();
  private readonly convergenceWaiters = new Set<() => void>();
  private readonly suppressed = new Map<string, Set<string>>();
  private completionHandoff?: (sessionId: string, completion: HostTaskCompletion) => void;

  setCompletionHandoff(handoff: (sessionId: string, completion: HostTaskCompletion) => void): void {
    if (this.completionHandoff) throw new Error('Completion handoff is already configured.');
    this.completionHandoff = handoff;
  }

  hasCompletionHandoff(): boolean {
    return this.completionHandoff !== undefined;
  }

  add(execution: SessionExecution): void {
    if (this.executions.has(execution.executionId)) {
      throw new Error(`Execution "${execution.executionId}" is already registered.`);
    }
    this.executions.set(execution.executionId, execution);
  }

  has(sessionId: string, executionId: string): boolean {
    return this.executions.get(executionId)?.sessionId === sessionId;
  }

  get(executionId: string): SessionExecution | undefined {
    return this.executions.get(executionId);
  }

  isBusy(sessionId: string): boolean {
    return [...this.executions.values()].some(
      entry => entry.sessionId === sessionId && !entry.retired && !entry.handedOff,
    );
  }

  countNonterminal(sessionId: string): number {
    return [...this.executions.values()].filter(entry =>
      entry.sessionId === sessionId && entry.location === 'turn'
      && !entry.admissionPending && !entry.retired
      && !entry.promiseSettled && !entry.terminalCandidate,
    ).length;
  }

  markHandedOff(executionId: string): void {
    const entry = this.executions.get(executionId);
    if (!entry || entry.retired || (entry.location !== 'done' && entry.location !== 'quarantine')) {
      throw new Error(`Execution "${executionId}" cannot hand off a completion.`);
    }
    entry.handedOff = true;
    this.finishIfConverged(entry);
  }

  handoffCompletion(entry: SessionExecution, completion: HostTaskCompletion): boolean {
    if (!this.completionHandoff) return false;
    if (this.executions.get(entry.executionId) !== entry || completion.executionId !== entry.executionId
      || entry.retired || entry.handedOff || (entry.location !== 'done' && entry.location !== 'quarantine')) {
      throw new Error(`Execution "${entry.executionId}" cannot hand off a completion.`);
    }
    // Queue ownership is established before the registry stops reporting delivery work.
    this.completionHandoff(entry.sessionId, completion);
    this.markHandedOff(entry.executionId);
    return true;
  }

  suppressCompletion(sessionId: string, executionId: string): void {
    const suppressed = this.suppressed.get(sessionId) ?? new Set<string>();
    suppressed.add(executionId);
    this.suppressed.set(sessionId, suppressed);
    if (this.has(sessionId, executionId)) this.retire(executionId);
  }

  isCompletionSuppressed(sessionId: string, executionId: string): boolean {
    return this.suppressed.get(sessionId)?.has(executionId) ?? false;
  }

  retire(executionId: string): void {
    const entry = this.executions.get(executionId);
    if (!entry) return;
    entry.retired = true;
    entry.snapshotCopy = undefined;
    this.finishIfConverged(entry);
  }

  finishIfConverged(entry: SessionExecution): void {
    if ((!entry.retired && !entry.handedOff) || (entry.implementationStarted && !entry.promiseSettled)) return;
    // Delivery ownership can outlive the generation without retaining its pin.
    entry.generationLease?.release();
    entry.generationLease = undefined;
    if (!entry.retired) return;
    this.executions.delete(entry.executionId);
    if (this.executions.size === 0) {
      for (const resolve of this.convergenceWaiters) resolve();
      this.convergenceWaiters.clear();
    }
  }

  waitForConvergence(): Promise<void> {
    if (this.executions.size === 0) return Promise.resolve();
    return new Promise(resolve => this.convergenceWaiters.add(resolve));
  }

  entries(): readonly SessionExecution[] {
    return [...this.executions.values()];
  }
}
