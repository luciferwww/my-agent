import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import {
  prepareStoredImage,
  validateInboundMessage,
} from './attachment-pipeline.js';
import type { InboundContentBlock } from '../channel/index.js';

// ── Builders ────────────────────────────────────────────────────────────────

function buildMinimalPng(width: number, height: number): Uint8Array {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  out[8] = 0; out[9] = 0; out[10] = 0; out[11] = 13;
  out.set([0x49, 0x48, 0x44, 0x52], 12);
  out[16] = (width >>> 24) & 0xff;
  out[17] = (width >>> 16) & 0xff;
  out[18] = (width >>> 8) & 0xff;
  out[19] = width & 0xff;
  out[20] = (height >>> 24) & 0xff;
  out[21] = (height >>> 16) & 0xff;
  out[22] = (height >>> 8) & 0xff;
  out[23] = height & 0xff;
  out[24] = 8; out[25] = 2; out[26] = 0; out[27] = 0; out[28] = 0;
  return out;
}

/** PNG header (sniff-valid) padded with zeros to a target size; sharp will reject it. */
function buildFakeLargePng(targetBytes: number): Uint8Array {
  const out = new Uint8Array(targetBytes);
  out.set(buildMinimalPng(100, 100), 0);
  return out;
}

async function makeNoisePng(width: number, height: number): Promise<Uint8Array> {
  const channels = 3;
  const raw = randomBytes(width * height * channels);
  const buf = await sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

describe('prepareStoredImage', () => {
  it('preserves a still upload byte for byte even above the inline threshold', async () => {
    const png = await makeNoisePng(1024, 1024);
    expect(png.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    const result = validateInboundMessage([
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: toBase64(png) } },
    ]);
    if (!result.ok || typeof result.message === 'string') throw new Error('Expected an image upload');
    const image = result.message[0];
    if (image?.type !== 'image') throw new Error('Expected original image bytes');
    const stored = await prepareStoredImage(image);
    expect(Buffer.compare(stored.bytes, png)).toBe(0);
    expect(stored.metadata).toEqual({ mediaType: 'image/png', width: 1024, height: 1024 });
  });

  it('uses the separate APNG cover at full resolution, not the animation frame or model resize', async () => {
    // The 2001 px red default image precedes blue and green animation frames.
    const apng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAB9EAAAABCAYAAABpP15DAAAACGFjVEwAAAACAAAAAPONk3AAAAAfSURBVHic7cMBDQAAAMKg9y+t' +
      'RWCj1VRVVVVVVVXVdk6sk0AK3ABOAAAAGmZjVEwAAAAAAAAH0QAAAAEAAAAAAAAAAAABAAoAAH9gmTEAAAAjZmRBVAAAAAF4nO3D' +
      'AQ0AAADCIPuXvkVgY1upqqqqqqqqqnW7XpNATRXzNwAAABpmY1RMAAAAAgAAB9EAAAABAAAAAAAAAAAAAQAKAACS9krYAAAAI2Zk' +
      'QVQAAAADeJztwgEJAAAAAqD+ny76IZoUAAAAAAAAALgBhQWTQJcJwwoAAAAASUVORK5CYII=',
      'base64',
    );
    const stored = await prepareStoredImage({
      type: 'image', bytes: apng, metadata: { mediaType: 'image/png', width: 2001, height: 1 },
    });
    expect(stored.metadata).toEqual({ mediaType: 'image/png', width: 2001, height: 1 });
    expect(Buffer.from(stored.bytes).includes('acTL')).toBe(false);
    const { data, info } = await sharp(stored.bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(2001);
    expect([...data.subarray(0, 3)]).toEqual([255, 0, 0]);
  });

  it.each(['image/gif', 'image/webp'] as const)('normalizes animated %s to the first frame', async (mediaType) => {
    // Red first frame and blue second frame.
    const gif = Buffer.from([
      71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 128, 0, 0, 255, 0, 0, 0, 0, 0,
      44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0,
      44, 0, 0, 0, 0, 1, 0, 1, 0, 128, 0, 0, 255, 0, 0, 0, 2, 2, 68, 1, 0, 59,
    ]);
    const bytes = mediaType === 'image/gif' ? gif : await sharp(gif, { animated: true }).webp({ lossless: true }).toBuffer();
    expect((await sharp(bytes).metadata()).pages).toBe(2);
    const stored = await prepareStoredImage({ type: 'image', bytes, metadata: { mediaType, width: 1, height: 1 } });
    expect(stored.metadata).toEqual({ mediaType: 'image/png', width: 1, height: 1 });
    expect(await sharp(stored.bytes).metadata()).toMatchObject({ format: 'png', width: 1, height: 1 });
    expect([...await sharp(stored.bytes).removeAlpha().raw().toBuffer()]).toEqual([255, 0, 0]);
  });
});

