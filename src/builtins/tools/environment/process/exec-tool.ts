import { resolve as resolvePath } from 'node:path';

import type { Tool, ToolExecutionContext, ToolExecutionOutput } from '../../../../core/tools/types.js';
import type { ExecAuthorizationOperation } from '../../../../core/tools/operation-authorization.js';
import type {
  NormalizedExecRequest,
  ProcessRecord,
  TerminalProcessStatus,
  CommandRunner,
} from './exec-types.js';
import {
  ProcessRegistryCapacityError,
  processRegistry,
} from './process-registry.js';
import { runCommand } from './run-command.js';

const DEFAULT_TIMEOUT_SECONDS = 30;
let runIdCounter = 0;

// exec only accepts string:string env entries so complex objects are never merged into process.env.
function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  return Object.values(value).every((entry) => typeof entry === 'string');
}

function normalizeTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }

  return value;
}

function normalizeCwd(value: unknown, defaultCwd: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    return defaultCwd;
  }

  return resolvePath(defaultCwd, value);
}

function normalizeEnv(value: unknown): Record<string, string> {
  return isStringRecord(value) ? value : {};
}

function normalizeYieldMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }

  return Math.floor(value);
}

function createRunId(): string {
  runIdCounter += 1;
  return `proc_${Date.now()}_${runIdCounter}`;
}

function buildManagedRecord(
  request: NormalizedExecRequest,
  runId: string,
  visibility: ProcessRecord['visibility'],
  sessionId: string,
): ProcessRecord {
  return {
    runId,
    sessionId,
    command: request.command,
    cwd: request.cwd,
    env: request.env,
    status: 'starting',
    visibility,
    createdAt: Date.now(),
    chunks: [],
    output: '',
  };
}

function mapForegroundStatusToToolResult(
  status: TerminalProcessStatus,
  output: string,
  exitCode?: number | null,
  signal?: string | null,
  errorMessage?: string,
) {
  if (status === 'completed') {
    return { outcome: 'success' as const, content: output };
  }

  const suffix =
    errorMessage
      ? errorMessage
      : status === 'timed_out'
        ? 'Process timed out'
        : status === 'aborted'
        ? `Process aborted${signal ? ` with signal ${signal}` : ''}`
        : `Process exited with code ${exitCode ?? 'unknown'}`;

  return {
    content: `${output}\n\n${suffix}`.trim(),
    outcome: 'failed' as const,
  };
}

export function normalizeExecRequest(params: Readonly<Record<string, unknown>>, defaultCwd: string):
  | { request: NormalizedExecRequest }
  | { error: string } {
  const command = params.command;
  if (typeof command !== 'string' || !command.trim()) {
    return {
      error: 'Invalid input for tool "exec": "command" must be a non-empty string',
    };
  }

  const background = params.background === true;
  const yieldMs = background ? undefined : normalizeYieldMs(params.yieldMs);
  const cwd = normalizeCwd(params.cwd, defaultCwd);
  const env = normalizeEnv(params.env);
  const timeoutSeconds = normalizeTimeout(params.timeout);

  if (params.timeout !== undefined && timeoutSeconds === 0) {
    return {
      error: 'Invalid input for tool "exec": "timeout" must be a positive number',
    };
  }

  if (params.yieldMs !== undefined && !background && yieldMs === undefined) {
    return {
      error: 'Invalid input for tool "exec": "yieldMs" must be a positive number',
    };
  }

  return {
    request: {
      command: command.trim(),
      cwd,
      env,
      timeoutMs: timeoutSeconds > 0 ? timeoutSeconds * 1000 : background || yieldMs ? undefined : DEFAULT_TIMEOUT_SECONDS * 1000,
      mode: background ? 'background' : yieldMs ? 'yield' : 'foreground',
      yieldMs,
    },
  };
}

export function toExecAuthorizationOperation(request: NormalizedExecRequest): ExecAuthorizationOperation {
  const facts = { action: 'exec' as const, command: request.command, cwd: request.cwd, env: request.env };
  if (request.mode === 'foreground') {
    if (request.timeoutMs === undefined) throw new Error('Foreground execution timeout is missing.');
    return { ...facts, mode: 'foreground', timeoutMs: request.timeoutMs };
  }
  const timeout = request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs };
  if (request.mode === 'background') return { ...facts, mode: 'background', ...timeout };
  if (request.yieldMs === undefined) throw new Error('Yield execution interval is missing.');
  return { ...facts, mode: 'yield', yieldMs: request.yieldMs, ...timeout };
}

