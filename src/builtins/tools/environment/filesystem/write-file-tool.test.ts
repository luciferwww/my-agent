import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWriteFileTool } from './write-file-tool.js';
import { createFilesystemPlan } from '../common/filesystem-plan.js';
import { createFilesystemPolicy } from '../common/filesystem-policy.js';
import { createSandboxFsBridge } from '../common/sandbox-fs-bridge.js';
import { resolveSandboxConfig } from '../process/sandbox/config.js';
import type { Tool } from '../../../../core/tools/types.js';
import { TEST_TOOL_CONTEXT } from '../../../../core/tools/test-utils.js';

let agentHome = '';
let writeFileTool: Tool;

beforeEach(async () => {
  agentHome = await mkdtemp(join(tmpdir(), 'write-file-tool-'));
  writeFileTool = createWriteFileTool(agentHome);
});

afterEach(async () => {
  if (agentHome) {
    await rm(agentHome, { recursive: true, force: true });
  }
});

describe('writeFileTool', () => {
  it('creates a new file', async () => {
    const result = await writeFileTool.execute({ path: 'notes/new.txt', content: 'hello\n' }, TEST_TOOL_CONTEXT);

    expect(result.outcome).toBe('success');
    expect(result.content).toContain('created: true');
    expect(await readFile(join(agentHome, 'notes', 'new.txt'), 'utf8')).toBe('hello\n');
  });

  it('creates and updates through the sandbox bridge within write grants', async () => {
    const plan = createFilesystemPlan(resolveSandboxConfig({ mode: 'strict', write: [agentHome] }))!;
    const policy = createFilesystemPolicy(plan)!;
    const bridged = createWriteFileTool(agentHome, policy, createSandboxFsBridge(plan, policy));

    const created = await bridged.execute({ path: 'nested/new.txt', content: 'hello\n' }, TEST_TOOL_CONTEXT);
    expect(created.outcome).toBe('success');
    expect(created.content).toContain('created: true');
    expect(await readFile(join(agentHome, 'nested', 'new.txt'), 'utf8')).toBe('hello\n');

    const outside = join(agentHome, '..', 'outside.txt');
    const denied = await bridged.execute({ path: outside, content: 'no\n' }, TEST_TOOL_CONTEXT);
    expect(denied.outcome).toBe('failed');
    expect(denied.content).toContain('rejects write');
  });

  it('overwrites a granted file when its existing parent is outside the write grant', async () => {
    const target = join(agentHome, 'notes.txt');
    await writeFileTool.execute({ path: 'notes.txt', content: 'old\n' }, TEST_TOOL_CONTEXT);
    const plan = createFilesystemPlan(resolveSandboxConfig({ mode: 'strict', write: [target] }))!;
    const policy = createFilesystemPolicy(plan)!;
    const bridged = createWriteFileTool(agentHome, policy, createSandboxFsBridge(plan, policy));

    const result = await bridged.execute({ path: 'notes.txt', content: 'new\n' }, TEST_TOOL_CONTEXT);

    expect(result.outcome).toBe('success');
    expect(result.content).toContain('created: false');
    expect(await readFile(target, 'utf8')).toBe('new\n');
  });

  it('overwrites an existing file', async () => {
    await writeFileTool.execute({ path: 'notes.txt', content: 'old\n' }, TEST_TOOL_CONTEXT);
    const result = await writeFileTool.execute({ path: 'notes.txt', content: 'new\n' }, TEST_TOOL_CONTEXT);

    expect(result.outcome).toBe('success');
    expect(result.content).toContain('created: false');
    expect(await readFile(join(agentHome, 'notes.txt'), 'utf8')).toBe('new\n');
  });

  it('distinguishes a newline-only edit in the full-file authorization preview', async () => {
    await writeFileTool.execute({ path: 'note.txt', content: 'same' }, TEST_TOOL_CONTEXT);
    const authorize = vi.fn(async () => {});
    await writeFileTool.execute({ path: 'note.txt', content: 'same\n' }, { ...TEST_TOOL_CONTEXT, authorize });
    expect(authorize).toHaveBeenCalledExactlyOnceWith({
      operations: [{
        action: 'write', files: [{
          path: join(agentHome, 'note.txt'), operation: 'edit',
          diff: expect.stringContaining('-same\n\\ No newline at end of file\n+same'),
        }],
      }],
    });
    expect(await readFile(join(agentHome, 'note.txt'), 'utf8')).toBe('same\n');
  });
});
