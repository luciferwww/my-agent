import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Directory shared by sandboxed commands and host file tools on both supported platforms. */
export const EXEC_TEMP_DIRECTORY_NAME = 'my-agent-tmp';

/** Host-visible Exec temporary directory; it must survive the command that writes there. */
export async function resolveExecTempDirectory(hostTemp: string = tmpdir()): Promise<string> {
  return join(await realpath(hostTemp), EXEC_TEMP_DIRECTORY_NAME);
}

/**
 * The shared directory is trusted for command output, so an existing path is accepted only
 * when this user created a plain directory. A symbolic link, reparse point, another owner or
 * a wider mode would expose what a command writes there.
 */
export async function ensureExecTempDirectory(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stats = await lstat(directory);
  if (!stats.isDirectory()) {
    throw new Error(`Shared exec temporary path is not a plain directory: ${directory}`);
  }
  if (process.platform !== 'win32') {
    if (stats.uid !== process.getuid?.()) {
      throw new Error(`Shared exec temporary directory is owned by another user: ${directory}`);
    }
    await chmod(directory, 0o700);
  }
  return directory;
}
