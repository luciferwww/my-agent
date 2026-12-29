import { randomUUID } from 'node:crypto';
import type { CanonicalModelIdentity } from '../../model-resolution/index.js';
import type { SessionManager } from '../../session/index.js';
import {
  TOOL_CANCELLATION_GRACE_MS,
  TOOL_TOTAL_TIMEOUT_MS,
  ToolAuthorizationError,
  type ExecutionCancelReason,
  type ExecutionTerminalFact,
  type ToolExecutionOutput,
} from '../../tools/index.js';
import { bindToolTurnAuthority, ConfirmedToolCancellation, unbindToolTurnAuthority } from '../../tools/execution.js';
import type { ToolExecutionContext, ToolModelImage } from '../../tools/types.js';
import { TOOL_CTL_NAME } from '../../tools/tool-control.js';
import type { ToolOutputPresentationEvent } from '../types.js';
import type {
  AdmittedToolCall,
  AsyncToolExecutionFramework,
  TurnExecutionContext,
  TurnExecutionEvent,
} from './contracts.js';
import { ToolExecutionUnavailableError } from './contracts.js';
import {
  processToolExecutionRuntimeState,
  type ToolExecutionRuntimeState,
  type ToolExecutionSlotLease,
} from './runtime-state.js';
import { SessionExecution, SessionExecutions } from './session-executions.js';

type ExecutionFailureEvent = Extract<TurnExecutionEvent, { type: 'execution_persistence_failed' | 'execution_invariant_failed' }>;

interface FrameworkOptions {
  readonly sessionManager: SessionManager;
  readonly reportDetachedFailure: (event: ExecutionFailureEvent) => void;
  readonly runtimeState?: ToolExecutionRuntimeState;
  readonly sessionExecutions?: SessionExecutions;
  readonly originModelReference?: CanonicalModelIdentity;
  readonly now?: () => number;
  readonly createExecutionId?: () => string;
}


interface TurnBinding {
  readonly signal: AbortSignal;
  authorize: TurnExecutionContext['authorize'];
  readonly onAbort: () => void;
  executionContext?: ToolExecutionContext;
}

const noSlot: ToolExecutionSlotLease = Object.freeze({ release: () => {} });
const PREVIEW_BATCH_BYTES = 8 * 1024;
const PREVIEW_BATCH_MS = 100;

interface PendingPreview {
  seq: number;
  text: string;
  truncated: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

function outputIdentity(entry: SessionExecution) {
  return {
    sessionId: entry.sessionId,
    executionId: entry.executionId,
    turnId: entry.turnId,
    callId: entry.call.callId,
  };
}

export class DefaultAsyncToolExecutionFramework implements AsyncToolExecutionFramework {
  private readonly sessionManager: SessionManager;
  private readonly reportDetachedFailure: FrameworkOptions['reportDetachedFailure'];
  private readonly runtimeState: ToolExecutionRuntimeState;
  private readonly sessionExecutions: SessionExecutions;
  private readonly originModelReference?: CanonicalModelIdentity;
  private readonly now: () => number;
  private readonly createExecutionId: () => string;
  // Turn-local count of executions that have not yielded or reached a terminal
  // path; the shared Session registry cannot provide this per-attempt view.
  private readonly waiting = new Set<string>();
  private readonly turnBindings = new Map<string, TurnBinding>();
  private readonly events: TurnExecutionEvent[] = [];
  private readonly previews = new Map<string, PendingPreview>();
  private observing = true;
  private released = false;
  private readonly waiters: Array<{
    resolve: (event: TurnExecutionEvent) => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }> = [];

  constructor(options: FrameworkOptions) {
    this.sessionManager = options.sessionManager;
    this.reportDetachedFailure = options.reportDetachedFailure;
    this.runtimeState = options.runtimeState ?? processToolExecutionRuntimeState;
    this.sessionExecutions = options.sessionExecutions ?? new SessionExecutions();
    this.originModelReference = options.originModelReference;
    this.now = options.now ?? Date.now;
    this.createExecutionId = options.createExecutionId ?? randomUUID;
  }

