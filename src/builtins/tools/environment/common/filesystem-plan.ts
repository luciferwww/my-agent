import { resolve } from 'node:path';

import type { ToolExecutionContext } from '../../../../core/tools/types.js';
import { assertDirectoryBinding, bindDirectory, type DirectoryBinding } from '../../../../platform/filesystem/directory-binding.js';
import type { SandboxConfig } from '../process/sandbox/config.js';
import { canonicalPath, containsPath } from './filesystem-policy.js';

export type FilesystemGrantSource =
  | 'dependency'
  | 'host-path'
  | 'configured-read'
  | 'configured-write'
  | 'exec-temp'
  | 'session-files';

export interface FilesystemGrant {
  readonly root: string;
  readonly access: 'read' | 'write';
  readonly sources: readonly FilesystemGrantSource[];
  readonly binding?: DirectoryBinding;
}

export interface FilesystemPlan {
  readonly platform: 'win32' | 'linux';
  readonly grants: readonly FilesystemGrant[];
  readonly denied: readonly string[];
}

/** `null` disables access; `undefined` preserves the registration-time access. */
export type ResolveFilesystemPlan = (context: ToolExecutionContext) => Promise<FilesystemPlan | null | undefined>;

interface MutableGrant {
  readonly root: string;
  readonly access: 'read' | 'write';
  readonly sources: FilesystemGrantSource[];
}

export function filesystemPathKey(path: string, platform: FilesystemPlan['platform']): string {
  return platform === 'win32' ? path.toLowerCase() : path;
}

/** The shared Exec temporary directory, present only when Runtime authored it in the plan. */
export function execTempGrantRoot(plan: FilesystemPlan | undefined): string | undefined {
  return plan?.grants.find(grant => grant.access === 'write' && grant.sources.includes('exec-temp'))?.root;
}

export async function canGrantSessionFiles(plan: FilesystemPlan, directory: string): Promise<boolean> {
  const key = filesystemPathKey(directory, plan.platform);
  const restrictions = [
    ...plan.denied,
    ...plan.grants.filter(grant => grant.access === 'read').map(grant => grant.root),
  ];
  // A new child grant must not override a restricted ancestor. Existing child rules
  // remain more specific than the new grant and are applied by the host policy.
  for (const path of restrictions) {
    if (containsPath(filesystemPathKey(await canonicalPath(path), plan.platform), key)) return false;
  }
  return true;
}

export async function withSessionFilesGrant(
  plan: FilesystemPlan, directory: string,
): Promise<FilesystemPlan | undefined> {
  const binding = await bindDirectory(directory);
  if (!await canGrantSessionFiles(plan, binding.path)) return undefined;
  await assertDirectoryBinding(binding);
  const grant: FilesystemGrant = Object.freeze({
    root: binding.path, access: 'write', sources: Object.freeze(['session-files'] as const), binding,
  });
  return Object.freeze({ ...plan, grants: Object.freeze([...plan.grants, grant]) });
}

export function createFilesystemPlan(
  config: SandboxConfig | undefined,
  dependencyReads: readonly string[] = [],
  hostPathReads: readonly string[] = [],
  execTempDirectory?: string,
): FilesystemPlan | undefined {
  if (!config?.enabled) return undefined;

  const platform: FilesystemPlan['platform'] = process.platform === 'win32' ? 'win32' : 'linux';
  const grants = new Map<string, MutableGrant>();

  function add(root: string, access: FilesystemGrant['access'], source: FilesystemGrantSource): void {
    const normalized = resolve(root);
    const key = `${filesystemPathKey(normalized, platform)}\0${access}`;
    const existing = grants.get(key);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return;
    }
    grants.set(key, { root: normalized, access, sources: [source] });
  }

  for (const root of dependencyReads) add(root, 'read', 'dependency');
  for (const root of hostPathReads) add(root, 'read', 'host-path');
  for (const root of config.read) add(root, 'read', 'configured-read');
  for (const root of config.write) add(root, 'write', 'configured-write');
  // The only native temporary path that enters the plan: a command writes there and host
  // file tools must be able to read the result afterwards.
  if (execTempDirectory) add(execTempDirectory, 'write', 'exec-temp');

  return Object.freeze({
    platform,
    grants: Object.freeze([...grants.values()].map(grant => Object.freeze({
      root: grant.root,
      access: grant.access,
      sources: Object.freeze([...grant.sources]),
    }))),
    denied: Object.freeze(config.deny.map(path => resolve(path))),
  });
}
