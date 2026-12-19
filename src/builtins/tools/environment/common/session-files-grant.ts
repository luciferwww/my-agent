import { posix, win32 } from 'node:path';
import { assertDirectoryBinding, bindDirectory } from '../../../../platform/filesystem/directory-binding.js';
import { canonicalPath, canonicalPathIfInspectable } from './filesystem-policy.js';
import {
  filesystemPathContains,
  filesystemPathKey,
  type FilesystemGrant,
  type FilesystemPlan,
  type FilesystemPlatform,
} from './filesystem-plan.js';

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function platformPath(platform: FilesystemPlatform) {
  return platform === 'win32' ? win32 : posix;
}

function isExactSessionFilesPath(
  directory: string,
  canonicalAgentHome: string,
  platform: FilesystemPlatform,
): boolean {
  const path = platformPath(platform);
  const relative = path.relative(path.resolve(canonicalAgentHome), path.resolve(directory));
  const parts = relative.split(path.sep);
  return parts.length === 3
    && parts[0]?.toLowerCase() === 'work'
    && SESSION_ID_PATTERN.test(parts[1] ?? '')
    && parts[2]?.toLowerCase() === 'files';
}

export async function canGrantSessionFiles(
  plan: FilesystemPlan,
  directory: string,
  agentHome?: string,
): Promise<boolean> {
  const canonicalDirectory = await canonicalPath(directory);
  const key = filesystemPathKey(canonicalDirectory, plan.platform);
  const canonicalHome = agentHome === undefined ? undefined : await canonicalPath(agentHome);
  const exactSessionFilesPath = canonicalHome !== undefined
    && isExactSessionFilesPath(canonicalDirectory, canonicalHome, plan.platform);
  if (canonicalHome !== undefined && !exactSessionFilesPath) return false;
  for (const denied of plan.denied) {
    const deniedKey = await canonicalPathIfInspectable(denied);
    if (deniedKey !== undefined && filesystemPathContains(deniedKey, key, plan.platform)) return false;
  }
  for (const hardDenied of plan.hardDenied) {
    const hardKey = await canonicalPathIfInspectable(hardDenied);
    if (hardKey === undefined) continue;
    if (!filesystemPathContains(hardKey, key, plan.platform)) continue;
    const workKey = canonicalHome === undefined
      ? undefined
      : platformPath(plan.platform).join(canonicalHome, 'work');
    if (exactSessionFilesPath && workKey !== undefined
      && filesystemPathKey(hardKey, plan.platform) === filesystemPathKey(workKey, plan.platform)) continue;
    return false;
  }
  for (const grant of plan.grants) {
    if (grant.access !== 'read') continue;
    if (!filesystemPathContains(await canonicalPath(grant.root), key, plan.platform)) continue;
    if (grant.sources.every(source => source === 'permissive-baseline')) continue;
    return false;
  }
  return true;
}

export async function withSessionFilesGrant(
  plan: FilesystemPlan,
  directory: string,
  agentHome?: string,
): Promise<FilesystemPlan | undefined> {
  const binding = await bindDirectory(directory);
  if (!await canGrantSessionFiles(plan, binding.path, agentHome)) return undefined;
  await assertDirectoryBinding(binding);
  const grant: FilesystemGrant = Object.freeze({
    root: binding.path, access: 'write', sources: Object.freeze(['session-files'] as const), binding,
  });
  return Object.freeze({ ...plan, grants: Object.freeze([...plan.grants, grant]) });
}