function startManagedCommand(
  request: NormalizedExecRequest,
  runId: string,
  visibility: ProcessRecord['visibility'],
  sessionId: string,
  turnId: string,
  reportActivity: () => void,
  sessionFiles: { sessionId?: string; onWithheld: (reason: string) => void },
  signal?: AbortSignal,
  runner: CommandRunner = runCommand,
) {
  processRegistry.create(buildManagedRecord(request, runId, visibility, sessionId));

  let running: ReturnType<CommandRunner>;
  try {
    running = runner({
    command: request.command,
    cwd: request.cwd,
    env: request.env,
    turnId,
    timeoutMs: request.timeoutMs,
    detached: process.platform !== 'win32',
    signal,
    sessionFilesSessionId: sessionFiles.sessionId,
    onSessionFilesWithheld: sessionFiles.onWithheld,
    onStdout: (chunk) => {
      reportActivity();
      processRegistry.appendOutput(runId, chunk);
    },
    onStderr: (chunk) => {
      reportActivity();
      processRegistry.appendOutput(runId, chunk);
    },
    onSpawn: (pid) => {
      processRegistry.markRunning(runId, {
        pid,
        startedAt: Date.now(),
      });
    },
    onExit: (result) => {
      processRegistry.complete(runId, {
        status: result.status,
        endedAt: Date.now(),
        exitCode: result.exitCode,
        signal: result.signal,
        errorMessage: result.errorMessage,
      });
    },
    });
  } catch (error) {
    processRegistry.delete(runId);
    throw error;
  }

  processRegistry.setControl(runId, running.control);

  return running;
}

function formatBackgroundStarted(runId: string, yielded: boolean): string {
  return yielded
    ? `Process is still running.\nrunId: ${runId}\nUse the process tool to check status, read logs, or kill it.`
    : `Process started in background.\nrunId: ${runId}\nUse the process tool to check status, read logs, or kill it.`;
}

function withSessionFilesNotice(
  result: ToolExecutionOutput,
  withheld: string | undefined,
): ToolExecutionOutput {
  if (!withheld) return result;
  const note = `Session files were unavailable: ${withheld}.`;
  return { ...result, content: result.content ? `${note}\n${result.content}` : note };
}

export function createExecTool(agentHome: string, runner: CommandRunner = runCommand): Tool {
  return {
  name: 'exec',
  description: 'Execute a shell command. Supports foreground execution, yield continuation with yieldMs, and immediate background execution with background=true.',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Shell command to execute.',
      },
      timeout: {
        type: 'number',
        description: 'Timeout in seconds.',
      },
      cwd: {
        type: 'string',
        description: 'Execution context for the command. Defaults to Agent Home and does not confine command effects.',
      },
      env: {
        type: 'object',
        description: 'Additional environment variables to pass to the command.',
        additionalProperties: { type: 'string' },
      },
      yieldMs: {
        type: 'number',
        description: 'Run in foreground briefly, then switch to background if still running.',
      },
      background: {
        type: 'boolean',
        description: 'Start in background immediately and return a runId.',
      },
    },
    required: ['command'],
  },
  execute: async (params, context) => {
    let withheld: string | undefined;
    const result = await runExec(params, context, agentHome, (reason) => { withheld ??= reason; }, runner);
    return withSessionFilesNotice(result, withheld);
  },
  };
}