  async submit(
    call: AdmittedToolCall,
    context: TurnExecutionContext,
  ): Promise<{ readonly executionId: string; readonly status: 'accepted' }> {
    if (this.runtimeState.isUnitDisabled(call.unitId)) {
      throw new ToolExecutionUnavailableError(
        'registration_disabled',
        `Tool registration "${call.unitId}" is disabled until Host restart.`,
      );
    }
    const slot = call.toolName === TOOL_CTL_NAME ? noSlot : this.runtimeState.tryReserveSlot();
    if (!slot) {
      throw new ToolExecutionUnavailableError(
        'capacity',
        'No Tool execution slot is currently available.',
      );
    }

    const executionId = this.createExecutionId();
    let generationLease: ReturnType<NonNullable<TurnExecutionContext['retainGeneration']>> | undefined;
    try {
      generationLease = context.retainGeneration?.();
    } catch (error) {
      slot.release();
      throw error;
    }
    const { execute, ...callFacts } = call;
    const entry = new SessionExecution({
      executionId,
      sessionId: context.sessionId,
      turnId: context.turnId,
      originModelReference: this.originModelReference,
      subagentDepth: context.subagentDepth,
      unitId: call.unitId,
      call: callFacts,
      execute,
      controller: new AbortController(),
      slot,
      generationLease,
      cancel: (reason) => this.cancel(executionId, reason),
    });
    try {
      this.sessionExecutions.add(entry);
    } catch (error) {
      generationLease?.release();
      slot.release();
      throw error;
    }
    this.waiting.add(executionId);
    try {
      await this.sessionManager.appendToolExecutionAccepted(context.sessionId, {
        turnId: context.turnId,
        callId: call.callId,
        executionId,
        toolName: call.toolName,
      });
    } catch (error) {
      this.waiting.delete(executionId);
      this.sessionExecutions.retire(executionId);
      slot.release();
      throw error;
    }

    entry.completeAdmission();
    const onAbort = () => {
      void this.cancel(executionId, 'root_abort');
    };
    this.turnBindings.set(executionId, {
      signal: context.signal,
      authorize: context.authorize,
      onAbort,
    });
    context.signal.addEventListener('abort', onAbort, { once: true });

    if (context.signal.aborted || entry.cancellationReason) {
      await this.sealTerminal(entry, {
        outcome: 'aborted',
        reason: 'start_interrupted',
        content: `Tool "${call.toolName}" was not executed because the Turn was aborted.`,
      }, false);
    } else {
      this.startExecution(entry);
    }

    return Object.freeze({ executionId, status: 'accepted' as const });
  }

  hasUnsettledWork(): boolean {
    return this.waiting.size > 0 || this.events.length > 0;
  }

  setObserving(observing: boolean): void {
    this.observing = observing;
  }

