import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandRunOutcome, CommandRunner, RunCommandOptions } from './exec-types.js';

import { createExecTool } from './exec-tool.js';
import { MAX_PROCESS_OUTPUT_BYTES, processRegistry } from './process-registry.js';
import { compilePortableToolSchema } from '../../../../core/tools/portable-schema.js';
import type { ToolSnapshotProvider } from '../../../../core/tools/types.js';
import { TEST_TOOL_CONTEXT } from '../../../../core/tools/test-utils.js';

const execTool = createExecTool(process.cwd());

afterEach(async () => {
  await processRegistry.shutdown();
  processRegistry.reset();
});

describe('execTool', () => {
  it('releases managed admission when process construction fails synchronously', async () => {
    await expect(execTool.execute({ command: 'invalid\0command' }, TEST_TOOL_CONTEXT))
      .resolves.toMatchObject({ outcome: 'failed', content: expect.stringContaining('Error executing command:') });
    await expect(processRegistry.cleanupSession(TEST_TOOL_CONTEXT.sessionId)).resolves.toBeUndefined();
  });

  it('does not start the runner if managed ownership cannot be registered', async () => {
    const runner = vi.fn<CommandRunner>();
    const registration = vi.spyOn(processRegistry, 'create').mockImplementation(() => {
      throw new Error('registration failed');
    });
    try {
      await expect(createExecTool(process.cwd(), runner).execute({ command: 'x' }, TEST_TOOL_CONTEXT))
        .rejects.toThrow('registration failed');
      expect(runner).not.toHaveBeenCalled();
    } finally {
      registration.mockRestore();
    }
  });

  it('defaults to the injected Agent Home', async () => {
    const agentHome = await mkdtemp(join(tmpdir(), 'exec-agent-home-'));
    try {
      const result = await createExecTool(agentHome).execute({
        command: 'node -e "console.log(process.cwd())"',
      }, TEST_TOOL_CONTEXT);

      expect(result.outcome).toBe('success');
      expect(result.content).toContain(agentHome);
    } finally {
      await rm(agentHome, { recursive: true, force: true });
    }
  });

  it('resolves relative cwd from Agent Home as execution context', async () => {
    const agentHome = await mkdtemp(join(tmpdir(), 'exec-agent-home-'));
    try {
      await mkdir(join(agentHome, 'child'));
      const result = await createExecTool(agentHome).execute({
        command: 'node -e "console.log(process.cwd())"',
        cwd: 'child',
      }, TEST_TOOL_CONTEXT);

      expect(result.outcome).toBe('success');
      expect(result.content).toContain(join(agentHome, 'child'));
    } finally {
      await rm(agentHome, { recursive: true, force: true });
    }
  });

  it('requests the Session files grant for a root Chat Turn and reports a withheld grant', async () => {
    let requested: string | undefined;
    const runner: CommandRunner = (options) => {
      requested = options.sessionFilesSessionId;
      options.onSessionFilesWithheld?.('the Session files directory is absent');
      options.onStdout?.({ stream: 'stdout', text: 'ok', timestamp: 1 });
      return {
        started: Promise.resolve(1),
        completion: Promise.resolve({ status: 'completed', exitCode: 0 }),
        control: { released: true, terminate: async () => {} },
      };
    };

    const result = await createExecTool(process.cwd(), runner).execute({ command: 'x' }, TEST_TOOL_CONTEXT);

    expect(requested).toBe(TEST_TOOL_CONTEXT.sessionId);
    expect(result.content).toBe('Session files were unavailable: the Session files directory is absent.\nok');
  });

  it('does not request the Session files grant for a delegated Turn', async () => {
    let requested: string | undefined = 'unset';
    const runner: CommandRunner = (options) => {
      requested = options.sessionFilesSessionId;
      return {
        started: Promise.resolve(1),
        completion: Promise.resolve({ status: 'completed', exitCode: 0 }),
        control: { released: true, terminate: async () => {} },
      };
    };

    await createExecTool(process.cwd(), runner).execute(
      { command: 'x' }, { ...TEST_TOOL_CONTEXT, subagentDepth: 1 },
    );

    expect(requested).toBeUndefined();
  });

  it('returns stdout for a simple command', async () => {
    const result = await execTool.execute({ command: 'node -e "console.log(\'hello\')"' }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('hello');
  });

  it('returns an error when the process exits non-zero', async () => {
    const result = await execTool.execute({ command: 'node -e "process.exit(1)"' }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('failed');
    expect(result.content).toContain('Process exited with code 1');
  });

  it.each([
    { command: ' ', cwd: '.' },
    { command: 'test', timeout: 1 },
    { command: 'test', yieldMs: 1 },
    { command: 'test', background: true },
    { command: 'test', env: { VALUE: 1 } },
  ])('rejects invalid business input before authorization or spawn: %j', async input => {
    const runner = vi.fn<CommandRunner>();
    const authorize = vi.fn();
    const tool = createExecTool(process.cwd(), runner);
    expect(compilePortableToolSchema(tool.inputSchema).validate(input).valid).toBe(false);
    await expect(tool.execute(input, { ...TEST_TOOL_CONTEXT, authorize })).resolves.toMatchObject({
      outcome: 'failed', content: expect.stringContaining('Invalid input'),
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });

  it('runs in a custom cwd', async () => {
    const result = await execTool.execute({
      command: 'node -e "console.log(process.cwd())"',
      cwd: process.cwd(),
    }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('success');
    expect(result.content).toContain(process.cwd());
  });

  it('passes custom environment variables', async () => {
    const result = await execTool.execute({
      command: 'node -e "console.log(process.env.TEST_EXEC_VALUE)"',
      env: { TEST_EXEC_VALUE: 'from-test' },
    }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('from-test');
  });

  it('combines stdout and stderr output', async () => {
    const result = await execTool.execute({
      command: 'node -e "console.log(\'out\'); console.error(\'err\')"',
    }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('out');
    expect(result.content).toContain('err');
  });

  it('uses the same bounded combined output for live snapshots and final results', async () => {
    let finish!: (result: CommandRunOutcome) => void;
    let snapshot: ToolSnapshotProvider | undefined;
    let command: RunCommandOptions | undefined;
    const authorize = vi.fn();
    const runner: CommandRunner = options => {
      command = options;
      return {
        started: Promise.resolve(1),
        completion: new Promise(resolve => { finish = resolve; }),
        control: { released: true, terminate: async () => {} },
      };
    };
    const running = createExecTool(process.cwd(), runner).execute({
      command: '  test  ', cwd: '.', env: { VALUE: 'x' },
    }, { ...TEST_TOOL_CONTEXT, authorize, registerSnapshot: provider => { snapshot = provider; } });

    await Promise.resolve();
    expect(command?.turnId).toBe(TEST_TOOL_CONTEXT.turnId);
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ operations: [
      { action: 'exec', command: 'test', cwd: process.cwd(), env: { VALUE: 'x' } },
    ] });
    expect(snapshot?.()).toBeUndefined();
    command?.onStdout?.({ stream: 'stdout', text: 'a'.repeat(MAX_PROCESS_OUTPUT_BYTES), timestamp: 2 });
    command?.onStderr?.({ stream: 'stderr', text: 'last stderr', timestamp: 1 });
    const captured = snapshot?.();
    expect(captured).toMatch(/^\[Earlier process output truncated\][\s\S]*last stderr$/);
    expect(Buffer.byteLength(captured ?? '', 'utf8')).toBe(MAX_PROCESS_OUTPUT_BYTES);
    finish({ status: 'completed', exitCode: 0 });
    await expect(running).resolves.toEqual({ outcome: 'success', content: captured });
  });
});