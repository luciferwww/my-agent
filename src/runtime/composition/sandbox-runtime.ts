import type { SandboxRuntime } from '../types.js';

export class SandboxRuntimeState {
  private applied: SandboxRuntime;

  constructor(initial: Omit<SandboxRuntime, 'generation'>) {
    this.applied = Object.freeze({ ...initial, generation: 0 });
  }

  capture(): SandboxRuntime { return this.applied; }

  publish(candidate: Omit<SandboxRuntime, 'generation'>): void {
    this.applied = Object.freeze({ ...candidate, generation: this.applied.generation + 1 });
  }
}
