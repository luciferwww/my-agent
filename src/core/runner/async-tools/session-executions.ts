import type { CanonicalModelIdentity } from '../../model-resolution/index.js';
import type {
  ExecutionCancelReason,
  ExecutionTerminalFact,
  HostTaskCompletion,
  SupervisedToolExecute,
} from '../../tools/execution.js';
import type { ToolSnapshotProvider } from '../../tools/types.js';
import type { ToolOutputPresentationEvent } from '../types.js';
import type { AdmittedToolCall, ExecutionGenerationLease } from './contracts.js';
import type { ToolExecutionSlotLease } from './runtime-state.js';

export type SessionExecutionLocation = 'turn' | 'quarantine' | 'detached' | 'done';

export interface NewSessionExecution {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly originModelReference?: CanonicalModelIdentity;
  readonly subagentDepth: number;
  readonly unitId: string;
  readonly call: Omit<AdmittedToolCall, 'execute'>;
  readonly execute: SupervisedToolExecute;
  readonly controller: AbortController;
  readonly slot: ToolExecutionSlotLease;
  readonly generationLease?: ExecutionGenerationLease;
  readonly cancel: (reason: ExecutionCancelReason) => Promise<void>;
}

export interface ExecutionCancellationFailure {
  readonly executionId: string;
  readonly reason: ExecutionCancelReason;
  readonly error: unknown;
}

export interface SessionExecutionSnapshot {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly generation?: number;
}

/**
 * One Session-owned Tool execution. Mutable lifecycle state stays private so
 * transitions share the same guards and derived predicates used by the
 * framework, tool_ctl, and Runtime supervision.
 */
export class SessionExecution {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly originModelReference?: CanonicalModelIdentity;
  readonly subagentDepth: number;
  readonly unitId: string;
  readonly call: Omit<AdmittedToolCall, 'execute'>;
  readonly controller: AbortController;
  readonly slot: ToolExecutionSlotLease;
  readonly cancel: (reason: ExecutionCancelReason) => Promise<void>;

  // Framework-owned timer handles; clearing and replacing them stays local to one attempt.
  yieldTimer?: ReturnType<typeof setTimeout>;
  totalTimer?: ReturnType<typeof setTimeout>;
  graceTimer?: ReturnType<typeof setTimeout>;

  private _execute?: SupervisedToolExecute;
  private _generationLease?: ExecutionGenerationLease;
  private _location: SessionExecutionLocation = 'turn';
  private _admissionPending = true;
  private _retired = false;
  private _handedOff = false;
  private _implementationStarted = false;
  private _promiseSettled = false;
  private _yielded = false;
  private _yieldWaitElapsed = false;
  private _authorizationsInFlight = 0;
  private _sealing = false;
  private _startedAt?: number;
  private _cancellationReason?: ExecutionCancelReason;
  private _terminalCandidate?: ExecutionTerminalFact;
  private _snapshotProvider?: ToolSnapshotProvider;
  private _snapshotCopy?: { readonly content: string; readonly contentTruncated?: true };

  constructor(init: NewSessionExecution) {
    this.executionId = init.executionId;
    this.sessionId = init.sessionId;
    this.turnId = init.turnId;
    this.originModelReference = init.originModelReference;
    this.subagentDepth = init.subagentDepth;
    this.unitId = init.unitId;
    this.call = init.call;
    this.controller = init.controller;
    this.slot = init.slot;
    this.cancel = init.cancel;
    this._execute = init.execute;
    this._generationLease = init.generationLease;
  }

  get execute(): SupervisedToolExecute | undefined { return this._execute; }
  get generationLease(): ExecutionGenerationLease | undefined { return this._generationLease; }
  get location(): SessionExecutionLocation { return this._location; }
  get admissionPending(): boolean { return this._admissionPending; }
  get retired(): boolean { return this._retired; }
  get handedOff(): boolean { return this._handedOff; }
  get implementationStarted(): boolean { return this._implementationStarted; }
  get promiseSettled(): boolean { return this._promiseSettled; }
  get yielded(): boolean { return this._yielded; }
  get yieldWaitElapsed(): boolean { return this._yieldWaitElapsed; }
  get sealing(): boolean { return this._sealing; }
  get startedAt(): number | undefined { return this._startedAt; }
  get cancellationReason(): ExecutionCancelReason | undefined { return this._cancellationReason; }
  get terminalCandidate(): ExecutionTerminalFact | undefined { return this._terminalCandidate; }
  get snapshotProvider(): ToolSnapshotProvider | undefined { return this._snapshotProvider; }
  get snapshotCopy(): { readonly content: string; readonly contentTruncated?: true } | undefined {
    return this._snapshotCopy;
  }

