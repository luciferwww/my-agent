import { resolve } from 'node:path';

import type { SandboxConfig } from '../process/sandbox/config.js';

export type FilesystemGrantSource =
  | 'dependency'
  | 'configured-read'
  | 'configured-write';

export interface FilesystemGrant {
  readonly root: string;
  readonly access: 'read' | 'write';
  readonly sources: readonly FilesystemGrantSource[];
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
