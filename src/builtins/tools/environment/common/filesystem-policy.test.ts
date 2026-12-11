import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFilesystemPolicy } from './filesystem-policy.js';
import { createFilesystemPlan, withScopedExchangeGrant } from './filesystem-plan.js';
import { resolveSandboxConfig } from '../process/sandbox/config.js';
import { bindDirectory } from '../../../../platform/filesystem/directory-binding.js';
import { createSandboxFsBridge } from './sandbox-fs-bridge.js';

let root: string;
let work: string;
let outside: string;

function policyFor(config: Parameters<typeof createFilesystemPlan>[0], dependencyReads: readonly string[] = []) {
  return createFilesystemPolicy(createFilesystemPlan(config, dependencyReads));
}

beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'filesystem-policy-'));
  work = join(root, 'work');
  outside = join(root, 'outside');
  await mkdir(work);
  await mkdir(outside);
  await writeFile(join(outside, 'data.txt'), 'OUTSIDE');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('software filesystem policy', () => {
  it('rejects a scoped exchange grant that overlaps an aliased read-only ancestor or denied child', async () => {
    const exchange = join(work, 'exchange');
    const alias = join(root, 'work-alias');
    await mkdir(exchange);
    const binding = await bindDirectory(exchange);
    await symlink(work, alias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const config of [{ read: [alias] }, { deny: [join(exchange, 'private')] }]) {
      const plan = createFilesystemPlan(resolveSandboxConfig({ enabled: true, ...config }))!;
      await expect(withScopedExchangeGrant(plan, binding)).rejects.toThrow('overlaps a read-only or denied path');
    }
  });

  it('does not reuse an exchange grant for a replacement directory or an alias target', async () => {
    const exchange = join(root, 'exchange');
    const archived = join(root, 'old-exchange');
    await mkdir(exchange);
    await writeFile(join(work, 'baseline.txt'), 'BASELINE');
    const binding = await bindDirectory(exchange);
    const baseline = createFilesystemPlan(resolveSandboxConfig({ enabled: true, read: [work] }))!;
    const scoped = await withScopedExchangeGrant(baseline, binding);
    const bridge = createSandboxFsBridge(scoped, createFilesystemPolicy(scoped)!);

    await rename(exchange, archived);
    await mkdir(exchange);
    await writeFile(join(exchange, 'data.txt'), 'REPLACEMENT');
    await expect(withScopedExchangeGrant(baseline, binding)).rejects.toThrow('directory was replaced');
    await expect(bridge.readFile(join(exchange, 'data.txt'))).rejects.toThrow('directory was replaced');

    await rename(exchange, join(root, 'replacement'));
    await symlink(outside, exchange, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(withScopedExchangeGrant(baseline, binding)).rejects.toThrow('Cannot bind');
    await expect(bridge.readFile(join(exchange, 'data.txt'))).rejects.toThrow('rejects read');
    await expect(bridge.readFile(join(outside, 'data.txt'))).rejects.toThrow('rejects read');
    expect((await bridge.readFile(join(work, 'baseline.txt'))).toString()).toBe('BASELINE');
  });

  it('inherits grants for new children with strict equal-path rules and specific child exceptions', async () => {
    await mkdir(join(work, 'secret'));
    const policy = policyFor(resolveSandboxConfig({
      enabled: true, read: [work], write: [work, join(work, 'cache'), join(work, 'secret', 'allowed')],
      deny: [join(work, 'secret')],
    }))!;
    await expect(policy.assert(join(work, 'new.txt'), 'read')).resolves.toBeUndefined();
    await expect(policy.assertWrite(join(work, 'new.txt'))).rejects.toThrow('rejects write');
    await expect(policy.assertWrite(join(work, 'cache', 'nested', 'new.txt'))).resolves.toBeUndefined();
    await expect(policy.canRead(join(work, 'secret'))).resolves.toBe(false);
    await expect(policy.assertWrite(join(work, 'secret', 'allowed', 'new.txt'))).resolves.toBeUndefined();
    await expect(policy.assert(join(outside, 'data.txt'), 'read')).rejects.toThrow('rejects read');
    await expect(policy.assert(join(root, 'work-other.txt'), 'read')).rejects.toThrow('rejects read');
  });

  it('rejects creating unauthorized parents when only a missing leaf is writable', async () => {
    const leaf = join(work, 'missing', 'file.txt');
    const policy = policyFor(resolveSandboxConfig({ enabled: true, write: [leaf] }))!;
    await expect(policy.assertWrite(leaf)).rejects.toThrow('rejects write');
    await expect(readFile(leaf)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('checks real targets and missing tails, but distinguishes removing a link entry', async () => {
    const alias = join(work, 'alias');
    await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const policy = policyFor(resolveSandboxConfig({ enabled: true, write: [work] }))!;
    await expect(policy.assert(join(alias, 'data.txt'), 'read')).rejects.toThrow('rejects read');
    await expect(policy.assertWrite(join(alias, 'missing', 'file.txt'))).rejects.toThrow('rejects write');
    await expect(policy.assert(alias, 'write', 'entry')).resolves.toBeUndefined();
    expect(await readFile(join(outside, 'data.txt'), 'utf8')).toBe('OUTSIDE');
    await rm(alias);
    await symlink(join(root, 'not-present'), alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(policy.canRead(join(alias, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(policy.assert(alias, 'write', 'entry')).resolves.toBeUndefined();
  });

  it('refreshes policy aliases between operations and protects baseline resources from broad writes', async () => {
    const alias = join(root, 'reference');
    await symlink(work, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const policy = policyFor(resolveSandboxConfig({ enabled: true, write: [root] }), [alias])!;
    await expect(policy.assertWrite(join(work, 'new.txt'))).rejects.toThrow('rejects write');
    await rm(alias);
    await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(policy.assertWrite(join(work, 'new.txt'))).resolves.toBeUndefined();
    await expect(policy.assertWrite(join(outside, 'data.txt'))).rejects.toThrow('rejects write');
    const exception = policyFor(resolveSandboxConfig({
      enabled: true, write: [join(outside, 'cache')],
    }), [outside])!;
    await expect(exception.assertWrite(join(outside, 'cache', 'new.txt'))).resolves.toBeUndefined();
    expect(policyFor(resolveSandboxConfig({ deny: [root] }), [root])).toBeUndefined();
  });
});