  completeAdmission(): void {
    this._admissionPending = false;
  }

  markImplementationStarted(startedAt: number): void {
    this._startedAt = startedAt;
    this._implementationStarted = true;
  }

  recordYieldWaitElapsed(): void {
    this._yieldWaitElapsed = true;
  }

  /** Yield only after the wait elapsed, no authorization is in flight, and no terminal race won. */
  beginYield(): boolean {
    if (!this._yieldWaitElapsed || this._yielded || this._promiseSettled
      || this._cancellationReason || this._terminalCandidate
      || this._authorizationsInFlight > 0 || this._location !== 'turn') return false;
    this._yielded = true;
    return true;
  }

  beginAuthorization(): void {
    this._authorizationsInFlight++;
  }

  /** Returns true when authorization completion should schedule a deferred Yield recheck. */
  endAuthorization(): boolean {
    this._authorizationsInFlight--;
    return this._yieldWaitElapsed && this._authorizationsInFlight === 0
      && !this._promiseSettled && !this._yielded && !this.yieldTimer;
  }

  markSettled(): void {
    this._promiseSettled = true;
    this._execute = undefined;
    this._snapshotProvider = undefined;
  }

  beginCancellation(reason: ExecutionCancelReason): boolean {
    if (this._location !== 'turn' || this._terminalCandidate || this._cancellationReason) return false;
    this._cancellationReason = reason;
    return true;
  }

  attachSnapshotProvider(provider: unknown): void {
    if (this._location !== 'turn' || this._promiseSettled || this._terminalCandidate) return;
    if (typeof provider !== 'function') throw new TypeError('Snapshot provider must be a function.');
    this._snapshotProvider = provider as ToolSnapshotProvider;
  }

  cacheSnapshot(copy: { readonly content: string; readonly contentTruncated?: true }): void {
    if (!this._retired) this._snapshotCopy = copy;
  }

  /** Returns false when another terminalization or a non-Turn location already won. */
  beginTerminal(fact: ExecutionTerminalFact): boolean {
    if (this._location !== 'turn' || this._sealing) return false;
    this._terminalCandidate ??= fact;
    this._sealing = true;
    this._snapshotProvider = undefined;
    return true;
  }

  isAddressableBy(sessionId: string): boolean {
    return this.sessionId === sessionId && !this._admissionPending && !this._retired;
  }

  isNonterminalForControl(): boolean {
    return !this._terminalCandidate && !this._promiseSettled;
  }

  canRequestCancellation(): boolean {
    return !this._terminalCandidate && !this._promiseSettled && !this._cancellationReason;
  }

  backgroundCommand(): string | undefined {
    const { toolName, input } = this.call;
    if (toolName === 'exec' && typeof input.command === 'string' && this.subagentDepth === 0
      && this._yielded && this._location === 'turn'
      && this.isAddressableBy(this.sessionId) && this.isNonterminalForControl()) {
      return input.command;
    }
    return undefined;
  }

  markRetired(): void {
    this._retired = true;
    this._snapshotCopy = undefined;
  }

  markHandedOff(): void {
    this._handedOff = true;
  }

  releaseGenerationLease(): void {
    this._generationLease?.release();
    this._generationLease = undefined;
  }

  markQuarantined(): void { this._location = 'quarantine'; }
  markDetached(): void { this._location = 'detached'; }
  markDone(): void { this._location = 'done'; }
}

/**
 * Tracks Session execution ownership across Runner attempts, from admission
 * through terminal handoff, for recovery and idle checks.
 */
export class SessionExecutions {
  private readonly executions = new Map<string, SessionExecution>();
  private readonly convergenceWaiters = new Set<() => void>();
  private readonly suppressed = new Map<string, Set<string>>();
  private readonly backgroundToolListeners = new Set<(sessionId: string) => void>();
  private completionHandoff?: (sessionId: string, completion: HostTaskCompletion) => void;
  private outputPresentation?: (event: ToolOutputPresentationEvent) => void;

  setCompletionHandoff(handoff: (sessionId: string, completion: HostTaskCompletion) => void): void {
    if (this.completionHandoff) throw new Error('Completion handoff is already configured.');
    this.completionHandoff = handoff;
  }

  hasCompletionHandoff(): boolean {
    return this.completionHandoff !== undefined;
  }

  setOutputPresentation(publish: (event: ToolOutputPresentationEvent) => void): void {
    if (this.outputPresentation) throw new Error('Tool output presentation is already configured.');
    this.outputPresentation = publish;
  }

