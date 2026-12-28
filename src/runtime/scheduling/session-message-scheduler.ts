import type { QueuedSessionMessage, QueuedUserMessage } from './queue-types.js';

export class SessionMessageScheduler<T extends QueuedSessionMessage = QueuedUserMessage> {
  private readonly queues = new Map<string, T[]>();
  private readonly runningSessions = new Set<string>();
  private readonly waiters = new Map<string, Set<() => void>>();

  enqueue(item: T): void {
    const queue = this.queues.get(item.sessionId) ?? [];
    queue.push(item);
    this.queues.set(item.sessionId, queue);
    this.notifyWaiters(item.sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.runningSessions.has(sessionId);
  }

  isBusy(sessionId: string): boolean {
    return this.isRunning(sessionId) || this.pendingCount(sessionId) > 0;
  }

  pendingCount(sessionId: string): number {
    return this.queues.get(sessionId)?.length ?? 0;
  }

  pendingSessionIds(): string[] {
    return [...this.queues.keys()];
  }

  reserve(sessionId: string): void {
    if (this.isRunning(sessionId)) {
      throw new Error(`Session ${sessionId} already has a turn in flight.`);
    }
    this.runningSessions.add(sessionId);
  }

  takeNext(sessionId: string): T | undefined {
    if (this.isRunning(sessionId)) return undefined;
    const queue = this.queues.get(sessionId);
    const next = queue?.[0];
    if (!queue || !next) return undefined;

    this.reserve(sessionId);
    queue.shift();
    if (queue.length === 0) this.queues.delete(sessionId);
    return next;
  }

  release(sessionId: string): void {
    this.runningSessions.delete(sessionId);
  }

  claimReady(
    sessionId: string,
    isCompatible: (item: T) => boolean,
  ): T[] {
    const queue = this.queues.get(sessionId);
    if (!queue) return [];

    let count = 0;
    while (count < queue.length && isCompatible(queue[count]!)) count++;
    const claimed = queue.splice(0, count);
    if (queue.length === 0) this.queues.delete(sessionId);
    if (claimed.length > 0) this.notifyWaiters(sessionId);
    return claimed;
  }

  dropPending(sessionId: string): T[] {
    const queue = this.queues.get(sessionId) ?? [];
    this.queues.delete(sessionId);
    return queue;
  }

  waitUntilReady(
    sessionId: string,
    signal: AbortSignal,
    isCompatible: (item: T) => boolean = () => true,
  ): Promise<void> {
    const hasCompatibleHead = () => {
      const head = this.queues.get(sessionId)?.[0];
      return head !== undefined && isCompatible(head);
    };
    try {
      if (hasCompatibleHead()) return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
    if (signal.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    return new Promise<void>((resolve, reject) => {
      const waiters = this.waiters.get(sessionId) ?? new Set<() => void>();
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        waiters.delete(notify);
        if (waiters.size === 0) this.waiters.delete(sessionId);
      };
      const onAbort = () => {
        cleanup();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const notify = () => {
        try {
          // A later compatible item must not wake a waiter past a blocked head.
          if (!hasCompatibleHead()) return;
          cleanup();
          resolve();
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      waiters.add(notify);
      this.waiters.set(sessionId, waiters);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private notifyWaiters(sessionId: string): void {
    const waiters = this.waiters.get(sessionId);
    if (!waiters) return;
    for (const notify of waiters) notify();
  }
}
