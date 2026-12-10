import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as files from 'node:fs/promises';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFilesystemPlan } from '../../builtins/tools/environment/common/filesystem-plan.js';
import { createFilesystemPolicy } from '../../builtins/tools/environment/common/filesystem-policy.js';
import { createSandboxFsBridge } from '../../builtins/tools/environment/common/sandbox-fs-bridge.js';
import { createReadImageTool } from '../../builtins/tools/environment/filesystem/read-image-tool.js';
import { resolveSandboxConfig } from '../../builtins/tools/environment/process/sandbox/config.js';
import { prepareStoredImage } from './attachment-pipeline.js';
import { AttachmentStore, createAttachmentId } from './attachment-store.js';
import { ATTACHMENT_RAW_MAX_BYTES } from './constants.js';
import { sniffImage } from './image-metadata.js';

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

  it('reads an authorized image as an MCP image block and stores it after removing the source', async () => {
    const fixturePath = join(home, 'chart.bin');
    const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: 'blue' } })
      .png()
      .toBuffer();
    await writeFile(fixturePath, png, { flag: 'wx' });
    const plan = createFilesystemPlan(resolveSandboxConfig({ enabled: true, read: [home] }))!;
    const tool = createReadImageTool(home, createSandboxFsBridge(plan, createFilesystemPolicy(plan)!));
    const signal = new AbortController().signal;
    const authorize = vi.fn(async () => {});
    const context = { signal, authorize };
    await expect(tool.execute({ path: join(home, '..', 'outside.png') }, context)).rejects.toThrow('rejects read');
    expect(authorize).not.toHaveBeenCalled();

    vi.mocked(files.open).mockClear();
    authorize.mockRejectedValueOnce(new Error('Permission denied'));
    await expect(tool.execute({ path: 'chart.bin' }, context)).rejects.toThrow('Permission denied');
    expect(files.open).not.toHaveBeenCalled();

    await writeFile(join(home, 'oversize.png'), Buffer.alloc(ATTACHMENT_RAW_MAX_BYTES + 1));
    await expect(tool.execute({ path: 'oversize.png' }, context)).rejects.toThrow('byte limit');
    await writeFile(join(home, 'text.png'), 'not an image');
    await expect(tool.execute({ path: 'text.png' }, context)).rejects.toThrow('Unsupported or unreadable image');

    const { content: [image] } = await tool.execute({ path: 'chart.bin' }, context);
    expect(image).toEqual({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });

    await rm(fixturePath);
    const bytes = Buffer.from(image.data, 'base64');
    const inspected = sniffImage(bytes, image.mimeType);
    if (!inspected.ok) throw new Error(`Invalid fixture image: ${inspected.reason}`);
    const prepared = await prepareStoredImage({ type: image.type, bytes, metadata: inspected.metadata });
    const { mediaType, width, height } = prepared.metadata;
    const store = new AttachmentStore(home);
    const reference = await store.storeOriginal(createAttachmentId(), prepared.bytes, {
      mediaType, dimensions: { width, height },
    });
    expect(reference).toMatchObject({ mediaType: 'image/png', dimensions: { width: 2, height: 3 } });
    await expect(new AttachmentStore(home).readOriginal(reference)).resolves.toEqual(png);
  });

  it('protects an unpublished snapshot until a failing publication callback finishes', async () => {
    const store = new AttachmentStore(home);
    const failure = vi.fn();
    const sweep = () => store.sweep(new AbortController().signal, async () => {}, failure);
    const cancelled = new Error('Publication cancelled');
    let snapshot: Awaited<ReturnType<AttachmentStore['storeOriginal']>> | undefined;
    let drain: Promise<void> | undefined;
    let drained = false;
    await expect(store.withNewSnapshot(original, metadata, async reference => {
      snapshot = reference;
      drain = store.drainPublications().then(() => { drained = true; });
      await sweep();
      expect(drained).toBe(false);
      await expect(store.readOriginal(reference)).resolves.toEqual(original);
      throw cancelled;
    })).rejects.toBe(cancelled);
    if (!snapshot || !drain) throw new Error('Publication callback did not receive the snapshot.');
    await drain;
    await sweep();
    expect(failure).not.toHaveBeenCalled();
    await expect(store.readOriginal(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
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

  it('holds the snapshot reservation through a backpressured chunk read', async () => {
    const store = new AttachmentStore(home);
    const bytes = Buffer.alloc(64 * 1024 + 7, 42);
    const reference = await store.storeOriginal(createAttachmentId(), bytes, metadata);
    const controller = new AbortController();
    const failure = vi.fn();
    const sweep = () => store.sweep(new AbortController().signal, async () => {}, failure);
    const reason = new Error('Disconnected');
    const consume = vi.fn();
    await expect(store.withOriginalChunks({ ...reference, byteLength: 1 }, controller.signal, consume))
      .rejects.toThrow('expected length');
    expect(consume).not.toHaveBeenCalled();

    await expect(store.withOriginalChunks(reference, controller.signal, async chunks => {
      for await (const chunk of chunks) {
        expect(Buffer.from(chunk)).toEqual(bytes.subarray(0, 64 * 1024));
        await sweep();
        expect(failure).not.toHaveBeenCalled();
        await expect(store.readOriginal(reference)).resolves.toEqual(bytes);
        controller.abort(reason);
      }
    })).rejects.toBe(reason);
    await sweep();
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
