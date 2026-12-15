import sharp from 'sharp';
import type { ChatContentBlock } from '../model-invocation/index.js';
import { isAnimatedPng, sniffImage } from './image-metadata.js';

const MAX_SIDE = 2000;
const MAX_BYTES = 2 * 1024 * 1024;
const JPEG_QUALITIES = [85, 75, 65, 55, 45];

export async function prepareModelImage(
  original: Buffer,
): Promise<Extract<ChatContentBlock, { type: 'image' }>> {
  // Persisted metadata can be stale because Session image paths remain mutable.
  const result = sniffImage(original);
  if (!result.ok) throw new Error(`Image bytes are not a supported image: ${result.reason}.`);
  const { mediaType, width, height } = result.metadata;
  const dimensions = { width, height };
  const jpeg = mediaType === 'image/jpeg';
  const png = mediaType === 'image/png';
  const animatedPng = png && isAnimatedPng(original);
  const longestSide = Math.max(dimensions.width, dimensions.height);
  const outputMime = jpeg ? 'image/jpeg' : 'image/png';
  if ((jpeg || png) && !animatedPng && longestSide <= MAX_SIDE && original.length <= MAX_BYTES) {
    return imageBlock(original, outputMime, dimensions);
  }

  // Sharp reads the APNG default image, which can be a separate poster. GIF and WebP use their first page.
  for (let side = Math.min(longestSide, MAX_SIDE); ; side = Math.max(1, Math.floor(side * 0.75))) {
    const pipeline = sharp(original, { pages: 1, failOn: 'error' }).rotate().resize({
      width: side, height: side, fit: 'inside', withoutEnlargement: true,
    });
    for (const quality of jpeg ? JPEG_QUALITIES : [undefined]) {
      const encoder = quality === undefined ? pipeline.png() : pipeline.clone().jpeg({ quality });
      const { data, info } = await encoder.toBuffer({ resolveWithObject: true });
      if (data.length <= MAX_BYTES && Math.max(info.width, info.height) <= MAX_SIDE) {
        return imageBlock(data, outputMime, { width: info.width, height: info.height });
      }
    }
    if (side === 1) break;
  }
  throw new Error('Image cannot fit within the model input limits.');
}

function imageBlock(
  bytes: Buffer,
  mediaType: 'image/jpeg' | 'image/png',
  dimensions: { width: number; height: number },
): Extract<ChatContentBlock, { type: 'image' }> {
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') }, dimensions };
}
