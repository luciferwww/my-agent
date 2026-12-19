import { lstat, readdir } from 'node:fs/promises';
import { posix, win32 } from 'node:path';

import { type DirectoryBinding } from '../../../../platform/filesystem/directory-binding.js';
import type { ToolExecutionContext } from '../../../../core/tools/types.js';
import { canonicalPathIfInspectable } from './filesystem-policy.js';
import type { SandboxConfig } from '../process/sandbox/config.js';
import { isSandboxModeEnabled } from '../process/sandbox/config.js';

export type FilesystemGrantSource =
  | 'dependency'
  | 'host-path'
  | 'configured-read'
  | 'configured-write'
  | 'permissive-baseline'
  | 'exec-temp'
  | 'session-files';

export type FilesystemPlatform = 'win32' | 'linux';

export interface FilesystemGrant {
  readonly root: string;
  readonly access: 'read' | 'write';
  readonly sources: readonly FilesystemGrantSource[];
  readonly binding?: DirectoryBinding;
}

export interface FilesystemPlan {
  readonly platform: FilesystemPlatform;
  readonly grants: readonly FilesystemGrant[];
  readonly denied: readonly string[];
  readonly hardDenied: readonly string[];
}

export interface SandboxModePolicy {
  readonly platform: FilesystemPlatform;
  readonly baselineReads: readonly string[];
  readonly hardDenied: readonly string[];
}

export interface DeriveFilesystemPlanOptions {
  readonly config: SandboxConfig;
  readonly dependencyReads?: readonly string[];
  readonly hostPathReads?: readonly string[];
  readonly execTempDirectory?: string;
  readonly platformPolicy?: SandboxModePolicy;
  readonly platform?: FilesystemPlatform;
  readonly listVolumeChildren?: (root: string) => Promise<readonly string[]>;
  readonly directGitExists?: (path: string) => Promise<boolean>;
}

/** `null` disables access; `undefined` preserves the registration-time access. */
export type ResolveFilesystemPlan = (context: ToolExecutionContext) => Promise<FilesystemPlan | null | undefined>;

interface MutableGrant {
  readonly root: string;
  readonly access: FilesystemGrant['access'];
  readonly sources: FilesystemGrantSource[];
}

export function filesystemPathKey(path: string, platform: FilesystemPlatform): string {
  return platform === 'win32' ? path.toLowerCase() : path;
}

function currentPlatform(): FilesystemPlatform {
  return process.platform === 'win32' ? 'win32' : 'linux';
}

function platformPath(platform: FilesystemPlatform) {
  return platform === 'win32' ? win32 : posix;
}

function normalizePath(path: string, platform: FilesystemPlatform): string {
  return platformPath(platform).resolve(path);
}

export function filesystemPathContains(
  root: string,
  target: string,
  platform: FilesystemPlatform,
): boolean {
  const path = platformPath(platform);
  const relative = path.relative(
    filesystemPathKey(root, platform),
    filesystemPathKey(target, platform),
  );
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function pathContains(root: string, target: string, platform: FilesystemPlatform): boolean {
  return filesystemPathContains(root, target, platform);
}

function isHardProtected(root: string, hardDenied: readonly string[], platform: FilesystemPlatform): boolean {
  return hardDenied.some(path => pathContains(path, root, platform));
}

function isWindowsVolumeRoot(root: string): boolean {
  const normalized = win32.resolve(root);
  return win32.parse(normalized).root === normalized;
}

function addGrant(
  grants: Map<string, MutableGrant>,
  root: string,
  access: FilesystemGrant['access'],
  sources: readonly FilesystemGrantSource[],
  platform: FilesystemPlatform,
): void {
  const normalized = normalizePath(root, platform);
  const key = `${filesystemPathKey(normalized, platform)}\0${access}`;
  const existing = grants.get(key);
  if (existing) {
    for (const source of sources) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
    }
    return;
  }
  grants.set(key, { root: normalized, access, sources: [...sources] });
}

function sourceConflictIsFatal(source: FilesystemGrantSource): boolean {
  return source === 'dependency'
    || source === 'configured-read'
    || source === 'configured-write'
    || source === 'exec-temp';
}

