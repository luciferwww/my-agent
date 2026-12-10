/**
 * Attachment pipeline for individual images and whole messages.
 *
 * - `processImageAttachment` checks the MIME allowlist and image header, then
 *   resizes if needed and builds an inline image block with dimensions.
 * - `processInboundMessage` passes plain text through and processes mixed
 *   content atomically: a failed attachment leaves nothing to enqueue.
 * - `validateInboundMessage` checks upload limits and image headers without
 *   converting the original bytes for model input.
 */

import sharp from 'sharp';
import type { ChatContentBlock } from '../model-invocation/index.js';
import type { InboundContentBlock } from '../channel/index.js';
import {
  SUPPORTED_IMAGE_MIME,
  ATTACHMENT_INLINE_THRESHOLD_BYTES,
  ATTACHMENT_RAW_MAX_BYTES,
  ATTACHMENT_TOTAL_MAX_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type SupportedImageMime,
} from './constants.js';
import { isAnimatedPng, isAnimatedWebp, sniffImage, type ImageMetadata } from './image-metadata.js';
import { optimizeImage } from './image-optimize.js';
import { createAttachmentId, type AttachmentStore } from './attachment-store.js';
import type { ContentBlock } from '../session/types.js';

// Types

/** Per-image failure reason, independent of Runtime and Channel concerns. */
export type AttachmentDropReason =
  | 'unsupported_mime'
  | 'mime_mismatch'
  | 'metadata_unreadable'
  | 'too_large'
  | 'resize_failed';

/** A rejected block and its reason, including message-wide limit violations. */
export interface DroppedAttachment {
  blockIndex: number;
  reason: AttachmentDropReason | 'limit_exceeded' | 'total_exceeded';
}

/** Resize details for verbose logs only, not for events. */
export interface AttachmentResizedInfo {
  fromBytes: number;
  toBytes: number;
  finalMaxSide: number;
  finalQuality: number;
}

export type AttachmentResult =
  | { ok: true; block: ChatContentBlock; resized?: AttachmentResizedInfo }
  | { ok: false; reason: AttachmentDropReason };

export interface ProcessInboundResult {
  normalized: string | ChatContentBlock[];
  dropped: DroppedAttachment[];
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

export async function processImageAttachment(
  rawBytes: Uint8Array,
  declaredMime: string,
): Promise<AttachmentResult> {
  const image = validateImage(rawBytes, declaredMime);
  if (!image.ok) return image;
  return prepareInlineImage(rawBytes, image.metadata);
}

async function prepareInlineImage(rawBytes: Uint8Array, metadata: ImageMetadata): Promise<AttachmentResult> {
  let finalBytes: Uint8Array = rawBytes;
  let finalMeta = metadata;
  let resized: AttachmentResizedInfo | undefined;

  if (rawBytes.byteLength > ATTACHMENT_INLINE_THRESHOLD_BYTES) {
    const opt = await optimizeImage(rawBytes, ATTACHMENT_INLINE_THRESHOLD_BYTES);
    if (!opt.ok) {
      return {
        ok: false,
        reason: opt.reason === 'cannot_fit_budget' ? 'too_large' : 'resize_failed',
      };
    }
    if (opt.bytes.byteLength > ATTACHMENT_INLINE_THRESHOLD_BYTES) {
      return { ok: false, reason: 'too_large' };
    }
    finalBytes = opt.bytes;
    finalMeta = opt.metadata;
    resized = {
      fromBytes: rawBytes.byteLength,
      toBytes: opt.bytes.byteLength,
      finalMaxSide: opt.appliedMaxSide,
      finalQuality: opt.appliedQuality,
    };
  }

  return {
    ok: true,
    block: {
      type: 'image',
      source: {
        type: 'base64',
        media_type: finalMeta.mediaType,
        data: Buffer.from(finalBytes).toString('base64'),
      },
      dimensions: { width: finalMeta.width, height: finalMeta.height },
    },
    ...(resized ? { resized } : {}),
  };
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
  store: AttachmentStore,
): Promise<{ normalized: string | ContentBlock[]; dropped: DroppedAttachment[] }> {
  const validated = validateInboundMessage(message);
  if (!validated.ok) return { normalized: [], dropped: validated.dropped };
  if (typeof validated.message === 'string') return { normalized: validated.message, dropped: [] };
  const prepared: ValidatedInboundBlock[] = [];
  // Validate and convert the entire upload before writing its first object.
  for (const block of validated.message) {
    prepared.push(block.type === 'text' ? block : await prepareStoredImage(block));
  }
  const normalized: ContentBlock[] = [];
  for (const block of prepared) {
    if (block.type === 'text') normalized.push(block);
    else {
      const { mediaType, width, height } = block.metadata;
      normalized.push(await store.storeOriginal(createAttachmentId(), block.bytes, {
        mediaType, dimensions: { width, height },
      }));
    }
  }
  return { normalized, dropped: [] };
}

export async function processInboundMessage(
  message: string | InboundContentBlock[],
): Promise<ProcessInboundResult> {
  const validated = validateInboundMessage(message);
  if (!validated.ok) return { normalized: [], dropped: validated.dropped };
  if (typeof validated.message === 'string') return { normalized: validated.message, dropped: [] };

  const normalized: ChatContentBlock[] = [];
  const dropped: DroppedAttachment[] = [];
  for (const [blockIndex, block] of validated.message.entries()) {
    if (block.type === 'text') {
      normalized.push(block);
      continue;
    }
    const result = await prepareInlineImage(block.bytes, block.metadata);
    if (!result.ok) {
      dropped.push({ blockIndex, reason: result.reason });
      continue;
    }
    normalized.push(result.block);
  }
  return { normalized: dropped.length ? [] : normalized, dropped };
}
