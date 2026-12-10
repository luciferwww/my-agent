import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { ATTACHMENT_RAW_MAX_BYTES, type SupportedImageMime } from './constants.js';

export interface ImageAttachmentReference {
  readonly type: 'image_attachment';
  readonly attachmentId: string;
  readonly mediaType: SupportedImageMime;
  readonly byteLength: number;
  readonly dimensions: { readonly width: number; readonly height: number };
}

const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SWEEP_UNLINK_LIMIT = 64;

export function isAttachmentId(value: string): boolean {
  return ATTACHMENT_ID.test(value);
}

export class AttachmentStore {
  private readonly directory: string;
  private generation = 0;
  private publishers = 0;
  private publicationDrain?: { settle: () => void; done: Promise<void> };
  private readonly reservations = new Map<string, number>();
  private deleting?: string;

  constructor(agentHome: string) {
    this.directory = join(agentHome, 'attachments');
  }

  beginPublication(): () => void {
    this.generation++;
    this.publishers++;
    return () => {
      if (--this.publishers === 0) {
        this.publicationDrain?.settle();
        this.publicationDrain = undefined;
      }
    };
  }

  async drainPublications(): Promise<void> {
    while (this.publishers > 0) {
      if (!this.publicationDrain) {
        let settle!: () => void;
        const done = new Promise<void>(resolve => { settle = resolve; });
        this.publicationDrain = { done, settle };
      }
      await this.publicationDrain.done;
    }
  }

  reserveReferences(references: readonly ImageAttachmentReference[]): () => void {
    const ids = new Set(references.map(reference => reference.attachmentId));
    if (this.deleting !== undefined && ids.has(this.deleting)) {
      throw new Error('Attachment is being reclaimed.');
    }
    for (const id of ids) this.reservations.set(id, (this.reservations.get(id) ?? 0) + 1);
    return () => {
      for (const id of ids) {
        const count = this.reservations.get(id)!;
        if (count === 1) this.reservations.delete(id);
        else this.reservations.set(id, count - 1);
      }
    };
  }

  async publishReferences<T>(references: readonly ImageAttachmentReference[], publish: () => Promise<T>): Promise<T> {
    if (!references.length) return publish();
    const release = this.reserveReferences(references);
    const finish = this.beginPublication();
    try {
      for (const reference of references) {
        assertSize(reference.byteLength);
        const stat = await lstat(this.pathFor(reference.attachmentId));
        if (!stat.isFile() || stat.size !== reference.byteLength) {
          throw new Error('Stored attachment cannot be published with the expected length.');
        }
      }
      return await publish();
    } finally {
      release();
      finish();
    }
  }