function addCandidate(
  grants: Map<string, MutableGrant>,
  root: string,
  access: FilesystemGrant['access'],
  source: FilesystemGrantSource,
  hardDenied: readonly string[],
  platform: FilesystemPlatform,
): void {
  if (isHardProtected(normalizePath(root, platform), hardDenied, platform)) {
    if (sourceConflictIsFatal(source)) {
      throw new Error(`Sandbox ${source} grant reopens a hard-protected path: ${root}`);
    }
    return;
  }
  addGrant(grants, root, access, [source], platform);
}

function finalizeGrantList(grants: readonly MutableGrant[]): readonly FilesystemGrant[] {
  return Object.freeze(grants.map(grant => Object.freeze({
    root: grant.root,
    access: grant.access,
    sources: Object.freeze([...grant.sources]),
  })));
}

export function createFilesystemPlan(
  config: SandboxConfig | undefined,
  dependencyReads: readonly string[] = [],
  hostPathReads: readonly string[] = [],
  execTempDirectory?: string,
  policy?: SandboxModePolicy,
  platformOverride?: FilesystemPlatform,
): FilesystemPlan | undefined {
  if (!config || !isSandboxModeEnabled(config.mode)) return undefined;
  if (config.mode === 'permissive' && !policy) {
    throw new Error('Permissive Sandbox requires resolved platform policy.');
  }
  const platform = policy?.platform ?? platformOverride ?? currentPlatform();
  const hardDenied = policy && config.mode === 'permissive'
    ? Object.freeze(policy.hardDenied.map(path => normalizePath(path, platform)))
    : Object.freeze([]);
  const configuredWriteKeys = new Set(config.mode === 'permissive'
    ? config.write.map(path => filesystemPathKey(normalizePath(path, platform), platform))
    : []);
  const grants = new Map<string, MutableGrant>();

  for (const root of dependencyReads) {
    addCandidate(grants, root, 'read', 'dependency', hardDenied, platform);
  }
  for (const root of hostPathReads) {
    addCandidate(grants, root, 'read', 'host-path', hardDenied, platform);
  }
  if (config.mode === 'permissive' && policy) {
    for (const root of policy.baselineReads) {
      const key = filesystemPathKey(normalizePath(root, platform), platform);
      if (configuredWriteKeys.has(key)) continue;
      addCandidate(grants, root, 'read', 'permissive-baseline', hardDenied, platform);
    }
  }
  for (const root of config.read) {
    addCandidate(grants, root, 'read', 'configured-read', hardDenied, platform);
  }
  for (const root of config.write) {
    addCandidate(grants, root, 'write', 'configured-write', hardDenied, platform);
  }
  if (execTempDirectory) {
    addCandidate(grants, execTempDirectory, 'write', 'exec-temp', hardDenied, platform);
  }

  return Object.freeze({
    platform,
    grants: finalizeGrantList([...grants.values()]),
    denied: Object.freeze(config.deny.map(path => normalizePath(path, platform))),
    hardDenied,
  });
}

async function defaultListVolumeChildren(root: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.map(entry => win32.join(root, entry.name));
  } catch (error) {
    if (error instanceof Error && 'code' in error
      && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENODEV', 'EIO', 'EBUSY'].includes(String(error.code))) {
      return [];
    }
    throw error;
  }
}

async function defaultDirectGitExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      if (error.code === 'EACCES' || error.code === 'EPERM') return true;
    }
    throw error;
  }
}

