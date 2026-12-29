import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { ConfirmedToolCancellation } from '../../../../core/tools/execution.js';
import type { ExecAuthorizationOperation } from '../../../../core/tools/operation-authorization.js';
import type { Tool } from '../../../../core/tools/types.js';
import type { CommandRunner, NormalizedExecRequest, OutputChunk, RunningCommand } from './exec-types.js';
import { ProcessRegistryCapacityError, processRegistry } from './process-registry.js';
import { runCommand } from './run-command.js';

function isStringRecord(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every(entry => typeof entry === 'string');
}

export function normalizeExecRequest(params: Readonly<Record<string, unknown>>, defaultCwd: string):
  | { request: NormalizedExecRequest }
  | { error: string } {
  const { command, cwd, env = {} } = params;
  if (Object.keys(params).some(key => key !== 'command' && key !== 'cwd' && key !== 'env')) {
    return { error: 'Invalid input for tool "exec": only command, cwd and env are supported.' };
  }
  if (typeof command !== 'string' || !command.trim()) {
    return { error: 'Invalid input for tool "exec": "command" must be a non-empty string.' };
  }
  if (cwd !== undefined && typeof cwd !== 'string') {
    return { error: 'Invalid input for tool "exec": "cwd" must be a string.' };
  }
  if (!isStringRecord(env)) {
    return { error: 'Invalid input for tool "exec": "env" must contain string values.' };
  }
  return {
    request: {
      command: command.trim(),
      cwd: cwd?.trim() ? resolve(defaultCwd, cwd) : defaultCwd,
      env: { ...env },
    },
  };
}

export function toExecAuthorizationOperation(request: NormalizedExecRequest): ExecAuthorizationOperation {
  return { action: 'exec', ...request };
}

export function createExecTool(agentHome: string, runner: CommandRunner = runCommand): Tool {
  return {
    name: 'exec',
    description: 'Execute a shell command and capture combined stdout and stderr.',
    capabilities: { yield: true, snapshot: { represents: 'recent stdout/stderr retained in memory' } },
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', pattern: '\\S', description: 'Shell command to execute.' },
        cwd: {
          type: 'string',
          description: 'Execution context for the command. Defaults to Agent Home and does not confine command effects.',
        },
        env: {
          type: 'object',
          description: 'Additional environment variables to pass to the command.',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async execute(params, context) {
      const normalized = normalizeExecRequest(params, agentHome);
      if ('error' in normalized) return { outcome: 'failed', content: normalized.error };

      const { request } = normalized;
      const { sessionId, turnId, signal } = context;
      await context.authorize({ operations: [toExecAuthorizationOperation(request)] });
      signal.throwIfAborted();

      const runId = randomUUID();
      const readOutput = () => processRegistry.get(runId, sessionId)?.output;
      context.registerSnapshot(() => readOutput() || undefined);
      try {
        processRegistry.create({ runId, sessionId, status: 'starting', createdAt: Date.now(), output: '' });
      } catch (error) {
        if (error instanceof ProcessRegistryCapacityError) return { outcome: 'failed', content: error.message };
        throw error;
      }

      let withheld: string | undefined;
      let running: RunningCommand;
      const onOutput = (chunk: OutputChunk) => {
        processRegistry.appendOutput(runId, chunk);
        context.reportOutput?.(chunk.text);
      };
      try {
        running = runner({
          ...request, turnId, signal,
          sessionFilesSessionId: context.subagentDepth === 0 ? sessionId : undefined,
          onSessionFilesWithheld: reason => { withheld ??= reason; },
          onStdout: onOutput,
          onStderr: onOutput,
          onSpawn: pid => processRegistry.markRunning(runId, { pid, startedAt: Date.now() }),
        });
      } catch (error) {
        processRegistry.delete(runId);
        return {
          outcome: 'failed',
          content: `Error executing command: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      processRegistry.setControl(runId, running.control);

      const result = await running.completion;
      const output = readOutput() ?? '';
      processRegistry.complete(runId, { ...result, endedAt: Date.now() });
      const detail = result.status === 'completed' ? undefined : result.errorMessage
        ?? (result.status === 'aborted'
          ? `Process aborted${result.signal ? ` with signal ${result.signal}` : ''}`
          : `Process exited with code ${result.exitCode ?? 'unknown'}`);
      const content = [
        withheld === undefined ? undefined : `Session files were unavailable: ${withheld}.`,
        output || undefined,
        detail,
      ].filter(value => value !== undefined).join('\n');

      if (result.status === 'aborted' && signal.aborted) throw new ConfirmedToolCancellation(content);
      return { outcome: result.status === 'completed' ? 'success' : 'failed', content };
    },
  };
}
