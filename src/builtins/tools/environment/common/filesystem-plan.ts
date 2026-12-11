import { resolve } from 'node:path';

import { assertDirectoryBinding, type DirectoryBinding } from '../../../../platform/filesystem/directory-binding.js';
import type { SandboxConfig } from '../process/sandbox/config.js';
import { canonicalPath, containsPath } from './filesystem-policy.js';

export type FilesystemGrantSource =
  | 'dependency'
  | 'configured-read'
  | 'configured-write'
  | 'session-files'
  | 'scoped-exchange';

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

interface MutableGrant {
  readonly root: string;
  readonly access: 'read' | 'write';
  readonly sources: FilesystemGrantSource[];
}

export function filesystemPathKey(path: string, platform: FilesystemPlan['platform']): string {
  return platform === 'win32' ? path.toLowerCase() : path;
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
  plan: FilesystemPlan, binding: DirectoryBinding,
): Promise<FilesystemPlan | undefined> {
  if (!await canGrantSessionFiles(plan, binding.path)) return undefined;
  await assertDirectoryBinding(binding);
  const grant: FilesystemGrant = Object.freeze({
    root: binding.path, access: 'write', sources: Object.freeze(['session-files'] as const), binding,
  });
  return Object.freeze({ ...plan, grants: Object.freeze([...plan.grants, grant]) });
}

export async function withScopedExchangeGrant(plan: FilesystemPlan, binding: DirectoryBinding): Promise<FilesystemPlan> {
  const root = binding.path;
  const key = filesystemPathKey(root, plan.platform);
  const restrictedRoots = [
    ...plan.denied,
    ...plan.grants.filter(grant => grant.access === 'read').map(grant => grant.root),
  ];
  for (const restricted of restrictedRoots) {
    const restrictedKey = filesystemPathKey(await canonicalPath(restricted), plan.platform);
    // Do not rely on native precedence to preserve a restriction inside a new write grant.
    if (containsPath(restrictedKey, key) || containsPath(key, restrictedKey)) {
      throw new Error(`Sandbox exchange grant overlaps a read-only or denied path: ${restricted}`);
    }
  }

  await assertDirectoryBinding(binding);
  const grant: FilesystemGrant = Object.freeze({
    root,
    access: 'write',
    sources: Object.freeze<FilesystemGrantSource[]>(['scoped-exchange']),
    binding,
  });
  return Object.freeze({ ...plan, grants: Object.freeze([...plan.grants, grant]) });
}

export function createFilesystemPlan(
  config: SandboxConfig | undefined,
  dependencyReads: readonly string[] = [],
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
  for (const root of config.read) add(root, 'read', 'configured-read');
  for (const root of config.write) add(root, 'write', 'configured-write');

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
