import { describe, expect, it } from 'vitest';
import { isContextOverflowSignals, type ContextOverflowSignals } from './context-overflow.js';

interface Case {
  readonly name: string;
  readonly signals: ContextOverflowSignals;
  readonly expected: boolean;
}

const overflows: Case[] = [
  {
    name: 'OpenAI error code',
    signals: { status: 400, codes: ['context_length_exceeded'] },
    expected: true,
  },
  {
    name: 'Anthropic prompt length message',
    signals: {
      status: 400,
      codes: ['invalid_request_error'],
      messages: ['prompt is too long: 210000 tokens > 200000 maximum'],
    },
    expected: true,
  },
  {
    name: 'Anthropic request_too_large code',
    signals: { status: 413, codes: ['request_too_large'] },
    expected: true,
  },
  {
    name: 'OpenRouter maximum context length message',
    signals: { status: 400, messages: ['This model\'s maximum context length is 8192 tokens.'] },
    expected: true,
  },
  {
    name: 'llama.cpp exceed_context_size_error type',
    signals: {
      status: 400,
      codes: ['exceed_context_size_error'],
      messages: ['the request exceeds the available context size, try increasing it'],
    },
    expected: true,
  },
  {
    name: 'llama.cpp message without its dedicated type',
    signals: {
      status: 400,
      codes: ['invalid_request_error'],
      messages: ['the request exceeds the available context size, try increasing it'],
    },
    expected: true,
  },
  {
    name: 'llama.cpp overflow reported as a server error',
    signals: { status: 500, messages: ['the request exceeds the available context size'] },
    expected: true,
  },
  {
    name: 'LM Studio context length message',
    signals: {
      status: 400,
      messages: ['The number of tokens to keep from the initial prompt is greater than the context length'],
    },
    expected: true,
  },
  {
    name: 'MiniMax context window message',
    signals: { status: 400, messages: ['invalid params, context window exceeds limit (2013)'] },
    expected: true,
  },
  {
    name: 'Kimi model token limit message',
    signals: { status: 400, messages: ['Invalid request: Your request exceeded model token limit: 131072'] },
    expected: true,
  },
  {
    name: 'Bedrock input length message',
    signals: {
      status: 400,
      codes: ['ValidationException'],
      messages: ['input is too long for requested model'],
    },
    expected: true,
  },
  {
    name: 'GitHub Copilot limit message',
    signals: { status: 400, messages: ['prompt token count of 90000 exceeds the limit of 64000'] },
    expected: true,
  },
  {
    name: 'xAI prompt length message',
    signals: { status: 400, messages: ['maximum prompt length is 131072'] },
    expected: true,
  },
  {
    name: 'Groq reduce-messages message',
    signals: { status: 400, messages: ['Please reduce the length of the messages'] },
    expected: true,
  },
  {
    name: 'Gemini input token message',
    signals: {
      status: 400,
      messages: ['The input token count (1160000) exceeds the maximum number of tokens allowed (1048576)'],
    },
    expected: true,
  },
  {
    name: 'gateway input length message',
    signals: {
      status: 422,
      messages: ['requested input length 5000 exceeds maximum input length 4096'],
    },
    expected: true,
  },
  {
    name: 'generic token message on a bad request',
    signals: { status: 400, messages: ['too many tokens in the request'] },
    expected: true,
  },
  {
    name: 'bodyless payload-too-large response',
    signals: { status: 413 },
    expected: true,
  },
];

const notOverflows: Case[] = [
  { name: 'empty signals', signals: {}, expected: false },
  { name: 'blank fields', signals: { codes: ['', '  '], messages: ['  '] }, expected: false },
  {
    name: 'rate-limit status with token wording',
    signals: { status: 429, messages: ['token limit exceeded, retry later'] },
    expected: false,
  },
  {
    name: 'rate-limit message on a bad request',
    signals: { status: 400, messages: ['Rate limit reached for tokens per minute: limit 20000'] },
    expected: false,
  },
  {
    name: 'per-minute wording with context wording',
    signals: { status: 400, messages: ['context window exceeds limit of tokens per minute'] },
    expected: false,
  },
  {
    name: 'unauthorized status',
    signals: { status: 401, messages: ['prompt is too long'] },
    expected: false,
  },
  {
    name: 'forbidden status',
    signals: { status: 403, messages: ['prompt is too long'] },
    expected: false,
  },
  {
    name: 'unrelated client error status',
    signals: { status: 404, messages: ['prompt is too long'] },
    expected: false,
  },
  { name: 'plain invalid request', signals: { status: 400, messages: ['invalid api key'] }, expected: false },
  {
    name: 'server error with generic token wording',
    signals: { status: 500, messages: ['too many tokens'] },
    expected: false,
  },
  { name: 'server error', signals: { status: 502, messages: ['bad gateway'] }, expected: false },
];

describe('isContextOverflowSignals', () => {
  it.each(overflows)('classifies $name as overflow', ({ signals }) => {
    expect(isContextOverflowSignals(signals)).toBe(true);
  });

  it.each(notOverflows)('does not classify $name as overflow', ({ signals }) => {
    expect(isContextOverflowSignals(signals)).toBe(false);
  });
});
