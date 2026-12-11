import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface DirectoryBinding {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

async function readDirectoryBinding(path: string): Promise<DirectoryBinding> {
  // lstat checks the final entry; realpath also detects redirection through an ancestor.
  const entry = await lstat(path, { bigint: true });
  const actual = await realpath(path);
  const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (!entry.isDirectory() || entry.ino === 0n || key(actual) !== key(path)) {
    throw new Error(`Cannot bind sandbox exchange directory: ${path}`);
  }
  return { path, dev: entry.dev, ino: entry.ino };
}

export async function bindDirectory(path: string): Promise<DirectoryBinding> {
  return Object.freeze(await readDirectoryBinding(resolve(path)));
}

export async function assertDirectoryBinding(binding: DirectoryBinding): Promise<void> {
  // This check detects a stale binding but does not pin the directory for a later open.
  const current = await readDirectoryBinding(binding.path);
  if (current.dev !== binding.dev || current.ino !== binding.ino) {
    throw new Error(`Sandbox exchange directory was replaced: ${binding.path}`);
  }
}
