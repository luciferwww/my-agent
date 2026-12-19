import { realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Logger } from '../../../../../platform/logger/index.js';
import { canonicalPath, containsPath, pathIdentity } from '../../common/filesystem-policy.js';
import type { SandboxConfig } from './config.js';
import { isSandboxModeEnabled } from './config.js';
import { resolveCurrentUserHome } from './platform-policy.js';

const log = Logger.get('SandboxDependencies');

export const bootstrapPath = fileURLToPath(new URL(
  import.meta.url.endsWith('.ts') ? './bootstrap.ts' : './bootstrap.js', import.meta.url,
));

// Windows rejects removable and network roots through the native drive type, which no other Host needs.
async function windowsFixedDirectoryPath(): Promise<(path: string) => boolean> {
  const { default: ffi } = await import('koffi');
  const driveType = ffi.load('kernel32.dll').func('uint32_t __stdcall GetDriveTypeW(str16 path)');
  return path => /^[a-z]:\\/iu.test(path)
    && win32.parse(path).root !== path && driveType(win32.parse(path).root) === 3;
}

export async function getHostPathReads(
  hostPath: string | undefined, agentHome: string, config: SandboxConfig,
): Promise<readonly string[]> {
  const platform = process.platform;
  if ((platform !== 'win32' && platform !== 'linux') || !isSandboxModeEnabled(config.mode) || !hostPath) return [];
  const windows = platform === 'win32';
  const fixedDirectoryPath = windows ? await windowsFixedDirectoryPath() : () => true;
  // Host /tmp is the only Linux-specific exclusion. The shared host temp target already covers the
  // temporary directory and every ancestor of it, but tmpdir() follows TMPDIR and then leaves /tmp
  // outside that target.
  const hostTempRoot = windows ? undefined : pathIdentity(await canonicalPath('/tmp'));
  const currentUserHome = await resolveCurrentUserHome();
  const [userHome, ...excluded] = await Promise.all(
    [currentUserHome, agentHome, tmpdir(), ...config.write, ...config.deny].map(path => canonicalPath(path)),
  );
  const reserved = excluded.map(pathIdentity);
  const reads = new Map<string, string>();
  for (const entry of hostPath.split(windows ? win32.delimiter : delimiter)) {
    const raw = entry.trim().replace(/^"([^"]+)"$/u, '$1');
    if (!raw || !(windows ? /^[a-z]:\\/iu.test(raw) : isAbsolute(raw))) continue;
    if (windows && !fixedDirectoryPath(win32.normalize(raw))) continue;
    let path: string;
    try {
      path = await realpath(raw);
      if (!(await stat(path)).isDirectory()) continue;
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
        if (error.code === 'EACCES' || error.code === 'EPERM') {
          log.warn('Skipping inaccessible host PATH directory', { path: raw, code: error.code });
          continue;
        }
      }
      throw error;
    }
    if (!fixedDirectoryPath(path)) continue;
    const key = pathIdentity(path);
    if (key === hostTempRoot) continue;
    if (containsPath(key, pathIdentity(userHome)) || reserved.some(root => containsPath(key, root) || containsPath(root, key))) continue;
    reads.set(key, path);
  }
  return [...reads.values()];
}

export async function getSandboxDependencyReads(): Promise<readonly string[]> {
  const reads = [bootstrapPath, dirname(process.execPath)];
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows SystemRoot is unavailable');
    reads.push(join(systemRoot, 'System32'));
  } else if (process.platform === 'linux') {
    // Linux npm's bin entry points outside the Node executable directory.
    const npmLibrary = resolve(dirname(process.execPath), '../lib/node_modules/npm');
    try {
      if ((await stat(npmLibrary)).isDirectory()) reads.push(npmLibrary);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  // Node selects the bootstrap's module type from its nearest package manifest.
  let directory = dirname(bootstrapPath);
  while (true) {
    const manifest = join(directory, 'package.json');
    try {
      if ((await stat(manifest)).isFile()) {
        reads.push(manifest);
        break;
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return Object.freeze(reads);
}
