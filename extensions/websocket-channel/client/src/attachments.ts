export const SUPPORTED_IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
export const ATTACHMENT_INLINE_THRESHOLD_BYTES = 2 * 1024 * 1024;
export const ATTACHMENT_RAW_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_TOTAL_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 20;

type AnimationHint = 'animated' | 'still' | 'unknown';
const ANIMATION_PROBE_BYTES = 64 * 1024;

export async function detectAttachmentAnimation(file: Blob): Promise<AnimationHint> {
  if (file.type === 'image/jpeg') return 'still';
  const bytes = new Uint8Array(await file.slice(0, ANIMATION_PROBE_BYTES).arrayBuffer());
  const tag = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));

  if (file.type === 'image/png' && tag(0, 8) === '\x89PNG\r\n\x1a\n') {
    const view = new DataView(bytes.buffer);
    for (let offset = 8; offset + 8 <= bytes.length;) {
      const length = view.getUint32(offset);
      const kind = tag(offset + 4, 4);
      if (kind === 'IDAT') return 'still';
      const end = offset + 12 + length;
      if (end > bytes.length) break;
      if (kind === 'acTL' && length === 8) return 'animated';
      offset = end;
    }
  } else if (file.type === 'image/webp' && tag(0, 4) === 'RIFF' && tag(8, 4) === 'WEBP' && bytes.length >= 30) {
    const kind = tag(12, 4);
    if (kind === 'VP8X') return (bytes[20] & 0x02) !== 0 ? 'animated' : 'still';
    if (kind === 'VP8 ' || kind === 'VP8L') return 'still';
  } else if (file.type === 'image/gif' && (tag(0, 6) === 'GIF87a' || tag(0, 6) === 'GIF89a')) {
    return inspectGifFrames(bytes);
  }
  return 'unknown';
}

function inspectGifFrames(bytes: Uint8Array): AnimationHint {
  const colorTableBytes = (flags: number) => (flags & 0x80) !== 0 ? 3 << ((flags & 7) + 1) : 0;
  let offset = 13 + colorTableBytes(bytes[10]);
  let frames = 0;
  while (offset < bytes.length) {
    const marker = bytes[offset++];
    if (marker === 0x3b) return frames === 1 ? 'still' : 'unknown';
    if (marker === 0x2c) {
      if (offset + 9 > bytes.length) return 'unknown';
      if (++frames === 2) return 'animated';
      offset += 9 + colorTableBytes(bytes[offset + 8]) + 1;
    } else if (marker === 0x21) {
      offset++;
    } else {
      return 'unknown';
    }
    // Skip length-prefixed sub-blocks, not marker-like bytes inside compressed data.
    while (offset < bytes.length) {
      const length = bytes[offset++];
      if (length === 0) break;
      offset += length;
    }
  }
  return 'unknown';
}

export interface AttachmentSummary {
  readonly sizeBytes: number;
}

export function base64DecodedSize(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(value.length * 3 / 4) - padding);
}

export function validateAttachmentSelection(
  existing: readonly AttachmentSummary[],
  incoming: readonly File[],
): string[] {
  const errors: string[] = [];
  let runningTotal = existing.reduce((sum, attachment) => sum + attachment.sizeBytes, 0);
  let runningCount = existing.length;

  for (const file of incoming) {
    if (!SUPPORTED_IMAGE_MIME.has(file.type)) {
      errors.push(
        `${file.name || 'Unnamed file'}: type ${file.type || 'unknown'} is not supported`,
      );
    }
    if (file.size > ATTACHMENT_RAW_MAX_BYTES) {
      errors.push(
        `${file.name}: exceeds the ${ATTACHMENT_RAW_MAX_BYTES / 1024 / 1024} MB per-image limit`,
      );
    }
    if (runningCount + 1 > MAX_ATTACHMENTS_PER_MESSAGE) {
      errors.push(`Maximum ${MAX_ATTACHMENTS_PER_MESSAGE} images`);
      break;
    }
    if (runningTotal + file.size > ATTACHMENT_TOTAL_MAX_BYTES) {
      errors.push(`Total size exceeds ${ATTACHMENT_TOTAL_MAX_BYTES / 1024 / 1024} MB`);
      break;
    }
    runningTotal += file.size;
    runningCount += 1;
  }
  return errors;
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.onload = () => {
      const value = String(reader.result ?? '');
      const separatorIndex = value.indexOf(',');
      resolve(separatorIndex >= 0 ? value.slice(separatorIndex + 1) : value);
    };
    reader.readAsDataURL(file);
  });
}