  getOutputPresentation(): ((event: ToolOutputPresentationEvent) => void) | undefined {
    return this.outputPresentation;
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

  listBackgroundTools(sessionId: string) {
    return [...this.executions.values()].flatMap(entry => {
      if (entry.sessionId !== sessionId) return [];
      const command = entry.backgroundCommand();
      if (command === undefined) return [];
      return [{
        executionId: entry.executionId,
        command,
        status: entry.cancellationReason ? 'stopping' as const : 'running' as const,
      }];
    });
  }

  onBackgroundToolsChanged(handler: (sessionId: string) => void): () => void {
    this.backgroundToolListeners.add(handler);
    return () => this.backgroundToolListeners.delete(handler);
  }

  notifyBackgroundToolsChanged(sessionId: string): void {
    for (const listener of this.backgroundToolListeners) listener(sessionId);
  }

  async abortTool(executionId: string): Promise<boolean> {
    const entry = this.executions.get(executionId);
    if (!entry) return false;
    if (!entry.isNonterminalForControl()) return true;
    if (!entry.isAddressableBy(entry.sessionId)) return false;
    if (entry.canRequestCancellation()) await entry.cancel('channel_abort');
    return true;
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
    entry.markHandedOff();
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

  getContinuationModelReference(sessionId: string, executionId: string): CanonicalModelIdentity | undefined {
    const entry = this.executions.get(executionId);
    return entry?.handedOff && entry.isAddressableBy(sessionId) ? entry.originModelReference : undefined;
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
    const wasListed = entry.backgroundCommand() !== undefined;
    entry.markRetired();
    if (wasListed) this.notifyBackgroundToolsChanged(entry.sessionId);
    this.finishIfConverged(entry);
  }

  finishIfConverged(entry: SessionExecution): void {
    if ((!entry.retired && !entry.handedOff) || (entry.implementationStarted && !entry.promiseSettled)) return;
    // Delivery ownership can outlive the generation without retaining its pin.
    entry.releaseGenerationLease();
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

  // ── Read-only supervision projections used by Runtime ──────────────

  hasExecutionForSession(sessionId: string): boolean {
    return [...this.executions.values()].some(entry => entry.sessionId === sessionId);
  }

  turnIdsForGeneration(generation: number): readonly string[] {
    const turnIds = new Set<string>();
    for (const entry of this.executions.values()) {
      if (entry.generationLease?.generation === generation) turnIds.add(entry.turnId);
    }
    return [...turnIds];
  }

  protectedGenerations(): readonly number[] {
    const generations = new Set<number>();
    for (const entry of this.executions.values()) {
      const lease = entry.generationLease;
      if (lease) generations.add(lease.generation);
    }
    return [...generations].sort((left, right) => left - right);
  }

  hasLiveExecutions(): boolean {
    return this.executions.size > 0;
  }

  nonconvergedSnapshots(): readonly SessionExecutionSnapshot[] {
    return [...this.executions.values()].map(entry => ({
      executionId: entry.executionId,
      sessionId: entry.sessionId,
      turnId: entry.turnId,
      ...(entry.generationLease === undefined ? {} : { generation: entry.generationLease.generation }),
    }));
  }

  // ── Runtime supervision intents ────────────────────────────────────

  /** Cancel executions pinned to a retired generation; returns their Turn IDs. */
  cancelGeneration(
    generation: number,
    reason: 'generation_retirement',
    onError: (failure: ExecutionCancellationFailure) => void,
  ): readonly string[] {
    const turnIds = new Set<string>();
    for (const entry of this.executions.values()) {
      if (entry.generationLease?.generation !== generation) continue;
      this.requestCancellation(entry, reason, onError);
      turnIds.add(entry.turnId);
    }
    return [...turnIds];
  }

  /** Request cancellation for every retained execution during shutdown. */
  cancelAll(
    reason: 'shutdown',
    onError: (failure: ExecutionCancellationFailure) => void,
  ): void {
    for (const entry of this.executions.values()) {
      this.requestCancellation(entry, reason, onError);
    }
  }

  private requestCancellation(
    entry: SessionExecution,
    reason: ExecutionCancelReason,
    onError: (failure: ExecutionCancellationFailure) => void,
  ): void {
    void entry.cancel(reason).catch((error: unknown) => {
      onError({ executionId: entry.executionId, reason, error });
    });
  }

  /** Internal inspection for framework/tool_control and tests; Runtime uses projections above. */
  entries(): readonly SessionExecution[] {
    return [...this.executions.values()];
  }
}
