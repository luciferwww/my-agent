import { describe, expect, it } from 'vitest';
import type { ChatContentBlock, ChatMessage } from '../../model-invocation/index.js';
import { assertModelImageBudget } from './model-image-budget.js';

function imageRequest(count: number, data: string): ChatMessage[] {
  const image: ChatContentBlock = {
    type: 'image', source: { type: 'base64', media_type: 'image/png', data },
    dimensions: { width: 1, height: 1 },
  };
  return Array.from({ length: count }, () => ({ role: 'user', content: [image] }));
}

describe('assertModelImageBudget', () => {
  it('counts repeated occurrences across messages', () => {
    expect(() => assertModelImageBudget(imageRequest(20, 'aaaa'), 'anthropic-messages')).not.toThrow();
    expect(() => assertModelImageBudget(imageRequest(21, 'aaaa'), 'anthropic-messages')).toThrow('20-image limit');
  });

  it('accepts exactly 16 MiB of base64 but counts data URL prefixes against that cap', () => {
    const messages = imageRequest(8, 'a'.repeat(2 * 1024 * 1024));
    expect(() => assertModelImageBudget(messages, 'anthropic-messages')).not.toThrow();
    expect(() => assertModelImageBudget(messages, 'openai-responses')).toThrow('16 MiB');
    expect(() => assertModelImageBudget(messages, 'openai-chat-completions')).toThrow('16 MiB');
  });
});
