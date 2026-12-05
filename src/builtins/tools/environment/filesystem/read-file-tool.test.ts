import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createReadFileTool } from './read-file-tool.js';
import { createFilesystemPlan } from '../common/filesystem-plan.js';
import { createFilesystemPolicy } from '../common/filesystem-policy.js';
import { createSandboxFsBridge } from '../common/sandbox-fs-bridge.js';
import { resolveSandboxConfig } from '../process/sandbox/config.js';
import type { Tool } from '../../../../core/tools/types.js';
import { TEST_TOOL_CONTEXT } from '../../../../core/tools/test-utils.js';

let agentHome = '';
let readFileTool: Tool;

beforeEach(async () => {
  agentHome = await mkdtemp(join(tmpdir(), 'read-file-tool-'));
  readFileTool = createReadFileTool(agentHome);
});

afterEach(async () => {
  if (agentHome) {
    await rm(agentHome, { recursive: true, force: true });
  }
});

describe('readFileTool', () => {
  it('reads a whole small file by default', async () => {
    await writeFile(join(agentHome, 'note.txt'), 'line 1\nline 2\nline 3\n');

    const result = await readFileTool.execute({ path: 'note.txt' }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('path: note.txt');
    expect(result.content).toContain('lines: 1-3 of 3');
    expect(result.content).toContain('line 1');
    expect(result.content).toContain('line 3');
  });

  it('reads a specific line range', async () => {
    await writeFile(join(agentHome, 'note.txt'), 'a\nb\nc\nd\n');
    const authorize = vi.fn(async () => {});
    const result = await readFileTool.execute({ path: 'note.txt', startLine: 2, endLine: 3 }, {
      ...TEST_TOOL_CONTEXT, authorize,
    });
    expect(authorize).toHaveBeenCalledExactlyOnceWith({
      operations: [{ action: 'read', targets: [{ type: 'file', path: join(agentHome, 'note.txt') }] }],
    });
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('lines: 2-3 of 4');
    expect(result.content).toContain('\nb\nc');
    expect(result.content).not.toContain('\na\n');
  });

  it('returns an error for invalid line ranges', async () => {
    await writeFile(join(agentHome, 'note.txt'), 'a\nb\n');

    const result = await readFileTool.execute({ path: 'note.txt', startLine: 3, endLine: 2 }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('failed');
    expect(result.content).toContain('startLine');
  });

  it('reads through the sandbox bridge and honors deny', async () => {
    await writeFile(join(agentHome, 'allowed.txt'), 'allowed');
    await writeFile(join(agentHome, 'secret.txt'), 'secret');
    const plan = createFilesystemPlan(resolveSandboxConfig({
      enabled: true,
      read: [agentHome],
      deny: [join(agentHome, 'secret.txt')],
    }))!;
    const policy = createFilesystemPolicy(plan);
    const tool = createReadFileTool(agentHome, policy, createSandboxFsBridge(plan, policy!));

    const allowed = await tool.execute({ path: 'allowed.txt' }, TEST_TOOL_CONTEXT);
    expect(allowed.outcome).toBe('success');
    expect(allowed.content).toContain('allowed');

    const denied = await tool.execute({ path: 'secret.txt' }, TEST_TOOL_CONTEXT);
    expect(denied.outcome).toBe('failed');
    expect(denied.content).toContain('rejects read');
  });

  it('allows an approved caller to read outside Agent Home', async () => {
    const externalDir = await mkdtemp(join(tmpdir(), 'read-file-external-'));
    try {
      const externalPath = join(externalDir, 'outside.txt');
      await writeFile(externalPath, 'outside Agent Home\n');

      const result = await readFileTool.execute({ path: externalPath }, TEST_TOOL_CONTEXT);
      expect(result.outcome).toBe('success');
      expect(result.content).toContain('outside Agent Home');
    } finally {
      await rm(externalDir, { recursive: true, force: true });
    }
  });
});