  releaseTurn(): void {
    this.observing = false;
    this.released = true;
    for (const executionId of this.turnBindings.keys()) {
      this.removeTurnBinding(executionId);
    }

    // Terminal events still queued here were never claimed by the Runner.
    const failures: Error[] = [];
    for (const event of this.events.splice(0)) {
      if (event.type !== 'execution_terminal') {
        this.events.push(event);
        continue;
      }
      const entry = this.sessionExecutions.get(event.executionId);
      if (!entry) {
        failures.push(new Error(`Execution "${event.executionId}" lost its terminal delivery ownership.`));
        continue;
      }
      if (entry.subagentDepth !== 0) {
        this.events.push(event);
        continue;
      }
      if (entry.retired) continue;
      try {
        if (!this.handoffTerminal(entry, event)) {
          throw new Error('Completion handoff is unavailable.');
        }
      } catch (error) {
        this.sessionExecutions.retire(entry.executionId);
        failures.push(new Error(
          `Could not hand off execution "${entry.executionId}": ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        ));
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, `Tool completion handoff failed: ${failures.map(error => error.message).join('; ')}`);
    }
  }

  async cancel(executionId: string, reason: ExecutionCancelReason): Promise<void> {
    const entry = this.sessionExecutions.get(executionId);
    if (!entry || !entry.beginCancellation(reason)) return;
    if (entry.admissionPending) return;
    this.clearExecutionTimers(entry);
    entry.controller.abort(reason);
    entry.graceTimer = setTimeout(() => {
      void this.sealTerminal(entry, {
        outcome: 'outcome_unknown',
        reason: 'cancellation_grace_expired',
        content: `Tool "${entry.call.toolName}" did not settle within the cancellation grace period; termination and side effects are unknown.`,
      }, true);
    }, TOOL_CANCELLATION_GRACE_MS);
    if (entry.backgroundCommand() !== undefined) {
      this.sessionExecutions.notifyBackgroundToolsChanged(entry.sessionId);
    }
  }

  waitForNextEvent(signal: AbortSignal): Promise<TurnExecutionEvent> {
    const queued = this.events.shift();
    if (queued) return Promise.resolve(queued);
    if (signal.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    return new Promise<TurnExecutionEvent>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new DOMException('Aborted', 'AbortError'));
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private startExecution(entry: SessionExecution): void {
    entry.markImplementationStarted(this.now());
    entry.totalTimer = setTimeout(() => {
      void this.cancel(entry.executionId, 'total_timeout');
    }, TOOL_TOTAL_TIMEOUT_MS);
    if (entry.call.yieldAfterMs !== undefined && entry.subagentDepth === 0) {
      entry.yieldTimer = setTimeout(() => {
        entry.yieldTimer = undefined;
        entry.recordYieldWaitElapsed();
        this.tryYield(entry);
      }, entry.call.yieldAfterMs);
    }

    let promise: Promise<ToolExecutionOutput>;
    try {
      const binding = this.turnBindings.get(entry.executionId);
      if (!binding) throw new Error(`Turn binding for execution "${entry.executionId}" is missing.`);
      const publish = this.sessionExecutions.getOutputPresentation();
      const executionContext = bindToolTurnAuthority({
        sessionId: entry.sessionId,
        subagentDepth: entry.subagentDepth,
        turnId: entry.turnId,
        callId: entry.call.callId,
        executionId: entry.executionId,
        signal: entry.controller.signal,
        registerSnapshot: (provider) => {
          entry.attachSnapshotProvider(provider);
        },
        ...(publish ? { reportOutput: (text: string) => this.reportOutput(entry, text, publish) } : {}),
        authorize: (request) => {
          if (entry.yielded) {
            return Promise.reject(new ToolAuthorizationError(
              randomUUID(), 'approval_unavailable', 'Tool authorization is unavailable after Yield.',
            ));
          }
          const authorize = this.turnBindings.get(entry.executionId)?.authorize;
          if (!authorize) {
            return Promise.reject(new ToolAuthorizationError(
              randomUUID(), 'approval_unavailable', 'Tool authorization capability is unavailable.',
            ));
          }
          entry.beginAuthorization();
          let authorization: Promise<void>;
          try {
            authorization = authorize(request, entry.executionId, entry.controller.signal);
          } catch (error) {
            authorization = Promise.reject(error);
          }
          return authorization.then(
            () => {
              if (entry.endAuthorization()) {
                // Let the Tool resume from authorization and settle before rechecking Yield.
                entry.yieldTimer = setTimeout(() => {
                  entry.yieldTimer = undefined;
                  this.tryYield(entry);
                }, 0);
              }
            },
            (error: unknown) => {
              entry.endAuthorization();
              throw error;
            },
          );
        },
      }, binding.signal);
      binding.executionContext = executionContext;
      const execute = entry.execute;
      if (!execute) throw new Error(`Implementation for execution "${entry.executionId}" is missing.`);
      promise = execute(structuredClone(entry.call.input), executionContext);
    } catch (error) {
      promise = Promise.reject(error);
    }

    void promise.then(
      (output) => this.handleSettlement(entry, {
        outcome: output.outcome,
        content: output.content,
      }, output.outcome === 'success' ? output.modelImage : undefined),
      (error: unknown) => this.handleSettlement(entry, this.rejectionFact(entry, error)),
    );
  }

  private tryYield(entry: SessionExecution): void {
    if (!entry.beginYield()) return;
    this.waiting.delete(entry.executionId);
    const binding = this.turnBindings.get(entry.executionId);
    if (binding) {
      binding.authorize = undefined;
      if (binding.executionContext) unbindToolTurnAuthority(binding.executionContext);
      binding.executionContext = undefined;
    }
    this.emitEvent({ type: 'execution_yielded', executionId: entry.executionId });
    if (entry.backgroundCommand() !== undefined) {
      this.sessionExecutions.notifyBackgroundToolsChanged(entry.sessionId);
    }
  }

  private reportOutput(
    entry: SessionExecution,
    text: string,
    publish: (event: ToolOutputPresentationEvent) => void,
  ): void {
    if (entry.retired || entry.location !== 'turn' || !entry.isNonterminalForControl()) return;
    if (typeof text !== 'string') throw new TypeError('Tool output must be text.');
    if (text.length === 0) return;
    let preview = this.previews.get(entry.executionId);
    if (!preview) {
      preview = { seq: 0, text: '', truncated: false };
      this.previews.set(entry.executionId, preview);
    }
    // Skip an oversized prefix before encoding; no retained batch can contain it.
    const suffix = Buffer.from(preview.text + text.slice(-PREVIEW_BATCH_BYTES), 'utf8');
    let start = Math.max(0, suffix.length - PREVIEW_BATCH_BYTES);
    if (start > 0) {
      while ((suffix[start] & 0xc0) === 0x80) start++;
    }
    preview.text = suffix.toString('utf8', start);
    preview.truncated ||= start > 0 || text.length > PREVIEW_BATCH_BYTES;
    if (preview.timer) return;
    const pending = preview;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      if (entry.retired || !entry.isNonterminalForControl()) return;
      const event = {
        type: 'tool_output_delta' as const,
        ...outputIdentity(entry),
        seq: ++pending.seq,
        text: pending.text,
        ...(pending.truncated ? { truncated: true as const } : {}),
      };
      pending.text = '';
      pending.truncated = false;
      publish(event);
    }, PREVIEW_BATCH_MS);
  }

  private async handleSettlement(
    entry: SessionExecution,
    fact: ExecutionTerminalFact,
    modelImage?: ToolModelImage,
  ): Promise<void> {
    const wasListed = entry.backgroundCommand() !== undefined;
    entry.markSettled();
    if (wasListed) this.sessionExecutions.notifyBackgroundToolsChanged(entry.sessionId);
    const deliverImage = !entry.controller.signal.aborted ? modelImage : undefined;
    if (!entry.controller.signal.aborted) entry.controller.abort('execution_finished');
    if (entry.location === 'detached') {
      entry.slot.release();
      entry.markDone();
      this.sessionExecutions.finishIfConverged(entry);
      return;
    }
    if (entry.location === 'quarantine') {
      this.runtimeState.releaseQuarantine(entry.executionId);
      entry.markDone();
      this.sessionExecutions.finishIfConverged(entry);
      return;
    }
    if (entry.location !== 'turn') return;
    if (entry.terminalCandidate?.outcome === 'outcome_unknown') return;

    this.clearExecutionTimers(entry);
    entry.slot.release();
    await this.sealTerminal(entry, fact, false, deliverImage);
  }

  private rejectionFact(entry: SessionExecution, error: unknown): ExecutionTerminalFact {
    if (entry.controller.signal.aborted) {
      return {
        outcome: 'aborted',
        reason: 'cancelled',
        content: error instanceof ConfirmedToolCancellation ? error.content : `Tool "${entry.call.toolName}" was aborted.`,
      };
    }
    return {
      outcome: 'failed',
      content: `Error executing tool "${entry.call.toolName}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  private async sealTerminal(
    entry: SessionExecution,
    fact: ExecutionTerminalFact,
    quarantine: boolean,
    modelImage?: ToolModelImage,
  ): Promise<void> {
    const wasListed = entry.backgroundCommand() !== undefined;
    if (!entry.beginTerminal(fact)) return;
    if (wasListed) this.sessionExecutions.notifyBackgroundToolsChanged(entry.sessionId);
    const preview = this.previews.get(entry.executionId);
    if (preview) {
      clearTimeout(preview.timer);
      this.previews.delete(entry.executionId);
    }
    const candidate = entry.terminalCandidate;
    if (!candidate) return;
    if (!entry.implementationStarted) entry.slot.release();
    this.clearExecutionTimers(entry);

    try {
      const { sessionId } = entry;
      const input = { executionId: entry.executionId, ...candidate };
      await this.sessionManager.appendToolExecutionTerminal(sessionId, input);
    } catch (error) {
      this.detachAfterFatalFailure(entry, quarantine);
      this.emitFailure({
        type: 'execution_persistence_failed',
        executionId: entry.executionId,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }

    if (preview) {
      this.sessionExecutions.getOutputPresentation()?.({
        type: 'tool_output_terminal', ...outputIdentity(entry), ...candidate,
      });
    }

    if (quarantine) {
      try {
        this.runtimeState.moveToQuarantine(entry);
      } catch (error) {
        this.detachAfterFatalFailure(entry, true, false);
        this.emitFailure({
          type: 'execution_invariant_failed',
          executionId: entry.executionId,
          error: error instanceof Error ? error : new Error(String(error)),
        });
        return;
      }
      this.waiting.delete(entry.executionId);
      entry.markQuarantined();
      if (entry.promiseSettled) {
        this.runtimeState.releaseQuarantine(entry.executionId);
        entry.markDone();
      }
    } else {
      this.waiting.delete(entry.executionId);
      entry.markDone();
    }
    this.removeTurnBinding(entry.executionId);

    const event: TurnExecutionEvent = {
      type: 'execution_terminal',
      executionId: entry.executionId,
      callId: entry.call.callId,
      toolName: entry.call.toolName,
      input: entry.call.input,
      outcome: candidate.outcome,
      content: candidate.content,
      ...(candidate.reason === undefined ? {} : { reason: candidate.reason }),
      ...(modelImage === undefined ? {} : { modelImage }),
      implementationStarted: entry.implementationStarted,
      ...(entry.startedAt === undefined
        ? {}
        : { durationMs: Math.max(0, this.now() - entry.startedAt) }),
    };
    if (entry.yielded || (entry.subagentDepth === 0 && !this.observing)) {
      try {
        const handedOff = this.handoffTerminal(entry, event);
        if (!handedOff) {
          // Yielded completions have no active Turn waiter; retain them for
          // transcript recovery instead of queueing an undeliverable event.
          if (entry.yielded) return;
          if (this.released) throw new Error('Completion handoff is unavailable.');
          this.emitEvent(event);
        }
      } catch (error) {
        // The terminal fact is durable; release ownership so a later Turn can recover it.
        this.sessionExecutions.retire(entry.executionId);
        this.emitFailure({
          type: 'execution_invariant_failed',
          executionId: entry.executionId,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    } else {
      this.emitEvent(event);
    }
  }

  private handoffTerminal(
    entry: SessionExecution,
    event: Extract<TurnExecutionEvent, { type: 'execution_terminal' }>,
  ): boolean {
    return this.sessionExecutions.handoffCompletion(entry, {
      executionId: entry.executionId,
      toolName: entry.call.toolName,
      status: event.outcome,
      content: event.content,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
    });
  }

  private detachAfterFatalFailure(
    entry: SessionExecution,
    quarantine: boolean,
    attemptQuarantine = true,
  ): void {
    this.waiting.delete(entry.executionId);
    this.sessionExecutions.retire(entry.executionId);
    this.removeTurnBinding(entry.executionId);

    if (!quarantine || entry.promiseSettled) {
      entry.slot.release();
      entry.markDone();
      return;
    }

    if (attemptQuarantine) {
      try {
        this.runtimeState.moveToQuarantine(entry);
        entry.markQuarantined();
        return;
      } catch {
        // Fall through to a locally tracked detached execution.
      }
    }
    this.runtimeState.disableUnit(entry.unitId);
    entry.markDetached();
  }

  private removeTurnBinding(executionId: string): void {
    const binding = this.turnBindings.get(executionId);
    if (!binding) return;
    binding.signal.removeEventListener('abort', binding.onAbort);
    if (binding.executionContext) unbindToolTurnAuthority(binding.executionContext);
    this.turnBindings.delete(executionId);
  }

  private clearExecutionTimers(entry: SessionExecution): void {
    if (entry.yieldTimer) clearTimeout(entry.yieldTimer);
    if (entry.totalTimer) clearTimeout(entry.totalTimer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.yieldTimer = undefined;
    entry.totalTimer = undefined;
    entry.graceTimer = undefined;
  }

  private emitFailure(event: ExecutionFailureEvent): void {
    // Yield detaches completion delivery, not failure reporting while the Turn is active.
    if (this.released && this.waiters.length === 0) {
      this.reportDetachedFailure(event);
      return;
    }
    this.emitEvent(event);
  }

  private emitEvent(event: TurnExecutionEvent): void {
    const waiter = this.waiters.shift();
    if (!waiter) {
      this.events.push(event);
      return;
    }
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(event);
  }
}
