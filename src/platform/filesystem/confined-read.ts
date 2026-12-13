import { readPosixConfinedFile } from './posix-confined-read.js';
import { readWindowsConfinedFile } from './windows-confined-read.js';

// The shared port: admission, policy, directory binding, sniffing, conversion and
// snapshotting sit above it, and only the open-and-read primitive differs by Host.
export async function readConfinedFile(
  directory: string,
  relativePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  // Validated before dispatch so an invalid limit reports the same way on every Host.
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes >= 0x7fffffff) {
    throw new Error('Invalid confined source byte limit.');
  }
  if (process.platform === 'win32') {
    return readWindowsConfinedFile(directory, relativePath, maxBytes, signal);
  }
  // No platform-name allowlist: any other Host falls through to the POSIX walk, where
  // its own native capability decides availability. Only Linux has been verified.
  return readPosixConfinedFile(directory, relativePath, maxBytes, signal);
}