  async sweep(
    signal: AbortSignal,
    collectRetained: (retain: (id: string) => void, signal: AbortSignal) => Promise<void>,
    reportUnlinkFailure: (id: string, error: unknown) => void,
  ): Promise<void> {
    if (signal.aborted) return;
    let entries;
    try {
      if (!(await lstat(this.directory)).isDirectory()) {
        throw new Error('Attachment storage path is not a directory.');
      }
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (signal.aborted || this.publishers > 0) return;
    const generation = this.generation;
    const candidates = new Set(entries.filter(entry => entry.isFile() && isAttachmentId(entry.name)).map(entry => entry.name));
    if (!candidates.size) return;
    // A reservation can hand off to a durable root while the scan is running.
    for (const id of this.reservations.keys()) candidates.delete(id);
    if (!candidates.size) return;
    await collectRetained(id => { candidates.delete(id); }, signal);
    let remaining = SWEEP_UNLINK_LIMIT;
    for (const id of candidates) {
      if (signal.aborted || generation !== this.generation || this.publishers > 0 || remaining === 0) break;
      if (this.reservations.has(id)) continue;
      remaining--;
      this.deleting = id;
      try {
        await unlink(this.pathFor(id));
      } catch (error) {
        if (!isMissing(error)) reportUnlinkFailure(id, error);
      } finally {
        this.deleting = undefined;
      }
    }
  }

  async storeOriginal(
    attachmentId: string,
    bytes: Uint8Array,
    metadata: Pick<ImageAttachmentReference, 'mediaType' | 'dimensions'>,
  ): Promise<ImageAttachmentReference> {
    const path = this.pathFor(attachmentId);
    assertSize(bytes.byteLength);
    if (this.deleting === attachmentId) throw new Error('Attachment is being reclaimed.');
    const finish = this.beginPublication();
    try {
      await this.writeOriginal(path, bytes);
      return {
        type: 'image_attachment',
        attachmentId,
        byteLength: bytes.byteLength,
        mediaType: metadata.mediaType,
        dimensions: metadata.dimensions,
      };
    } finally {
      finish();
    }
  }

  /** Protects the new snapshot until the awaited publication callback settles. */
  async withNewSnapshot<T>(
    bytes: Uint8Array,
    metadata: Pick<ImageAttachmentReference, 'mediaType' | 'dimensions'>,
    publish: (reference: ImageAttachmentReference) => Promise<T>,
  ): Promise<T> {
    return this.withPublication(async () => {
      const reference = await this.storeOriginal(createAttachmentId(), bytes, metadata);
      return publish(reference);
    });
  }

  async withPublication<T>(publish: () => Promise<T>): Promise<T> {
    const finish = this.beginPublication();
    try {
      // Wait for the callback before releasing protection, including on rejection.
      return await publish();
    } finally {
      finish();
    }
  }

  private async writeOriginal(path: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    // The caller protects this ID before writing and publishes it only after close.
    // Exclusive creation also ensures cleanup cannot remove a pre-existing attachment.
    const file = await open(path, 'wx');
    try {
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      try {
        await unlink(path);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Failed to save and remove incomplete attachment.');
      }
      throw error;
    }
  }

  async readOriginal(reference: ImageAttachmentReference): Promise<Buffer> {
    return this.withOriginalFile(reference, async file => {
      // Bound the read by the validated size even if the file grows after stat.
      const bytes = Buffer.alloc(reference.byteLength);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) throw new Error('Stored attachment ended before the expected length.');
        offset += bytesRead;
      }
      return bytes;
    });
  }

  async withOriginalChunks<T>(
    reference: ImageAttachmentReference,
    signal: AbortSignal,
    consume: (chunks: AsyncIterable<Uint8Array>) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    return this.withOriginalFile(reference, async file => {
      signal.throwIfAborted();
      const chunks = readChunks(file, reference.byteLength, signal);
      try {
        return await consume(chunks);
      } finally {
        // Settle any pending read before closing the handle and releasing the reservation.
        await chunks.return(undefined);
      }
    });
  }

  private async withOriginalFile<T>(
    reference: ImageAttachmentReference,
    use: (file: FileHandle) => Promise<T>,
  ): Promise<T> {
    const path = this.pathFor(reference.attachmentId);
    assertSize(reference.byteLength);
    const release = this.reserveReferences([reference]);
    try {
      const file = await open(path, 'r');
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== reference.byteLength) {
          throw new Error('Stored attachment does not match the expected length.');
        }
        return await use(file);
      } finally {
        await file.close();
      }
    } finally {
      release();
    }
  }

  private pathFor(attachmentId: string): string {
    if (!isAttachmentId(attachmentId)) throw new Error('Invalid attachment ID.');
    return join(this.directory, attachmentId);
  }
}

export const createAttachmentId = randomUUID;

async function* readChunks(file: FileHandle, length: number, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  let offset = 0;
  while (offset < length) {
    signal.throwIfAborted();
    const chunk = Buffer.alloc(Math.min(64 * 1024, length - offset));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    signal.throwIfAborted();
    if (bytesRead === 0) throw new Error('Stored attachment ended before the expected length.');
    offset += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

function assertSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 1 || size > ATTACHMENT_RAW_MAX_BYTES) {
    throw new Error('Invalid attachment byte length.');
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
