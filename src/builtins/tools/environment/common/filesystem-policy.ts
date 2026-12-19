import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertDirectoryBinding, type DirectoryBinding } from '../../../../platform/filesystem/directory-binding.js';
import type { FilesystemPlan } from './filesystem-plan.js';

type Access = 'read' | 'write';
type RuleKind = Access | 'deny';
const priority: Record<RuleKind, number> = { write: 1, read: 2, deny: 3 };

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isUninspectablePath(error: unknown): boolean {
  return error instanceof Error && 'code' in error
    && ['EACCES', 'EBUSY', 'EPERM'].includes(String(error.code));
}

export async function canonicalPathIfInspectable(
  path: string,
  follow = true,
): Promise<string | undefined> {
  try {
    return await canonicalPath(path, follow);
  } catch (error) {
    if (isUninspectablePath(error)) return undefined;
    throw error;
  }
}

export async function canonicalPath(path: string, follow = true): Promise<string> {
  const target = resolve(path);
  if (!follow) {
    const parent = dirname(target);
    return parent === target ? realpath(target) : join(await canonicalPath(parent), basename(target));
  }
  try {
    return await realpath(target);
  } catch (error) {
    if (!isMissing(error)) throw error;
    // A dangling link is not a missing regular path whose tail can be appended.
    try {
      await lstat(target);
    } catch (entryError) {
      if (!isMissing(entryError)) throw entryError;
      const parent = dirname(target);
      if (parent === target) throw error;
      return join(await canonicalPath(parent), basename(target));
    }
    throw error;
  }
}

export function pathIdentity(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export function containsPath(root: string, target: string): boolean {
  const path = relative(root, target);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

export interface FilesystemPolicy {
  assert(path: string, access: Access, target?: 'follow' | 'entry'): Promise<void>;
  canRead(path: string): Promise<boolean>;
  canWrite(path: string): Promise<boolean>;
  assertWrite(path: string, target?: 'follow' | 'entry'): Promise<void>;
}

export class FilesystemPolicyDeniedError extends Error {
  constructor(path: string, access: Access) {
    super(`Sandbox filesystem policy rejects ${access}: ${path}`);
  }
}

export function createFilesystemPolicy(
  plan: FilesystemPlan | undefined,
): FilesystemPolicy | undefined {
  if (!plan) return undefined;
  const rules: readonly { path: string; kind: RuleKind; binding?: DirectoryBinding }[] = [
    ...plan.grants.map(grant => ({ path: grant.root, kind: grant.access, binding: grant.binding })),
    ...plan.denied.map(path => ({ path, kind: 'deny' as const })),
    ...plan.hardDenied.map(path => ({ path, kind: 'deny' as const })),
  ];

  async function accessFor(path: string, entry = false): Promise<RuleKind> {
    const targetPath = await canonicalPathIfInspectable(path, !entry);
    if (targetPath === undefined) return 'deny';
    const target = pathIdentity(targetPath);
    let best: { length: number; kind: RuleKind; binding?: DirectoryBinding } = { length: -1, kind: 'deny' };
    // Policy configuration is fixed, but aliases can change between operations.
    for (const rule of rules) {
      let root: string | undefined;
      if (entry && !rule.binding) {
        // A scoped rule must never follow the pathname to a different directory.
        const entryPath = await canonicalPathIfInspectable(rule.path, false);
        if (entryPath === undefined) continue;
        if (pathIdentity(entryPath) === target) root = target;
      }
      if (root === undefined) {
        const candidate = rule.binding?.path ?? await canonicalPathIfInspectable(rule.path);
        if (candidate === undefined) continue;
        root = pathIdentity(candidate);
      }
      if (containsPath(root, target)
        && (root.length > best.length || (root.length === best.length && priority[rule.kind] > priority[best.kind]))) {
        best = { length: root.length, kind: rule.kind, binding: rule.binding };
      }
    }
    if (best.binding) await assertDirectoryBinding(best.binding);
    return best.kind;
  }

  async function assert(path: string, access: Access, target: 'follow' | 'entry' = 'follow'): Promise<void> {
    const kind = await accessFor(path, target === 'entry');
    if (kind === 'deny' || (access === 'write' && kind !== 'write')) {
      throw new FilesystemPolicyDeniedError(path, access);
    }
  }

  return {
    assert,
    async canRead(path) { return await accessFor(path) !== 'deny'; },
    async canWrite(path) { return await accessFor(path) === 'write'; },
    async assertWrite(path, target = 'follow') {
      await assert(path, 'write', target);
      let parent = dirname(await canonicalPath(path, target === 'follow'));
      while (true) {
        try {
          if (!(await stat(parent)).isDirectory()) throw new Error(`Not a directory: ${parent}`);
          break;
        } catch (error) {
          if (!isMissing(error)) throw error;
          await assert(parent, 'write');
          const next = dirname(parent);
          if (next === parent) throw error;
          parent = next;
        }
      }
    },
  };
}
