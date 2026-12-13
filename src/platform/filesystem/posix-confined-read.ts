import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

// Node's typings omit O_CLOEXEC even though POSIX hosts define it.
const O_CLOEXEC = (constants as unknown as Record<string, number | undefined>).O_CLOEXEC ?? 0;
// Every open refuses a link at the component it opens, which is what keeps the
// whole walked path free of links; O_CLOEXEC keeps the descriptors out of children.
const ROOT_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC;
const DIRECTORY_FLAGS = ROOT_FLAGS | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | O_CLOEXEC;

// This reader anchors at `/` and walks every component without following a link.
// The Session files path is absolute and canonical, so the walk starts at the root
// and never has to resolve a caller-supplied path against the process working directory.
// It is a POSIX implementation rather than a Linux one: no Host name is checked here,
// and the loadable C library is what decides whether the walk can run. Only Linux has
// been verified, so another POSIX Host is neither claimed nor warned about separately.
export async function readPosixConfinedFile(
  directory: string,
  relativePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  const rootParts = plainParts(directory, 'directory', true);
  const fileParts = plainParts(relativePath, 'relative path', false);
  const openat = await openatApi();
  signal.throwIfAborted();
  // Every opened descriptor is closed in the reverse order of opening, on success
  // and on every failure path, so a rejected walk cannot leak descriptors.
  const opened: number[] = [];
  try {
    opened.push(openSync('/', ROOT_FLAGS));
    let parent = opened[0];
    for (const part of [...rootParts, ...fileParts.slice(0, -1)]) {
      parent = openComponent(openat, parent, part);
      opened.push(parent);
    }
    const file = openComponent(openat, parent, fileParts[fileParts.length - 1], FILE_FLAGS);
    opened.push(file);
    signal.throwIfAborted();
    // Inspect the object that was opened, not the pathname that was requested.
    const stats = fstatSync(file);
    // A second link could expose bytes outside the Session, so only a single-link
    // regular file is accepted.
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new Error('Confined source must be a regular file with one link.');
    }
    // One byte over the limit is enough to detect an oversized source without
    // reading the whole file.
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(file, bytes, length, bytes.length - length, null);
      signal.throwIfAborted();
      if (count === 0) break;
      length += count;
    }
    if (length > maxBytes) throw new Error('Confined source exceeds the byte limit.');
    return bytes.subarray(0, length);
  } finally {
    for (const fd of opened.reverse()) closeSync(fd);
  }
}

// Rejecting the empty, `.` and `..` components here keeps the same message as the
// Windows reader, and stops a name that would collapse in `join` from reaching the walk.
function plainParts(path: string, what: string, absolute: boolean): string[] {
  const parts = path.split('/');
  if (absolute) {
    if (parts.shift() !== '') throw new Error(`Confined source requires a plain ${what}.`);
  }
  if (parts.length === 0 || parts.some(part =>
    part.length === 0 || part === '.' || part === '..' || part.includes('\0'),
  )) {
    throw new Error(`Confined source requires a plain ${what}.`);
  }
  return parts;
}

function openComponent(
  openat: Openat,
  parent: number,
  name: string,
  flags = DIRECTORY_FLAGS,
): number {
  // openat takes a NUL-terminated name, so the component is passed as bytes.
  const buffer = Buffer.concat([Buffer.from(name, 'utf8'), Buffer.alloc(1)]);
  const fd = openat(parent, buffer, flags);
  // Every failure is one rejection: no errno is read and no failure is classified.
  if (fd < 0) throw new Error('Confined source open rejected.');
  return fd;
}

type Openat = (parent: number, name: Buffer, flags: number) => number;

// The C library names a POSIX Host may expose, in the order they are tried. This is a
// capability probe, not a Host allowlist: the first name this process can load is used,
// and the names themselves are the only Host-shaped data in the reader.
const LIBC_NAMES = ['libc.so.6', 'libc.so', 'libSystem.B.dylib'] as const;

let native: Openat | undefined;

// `openat` is the only native symbol this reader needs; inspection, reading and
// closing all go through Node, so no `struct stat` declaration is required.
async function openatApi(): Promise<Openat> {
  if (!native) {
    const { default: ffi } = await import('koffi');
    let libc: ReturnType<typeof ffi.load> | undefined;
    for (const name of LIBC_NAMES) {
      try {
        libc = ffi.load(name);
        break;
      } catch {
        // The next candidate may be the C library this Host actually has.
      }
    }
    // A Host where none of the names load has no confined read primitive, and that
    // failure is reported as itself rather than as a rejected platform name.
    if (!libc) {
      throw new Error(`Confined source requires a loadable POSIX C library: ${LIBC_NAMES.join(', ')}.`);
    }
    const openat = libc.func('int openat(int dirfd, const char *pathname, int flags)');
    native = ((parent, name, flags) => openat(parent, name, flags) as number) as Openat;
  }
  return native;
}