export async function deriveEffectiveFilesystemPlan(
  options: DeriveFilesystemPlanOptions,
): Promise<FilesystemPlan | undefined> {
  const { config } = options;
  if (!isSandboxModeEnabled(config.mode)) return undefined;
  if (config.mode === 'permissive' && !options.platformPolicy) {
    throw new Error('Permissive Sandbox requires resolved platform policy.');
  }
  const platform = options.platformPolicy?.platform ?? options.platform ?? currentPlatform();
  const path = platformPath(platform);
  const base = createFilesystemPlan(
    config,
    options.dependencyReads,
    options.hostPathReads,
    options.execTempDirectory,
    config.mode === 'permissive' ? options.platformPolicy : undefined,
    platform,
  )!;
  const hardDenied = base.hardDenied;
  const configuredWriteKeys = new Set(config.write.map(writeRoot =>
    filesystemPathKey(normalizePath(writeRoot, platform), platform)));
  const protectedGit: string[] = [];
  const gitExists = options.directGitExists ?? defaultDirectGitExists;

  if (config.mode === 'permissive') {
    for (const writeRoot of config.write) {
      const normalizedRoot = normalizePath(writeRoot, platform);
      const gitPath = normalizePath(path.join(normalizedRoot, '.git'), platform);
      if (await gitExists(gitPath)) protectedGit.push(gitPath);
    }
  }

  const grants = new Map<string, MutableGrant>();
  const listVolumeChildren = options.listVolumeChildren ?? defaultListVolumeChildren;
  const isProtectedGitWrite = (root: string): boolean =>
    protectedGit.some(gitPath => pathContains(gitPath, root, platform));

  for (const grant of base.grants) {
    const volumeRoot = platform === 'win32' && isWindowsVolumeRoot(grant.root);
    const expandable = volumeRoot && grant.sources.some(source =>
      source === 'permissive-baseline' || source === 'configured-read' || source === 'configured-write');
    if (!expandable) {
      if (grant.access === 'write' && isProtectedGitWrite(grant.root)) {
        if (grant.sources.some(source => source !== 'host-path' && source !== 'permissive-baseline')) {
          throw new Error(`Sandbox write grant reopens protected .git: ${grant.root}`);
        }
        continue;
      }
      addGrant(grants, grant.root, grant.access, grant.sources, platform);
      continue;
    }
    const children = await listVolumeChildren(grant.root);
    for (const child of children) {
      const normalized = normalizePath(child, platform);
      if (isHardProtected(normalized, hardDenied, platform)) continue;
      const key = filesystemPathKey(normalized, platform);
      if (grant.sources.every(source => source === 'permissive-baseline')
        && configuredWriteKeys.has(key)) continue;
      if (grant.access === 'write' && isProtectedGitWrite(normalized)) continue;
      if (await canonicalPathIfInspectable(normalized) === undefined) continue;
      addGrant(grants, normalized, grant.access, grant.sources, platform);
    }
  }

  for (const gitPath of protectedGit) {
    addGrant(grants, gitPath, 'read', ['permissive-baseline'], platform);
  }

  // A configured write grant must not reopen an existing protected .git.
  for (const grant of grants.values()) {
    if (grant.access !== 'write' || !isProtectedGitWrite(grant.root)) continue;
    if (grant.sources.includes('configured-write') || grant.sources.includes('dependency')
      || grant.sources.includes('exec-temp')) {
      throw new Error(`Sandbox write grant reopens protected .git: ${grant.root}`);
    }
  }

  return Object.freeze({
    platform,
    grants: finalizeGrantList([...grants.values()]),
    denied: base.denied,
    hardDenied,
  });
}

export function assertPlanPaths(plan: FilesystemPlan, paths: readonly string[]): void {
  for (const path of paths) {
    const normalized = normalizePath(path, plan.platform);
    if ([...plan.denied, ...plan.hardDenied].some(denied =>
      pathContains(denied, normalized, plan.platform))) {
      throw new Error(`Required sandbox path is denied: ${path}`);
    }
  }
}

export function assertPlanExecTemp(plan: FilesystemPlan, execTemp: string): void {
  assertPlanPaths(plan, [execTemp]);
  const normalized = normalizePath(execTemp, plan.platform);
  const key = filesystemPathKey(normalized, plan.platform);
  const granted = plan.grants.some(grant => grant.access === 'write'
    && grant.sources.includes('exec-temp')
    && filesystemPathKey(grant.root, plan.platform) === key);
  if (!granted) throw new Error(`Shared exec temporary directory is not authorized: ${execTemp}`);
  for (const grant of plan.grants) {
    if (grant.access !== 'read' || !pathContains(grant.root, normalized, plan.platform)) continue;
    if (grant.sources.every(source => source === 'permissive-baseline')) continue;
    throw new Error(`Shared exec temporary directory is restricted by a read-only grant: ${grant.root}`);
  }
}

/** The shared Exec temporary directory, present only when Runtime authored it in the plan. */
export function execTempGrantRoot(plan: FilesystemPlan | undefined): string | undefined {
  return plan?.grants.find(grant => grant.access === 'write' && grant.sources.includes('exec-temp'))?.root;
}
