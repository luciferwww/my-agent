import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { posix, win32 } from 'node:path';
import type { FilesystemPlan, SandboxModePolicy } from '../../common/filesystem-plan.js';

export type SandboxPlatform = FilesystemPlan['platform'];
export type SandboxPlatformPolicy = SandboxModePolicy;

export const LINUX_PLATFORM_READ_ROOTS: readonly string[] = Object.freeze([
  '/bin', '/sbin', '/usr', '/usr/local', '/etc', '/lib', '/lib64', '/opt', '/snap',
  '/nix/store', '/run/current-system/sw',
]);

export const LINUX_SENSITIVE_DENIES: readonly string[] = Object.freeze([
  '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d',
  '/etc/ssh', '/etc/ssl/private',
]);

export const AGENT_HOME_STATE_NAMES: readonly string[] = Object.freeze([
  'config.json', 'sessions', 'logs', 'work', 'memory.sqlite', 'memory.sqlite-wal',
  'memory.sqlite-shm', 'memory.sqlite-journal', 'memory-recalls', '.my-agent.pid',
]);

const WINDOWS_VOLUME_SYSTEM_FILE_NAMES: readonly string[] = ['pagefile.sys', 'swapfile.sys', 'hiberfil.sys'];
const WINDOWS_VOLUME_DENIED_NAMES: readonly string[] = Object.freeze([
  ...WINDOWS_VOLUME_SYSTEM_FILE_NAMES, 'System Volume Information', '$Recycle.Bin',
]);

export function isWindowsVolumeSystemFile(path: string): boolean {
  return /^[a-z]:\\$/iu.test(win32.dirname(path))
    && WINDOWS_VOLUME_SYSTEM_FILE_NAMES.includes(win32.basename(path).toLowerCase());
}

export interface PermissivePolicyInputs {
  readonly platform: SandboxPlatform;
  readonly agentHome: string;
  readonly userHome: string;
  readonly volumeRoots?: readonly string[];
  readonly windowsSystemRoot?: string;
  readonly platformReadRoots?: readonly string[];
}

function platformPath(platform: SandboxPlatform) {
  return platform === 'win32' ? win32 : posix;
}

function identity(path: string, platform: SandboxPlatform): string {
  return platform === 'win32' ? path.toLowerCase() : path;
}

function uniquePaths(paths: readonly string[], platform: SandboxPlatform): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const key = identity(path, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return Object.freeze(result);
}

export function buildPermissivePlatformPolicy(
  inputs: PermissivePolicyInputs,
): SandboxPlatformPolicy {
  const { platform } = inputs;
  const path = platformPath(platform);
  const agentHome = path.resolve(inputs.agentHome);
  const userHome = path.resolve(inputs.userHome);
  const volumeRoots = (inputs.volumeRoots ?? []).map(root => path.resolve(root));
  const platformReadRoots = (inputs.platformReadRoots ?? []).map(root => path.resolve(root));
  const agentDenies = AGENT_HOME_STATE_NAMES.map(name => path.join(agentHome, name));
  const sshDeny = path.join(userHome, '.ssh');

  if (platform === 'win32') {
    const baselineReads = uniquePaths([...volumeRoots, ...platformReadRoots], platform);
    const hardDenied = uniquePaths([
      ...volumeRoots.flatMap(root => WINDOWS_VOLUME_DENIED_NAMES.map(name => win32.join(root, name))),
      ...(inputs.windowsSystemRoot
        ? [win32.join(win32.resolve(inputs.windowsSystemRoot), 'MEMORY.DMP')]
        : []),
      ...agentDenies,
      sshDeny,
    ], platform);
    return Object.freeze({ platform, baselineReads, hardDenied });
  }

  const baselineReads = uniquePaths([...platformReadRoots, userHome], platform);
  const hardDenied = uniquePaths([...LINUX_SENSITIVE_DENIES, ...agentDenies, sshDeny], platform);
  return Object.freeze({ platform, baselineReads, hardDenied });
}

function isSkippableRootError(error: unknown): boolean {
  return error instanceof Error && 'code' in error
    && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code));
}

async function accessibleDirectory(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isDirectory()) return false;
    await access(path, constants.R_OK);
    return true;
  } catch (error) {
    if (isSkippableRootError(error)) return false;
    throw error;
  }
}

type WindowsKnownFolder = 'profile' | 'windows' | 'programFiles' | 'programFilesX86' | 'programData';

interface WindowsOsBindings {
  knownFolder(id: WindowsKnownFolder): string | undefined;
  fixedDriveRoots(): readonly string[];
}

