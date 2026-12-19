import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, parse, win32 } from 'node:path';
import { expect, it } from 'vitest';
import { createFilesystemPlan } from '../../common/filesystem-plan.js';
import { createFilesystemPolicy } from '../../common/filesystem-policy.js';
import { resolveSandboxConfig } from './config.js';
import { getHostPathReads } from './dependencies.js';

it.skipIf(process.platform !== 'win32')('discovers fixed absolute PATH directories without introducing writes or conflicting grants', async () => {
  const root = await mkdtemp(join(homedir(), 'sandbox-path-test-'));
  try {
    const tools = join(root, 'tools');
    const alias = join(root, 'alias');
    const home = join(root, 'agent');
    const writable = join(root, 'writable');
    const denied = join(root, 'restricted');
    const file = join(root, 'not-a-directory');
    await Promise.all([tools, home, writable, denied].map(path => mkdir(path)));
    await symlink(denied, alias, 'junction');
    await writeFile(file, '');
    const config = resolveSandboxConfig({ mode: 'strict', write: [writable], deny: [denied] });
    const hostPath = [
      `"${tools}"`, tools, alias, home, writable, file, join(root, 'missing'),
      homedir(), tmpdir(), parse(root).root, 'relative', '',
    ].join(win32.delimiter);
    const reads = await getHostPathReads(hostPath, home, config);
    expect(reads).toEqual([await realpath(tools)]);
    const policy = createFilesystemPolicy(createFilesystemPlan(config, [], reads))!;
    expect(await policy.canRead(join(tools, 'program.exe'))).toBe(true);
    expect(await policy.canWrite(join(tools, 'program.exe'))).toBe(false);
    expect(await policy.canWrite(join(writable, 'output.txt'))).toBe(true);
    expect(await policy.canRead(join(denied, 'restricted.txt'))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux')('excludes host /tmp even when TMPDIR relocates the temporary directory', async () => {
  // With tmpdir() outside /tmp, the shared host temp target no longer covers /tmp, so only the
  // Linux candidate term keeps it out of the plan.
  const root = await mkdtemp(join(homedir(), 'sandbox-path-relocated-'));
  const originalTmpdir = process.env.TMPDIR;
  try {
    const tools = join(root, 'tools');
    const temp = join(root, 'relocated-temp');
    await Promise.all([tools, temp].map(path => mkdir(path)));
    process.env.TMPDIR = temp;
    const config = resolveSandboxConfig({ mode: 'strict' });
    const reads = await getHostPathReads([tools, '/tmp'].join(':'), join(root, 'agent'), config);
    expect(reads).toEqual([await realpath(tools)]);
  } finally {
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux')('discovers eligible Linux PATH directories without mounting the excluded set', async () => {
  // Fixtures live under the user home because the host temporary directory and everything below it
  // is excluded; a directory inside the user home stays a candidate.
  const root = await mkdtemp(join(homedir(), 'sandbox-path-linux-'));
  const temp = await mkdtemp(join(tmpdir(), 'sandbox-path-temp-'));
  try {
    const tools = join(root, 'tools');
    const home = join(root, 'agent');
    const writable = join(root, 'writable');
    const denied = join(root, 'restricted');
    const alias = join(root, 'alias');
    const file = join(root, 'not-a-directory');
    await Promise.all([tools, home, writable, denied].map(path => mkdir(path)));
    await symlink(denied, alias);
    await writeFile(file, '');
    const config = resolveSandboxConfig({ mode: 'strict', write: [writable], deny: [denied] });
    // `root` contains Agent Home, `alias` resolves into a denied target, and `temp` sits under host /tmp.
    const hostPath = [
      tools, home, writable, denied, alias, file, join(root, 'missing'), root,
      homedir(), tmpdir(), temp, '/', '/tmp', 'relative', '',
    ].join(':');
    const reads = await getHostPathReads(hostPath, home, config);
    expect(reads).toEqual([await realpath(tools)]);
    const policy = createFilesystemPolicy(createFilesystemPlan(config, [], reads))!;
    expect(await policy.canRead(join(tools, 'program'))).toBe(true);
    expect(await policy.canWrite(join(tools, 'program'))).toBe(false);
    expect(await policy.canRead(join(denied, 'restricted.txt'))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(temp, { recursive: true, force: true });
  }
});
