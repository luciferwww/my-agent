export type ProcessStatus = 'starting' | 'running' | TerminalProcessStatus;
export type TerminalProcessStatus = 'completed' | 'failed' | 'aborted';

export interface OutputChunk {
  stream: 'stdout' | 'stderr';
  text: string;
  timestamp: number;
}

export interface ProcessRecord {
  runId: string;
  sessionId: string;
  status: ProcessStatus;
  createdAt: number;
  pid?: number;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  output: string;
  errorMessage?: string;
  control?: CommandControl;
}

export interface NormalizedExecRequest {
  command: string;
  cwd: string;
  env: Record<string, string>;
}

export interface CommandRunOutcome {
  status: TerminalProcessStatus;
  exitCode?: number | null;
  signal?: string | null;
  errorMessage?: string;
}

export interface RunCommandOptions extends NormalizedExecRequest {
  /** Runtime turn identity for generation-aware routing; `signal` remains per-call cancellation. */
  turnId?: string;
  detached?: boolean;
  signal?: AbortSignal;
  /** Session whose `work/<sessionId>/files` the sandbox may add as one write root for this run. */
  sessionFilesSessionId?: string;
  /** Reports why a requested Session files grant was not projected; the command still runs. */
  onSessionFilesWithheld?: (reason: string) => void;
  onStdout?: (chunk: OutputChunk) => void;
  onStderr?: (chunk: OutputChunk) => void;
  onSpawn?: (pid: number) => void;
  onExit?: (result: CommandRunOutcome) => void;
}

export interface RunningCommand {
  control: CommandControl;
  started: Promise<number>;
  /** Settles only when startup failure or process exit is confirmed. */
  completion: Promise<CommandRunOutcome>;
}

export interface CommandControl {
  readonly released: boolean;
  terminate(reason: 'abort'): Promise<void>;
}

export type CommandRunner = (options: RunCommandOptions) => RunningCommand;
