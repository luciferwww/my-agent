import { spawn } from 'node:child_process';

import type { CommandRunOutcome, RunningCommand, RunCommandOptions } from './exec-types.js';
import { killProcessTree } from './kill-process-tree.js';
import { resolveCommandInvocation } from './resolve-command-invocation.js';

const WINDOWS_CLOSE_STATE_SETTLE_TIMEOUT_MS = 100;
const WINDOWS_CLOSE_STATE_POLL_MS = 10;

export interface SettleWindowsExitStateOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  pollMs?: number;
}

export async function settleWindowsExitState(
  child: Pick<ReturnType<typeof spawn>, 'exitCode' | 'signalCode'>,
  code: number | null,
  signal: NodeJS.Signals | null,
  options: SettleWindowsExitStateOptions = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? WINDOWS_CLOSE_STATE_SETTLE_TIMEOUT_MS;
  const pollMs = options.pollMs ?? WINDOWS_CLOSE_STATE_POLL_MS;

  if (platform !== 'win32' || code !== null || signal !== null) {
    return { code, signal };
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const settledCode = child.exitCode;
    const settledSignal = child.signalCode;
    if (settledCode !== null || settledSignal !== null) {
      return {
        code: settledCode,
        signal: settledSignal,
      };
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return {
    code: child.exitCode,
    signal: child.signalCode,
  };
}

export function runCommand(options: RunCommandOptions): RunningCommand {
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...options.env }).filter((entry): entry is [string, string] => {
      return typeof entry[1] === 'string';
    }),
  );

  const invocation = resolveCommandInvocation({
    command: options.command,
    cwd: options.cwd,
    env,
    detached: options.detached,
    signal: options.signal,
  });

  const child = spawn(invocation.file, invocation.args, invocation.options);

  let startedSettled = false;
  let resolveStarted!: (pid: number) => void;
  let rejectStarted!: (error: Error) => void;

  const started = new Promise<number>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  // Callers observing completion do not need to consume the separate readiness rejection.
  void started.catch(() => undefined);

  child.once('spawn', () => {
    const pid = child.pid;
    if (!pid || startedSettled) {
      return;
    }

    startedSettled = true;
    options.onSpawn?.(pid);
    resolveStarted(pid);
  });

  if (child.pid) {
    queueMicrotask(() => {
      if (startedSettled || !child.pid) {
        return;
      }

      startedSettled = true;
      options.onSpawn?.(child.pid);
      resolveStarted(child.pid);
    });
  }

  let exitObserved = false;
  let closing = false;
  let released = false;
  let terminationPromise: Promise<boolean> | undefined;

  const terminate = () => {
    if (exitObserved || closing) return terminationPromise;
    terminationPromise ??= Promise.resolve().then(async () => {
      if (exitObserved || closing) return false;
      const killed = await killProcessTree({
        pid: child.pid,
        child,
        reason: 'abort',
      });
      if (!killed.ok) throw new Error('Process tree termination failed');
      return true;
    });
    return terminationPromise;
  };

  const pushChunk = (stream: 'stdout' | 'stderr', data: Buffer | string) => {
    const chunk = {
      stream,
      text: data.toString(),
      timestamp: Date.now(),
    } as const;

    if (stream === 'stdout') {
      options.onStdout?.(chunk);
      return;
    }

    options.onStderr?.(chunk);
  };

  child.stdout?.on('data', (data) => pushChunk('stdout', data));
  child.stderr?.on('data', (data) => pushChunk('stderr', data));

  const abortHandler = () => {
    void terminate()?.catch(error => {
      process.stderr.write(`[Exec] ${error instanceof Error ? error.message : 'Termination failed'}\n`);
    });
  };

  if (options.signal) {
    if (options.signal.aborted) {
      // Preserve already-aborted calls so the spawned process is torn down immediately.
      abortHandler();
    } else {
      options.signal.addEventListener('abort', abortHandler, { once: true });
    }
  }

  const completion = new Promise<CommandRunOutcome>((resolve) => {
    const finish = (result: CommandRunOutcome) => {
      released = true;
      options.signal?.removeEventListener('abort', abortHandler);
      try {
        options.onExit?.(result);
      } catch (error) {
        resolve({ status: 'failed', errorMessage: error instanceof Error ? error.message : String(error) });
        return;
      }
      resolve(result);
    };
    child.once('exit', () => { exitObserved = true; });
    child.on('error', error => {
      if (closing) return;
      if (child.pid !== undefined || startedSettled) {
        // A failed signal is not confirmation of exit.
        process.stderr.write(`[Exec] ${error.message}\n`);
        return;
      }
      closing = true;
      startedSettled = true;
      rejectStarted(error);
      finish({ status: 'failed', errorMessage: error.message });
    });

    child.on('close', async (code, signal) => {
      if (closing) return;
      closing = true;
      const exitState = await settleWindowsExitState(child, code, signal);
      const terminated = await terminationPromise?.catch(() => false);
      finish({
        status: exitState.code === 0 ? 'completed' : terminated ? 'aborted' : 'failed',
        exitCode: exitState.code,
        signal: exitState.signal,
      });
    });
  });

  return {
    control: {
      get released() { return released; },
      async terminate() {
        await terminate();
        await completion;
      },
    },
    started,
    completion,
  };
}