async function runExec(
  params: Readonly<Record<string, unknown>>,
  context: ToolExecutionContext,
  agentHome: string,
  onSessionFilesWithheld: (reason: string) => void,
  runner: CommandRunner,
): Promise<ToolExecutionOutput> {
    const normalized = normalizeExecRequest(params, agentHome);
    if ('error' in normalized) {
      return {
        content: normalized.error,
        outcome: 'failed',
      };
    }

    const { request } = normalized;
    await context.authorize({ operations: [toExecAuthorizationOperation(request)] });
    if (context.signal.aborted) return { outcome: 'failed', content: 'Process aborted before startup' };

    // The Session files write root applies to root Chat Turns only; delegated Turns keep baseline policy.
    const sessionFiles = {
      sessionId: context.subagentDepth === 0 ? context.sessionId : undefined,
      onWithheld: onSessionFilesWithheld,
    };

    if (request.mode === 'foreground') {
      // The pure foreground path bypasses the registry and behaves like a synchronous command run.
      const running = runner({
        command: request.command,
        cwd: request.cwd,
        env: request.env,
        turnId: context.turnId,
        timeoutMs: request.timeoutMs,
        signal: context.signal,
        sessionFilesSessionId: sessionFiles.sessionId,
        onSessionFilesWithheld: sessionFiles.onWithheld,
        onStdout: context.reportActivity,
        onStderr: context.reportActivity,
      });
      const ownerId = `foreground_${context.executionId}`;
      if (running.control.sandboxed) {
        try {
          processRegistry.create({
            ...buildManagedRecord(request, ownerId, 'internal', context.sessionId),
            kind: 'foreground', control: running.control,
          });
        } catch (error) {
          // Cancel the queued native start if ownership could not be installed.
          await running.control.terminate('abort');
          throw error;
        }
      }
      const outcome = await running.completion;
      if (running.control.sandboxed) {
        processRegistry.complete(ownerId, { status: outcome.status, endedAt: Date.now(), exitCode: outcome.exitCode });
        processRegistry.delete(ownerId);
      }
      return mapForegroundStatusToToolResult(
        outcome.status,
        outcome.output,
        outcome.exitCode,
        outcome.signal,
        outcome.errorMessage,
      );
    }

    const runId = createRunId();
    const visibility = 'internal';
    const handoffController = new AbortController();
    const onParentAbort = () => handoffController.abort(context.signal.reason);
    if (context.signal.aborted) onParentAbort();
    else context.signal.addEventListener('abort', onParentAbort, { once: true });
    let running: ReturnType<typeof startManagedCommand>;
    try {
      running = startManagedCommand(
        request,
        runId,
        visibility,
        context.sessionId,
        context.turnId,
        context.reportActivity,
        sessionFiles,
        handoffController.signal,
        runner,
      );
    } catch (error) {
      context.signal.removeEventListener('abort', onParentAbort);
      if (error instanceof ProcessRegistryCapacityError) {
        return { outcome: 'failed', content: error.message };
      }
      throw error;
    }

    try {
      await running.started;
    } catch (error) {
      context.signal.removeEventListener('abort', onParentAbort);
      processRegistry.delete(runId);
      return {
        content: `Error executing command: ${error instanceof Error ? error.message : String(error)}`,
        outcome: 'failed',
      };
    }

    if (request.mode === 'background') {
      context.signal.removeEventListener('abort', onParentAbort);
      if (context.signal.aborted) {
        await running.control.terminate('abort');
        processRegistry.delete(runId);
        return { outcome: 'failed', content: 'Process aborted before background handoff' };
      }
      processRegistry.exposeToBackground(runId, { exposedAt: Date.now(), yielded: false });
      return {
        outcome: 'success',
        content: formatBackgroundStarted(runId, false),
      };
    }

    // The yield path races command completion against the yield deadline to decide whether to hand off to process management.
    const race = await Promise.race([
      running.completion.then((outcome) => ({ type: 'completed' as const, outcome })),
      new Promise<{ type: 'yield' }>((resolve) => {
        setTimeout(() => resolve({ type: 'yield' }), request.yieldMs);
      }),
    ]);

    if (race.type === 'completed') {
      context.signal.removeEventListener('abort', onParentAbort);
      processRegistry.delete(runId);
      return mapForegroundStatusToToolResult(
        race.outcome.status,
        race.outcome.output,
        race.outcome.exitCode,
        race.outcome.signal,
        race.outcome.errorMessage,
      );
    }

    const record = processRegistry.get(runId, context.sessionId);
    if (!record || (record.status !== 'starting' && record.status !== 'running')) {
      // The process may have finished just as the yield deadline was reached; in that case, fall back to a foreground result.
      const outcome = await running.completion;
      context.signal.removeEventListener('abort', onParentAbort);
      processRegistry.delete(runId);
      return mapForegroundStatusToToolResult(
        outcome.status,
        outcome.output,
        outcome.exitCode,
        outcome.signal,
        outcome.errorMessage,
      );
    }

    // Only still-running tasks are promoted from an internal record to a background-visible record.
    if (context.signal.aborted) {
      await running.control.terminate('abort');
      context.signal.removeEventListener('abort', onParentAbort);
      processRegistry.delete(runId);
      return { outcome: 'failed', content: 'Process aborted before yield handoff' };
    }
    context.signal.removeEventListener('abort', onParentAbort);
    processRegistry.exposeToBackground(runId, {
      exposedAt: Date.now(),
      yielded: true,
    });

    return {
      outcome: 'success',
      content: formatBackgroundStarted(runId, true),
    };
}
