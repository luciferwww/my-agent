/**
 * Attachment pipeline for individual images and whole messages.
 *
 * - `validateInboundMessage` checks upload limits and image headers.
 * - `storeInboundMessage` prepares validated images and writes them to the
 *   owning Session before exposing any references.
 */

import sharp from 'sharp';
import type { InboundContentBlock } from '../channel/index.js';
import {
  SUPPORTED_IMAGE_MIME,
  ATTACHMENT_RAW_MAX_BYTES,
  ATTACHMENT_TOTAL_MAX_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type SupportedImageMime,
} from './constants.js';
import { isAnimatedPng, isAnimatedWebp, sniffImage, type ImageMetadata } from './image-metadata.js';
import type {
  ContentBlock,
  ImageFileReference,
  SessionImageUpload,
} from '../session/types.js';

// Types

/** Per-image failure reason, independent of Runtime and Channel concerns. */
export type AttachmentDropReason =
  | 'unsupported_mime'
  | 'mime_mismatch'
  | 'metadata_unreadable'
  | 'too_large';

/** A rejected block and its reason, including message-wide limit violations. */
export interface DroppedAttachment {
  blockIndex: number;
  reason: AttachmentDropReason | 'limit_exceeded' | 'total_exceeded';
}

type ValidatedInboundImage = { type: 'image'; bytes: Uint8Array; metadata: ImageMetadata };

export type ValidatedInboundBlock =
  | Extract<InboundContentBlock, { type: 'text' }>
  | ValidatedInboundImage;

export type ValidatedInboundMessage =
  | { ok: true; message: string | ValidatedInboundBlock[] }
  | { ok: false; dropped: DroppedAttachment[] };

// Individual images

export async function prepareStoredImage(image: ValidatedInboundImage): Promise<ValidatedInboundImage> {
  const { bytes, metadata: { mediaType } } = image;
  const decoder = sharp(bytes, { pages: 1, failOn: 'error' });
  const animated =
    (mediaType === 'image/png' && isAnimatedPng(bytes)) ||
    (mediaType === 'image/webp' && isAnimatedWebp(bytes)) ||
    (mediaType === 'image/gif' && ((await decoder.metadata()).pages ?? 1) > 1);
  if (!animated) return image;

  // Read only the default image of APNG or the first page of GIF/WebP. Never downscale the stored frame.
  const { data, info } = await decoder.rotate().png().toBuffer({ resolveWithObject: true });
  if (data.byteLength > ATTACHMENT_RAW_MAX_BYTES) {
    throw new Error('Full-resolution static image exceeds the attachment byte limit.');
  }

  return { type: 'image', bytes: data, metadata: { mediaType: 'image/png', width: info.width, height: info.height } };
}

function validateImage(rawBytes: Uint8Array, declaredMime: string):
  | { ok: true; metadata: ImageMetadata }
  | { ok: false; reason: AttachmentDropReason } {
  if (!SUPPORTED_IMAGE_MIME.includes(declaredMime as SupportedImageMime)) {
    return { ok: false, reason: 'unsupported_mime' };
  }

  const sniff = sniffImage(rawBytes, declaredMime);
  if (!sniff.ok) {
    return {
      ok: false,
      reason: sniff.reason === 'mime_mismatch' ? 'mime_mismatch' : 'metadata_unreadable',
    };
  }
  return sniff;
}

// Whole messages

/** Validate upload limits and image headers without altering the original bytes. */
export function validateInboundMessage(
  message: string | InboundContentBlock[],
): ValidatedInboundMessage {
  if (typeof message === 'string') return { ok: true, message };

  const dropped: DroppedAttachment[] = [];
  const attachments: Array<{
    blockIndex: number;
    block: Extract<InboundContentBlock, { type: 'image' }>;
    raw: Uint8Array;
  }> = [];
  let totalBytes = 0;
  let imageCount = 0;

  for (let i = 0; i < message.length; i++) {
    const b = message[i]!;
    if (b.type === 'text') {
      continue;
    }

    if (imageCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
      dropped.push({ blockIndex: i, reason: 'limit_exceeded' });
      continue;
    }
    imageCount++;

    const raw = Buffer.from(b.source.data, 'base64');

    if (raw.byteLength > ATTACHMENT_RAW_MAX_BYTES) {
      dropped.push({ blockIndex: i, reason: 'too_large' });
      continue;
    }
    if (totalBytes + raw.byteLength > ATTACHMENT_TOTAL_MAX_BYTES) {
      dropped.push({ blockIndex: i, reason: 'total_exceeded' });
      continue;
    }
    totalBytes += raw.byteLength;
    attachments.push({ blockIndex: i, block: b, raw });
  }

  // Reject messages that exceed the upload limits before inspecting image headers.
  if (dropped.length > 0) return { ok: false, dropped };

  const images = new Map<number, Extract<ValidatedInboundBlock, { type: 'image' }>>();
  for (const attachment of attachments) {
    const r = validateImage(
      attachment.raw,
      attachment.block.source.mediaType,
    );
    if (!r.ok) {
      dropped.push({ blockIndex: attachment.blockIndex, reason: r.reason });
      continue;
    }
    images.set(attachment.blockIndex, { type: 'image', bytes: attachment.raw, metadata: r.metadata });
  }

  // Do not expose text or valid images from a partially rejected message.
  if (dropped.length > 0) return { ok: false, dropped };
  return {
    ok: true,
    message: message.map((block, index) => block.type === 'text' ? block : images.get(index)!),
  };
}

export async function storeInboundMessage(
  message: string | InboundContentBlock[],
  sessionId: string,
  messageId: string,
  sessionImageWriter: {
    storeSessionImages(sessionId: string, messageId: string, images: readonly SessionImageUpload[]):
      Promise<ImageFileReference[]>;
  },
  beforeImageStore?: () => Promise<void>,
): Promise<{ normalized: string | ContentBlock[]; dropped: DroppedAttachment[] }> {
  const validated = validateInboundMessage(message);
  if (!validated.ok) return { normalized: [], dropped: validated.dropped };
  if (typeof validated.message === 'string') return { normalized: validated.message, dropped: [] };
  const prepared: ValidatedInboundBlock[] = [];
  // Prepare every image before materializing a pending Session or writing any file.
  for (const block of validated.message) {
    prepared.push(block.type === 'text' ? block : await prepareStoredImage(block));
  }
  const images: SessionImageUpload[] = prepared.flatMap(block => block.type === 'text' ? [] : [{
    bytes: block.bytes,
    mediaType: block.metadata.mediaType,
    dimensions: { width: block.metadata.width, height: block.metadata.height },
  }]);
  if (images.length > 0) await beforeImageStore?.();
  const references = images.length
    ? await sessionImageWriter.storeSessionImages(sessionId, messageId, images)
    : [];
  if (references.length !== images.length) {
    throw new Error('Session image storage returned an incomplete reference list.');
  }
  const normalized: ContentBlock[] = [];
  let imageIndex = 0;
  for (const block of prepared) {
    if (block.type === 'text') normalized.push(block);
    else normalized.push(references[imageIndex++]!);
  }
  return { normalized, dropped: [] };
}
