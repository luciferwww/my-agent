import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, parse, win32 } from 'node:path';
import { expect, it } from 'vitest';
import { createFilesystemPlan } from '../../common/filesystem-plan.js';
import { createFilesystemPolicy } from '../../common/filesystem-policy.js';
import { resolveSandboxConfig } from './config.js';
import { getWindowsPathReads } from './dependencies.js';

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
    const config = resolveSandboxConfig({ enabled: true, write: [writable], deny: [denied] });
    const hostPath = [
      `"${tools}"`, tools, alias, home, writable, file, join(root, 'missing'),
      homedir(), tmpdir(), parse(root).root, 'relative', '',
    ].join(win32.delimiter);
    const reads = await getWindowsPathReads(hostPath, home, config);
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
