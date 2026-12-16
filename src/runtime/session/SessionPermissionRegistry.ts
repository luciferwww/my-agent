import type {
  SessionPermissionMode,
  SessionPermissionState,
} from '../../core/approval/index.js';

export interface SessionPermissionRegistryOptions {
  readonly now?: () => number;
}

export class SessionPermissionRegistry {
  private readonly states = new Map<string, SessionPermissionState>();
  private readonly folded = new WeakMap<SessionPermissionState, Map<boolean, SessionPermissionState>>();
  private readonly listeners = new Set<(state: SessionPermissionState) => void>();
  private readonly now: () => number;
  private sandboxEnabled = false;

  constructor(options: SessionPermissionRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  initialize(
    sessionId: string,
    sandboxEnabled: boolean,
    mode: SessionPermissionMode = 'manual',
    changedByClientId?: string,
  ): SessionPermissionState {
    const existing = this.states.get(sessionId);
    if (existing) return this.foldState(existing, sandboxEnabled);
    const declared = this.createState(sessionId, mode, changedByClientId);
    this.states.set(sessionId, declared);
    const state = this.foldState(declared, sandboxEnabled);
    this.emit(state);
    return state;
  }

  get(sessionId: string, sandboxEnabled: boolean): SessionPermissionState {
    let declared = this.states.get(sessionId);
    if (!declared) {
      declared = this.createState(sessionId, 'manual');
      this.states.set(sessionId, declared);
      this.emit(this.foldState(declared, this.sandboxEnabled));
    }
    return this.foldState(declared, sandboxEnabled);
  }

  peek(sessionId: string): SessionPermissionState | undefined {
    return this.states.get(sessionId);
  }

  entries(): IterableIterator<[string, SessionPermissionState]> {
    return this.states.entries();
  }

  set(
    sessionId: string,
    mode: SessionPermissionMode,
    sandboxEnabled: boolean,
    changedByClientId?: string,
  ): SessionPermissionState {
    const existing = this.states.get(sessionId);
    if (existing?.mode === mode) return this.foldState(existing, sandboxEnabled);
    const declared = this.createState(sessionId, mode, changedByClientId);
    this.states.set(sessionId, declared);
    const state = this.foldState(declared, sandboxEnabled);
    this.emit(state);
    return state;
  }

  setSandboxEnabled(sandboxEnabled: boolean): void {
    if (this.sandboxEnabled === sandboxEnabled) return;
    const previousSandboxEnabled = this.sandboxEnabled;
    this.sandboxEnabled = sandboxEnabled;
    for (const declared of this.states.values()) {
      const previous = this.foldState(declared, previousSandboxEnabled);
      const current = this.foldState(declared, sandboxEnabled);
      if (previous.mode === current.mode) continue;
      const { sessionId, mode, changedAt } = current;
      this.emit(Object.freeze({ sessionId, mode, changedAt }));
    }
  }

  delete(sessionId: string): void {
    this.states.delete(sessionId);
  }

  clear(): void {
    this.states.clear();
  }

  onChange(listener: (state: SessionPermissionState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private createState(
    sessionId: string,
    mode: SessionPermissionMode,
    changedByClientId?: string,
  ): SessionPermissionState {
    return Object.freeze({
      sessionId,
      mode,
      changedAt: this.now(),
      ...(changedByClientId === undefined ? {} : { changedByClientId }),
    });
  }

  private foldState(declared: SessionPermissionState, sandboxEnabled: boolean): SessionPermissionState {
    let cached = this.folded.get(declared);
    if (!cached) {
      cached = new Map();
      this.folded.set(declared, cached);
    }
    const existing = cached.get(sandboxEnabled);
    if (existing) return existing;
    const mode = sandboxEnabled ? declared.mode : 'manual';
    const state = mode === declared.mode ? declared : Object.freeze({ ...declared, mode });
    cached.set(sandboxEnabled, state);
    return state;
  }

  private emit(state: SessionPermissionState): void {
    for (const listener of this.listeners) listener(state);
  }
}
