import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { createFilesystemPlan, deriveEffectiveFilesystemPlan, filesystemPathKey, execTempGrantRoot } from './filesystem-plan.js';
import { resolveSandboxConfig, type SandboxConfig } from '../process/sandbox/config.js';

function windowsConfig(overrides: Partial<SandboxConfig> & { mode: SandboxConfig['mode'] }): SandboxConfig {
  return {
    network: 'none', read: [], write: [], deny: [], ...overrides,
  };
}

function platform(): 'win32' | 'linux' {
  return process.platform === 'win32' ? 'win32' : 'linux';
}

const root = resolve('sandbox-plan-root');

describe('filesystem plan', () => {
  it('is absent when sandbox is disabled or omitted', () => {
    expect(createFilesystemPlan(undefined)).toBeUndefined();
    expect(createFilesystemPlan(resolveSandboxConfig({ mode: 'off', read: [root] }))).toBeUndefined();
  });

  it('retains every contributing source for a shared read grant', () => {
    const plan = createFilesystemPlan(resolveSandboxConfig({
      enabled: true,
      read: [root],
      write: [join(root, 'cache')],
      deny: [join(root, 'secret')],
    }), [root, join(root, 'dependency')])!;

    expect(plan.grants.filter(grant => grant.root === root && grant.access === 'read')).toEqual([{
      root,
      access: 'read',
      sources: ['dependency', 'configured-read'],
    }]);
    expect(plan.grants).toContainEqual({
      root: join(root, 'dependency'),
      access: 'read',
      sources: ['dependency'],
    });
    expect(plan.grants).toContainEqual({
      root: join(root, 'cache'),
      access: 'write',
      sources: ['configured-write'],
    });
    expect(plan.denied).toEqual([join(root, 'secret')]);
  });

  it('adds the shared exec temporary directory as one authored write grant', () => {
    const execTemp = join(root, 'my-agent-tmp');
    const plan = createFilesystemPlan(resolveSandboxConfig({ mode: 'strict' }), [], [], execTemp)!;

    expect(plan.grants).toEqual([{ root: execTemp, access: 'write', sources: ['exec-temp'] }]);
    expect(execTempGrantRoot(plan)).toBe(execTemp);
    // Disabled sandbox has no plan, so the shared directory can never arrive unaccompanied.
    expect(createFilesystemPlan(undefined, [], [], execTemp)).toBeUndefined();
    expect(execTempGrantRoot(createFilesystemPlan(resolveSandboxConfig({ mode: 'strict' })))).toBeUndefined();
  });

  it('uses platform identity for grant deduplication', () => {
    // Identity folds case on Windows only, so the same case variant collapses there and stays
    // distinct on a case-sensitive Host.
    const variant = root.toUpperCase();
    const plan = createFilesystemPlan(resolveSandboxConfig({
      enabled: true,
      read: [root, variant],
    }))!;

    expect(plan.grants).toHaveLength(process.platform === 'win32' ? 1 : 2);
  });

  it('keeps a configured permissive write when the baseline reads the same root', () => {
    const plan = createFilesystemPlan(resolveSandboxConfig({
      mode: 'permissive',
      write: [root],
    }), [], [], undefined, {
      platform: platform(),
      baselineReads: [root],
      hardDenied: [],
    })!;

    expect(plan.grants).toEqual([{ root, access: 'write', sources: ['configured-write'] }]);
  });

  it('does not let an expanded Windows baseline read shadow a configured write child', async () => {
    const plan = await deriveEffectiveFilesystemPlan({
      config: windowsConfig({ mode: 'permissive', write: ['C:\\workspace'] }),
      platformPolicy: {
        platform: 'win32',
        baselineReads: ['C:\\'],
        hardDenied: [],
      },
      listVolumeChildren: async () => ['C:\\workspace', 'C:\\other'],
      directGitExists: async () => false,
    });
    const key = (path: string) => filesystemPathKey(path, 'win32');
    const grants = plan!.grants.filter(grant => key(grant.root) === 'c:\\workspace');

    expect(grants).toEqual([{
      root: 'C:\\workspace',
      access: 'write',
      sources: ['configured-write'],
    }]);
    expect(plan!.grants.some(grant => grant.access === 'read'
      && key(grant.root) === 'c:\\workspace')).toBe(false);
  });

  // Volume enumeration is stubbed, but path canonicalization still uses the real drive.
  it.skipIf(process.platform === 'win32' && !existsSync('D:\\'))('expands explicit strict Windows volume roots without adding implicit reads', async () => {
    const plan = await deriveEffectiveFilesystemPlan({
      config: windowsConfig({ mode: 'strict', read: ['C:\\'], write: ['D:\\'] }),
      platform: 'win32',
      listVolumeChildren: async root => root === 'C:\\' ? ['C:\\read'] : ['D:\\work'],
    });
    const key = (path: string) => filesystemPathKey(path, 'win32');

    expect(plan!.hardDenied).toEqual([]);
    expect(plan!.grants.map(grant => ({
      key: key(grant.root), access: grant.access, sources: grant.sources,
    }))).toEqual([
      { key: 'c:\\read', access: 'read', sources: ['configured-read'] },
      { key: 'd:\\work', access: 'write', sources: ['configured-write'] },
    ]);
  });

  it('protects an existing direct .git under a permissive write root and rejects writing it', async () => {
    const write = windowsConfig({ mode: 'permissive', write: ['C:\\workspace'] });
    const policy = { platform: 'win32' as const, baselineReads: [], hardDenied: [] };
    const directGitExists = async (path: string) => path.toLowerCase() === 'c:\\workspace\\.git';
    const plan = await deriveEffectiveFilesystemPlan({
      config: write, platformPolicy: policy, listVolumeChildren: async () => [], directGitExists,
    });
    const key = (path: string) => filesystemPathKey(path, 'win32');
    const git = plan!.grants.filter(grant => key(grant.root) === 'c:\\workspace\\.git');

    expect(git).toEqual([{
      root: 'C:\\workspace\\.git', access: 'read', sources: ['permissive-baseline'],
    }]);
    await expect(deriveEffectiveFilesystemPlan({
      config: windowsConfig({ mode: 'permissive', write: ['C:\\workspace', 'C:\\workspace\\.git'] }),
      platformPolicy: policy, listVolumeChildren: async () => [], directGitExists,
    })).rejects.toThrow('reopens protected .git');
    await expect(deriveEffectiveFilesystemPlan({
      config: windowsConfig({ mode: 'permissive', write: ['C:\\workspace', 'C:\\workspace\\.git\\refs'] }),
      platformPolicy: policy, listVolumeChildren: async () => [], directGitExists,
    })).rejects.toThrow('reopens protected .git');
    await expect(deriveEffectiveFilesystemPlan({
      config: write,
      platformPolicy: policy,
      listVolumeChildren: async () => [],
      directGitExists: async () => false,
    })).resolves.toMatchObject({
      grants: [{ root: 'C:\\workspace', access: 'write', sources: ['configured-write'] }],
    });
  });
});
