import { randomBytes, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { ImageAttachmentReference } from './attachment-store.js';
import { prepareModelImage } from './model-image.js';

function reference(
  bytes: Buffer,
  width: number,
  height: number,
  mediaType: ImageAttachmentReference['mediaType'] = 'image/png',
): ImageAttachmentReference {
  return { type: 'image_attachment', attachmentId: randomUUID(), mediaType, byteLength: bytes.length, dimensions: { width, height } };
}

describe('prepareModelImage', () => {
  it('reuses a compatible PNG but resizes one that exceeds geometry alone', async () => {
    const png = await sharp({ create: { width: 2001, height: 500, channels: 4, background: '#ff000080' } })
      .png().toBuffer();
    const result = await prepareModelImage(png, reference(png, 2001, 500));
    expect(result.dimensions).toEqual({ width: 2000, height: 500 });
    const resized = Buffer.from(result.source.data, 'base64');
    expect((await sharp(resized).metadata()).hasAlpha).toBe(true);
    const reused = await prepareModelImage(resized, reference(resized, 2000, 500));
    expect(reused.source.data).toBe(resized.toString('base64'));
  });

  it('shrinks a high-entropy PNG to the byte cap without changing its format or removing alpha', async () => {
    const width = 1024;
    const bytes = await sharp(randomBytes(width * width * 4), { raw: { width, height: width, channels: 4 } })
      .png().toBuffer();
    expect(bytes.length).toBeGreaterThan(2 * 1024 * 1024);
    const result = await prepareModelImage(bytes, reference(bytes, width, width));
    const derived = Buffer.from(result.source.data, 'base64');
    expect(derived.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(await sharp(derived).metadata()).toMatchObject({ format: 'png', hasAlpha: true });
  });

  it('projects the first page of an animated GIF as a static PNG', async () => {
    // A red first frame followed by a blue frame with a local color table.
    const gif = Buffer.from([
      71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 128, 0, 0, 255, 0, 0, 0, 0, 0,
      44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0,
      44, 0, 0, 0, 0, 1, 0, 1, 0, 128, 0, 0, 255, 0, 0, 0, 2, 2, 68, 1, 0, 59,
    ]);
    expect((await sharp(gif).metadata()).pages).toBe(2);
    const result = await prepareModelImage(gif, reference(gif, 1, 1, 'image/gif'));
    const png = sharp(Buffer.from(result.source.data, 'base64'));
    expect(result.source.media_type).toBe('image/png');
    expect([...await png.removeAlpha().raw().toBuffer()]).toEqual([255, 0, 0]);
  });
});
