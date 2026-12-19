import { access, link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApplyPatchTool } from './apply-patch-tool.js';
import { createFilesystemPlan } from '../common/filesystem-plan.js';
import { createFilesystemPolicy } from '../common/filesystem-policy.js';
import { createSandboxFsBridge } from '../common/sandbox-fs-bridge.js';
import { resolveSandboxConfig } from '../process/sandbox/config.js';
import type { Tool } from '../../../../core/tools/types.js';
import { TEST_TOOL_CONTEXT } from '../../../../core/tools/test-utils.js';
import { ToolAuthorizationError } from '../../../../core/tools/operation-authorization.js';

let agentHome = '';
let applyPatchTool: Tool;

beforeEach(async () => {
  agentHome = await mkdtemp(join(tmpdir(), 'apply-patch-tool-'));
  applyPatchTool = createApplyPatchTool(agentHome);
});

afterEach(async () => {
  if (agentHome) {
    await rm(agentHome, { recursive: true, force: true });
  }
});

describe('applyPatchTool', () => {
  it('adds a file', async () => {
    const result = await applyPatchTool.execute({
      input: `*** Begin Patch\n*** Add File: added.txt\n+hello\n+world\n*** End Patch`,
    }, TEST_TOOL_CONTEXT);

    expect(result.outcome).toBe('success');
    expect(result.content).toContain('A added.txt');
    expect(await readFile(join(agentHome, 'added.txt'), 'utf8')).toBe('hello\nworld\n');
  });

  it('updates a file with context lines', async () => {
    await writeFile(join(agentHome, 'sample.txt'), 'alpha\nbeta\ngamma\n', 'utf8');

    const result = await applyPatchTool.execute({
      input: `*** Begin Patch\n*** Update File: sample.txt\n@@\n alpha\n-beta\n+beta-updated\n gamma\n*** End Patch`,
    }, TEST_TOOL_CONTEXT);

    expect(result.outcome).toBe('success');
    expect(result.content).toContain('M sample.txt');
    expect(await readFile(join(agentHome, 'sample.txt'), 'utf8')).toBe('alpha\nbeta-updated\ngamma\n');
  });

  it('rejects moving a file across sandbox grant roots', async () => {
    const other = await mkdtemp(join(tmpdir(), 'apply-patch-other-'));
    try {
      await writeFile(join(agentHome, 'sample.txt'), 'alpha\n', 'utf8');
      const plan = createFilesystemPlan(resolveSandboxConfig({
        mode: 'strict',
        write: [agentHome, other],
      }))!;
      const policy = createFilesystemPolicy(plan)!;
      const bridged = createApplyPatchTool(agentHome, policy, createSandboxFsBridge(plan, policy));
      const result = await bridged.execute({
        input: `*** Begin Patch\n*** Update File: sample.txt\n*** Move to: ${join(other, 'moved.txt')}\n@@\n-alpha\n+beta\n*** End Patch`,
      }, TEST_TOOL_CONTEXT);
      expect(result.outcome).toBe('failed');
      expect(result.content).toContain('move across grant roots');
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it('rejects bridge-level preflight failures before applying earlier hunks', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'apply-patch-outside-'));
    try {
      await writeFile(join(outside, 'outside.txt'), 'outside\n', 'utf8');
      await link(join(outside, 'outside.txt'), join(agentHome, 'linked.txt'));
      const plan = createFilesystemPlan(resolveSandboxConfig({ mode: 'strict', write: [agentHome] }))!;
      const policy = createFilesystemPolicy(plan)!;
      const bridged = createApplyPatchTool(agentHome, policy, createSandboxFsBridge(plan, policy));

      const result = await bridged.execute({
        input: `*** Begin Patch\n*** Add File: created.txt\n+created\n*** Update File: linked.txt\n@@\n-outside\n+changed\n*** End Patch`,
      }, TEST_TOOL_CONTEXT);

      expect(result.outcome).toBe('failed');
      expect(result.content).toContain('hard-linked file');
      await expect(access(join(agentHome, 'created.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('deletes a file', async () => {
    await writeFile(join(agentHome, 'obsolete.txt'), 'remove me\n', 'utf8');

    const result = await applyPatchTool.execute({
      input: `*** Begin Patch\n*** Delete File: obsolete.txt\n*** End Patch`,
    }, TEST_TOOL_CONTEXT);

    expect(result.outcome).toBe('success');
    expect(result.content).toContain('D obsolete.txt');
  });

  it('does not create directories, move, overwrite or delete any part of a rejected group', async () => {
    await writeFile(join(agentHome, 'source.txt'), 'old\n');
    await writeFile(join(agentHome, 'target.txt'), 'keep target\n');
    await writeFile(join(agentHome, 'delete.txt'), 'keep delete\n');
    const authorize = vi.fn(async () => {
      throw new ToolAuthorizationError('request', 'user_denied', 'User denied.');
    });
    await expect(applyPatchTool.execute({
      input: [
        '*** Begin Patch', '*** Add File: nested/new.txt', '+new',
        '*** Update File: source.txt', '*** Move to: target.txt', '@@', '-old', '+changed',
        '*** Delete File: delete.txt', '*** End Patch',
      ].join('\n'),
    }, { ...TEST_TOOL_CONTEXT, authorize })).rejects.toMatchObject({ code: 'user_denied' });
    expect(authorize).toHaveBeenCalledExactlyOnceWith({
      operations: [{
        action: 'write', files: [
          expect.objectContaining({ path: join(agentHome, 'nested', 'new.txt'), operation: 'create' }),
          expect.objectContaining({ path: join(agentHome, 'source.txt'), moveTo: join(agentHome, 'target.txt'), operation: 'edit' }),
          { path: join(agentHome, 'delete.txt'), operation: 'delete' },
        ],
      }],
    });
    await expect(access(join(agentHome, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(agentHome, 'source.txt'), 'utf8')).toBe('old\n');
    expect(await readFile(join(agentHome, 'target.txt'), 'utf8')).toBe('keep target\n');
    expect(await readFile(join(agentHome, 'delete.txt'), 'utf8')).toBe('keep delete\n');
  });

  it('prepares repeated paths in order and commits the exact authorized bytes', async () => {
    const authorize = vi.fn(async () => {});
    const result = await applyPatchTool.execute({
      input: [
        '*** Begin Patch', '*** Add File: repeated.txt', '+one',
        '*** Update File: repeated.txt', '@@', '-one', '+two',
        '*** Delete File: repeated.txt', '*** Add File: repeated.txt', '+final', '*** End Patch',
      ].join('\n'),
    }, { ...TEST_TOOL_CONTEXT, authorize });
    expect(result.outcome).toBe('success');
    expect(authorize).toHaveBeenCalledExactlyOnceWith({
      operations: [{
        action: 'write', files: [
          expect.objectContaining({ operation: 'create' }),
          expect.objectContaining({ operation: 'edit', diff: expect.stringContaining('+two') }),
          expect.objectContaining({ operation: 'delete' }),
          expect.objectContaining({ operation: 'create', diff: expect.stringContaining('+final') }),
        ],
      }],
    });
    expect(await readFile(join(agentHome, 'repeated.txt'), 'utf8')).toBe('final\n');
  });
});
