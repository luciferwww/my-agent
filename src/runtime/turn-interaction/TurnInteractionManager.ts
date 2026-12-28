import { randomUUID } from 'node:crypto';
import type {
  ApprovalDecision,
  ApprovalClosedResult,
  ApprovalDeliveryResult,
  ApprovalRequest,
  ApprovalRequestOptions,
  ApprovalResult,
} from '../../core/channel/index.js';
import { authorizationCancellationResult } from '../../core/tools/operation-authorization.js';

interface TurnInteractionLogger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

type PendingEntry = {
  resolve: (result: ApprovalResult) => void;
  request: ApprovalRequest;
  signal: AbortSignal;
  abortHandler: () => void;
  promise: Promise<ApprovalResult>;
  proposed: boolean;
  delivered?: boolean;
};

/** Manages the lifecycle of blocking interactions within a Turn. */
export class TurnInteractionManager {
  private pending = new Map<string, PendingEntry>();
  private requestHandler?: (request: ApprovalRequest) => ApprovalDeliveryResult;
  private closeHandler?: (request: ApprovalRequest, result: ApprovalClosedResult) => void;

  constructor(private readonly log: TurnInteractionLogger) {}

  request({ request: params, signal }: ApprovalRequestOptions): Promise<ApprovalResult> {
    const id = params.id ?? randomUUID();
    const request: ApprovalRequest = { ...params, id };
    const existing = this.pending.get(id);
    if (existing) {
      if (existing.request.executionId !== request.executionId
        || existing.request.callId !== request.callId
        || existing.request.sessionId !== request.sessionId
        || existing.request.turnId !== request.turnId
        || existing.request.toolName !== request.toolName
        || existing.signal !== signal
        || JSON.stringify(existing.request.operations) !== JSON.stringify(request.operations)) {
        throw new Error(`Conflicting approval request "${id}".`);
      }
      if (existing.proposed) {
        existing.proposed = false;
        existing.promise = new Promise(resolve => { existing.resolve = resolve; });
        existing.request = request;
        this.deliver(request);
      }
      return existing.promise;
    }

    this.log.info('interaction request created', {
      interactionId: id,
      toolName: request.toolName,
      sessionId: request.sessionId,
      turnId: request.turnId,
      originClientId: request.originClientId,
    });

    let resolve!: (result: ApprovalResult) => void;
    const promise = new Promise<ApprovalResult>(complete => { resolve = complete; });
    const abortHandler = () => {
      this.propose(id, authorizationCancellationResult(signal));
    };

    this.pending.set(id, { resolve, request, signal, abortHandler, promise, proposed: false });
    signal.addEventListener('abort', abortHandler, { once: true });
    this.log.debug('interaction request pending', {
      interactionId: id,
      pendingCount: this.pending.size,
    });

    if (signal.aborted) {
      abortHandler();
      return promise;
    }

    this.deliver(request);
    return promise;
  }

  private deliver(request: ApprovalRequest): void {
    const entry = this.pending.get(request.id);
    if (!entry) return;
    try {
      const delivery = this.requestHandler?.(request) ?? {
        status: 'unavailable' as const,
        reason: 'origin_missing' as const,
      };
      entry.delivered = entry.delivered === true || delivery.status === 'accepted';
      if (delivery.status === 'unavailable') {
        this.propose(request.id, {
          code: 'approval_unavailable',
          message: `Approval delivery unavailable: ${delivery.reason}.`,
        });
      }
    } catch (error) {
      if (!entry.delivered) entry.delivered = false;
      this.propose(request.id, {
        code: 'failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  resolve(id: string, decision: ApprovalDecision): void {
    this.propose(
      id,
      decision === 'allow'
        ? { code: 'approved', source: 'user' }
        : { code: 'user_denied', message: 'User denied this authorization request.' },
    );
  }

  getPending(sessionId?: string): readonly ApprovalRequest[] {
    return [...this.pending.values()]
      .filter(({ request, delivered }) => delivered !== false
        && (sessionId === undefined || request.sessionId === sessionId))
      .map(({ request }) => structuredClone(request));
  }

  isAwaitingDecision(id: string): boolean {
    const entry = this.pending.get(id);
    return entry !== undefined && !entry.proposed;
  }

  isExecutionAwaitingDecision(sessionId: string, executionId: string): boolean {
    for (const { request, delivered, proposed } of this.pending.values()) {
      if (delivered === true && !proposed
        && request.sessionId === sessionId && request.executionId === executionId) return true;
    }
    return false;
  }

  authorizeSession(sessionId: string, isTurnEligible: (turnId: string) => boolean): number {
    const matchingIds = [...this.pending]
      .filter(([, { request }]) => request.sessionId === sessionId && isTurnEligible(request.turnId))
      .map(([id]) => id);
    for (const id of matchingIds) {
      this.propose(id, { code: 'approved', source: 'session_allow_all' });
    }
    return matchingIds.length;
  }

  settle(id: string, result: ApprovalResult, beforeComplete?: (result: ApprovalResult) => void): boolean {
    const entry = this.pending.get(id);
    if (!entry) {
      this.log.warn('interaction settlement ignored for unknown id', {
        interactionId: id,
        code: result.code,
      });
      return false;
    }
    if (result.code === 'approved' && entry.signal.aborted) {
      result = authorizationCancellationResult(entry.signal);
    }
    beforeComplete?.(result);

    this.pending.delete(id);
    entry.signal.removeEventListener('abort', entry.abortHandler);
    this.log.info('interaction settled', {
      interactionId: id,
      code: result.code,
      toolName: entry.request.toolName,
      sessionId: entry.request.sessionId,
      turnId: entry.request.turnId,
      pendingCount: this.pending.size,
    });
    entry.resolve(result);
    try {
      if (entry.delivered) this.closeHandler?.(entry.request, result);
    } catch (error) {
      this.log.error('interaction close handler failed', {
        interactionId: id,
        code: result.code,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  propose(id: string, result: ApprovalResult): void {
    const entry = this.pending.get(id);
    if (!entry || entry.proposed) {
      this.log.debug('interaction proposal ignored', { interactionId: id });
      return;
    }
    entry.proposed = true;
    entry.resolve(result);
  }

  onRequest(handler: (request: ApprovalRequest) => ApprovalDeliveryResult): void {
    this.requestHandler = handler;
    this.log.debug('interaction request handler registered');
  }

  onClose(handler: (request: ApprovalRequest, result: ApprovalClosedResult) => void): void {
    this.closeHandler = handler;
    this.log.debug('interaction close handler registered');
  }

  close(): void {
    this.log.info('closing pending interactions', {
      pendingCount: this.pending.size,
    });
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { code: 'aborted', message: 'Runtime shutdown.' });
    }
    this.requestHandler = undefined;
    this.closeHandler = undefined;
  }
}