async function loadWindowsOsBindings(): Promise<WindowsOsBindings> {
  const { default: ffi } = await import('koffi');
  const shell32 = ffi.load('shell32.dll');
  const kernel32 = ffi.load('kernel32.dll');
  const SHGetFolderPathW = shell32.func(
    'int32_t __stdcall SHGetFolderPathW(void* hwnd, int32_t csidl, void* hToken, uint32_t dwFlags, _Out_ uint16_t* pszPath)',
  );
  const GetWindowsDirectoryW = kernel32.func(
    'uint32_t __stdcall GetWindowsDirectoryW(_Out_ uint16_t* lpBuffer, uint32_t uSize)',
  );
  const GetLogicalDrives = kernel32.func('uint32_t __stdcall GetLogicalDrives()');
  const GetDriveTypeW = kernel32.func('uint32_t __stdcall GetDriveTypeW(str16 path)');
  const csidl: Record<Exclude<WindowsKnownFolder, 'windows'>, number> = {
    profile: 0x0028,
    programFiles: 0x0026,
    programFilesX86: 0x002a,
    programData: 0x0023,
  };

  function fromBuffer(buffer: Uint16Array): string {
    return Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      .toString('ucs2')
      .replace(/\0.*$/u, '');
  }

  return {
    knownFolder(id) {
      const buffer = new Uint16Array(32768);
      if (id === 'windows') {
        const length = GetWindowsDirectoryW(buffer, buffer.length);
        return length > 0 && length < buffer.length ? fromBuffer(buffer) : undefined;
      }
      const result = SHGetFolderPathW(null, csidl[id], null, 0, buffer);
      const value = result === 0 ? fromBuffer(buffer) : '';
      return value || undefined;
    },
    fixedDriveRoots() {
      const mask = GetLogicalDrives();
      const roots: string[] = [];
      for (let index = 0; index < 26; index += 1) {
        if ((mask & (1 << index)) === 0) continue;
        const root = `${String.fromCharCode(65 + index)}:\\`;
        if (GetDriveTypeW(root) === 3) roots.push(root);
      }
      return roots;
    },
  };
}

let windowsBindingsPromise: Promise<WindowsOsBindings> | undefined;

function windowsBindings(): Promise<WindowsOsBindings> {
  windowsBindingsPromise ??= loadWindowsOsBindings();
  return windowsBindingsPromise;
}

export async function resolveCurrentUserHome(): Promise<string> {
  if (process.platform === 'win32') {
    const profile = (await windowsBindings()).knownFolder('profile');
    if (!profile) throw new Error('Windows user profile directory is unavailable.');
    return profile;
  }
  if (process.platform === 'linux') {
    const profile = userInfo().homedir;
    if (!profile) throw new Error('Linux user home directory is unavailable.');
    return profile;
  }
  throw new Error('Sandbox is not supported on this platform.');
}

async function resolvePermissiveWindowsPolicy(agentHome: string): Promise<SandboxPlatformPolicy> {
  const bindings = await windowsBindings();
  const profile = bindings.knownFolder('profile');
  if (!profile) throw new Error('Windows user profile directory is unavailable.');
  const systemRoot = bindings.knownFolder('windows');
  if (!systemRoot) throw new Error('Windows system directory is unavailable.');
  const systemCandidates = [
    systemRoot,
    bindings.knownFolder('programFiles'),
    bindings.knownFolder('programFilesX86'),
    bindings.knownFolder('programData'),
  ];
  const volumeCandidates = bindings.fixedDriveRoots();
  const [volumeRoots, platformReadRoots] = await Promise.all([
    Promise.all(volumeCandidates.map(async root => await accessibleDirectory(root) ? root : undefined)),
    Promise.all(systemCandidates.map(async root =>
      root && await accessibleDirectory(root) ? root : undefined)),
  ]);
  return buildPermissivePlatformPolicy({
    platform: 'win32',
    agentHome,
    userHome: profile,
    volumeRoots: volumeRoots.filter((root): root is string => root !== undefined),
    windowsSystemRoot: systemRoot,
    platformReadRoots: platformReadRoots.filter((root): root is string => root !== undefined),
  });
}

async function resolvePermissiveLinuxPolicy(agentHome: string): Promise<SandboxPlatformPolicy> {
  const profile = userInfo().homedir;
  if (!profile) throw new Error('Linux user home directory is unavailable.');
  const available = await Promise.all(
    LINUX_PLATFORM_READ_ROOTS.map(async root => await accessibleDirectory(root) ? root : undefined),
  );
  const platformReadRoots = available.filter((root): root is string => root !== undefined);
  return buildPermissivePlatformPolicy({
    platform: 'linux',
    agentHome,
    userHome: profile,
    platformReadRoots,
  });
}

export async function resolvePermissivePlatformPolicy(
  agentHome: string,
): Promise<SandboxPlatformPolicy> {
  if (process.platform === 'win32') return await resolvePermissiveWindowsPolicy(agentHome);
  if (process.platform === 'linux') return await resolvePermissiveLinuxPolicy(agentHome);
  throw new Error('Sandbox is not supported on this platform.');
}
