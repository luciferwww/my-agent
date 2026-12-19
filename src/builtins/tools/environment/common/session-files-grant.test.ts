import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import * as fileSystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { resolveSandboxConfig } from '../process/sandbox/config.js';
import { createFilesystemPlan } from './filesystem-plan.js';
import { canGrantSessionFiles, withSessionFilesGrant } from './session-files-grant.js';

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
}));

function currentPlatform(): 'win32' | 'linux' {
  return process.platform === 'win32' ? 'win32' : 'linux';
}

describe('Session files grant', () => {
  it('allows only the exact Session files directory under the protected work root', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'session-files-grant-')));
    try {
      const work = join(root, 'work');
      const files = join(work, 'owner', 'files');
      const sibling = join(work, 'owner', 'other');
      const nested = join(files, 'nested');
      const outside = join(root, 'elsewhere', 'files');
      await Promise.all([
        mkdir(files, { recursive: true }),
        mkdir(sibling, { recursive: true }),
        mkdir(nested, { recursive: true }),
        mkdir(outside, { recursive: true }),
      ]);
      const plan = createFilesystemPlan(resolveSandboxConfig({ mode: 'permissive' }), [], [], undefined, {
        platform: currentPlatform(),
        baselineReads: [root],
        hardDenied: [work],
      })!;

      expect(await canGrantSessionFiles(plan, files, root)).toBe(true);
      expect(await canGrantSessionFiles(plan, work, root)).toBe(false);
      expect(await canGrantSessionFiles(plan, sibling, root)).toBe(false);
      expect(await canGrantSessionFiles(plan, nested, root)).toBe(false);
      expect(await canGrantSessionFiles(plan, outside, root)).toBe(false);

      const granted = await withSessionFilesGrant(plan, files, root);
      expect(granted?.grants).toContainEqual(expect.objectContaining({
        root: files,
        access: 'write',
        sources: ['session-files'],
      }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('ignores uninspectable hard-denied system files while checking the exact grant', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'session-files-grant-')));
    const originalRealpath = fileSystem.realpath;
    const blocked = join(root, 'pagefile.sys');
    const spy = vi.spyOn(fileSystem, 'realpath').mockImplementation(async (path) => {
      if (String(path) === blocked) {
        throw Object.assign(
          new Error(`EBUSY: resource busy or locked, realpath '${blocked}'`),
          { code: 'EBUSY' },
        );
      }
      return await originalRealpath(String(path));
    });
    try {
      const work = join(root, 'work');
      const files = join(work, 'owner', 'files');
      await mkdir(files, { recursive: true });
      const plan = createFilesystemPlan(resolveSandboxConfig({ mode: 'permissive' }), [], [], undefined, {
        platform: currentPlatform(),
        baselineReads: [root],
        hardDenied: [work, blocked],
      })!;

      await expect(canGrantSessionFiles(plan, files, root)).resolves.toBe(true);
    } finally {
      spy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
