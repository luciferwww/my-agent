import {
  bindCommandFilesystemPlan, canGrantSessionFiles, createFilesystemPolicy, execTempGrantRoot,
  isSandboxModeEnabled, withSessionFilesGrant,
  type CommandRunner, type FilesystemPlan, type SandboxMode,
} from '../../builtins/tools/environment/index.js';
import type {
  SandboxRuntime, SandboxTurnFilesystemAccess, SandboxTurnRuntime,
} from '../types.js';

export type SandboxRuntimeCandidate = Omit<SandboxRuntime, 'generation'> & {
  readonly createTurnFilesystemPlan?: () => Promise<FilesystemPlan | undefined>;
};

const turnPlanSources = new WeakMap<SandboxRuntime, () => Promise<FilesystemPlan | undefined>>();

function createTurnFilesystemAccess(
  basePlan: FilesystemPlan | undefined,
  agentHome: string,
  sessionFilesDirectory?: string,
): SandboxTurnFilesystemAccess {
  let sessionPlan: Promise<FilesystemPlan | undefined> | undefined;
  const access: SandboxTurnFilesystemAccess = Object.freeze({
    execTempDirectory: execTempGrantRoot(basePlan),
    resolveBasePlan: () => basePlan,
    async resolveEffectivePlan() {
      if (!basePlan) return undefined;
      if (!sessionFilesDirectory) return basePlan;
      sessionPlan ??= withSessionFilesGrant(basePlan, sessionFilesDirectory, agentHome);
      return (await sessionPlan) ?? basePlan;
    },
    async canGrantSessionFiles(directory: string) {
      return basePlan ? await canGrantSessionFiles(basePlan, directory, agentHome) : false;
    },
    withSessionFilesDirectory(directory: string) {
      return createTurnFilesystemAccess(basePlan, agentHome, directory);
    },
    async canWritePath(path: string) {
      if (!basePlan) return false;
      return await createFilesystemPolicy(basePlan)?.canWrite(path) ?? false;
    },
  });
  return access;
}

export async function prepareSandboxRuntimeForTurn(
  runtime: SandboxRuntime,
  agentHome: string,
): Promise<SandboxTurnRuntime> {
  if (!isSandboxModeEnabled(runtime.config.mode)) {
    return Object.freeze({
      generation: runtime.generation,
      config: runtime.config,
      ...(runtime.commandRunner ? { commandRunner: runtime.commandRunner } : {}),
      access: createTurnFilesystemAccess(undefined, agentHome),
    });
  }
  const createPlan = turnPlanSources.get(runtime);
  if (!createPlan) throw new Error('Enabled Sandbox requires a filesystem plan source.');
  const filesystemPlan = await createPlan();
  if (!filesystemPlan) throw new Error('Enabled Sandbox requires an effective filesystem plan.');
  const commandRunner: CommandRunner | undefined = runtime.commandRunner
    ? bindCommandFilesystemPlan(runtime.commandRunner, filesystemPlan)
    : undefined;
  return Object.freeze({
    generation: runtime.generation,
    config: runtime.config,
    ...(commandRunner ? { commandRunner } : {}),
    access: createTurnFilesystemAccess(filesystemPlan, agentHome),
  });
}

function freezeRuntime(candidate: SandboxRuntimeCandidate, generation: number): SandboxRuntime {
  const { createTurnFilesystemPlan, ...runtime } = candidate;
  const frozen = Object.freeze({ ...runtime, generation });
  if (createTurnFilesystemPlan) turnPlanSources.set(frozen, createTurnFilesystemPlan);
  return frozen;
}

export class SandboxRuntimeState {
  private applied: SandboxRuntime;
  private readonly modeListeners = new Set<(mode: SandboxMode) => void>();

  constructor(
    initial: SandboxRuntimeCandidate,
    private readonly reportModeListenerError?: (mode: SandboxMode, error: unknown) => void,
  ) {
    this.applied = freezeRuntime(initial, 0);
  }

  capture(): SandboxRuntime { return this.applied; }

  getMode(): SandboxMode { return this.applied.config.mode; }

  onModeChanged(handler: (mode: SandboxMode) => void): () => void {
    this.modeListeners.add(handler);
    return () => { this.modeListeners.delete(handler); };
  }

  notifyModeChanged(previousMode: SandboxMode): void {
    const mode = this.getMode();
    if (mode === previousMode) return;
    for (const listener of [...this.modeListeners]) {
      try {
        listener(mode);
      } catch (error) {
        this.reportModeListenerError?.(mode, error);
      }
    }
  }

  publish(candidate: SandboxRuntimeCandidate): void {
    this.applied = freezeRuntime(candidate, this.applied.generation + 1);
  }
}
