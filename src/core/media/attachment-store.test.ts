import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as files from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentStore, createAttachmentId } from './attachment-store.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof files>();
  return { ...actual, open: vi.fn(actual.open), unlink: vi.fn(actual.unlink) };
});

const metadata = { mediaType: 'image/png', dimensions: { width: 1, height: 1 } } as const;
const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);

describe('AttachmentStore', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'my-agent-attachment-store-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  it('preserves the exact bytes across reopening and refuses to overwrite an ID', async () => {
    const store = new AttachmentStore(home);
    const attachmentId = createAttachmentId();
    const reference = await store.storeOriginal(attachmentId, original, metadata);
    await expect(store.storeOriginal(attachmentId, Buffer.from([1]), metadata)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    await expect(new AttachmentStore(home).readOriginal(reference)).resolves.toEqual(original);
  });

  it('retains an orphan while an earlier read is opening it', async () => {
    const store = new AttachmentStore(home);
    const reference = await store.storeOriginal(createAttachmentId(), original, metadata);
    const { open } = await vi.importActual<typeof files>('node:fs/promises');
    let entered!: () => void;
    let resume!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    vi.mocked(files.open).mockImplementationOnce(async (...args) => {
      entered();
      await blocked;
      return open(...args);
    });
    const read = store.readOriginal(reference);
    const signal = new AbortController().signal;
    const failure = vi.fn();
    try {
      await started;
      await store.sweep(signal, async () => {}, failure);
    } finally {
      resume();
      await expect(read).resolves.toEqual(original);
    }
    await store.sweep(signal, async () => {}, failure);
    expect(failure).not.toHaveBeenCalled();
    await expect(store.readOriginal(reference)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not open or republish an object after final unlink starts', async () => {
    const store = new AttachmentStore(home);
    const reference = await store.storeOriginal(createAttachmentId(), original, metadata);
    const { unlink } = await vi.importActual<typeof files>('node:fs/promises');
    let entered!: () => void;
    let resume!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    vi.mocked(files.unlink).mockImplementationOnce(async path => {
      entered();
      await blocked;
      await unlink(path);
    });
    const failure = vi.fn();
    const sweep = store.sweep(new AbortController().signal, async () => {}, failure);
    try {
      await Promise.race([started, sweep.then(() => { throw new Error('Sweep did not start unlink.'); })]);
      await expect(store.readOriginal(reference)).rejects.toThrow('being reclaimed');
      await expect(store.publishReferences([reference], async () => {})).rejects.toThrow('being reclaimed');
    } finally {
      resume();
      await sweep;
    }
    expect(failure).not.toHaveBeenCalled();
    await expect(store.readOriginal(reference)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects paths as IDs and detects inconsistent stored data', async () => {
    const store = new AttachmentStore(home);
    const reference = await store.storeOriginal(createAttachmentId(), original, metadata);
    await expect(store.readOriginal({ ...reference, attachmentId: '../sessions.json' }))
      .rejects.toThrow('Invalid attachment ID');
    await writeFile(join(home, 'attachments', reference.attachmentId), original.subarray(1));
    await expect(store.readOriginal(reference)).rejects.toThrow('expected length');
  });
});
