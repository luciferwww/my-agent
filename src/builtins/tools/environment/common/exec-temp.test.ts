import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXEC_TEMP_DIRECTORY_NAME, ensureExecTempDirectory, resolveExecTempDirectory } from './exec-temp.js';

describe('shared exec temporary directory', () => {
  const hosts: string[] = [];

  async function host(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'exec-temp-test-'));
    hosts.push(directory);
    return directory;
  }

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  });

  it('resolves one fixed directory under the resolved host temp directory', async () => {
    const base = await host();
    expect(await resolveExecTempDirectory(base)).toBe(join(base, EXEC_TEMP_DIRECTORY_NAME));
  });

  it('creates the directory readable only by its owner', async () => {
    const directory = await ensureExecTempDirectory(join(await host(), EXEC_TEMP_DIRECTORY_NAME));
    const stats = await stat(directory);
    expect(stats.isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(stats.mode & 0o777).toBe(0o700);
  });

  it('restricts a wider pre-existing directory to its owner', async () => {
    const directory = join(await host(), EXEC_TEMP_DIRECTORY_NAME);
    await mkdir(directory, { mode: 0o755 });
    await expect(ensureExecTempDirectory(directory)).resolves.toBe(directory);
    if (process.platform !== 'win32') expect((await stat(directory)).mode & 0o777).toBe(0o700);
  });

  it('refuses a symbolic link instead of trusting its target', async () => {
    const base = await host();
    const target = join(base, 'redirect');
    await mkdir(target);
    const link = join(base, EXEC_TEMP_DIRECTORY_NAME);
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(ensureExecTempDirectory(link)).rejects.toThrow('not a plain directory');
    await expect(stat(link)).resolves.toBeDefined();
  });

  it('refuses a path that is not a directory', async () => {
    const file = join(await host(), EXEC_TEMP_DIRECTORY_NAME);
    await writeFile(file, 'not a directory');
    await expect(ensureExecTempDirectory(file)).rejects.toThrow();
  });
});
