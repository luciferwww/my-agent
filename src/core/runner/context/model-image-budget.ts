import type { ChatContentBlock, ChatMessage } from '../../model-invocation/index.js';

export const MODEL_REQUEST_MAX_IMAGES = 20;
export const MODEL_REQUEST_MAX_ENCODED_BYTES = 16 * 1024 * 1024;

export type ModelImageBlock = Extract<ChatContentBlock, { type: 'image' }>;

export function modelImageEncodedBytes(block: ModelImageBlock, protocol: string): number {
  // Anthropic sends raw base64. Allow for a data URL prefix on other protocols.
  const prefix = protocol === 'anthropic-messages' ? '' : `data:${block.source.media_type};base64,`;
  return Buffer.byteLength(block.source.data) + Buffer.byteLength(prefix);
}

export function assertModelImageBudget(messages: readonly ChatMessage[], protocol: string): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const message of messages) {
    if (typeof message.content === 'string') continue;
    for (const block of message.content) {
      if (block.type !== 'image') continue;
      if (++count > MODEL_REQUEST_MAX_IMAGES) {
        throw new Error(`Model input exceeds the ${MODEL_REQUEST_MAX_IMAGES}-image limit.`);
      }
      bytes += modelImageEncodedBytes(block, protocol);
      if (bytes > MODEL_REQUEST_MAX_ENCODED_BYTES) throw new Error('Model input exceeds the 16 MiB encoded image limit.');
    }
  }
  return { count, bytes };
}
