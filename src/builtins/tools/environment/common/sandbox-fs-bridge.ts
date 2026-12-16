import { constants } from 'node:fs';
import { mkdir, open, readFile as readFileFromDisk, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { relative } from 'node:path';

import type { ToolExecutionContext } from '../../../../core/tools/types.js';
import { assertDirectoryBinding } from '../../../../platform/filesystem/directory-binding.js';
import type { FilesystemGrant, FilesystemPlan } from './filesystem-plan.js';
import {
  canonicalPath,
  containsPath,
  pathIdentity,
  type FilesystemPolicy,
} from './filesystem-policy.js';

export interface ResolvedSandboxPath {
  readonly hostPath: string;
  readonly relativePath: string;
  readonly grant: FilesystemGrant;
}

export interface DirectoryEntry {
  readonly name: string;
  readonly type: 'file' | 'directory' | 'other';
}

export interface SandboxFsStat {
  readonly type: 'file' | 'directory' | 'other';
  readonly size: number;
}

/** `undefined` preserves base access; an object replaces it, including `{}` for host-direct access. */
export type ResolveFileAccess = (context: ToolExecutionContext) =>
  Promise<{ policy?: FilesystemPolicy; bridge?: SandboxFsBridge } | undefined>;

export interface SandboxFsBridge {
  resolve(
    path: string,
    intent: 'read' | 'write',
    target?: 'follow' | 'entry',
  ): Promise<ResolvedSandboxPath>;
  canRead(path: string): Promise<boolean>;
  readFile(path: string, options?: { maxBytes?: number }): Promise<Buffer>;
  readDirectory(path: string): Promise<DirectoryEntry[]>;
  stat(path: string): Promise<SandboxFsStat | null>;
  writeFile(path: string, data: string | Buffer): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string, options: { recursive: boolean }): Promise<void>;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function entryType(entry: { isFile(): boolean; isDirectory(): boolean }): DirectoryEntry['type'] {
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  return 'other';
}

export async function readBoundedRegularFile(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Bounded read requires a regular file with one link.');
    const buffer = Buffer.alloc(Math.min(maxBytes, info.size));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export function createSandboxFsBridge(
  plan: FilesystemPlan,
  policy: FilesystemPolicy,
): SandboxFsBridge {
  async function grantFor(path: string, intent: 'read' | 'write', target: 'follow' | 'entry') {
    await policy.assert(path, intent, target);
    const canonical = await canonicalPath(path, target === 'follow');
    const key = pathIdentity(canonical);
    let best: { grant: FilesystemGrant; root: string; length: number } | undefined;

    for (const grant of plan.grants) {
      if (intent === 'write' && grant.access !== 'write') continue;
      const root = grant.binding?.path ?? await canonicalPath(grant.root);
      const rootKey = pathIdentity(root);
      if (!containsPath(rootKey, key)) continue;
      if (!best || rootKey.length > best.length) {
        best = { grant, root, length: rootKey.length };
      }
    }

    if (!best) {
      throw new Error(`Sandbox filesystem policy rejects ${intent}: ${path}`);
    }

    if (target === 'follow') {
      try {
        const info = await stat(canonical);
        // A hard link can expose content from outside the grant while its path stays inside.
        if (info.isFile() && info.nlink > 1) {
          throw new Error(`Sandbox filesystem policy rejects hard-linked file: ${path}`);
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }

    if (best.grant.binding) await assertDirectoryBinding(best.grant.binding);
    return { hostPath: canonical, relativePath: relative(best.root, canonical), grant: best.grant };
  }

  return {
    resolve: (path, intent, target = 'follow') => grantFor(path, intent, target),

    canRead: (path) => policy.canRead(path),

    async readFile(path, options) {
      const resolved = await grantFor(path, 'read', 'follow');
      if (options?.maxBytes === undefined) {
        return await readFileFromDisk(resolved.hostPath);
      }
      return await readBoundedRegularFile(resolved.hostPath, options.maxBytes);
    },

    async readDirectory(path) {
      const resolved = await grantFor(path, 'read', 'follow');
      const entries = await readdir(resolved.hostPath, { withFileTypes: true });
      return entries.map(entry => ({ name: entry.name, type: entryType(entry) }));
    },

    async stat(path) {
      const resolved = await grantFor(path, 'read', 'follow');
      try {
        const info = await stat(resolved.hostPath);
        return {
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          size: info.size,
        };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },

    async writeFile(path, data) {
      await policy.assertWrite(path);
      const resolved = await grantFor(path, 'write', 'follow');
      await writeFile(resolved.hostPath, data);
    },

    async mkdir(path) {
      const canonical = await canonicalPath(path);
      try {
        const info = await stat(canonical);
        if (info.isDirectory()) return;
        throw new Error(`Not a directory: ${path}`);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      await policy.assertWrite(path);
      const resolved = await grantFor(path, 'write', 'follow');
      await mkdir(resolved.hostPath, { recursive: true });
    },

    async rename(from, to) {
      await policy.assertWrite(from, 'entry');
      await policy.assertWrite(to);
      const source = await grantFor(from, 'write', 'entry');
      const destination = await grantFor(to, 'write', 'follow');
      if (pathIdentity(source.grant.root) !== pathIdentity(destination.grant.root)) {
        throw new Error('Sandbox filesystem policy rejects rename across grant roots');
      }
      await rename(source.hostPath, destination.hostPath);
    },

    async remove(path, options) {
      await policy.assertWrite(path, 'entry');
      const resolved = await grantFor(path, 'write', 'entry');
      await rm(resolved.hostPath, { recursive: options.recursive, force: false });
    },
  };
}
