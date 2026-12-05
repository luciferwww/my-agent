import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import type { SandboxFsBridge } from './sandbox-fs-bridge.js';

const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules']);

function normalizeForDisplay(value: string): string {
  return value.split(sep).join('/');
}

export type DirectoryFileEntry = {
  absolutePath: string;
  relativePath: string;
};

export async function listDirectoryFiles(
  rootDir: string,
  canRead?: (path: string) => Promise<boolean>,
  signal?: AbortSignal,
  bridge?: SandboxFsBridge,
): Promise<DirectoryFileEntry[]> {
  const files: DirectoryFileEntry[] = [];

  async function walk(currentDir: string): Promise<void> {
    signal?.throwIfAborted();
    if (canRead && !await canRead(currentDir)) return;
    signal?.throwIfAborted();
    const entries = bridge
      ? await bridge.readDirectory(currentDir)
      : (await readdir(currentDir, { withFileTypes: true })).map(entry => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' as const : entry.isFile() ? 'file' as const : 'other' as const,
      }));
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      signal?.throwIfAborted();
      const absolutePath = join(currentDir, entry.name);
      if (entry.type === 'other') continue;
      if (entry.type === 'directory' && IGNORED_DIRECTORIES.has(entry.name)) continue;
      if (canRead && !await canRead(absolutePath)) continue;
      if (entry.type === 'directory') {
        await walk(absolutePath);
        continue;
      }

      files.push({
        absolutePath,
        relativePath: normalizeForDisplay(relative(rootDir, absolutePath)),
      });
    }
  }

  await walk(rootDir);
  return files;
}

export function buildPathMatcher(query: string): (candidate: string) => boolean {
  const normalizedQuery = query.trim().replace(/\\/g, '/');
  if (!normalizedQuery) {
    throw new Error('"query" must be a non-empty string');
  }

  if (!/[*?]/.test(normalizedQuery)) {
    const needle = normalizedQuery.toLowerCase();
    return (candidate) => candidate.toLowerCase().includes(needle);
  }

  const pattern = normalizedQuery
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::DOUBLE_STAR::/g, '.*');

  const regex = new RegExp(`^${pattern}$`, 'i');
  return (candidate) => regex.test(candidate);
}