import { win32 } from 'node:path';

// This reader uses a drive handle as its anchor; neither open follows reparse points.
export async function readWindowsConfinedFile(
  directory: string,
  relativePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  if (process.platform !== 'win32') throw new Error('Confined source reads are not supported on this host.');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes >= 0x7fffffff) {
    throw new Error('Invalid confined source byte limit.');
  }
  const drive = win32.parse(directory).root;
  if (!/^[a-z]:\\$/iu.test(drive)) throw new Error('Confined source reads require a local drive.');
  const rootName = confinedName(directory.slice(drive.length));
  const fileName = confinedName(relativePath);
  const api = await nativeApi();
  signal.throwIfAborted();
  if (api.driveType(drive) !== 3) throw new Error('Confined source reads require a fixed drive.');
  const anchor = api.openDrive(drive, 0xa0, 7, null, 3, 0x02200000, null);
  if (BigInt(anchor) === -1n) throw new Error('Could not open the confined source drive.');
  try {
    const root = api.openRelative(anchor, rootName, true);
    try {
      const file = api.openRelative(root, fileName, false);
      try {
        if (api.fileType(file) !== 1 || api.linkCount(file) !== 1) {
          throw new Error('Confined source must be a regular file with one link.');
        }
        signal.throwIfAborted();
        const bytes = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = await api.read(file, bytes.subarray(length));
          signal.throwIfAborted();
          if (count === 0) break;
          length += count;
        }
        if (length > maxBytes) throw new Error('Confined source exceeds the byte limit.');
        return bytes.subarray(0, length);
      } finally {
        api.close(file);
      }
    } finally {
      api.close(root);
    }
  } finally {
    api.close(anchor);
  }
}

function confinedName(path: string): Buffer {
  if (path.split(/[\\/]/u).some(part =>
    part.length === 0 || /[. ]$/u.test(part) || /[<>:"|?*\x00-\x1f]/u.test(part),
  )) {
    throw new Error('Confined source requires a plain relative path.');
  }
  const bytes = Buffer.from(path.replaceAll('/', '\\'), 'utf16le');
  if (bytes.length > 0xfffe) throw new Error('Confined source path is too long.');
  return bytes;
}

let native: ReturnType<typeof loadNativeApi> | undefined;

function nativeApi() {
  return native ??= loadNativeApi();
}

async function loadNativeApi() {
  const { default: ffi } = await import('koffi');
  const kernel = ffi.load('kernel32.dll');
  const nt = ffi.load('ntdll.dll');
  const name = ffi.struct('ConfinedUnicodeString', {
    length: 'uint16_t', maximumLength: 'uint16_t', buffer: 'void *',
  });
  const object = ffi.struct('ConfinedObjectAttributes', {
    length: 'uint32_t', root: 'void *', name: ffi.pointer(name), flags: 'uint32_t',
    security: 'void *', qualityOfService: 'void *',
  });
  ffi.struct('ConfinedIoStatus', { status: 'uintptr_t', information: 'uintptr_t' });
  ffi.struct('ConfinedFileInfo', {
    attributes: 'uint32_t', times: ffi.array('uint32_t', 6), volume: 'uint32_t',
    sizeHigh: 'uint32_t', sizeLow: 'uint32_t', links: 'uint32_t',
    indexHigh: 'uint32_t', indexLow: 'uint32_t',
  });
  const open = nt.func('int32_t __stdcall NtOpenFile(_Out_ intptr_t *handle, uint32_t access, ConfinedObjectAttributes *attributes, _Out_ ConfinedIoStatus *status, uint32_t share, uint32_t options)');
  const read = kernel.func('int __stdcall ReadFile(intptr_t handle, _Out_ uint8_t *data, uint32_t length, _Out_ uint32_t *count, void *overlapped)');
  const close = kernel.func('int __stdcall CloseHandle(intptr_t handle)');
  const info = kernel.func('int __stdcall GetFileInformationByHandle(intptr_t handle, _Out_ ConfinedFileInfo *result)');
  type Handle = number | bigint;

  return {
    openDrive: kernel.func('intptr_t __stdcall CreateFileW(str16 path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)'),
    driveType: kernel.func('uint32_t __stdcall GetDriveTypeW(str16 path)'),
    fileType: kernel.func('uint32_t __stdcall GetFileType(intptr_t handle)'),
    openRelative(parent: Handle, path: Buffer, directory: boolean): Handle {
      const handle: Handle[] = [0];
      // OBJ_DONT_REPARSE rejects reparses encountered anywhere in the relative open.
      const status: number = open(handle, directory ? 0x1000a0 : 0x100081, {
        length: ffi.sizeof(object), root: ffi.as(parent, 'void *'),
        name: { length: path.length, maximumLength: path.length, buffer: path },
        flags: 0x1040, security: null, qualityOfService: null,
      }, {}, directory ? 7 : 1, directory ? 0x21 : 0x60);
      if (status !== 0) throw new Error(`Confined source open rejected (NTSTATUS 0x${(status >>> 0).toString(16)}).`);
      return handle[0];
    },
    linkCount(handle: Handle): number {
      const result = { links: 0 };
      if (!info(handle, result)) throw new Error('Could not inspect the confined source handle.');
      return result.links;
    },
    read(handle: Handle, buffer: Buffer): Promise<number> {
      return new Promise((resolve, reject) => {
        const count = [0];
        read.async(handle, buffer, buffer.length, count, null, (error: Error | null, ok: number) => {
          if (error || !ok) reject(error ?? new Error('Could not read the confined source handle.'));
          else resolve(count[0]);
        });
      });
    },
    close(handle: Handle): void {
      if (!close(handle)) throw new Error('Could not close the confined source handle.');
    },
  };
}