describe('validateInboundMessage', () => {
  it('passes plain text strings through unchanged', async () => {
    expect(validateInboundMessage('hello world')).toEqual({ ok: true, message: 'hello world' });
  });

  it('returns an array (not a string) when input is an all-text array', async () => {
    const r = validateInboundMessage([{ type: 'text', text: 'a' }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(Array.isArray(r.message)).toBe(true);
  });

  it('rejects all content when one image is invalid', async () => {
    const msg: InboundContentBlock[] = [
      { type: 'text', text: 'see this' },
      // BMP declared — unsupported MIME, will land in dropped[]
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: toBase64(new Uint8Array([1, 2, 3])) },
      },
    ];
    // Force unsupported MIME by post-mutating (channel-side wire type is constrained).
    (msg[1] as { source: { mediaType: string } }).source.mediaType = 'image/bmp';
    expect(validateInboundMessage(msg)).toEqual({
      ok: false, dropped: [{ blockIndex: 1, reason: 'unsupported_mime' }],
    });
  });

  it('rejects valid attachments alongside one invalid attachment', async () => {
    const valid = {
      type: 'image',
      source: {
        type: 'base64',
        mediaType: 'image/png',
        data: toBase64(buildMinimalPng(12, 12)),
      },
    } satisfies InboundContentBlock;
    const invalid = {
      type: 'image',
      source: {
        type: 'base64',
        mediaType: 'image/png',
        data: toBase64(new Uint8Array([1, 2, 3])),
      },
    } satisfies InboundContentBlock;

    const r = validateInboundMessage([
      valid,
      { type: 'text', text: 'both images are required' },
      invalid,
      valid,
    ]);

    expect(r).toEqual({ ok: false, dropped: [{ blockIndex: 2, reason: 'metadata_unreadable' }] });
  });

  it('rejects the whole message when the image count is exceeded', async () => {
    const blocks: InboundContentBlock[] = [];
    // 2 leading text blocks must not consume image slots
    blocks.push({ type: 'text', text: 'a' });
    blocks.push({ type: 'text', text: 'b' });
    for (let i = 0; i < 21; i++) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/png',
          data: toBase64(buildMinimalPng(10 + i, 10 + i)),
        },
      });
    }
    expect(validateInboundMessage(blocks)).toEqual({
      ok: false, dropped: [{ blockIndex: blocks.length - 1, reason: 'limit_exceeded' }],
    });
  });

  it('drops a single attachment whose raw decode exceeds 10 MB', async () => {
    // Build 11 MB of zero bytes → base64 encode
    const big = new Uint8Array(11 * 1024 * 1024);
    big.set(buildMinimalPng(10, 10), 0);
    const msg: InboundContentBlock[] = [
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: toBase64(big) },
      },
    ];
    expect(validateInboundMessage(msg)).toEqual({ ok: false, dropped: [{ blockIndex: 0, reason: 'too_large' }] });
  });

  it('rejects all attachments when cumulative bytes exceed the total budget', async () => {
    // 6 blocks × ~1.9 MB. After 5 blocks totalBytes ≈ 9.5 MB; 6th tips over 10 MB.
    const SIZE = Math.floor(1.9 * 1024 * 1024);
    const blocks: InboundContentBlock[] = [];
    for (let i = 0; i < 6; i++) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/png',
          data: toBase64(buildFakeLargePng(SIZE)),
        },
      });
    }
    expect(validateInboundMessage(blocks)).toEqual({ ok: false, dropped: [{ blockIndex: 5, reason: 'total_exceeded' }] });
  });
});
