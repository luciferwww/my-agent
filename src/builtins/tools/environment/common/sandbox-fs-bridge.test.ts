import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFilesystemPlan } from './filesystem-plan.js';
import { createFilesystemPolicy } from './filesystem-policy.js';
import { createSandboxFsBridge } from './sandbox-fs-bridge.js';
import { resolveSandboxConfig } from '../process/sandbox/config.js';

let root: string;
let work: string;
let outside: string;

function bridgeFor(config: Parameters<typeof createFilesystemPlan>[0]) {
  const plan = createFilesystemPlan(config)!;
  return createSandboxFsBridge(plan, createFilesystemPolicy(plan)!);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sandbox-bridge-'));
  work = join(root, 'work');
  outside = join(root, 'outside');
  await mkdir(work);
  await mkdir(outside);
  await writeFile(join(work, 'inside.txt'), 'INSIDE');
  await writeFile(join(outside, 'outside.txt'), 'OUTSIDE');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('sandbox filesystem bridge', () => {
  it('resolves admitted paths and rejects unplanned paths', async () => {
    const bridge = bridgeFor(resolveSandboxConfig({ mode: 'strict', read: [work] }));
    const resolved = await bridge.resolve(join(work, 'inside.txt'), 'read');
    expect(resolved.hostPath).toBe(join(work, 'inside.txt'));
    expect(resolved.relativePath).toBe('inside.txt');
    expect((await bridge.readFile(join(work, 'inside.txt'))).toString('utf8')).toBe('INSIDE');
    await expect(bridge.readFile(join(outside, 'outside.txt'))).rejects.toThrow('rejects read');
  });

  it('applies deny and read-only boundaries to bridge operations', async () => {
    const bridge = bridgeFor(resolveSandboxConfig({
      mode: 'strict',
      read: [work],
      deny: [join(work, 'secret.txt')],
    }));
    await writeFile(join(work, 'secret.txt'), 'SECRET');
    await expect(bridge.readFile(join(work, 'secret.txt'))).rejects.toThrow('rejects read');
    await expect(bridge.writeFile(join(work, 'new.txt'), 'NEW')).rejects.toThrow('rejects write');

    const writable = bridgeFor(resolveSandboxConfig({ mode: 'strict', write: [work] }));
    await writable.writeFile(join(work, 'new.txt'), 'NEW');
    expect((await writable.readFile(join(work, 'new.txt'))).toString('utf8')).toBe('NEW');
  });

  it('lists entries and returns null stats for missing writable targets', async () => {
    const bridge = bridgeFor(resolveSandboxConfig({ mode: 'strict', write: [work] }));
    const entries = await bridge.readDirectory(work);
    expect(entries).toContainEqual({ name: 'inside.txt', type: 'file' });
    await expect(bridge.stat(join(work, 'missing.txt'))).resolves.toBeNull();
  });

  it('conservatively rejects multiply-linked files for content operations', async () => {
    const bridge = bridgeFor(resolveSandboxConfig({ mode: 'strict', read: [work] }));
    await link(join(outside, 'outside.txt'), join(work, 'linked.txt'));
    await expect(bridge.readFile(join(work, 'linked.txt'))).rejects.toThrow('hard-linked file');
  });

  it('rejects alias escapes and cross-grant renames', async () => {
    const readOnly = bridgeFor(resolveSandboxConfig({ mode: 'strict', read: [work] }));
    const alias = join(work, 'alias');
    await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(readOnly.readFile(join(alias, 'outside.txt'))).rejects.toThrow('rejects read');

    const bridge = bridgeFor(resolveSandboxConfig({ mode: 'strict', write: [work, outside] }));
    await expect(bridge.rename(join(work, 'inside.txt'), join(outside, 'moved.txt')))
      .rejects.toThrow('rename across grant roots');
  });
});
