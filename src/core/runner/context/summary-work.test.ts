import { describe, expect, it, vi } from 'vitest';
import type {
  ChatMessage,
  ModelInvocationRequest,
  ModelStreamEvent,
} from '../../model-invocation/index.js';
import { ContextOverflowError } from '../../model-invocation/index.js';
import {
  buildChunkSummaryPrompt,
  chunkSummaryInput,
  estimateSummaryRequestTokens,
  serializeMessagesForSummary,
} from './compaction-plan.js';
import {
  MAX_SUMMARY_INVOCATIONS_PER_ROOT_TURN,
  SummaryInvocationCounter,
  SummaryWorkError,
  summarizeMessagesWithinBudget,
} from './summary-work.js';

const messages: ChatMessage[] = [{ role: 'user', content: 'Summarize this history.' }];
const END = { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } as const;

function promptOf(request: ModelInvocationRequest): string {
  const content = request.messages[0]?.content;
  if (typeof content !== 'string') throw new Error('Expected a text summary prompt.');
  return content;
}

function conversationOf(prompt: string): string {
  return prompt.slice(prompt.indexOf('<conversation>\n') + '<conversation>\n'.length)
    .split('\n</conversation>\n\nSummarize this conversation.')[0]!;
}

function budgetForChunkCount(conversation: string, count: number): number {
  const instruction = estimateSummaryRequestTokens(buildChunkSummaryPrompt('', undefined));
  for (let budget = instruction + 1; budget <= instruction + 20_000; budget++) {
    if (chunkSummaryInput(conversation, budget).length === count) return budget;
  }
  throw new Error(`No budget found for ${count} chunks.`);
}

async function expectWorkError(promise: Promise<unknown>, code: SummaryWorkError['code']): Promise<SummaryWorkError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SummaryWorkError);
  expect((caught as SummaryWorkError).code).toBe(code);
  return caught as SummaryWorkError;
}

describe('summary invocation accounting', () => {
  it('defaults to 24 actual-invocation slots and is shared by every caller', () => {
    const counter = new SummaryInvocationCounter();
    expect(MAX_SUMMARY_INVOCATIONS_PER_ROOT_TURN).toBe(24);
    expect(counter.limit).toBe(24);
    for (let index = 0; index < 24; index++) counter.consume();
    expect(counter.used).toBe(24);
    expect(counter.remaining).toBe(0);
    let caught: unknown;
    try {
      counter.consume();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SummaryWorkError);
    expect((caught as SummaryWorkError).code).toBe('invocation-limit');
    expect(counter.used).toBe(24);
  });

  it('rejects invalid limits', () => {
    expect(() => new SummaryInvocationCounter(0)).toThrow(RangeError);
    expect(() => new SummaryInvocationCounter(1.5)).toThrow(RangeError);
  });
});

describe('sequential summary work', () => {
  it('passes explicit output and target-model fields, and returns a single chunk without a merge call', async () => {
    const requests: ModelInvocationRequest[] = [];
    const llmClient = {
      async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        yield { type: 'text_delta', text: '  One concise summary.  ' };
        yield END;
      },
    };
    const invocations = new SummaryInvocationCounter();
    const result = await summarizeMessagesWithinBudget({
      messages,
      llmClient,
      model: 'target-small',
      sessionId: 'session-1',
      summaryInputBudgetTokens: 5000,
      summaryOutputTokenLimit: 321,
      invocations,
    });

    expect(result).toMatchObject({ summary: 'One concise summary.', invocations: 1, partialCount: 1 });
    expect(invocations.used).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      model: 'target-small',
      sessionId: 'session-1',
      outputTokenLimit: 321,
      messages: [{ role: 'user' }],
    });
    expect(requests[0]).not.toHaveProperty('reasoning');
  });

  it('chunks ordered history under the input budget, then merges partials in source order', async () => {
    const text = Array.from({ length: 24 }, (_, index) =>
      `decision-${String(index).padStart(2, '0')}: preserve this specific context ${'x'.repeat(30)}`).join('\n\n');
    const ordered: ChatMessage[] = [{ role: 'user', content: text }];
    const conversation = serializeMessagesForSummary(ordered);
    const budget = budgetForChunkCount(conversation, 2);
    const planned = chunkSummaryInput(conversation, budget);
    expect(planned).toHaveLength(2);

    const requests: ModelInvocationRequest[] = [];
    const llmClient = {
      async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        const prompt = promptOf(request);
        if (prompt.startsWith('Merge the following')) {
          // The merge prompt must contain the first partial before the second.
          const first = prompt.indexOf('FIRST-PART');
          const second = prompt.indexOf('SECOND-PART');
          expect(first).toBeGreaterThanOrEqual(0);
          expect(second).toBeGreaterThan(first);
          yield { type: 'text_delta', text: 'ORDERED-FINAL' };
        } else {
          const piece = conversationOf(prompt);
          yield { type: 'text_delta', text: piece === planned[0] ? 'FIRST-PART' : 'SECOND-PART' };
        }
        yield END;
      },
    };
    const invocations = new SummaryInvocationCounter();
    const result = await summarizeMessagesWithinBudget({
      messages: ordered,
      llmClient,
      model: 'target',
      summaryInputBudgetTokens: budget,
      summaryOutputTokenLimit: 2048,
      invocations,
    });

    expect(result.summary).toBe('ORDERED-FINAL');
    expect(result).toMatchObject({ partialCount: 2, invocations: 3 });
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.outputTokenLimit).toBe(2048);
      expect(estimateSummaryRequestTokens(promptOf(request))).toBeLessThanOrEqual(budget);
    }
  });

  it('splits only the overflowing work item and reuses successful partials', async () => {
    const text = Array.from({ length: 30 }, (_, index) =>
      `record-${index}: ${'content '.repeat(12)}`).join('\n\n');
    const ordered: ChatMessage[] = [{ role: 'user', content: text }];
    const conversation = serializeMessagesForSummary(ordered);
    const budget = budgetForChunkCount(conversation, 2);
    const planned = chunkSummaryInput(conversation, budget);
    expect(planned).toHaveLength(2);

    const requests: ModelInvocationRequest[] = [];
    let overflowedOnce = false;
    const llmClient = {
      async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        const call = requests.length;
        const prompt = promptOf(request);
        if (call === 2 && !overflowedOnce) {
          overflowedOnce = true;
          throw new ContextOverflowError('provider rejected summary input');
        }
        if (prompt.startsWith('Merge the following')) {
          yield { type: 'text_delta', text: `MERGED-${call}` };
        } else {
          yield { type: 'text_delta', text: call === 1 ? 'FIRST' : `PART-${call}` };
        }
        yield END;
      },
    };
    const invocations = new SummaryInvocationCounter();
    const result = await summarizeMessagesWithinBudget({
      messages: ordered,
      llmClient,
      model: 'target',
      summaryInputBudgetTokens: budget,
      summaryOutputTokenLimit: 2048,
      invocations,
    });

    expect(result.invocations).toBe(requests.length);
    expect(invocations.used).toBe(requests.length);
    expect(result.invocations).toBeGreaterThanOrEqual(5);
    expect(result.summary).toMatch(/^MERGED-/);
    expect(promptOf(requests[0]!)).not.toContain('PART-');
    expect(conversationOf(promptOf(requests[0]!))).toBe(planned[0]);
    const splitPrompts = requests.slice(2, 4).map(request => conversationOf(promptOf(request)));
    expect(splitPrompts.join('')).toBe(planned[1]);
    // The successful first partial is carried forward as a summary, not regenerated from raw text.
    for (const request of requests.slice(1)) {
      if (!splitPrompts.includes(conversationOf(promptOf(request)))) {
        expect(conversationOf(promptOf(request))).not.toBe(planned[0]);
      }
    }
  });

  it('splits an overflowing single summary item at a lossless code-point boundary', async () => {
    const raw = `${'a'.repeat(300)}${'😀'.repeat(300)}${'z'.repeat(300)}`;
    const ordered: ChatMessage[] = [{ role: 'user', content: raw }];
    const original = serializeMessagesForSummary(ordered);
    const requests: ModelInvocationRequest[] = [];
    const llmClient = {
      async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        if (requests.length === 1) throw new ContextOverflowError('unexpected provider overflow');
        if (promptOf(request).startsWith('Merge the following')) {
          yield { type: 'text_delta', text: 'FINAL' };
        } else {
          yield { type: 'text_delta', text: `PIECE-${requests.length}` };
        }
        yield END;
      },
    };
    const invocations = new SummaryInvocationCounter();
    const result = await summarizeMessagesWithinBudget({
      messages: ordered,
      llmClient,
      model: 'target',
      summaryInputBudgetTokens: 20_000,
      summaryOutputTokenLimit: 1024,
      invocations,
    });

    expect(result).toMatchObject({ summary: 'FINAL', partialCount: 2, invocations: 4 });
    const left = conversationOf(promptOf(requests[1]!));
    const right = conversationOf(promptOf(requests[2]!));
    expect(left + right).toBe(original);
    for (const piece of [left, right]) {
      expect(piece).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });

  it('does not resubmit an unchanged two-part merge after Provider overflow', async () => {
    const text = Array.from({ length: 24 }, (_, index) => `piece-${index}: ${'x'.repeat(40)}`).join('\n\n');
    const ordered: ChatMessage[] = [{ role: 'user', content: text }];
    const conversation = serializeMessagesForSummary(ordered);
    const budget = budgetForChunkCount(conversation, 2);
    const requests: ModelInvocationRequest[] = [];
    const llmClient = {
      async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        if (promptOf(request).startsWith('Merge the following')) {
          throw new ContextOverflowError('merge overflow');
        }
        yield { type: 'text_delta', text: `PART-${requests.length}` };
        yield END;
      },
    };
    const invocations = new SummaryInvocationCounter();
    const error = await expectWorkError(summarizeMessagesWithinBudget({
      messages: ordered,
      llmClient,
      model: 'target',
      summaryInputBudgetTokens: budget,
      summaryOutputTokenLimit: 2048,
      invocations,
    }), 'summary-overflow-unsplittable');

    expect(error.message).toContain('smaller groups');
    expect(requests).toHaveLength(3);
    expect(invocations.used).toBe(3);
  });
});

describe('summary failure classification and bounds', () => {
  it('counts failed calls but does not size-retry non-overflow Provider failures', async () => {
    const chatStream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
      throw new Error('provider authentication failed');
    });
    const invocations = new SummaryInvocationCounter();
    await expect(summarizeMessagesWithinBudget({
      messages,
      llmClient: { chatStream },
      model: 'target',
      summaryInputBudgetTokens: 5000,
      summaryOutputTokenLimit: 2048,
      invocations,
    })).rejects.toThrow('provider authentication failed');
    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(invocations.used).toBe(1);
  });

  it('surfaces yielded Provider errors without splitting or retrying', async () => {
    const chatStream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
      yield { type: 'error', error: new Error('stream failed') };
    });
    const invocations = new SummaryInvocationCounter();
    await expect(summarizeMessagesWithinBudget({
      messages,
      llmClient: { chatStream },
      model: 'target',
      summaryInputBudgetTokens: 5000,
      summaryOutputTokenLimit: 2048,
      invocations,
    })).rejects.toThrow('stream failed');
    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(invocations.used).toBe(1);
  });

  it('does not retry empty or length-truncated output as though it were a size error', async () => {
    for (const scenario of [
      { events: [END], code: 'empty-output' as const },
      {
        events: [
          { type: 'text_delta', text: 'partial output' },
          { type: 'message_end', stopReason: 'max_tokens', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
        code: 'output-truncated' as const,
      },
      {
        events: [{ type: 'message_end', stopReason: 'length', usage: { inputTokens: 1, outputTokens: 1 } }],
        code: 'output-truncated' as const,
      },
    ]) {
      const chatStream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
        for (const event of scenario.events) yield event as ModelStreamEvent;
      });
      const invocations = new SummaryInvocationCounter();
      await expectWorkError(summarizeMessagesWithinBudget({
        messages,
        llmClient: { chatStream },
        model: 'target',
        summaryInputBudgetTokens: 5000,
        summaryOutputTokenLimit: 64,
        invocations,
      }), scenario.code);
      expect(chatStream).toHaveBeenCalledTimes(1);
      expect(invocations.used).toBe(1);
    }
  });

  it('stops before any further call when the shared Root Turn allowance is exhausted', async () => {
    const requests: ModelInvocationRequest[] = [];
    const llmClient = {
      async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        yield { type: 'text_delta', text: 'Summary.' };
        yield END;
      },
    };
    const invocations = new SummaryInvocationCounter(2);
    for (let attempt = 0; attempt < 2; attempt++) {
      await summarizeMessagesWithinBudget({
        messages,
        llmClient,
        model: 'target',
        summaryInputBudgetTokens: 5000,
        summaryOutputTokenLimit: 2048,
        invocations,
      });
    }
    expect(requests).toHaveLength(2);
    await expectWorkError(summarizeMessagesWithinBudget({
      messages,
      llmClient,
      model: 'target',
      summaryInputBudgetTokens: 5000,
      summaryOutputTokenLimit: 2048,
      invocations,
    }), 'invocation-limit');
    expect(requests).toHaveLength(2);
    expect(invocations.used).toBe(2);
  });

  it('rejects non-positive capacities or output bounds before invoking the model', async () => {
    const chatStream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
      yield { type: 'text_delta', text: 'Should not run.' };
      yield END;
    });
    for (const capacities of [
      { summaryInputBudgetTokens: 0, summaryOutputTokenLimit: 2048 },
      { summaryInputBudgetTokens: 5000, summaryOutputTokenLimit: 0 },
    ]) {
      const invocations = new SummaryInvocationCounter();
      await expectWorkError(summarizeMessagesWithinBudget({
        messages,
        llmClient: { chatStream },
        model: 'target',
        invocations,
        ...capacities,
      }), 'invalid-summary-budget');
      expect(invocations.used).toBe(0);
    }
    expect(chatStream).not.toHaveBeenCalled();
  });
});

describe('summary work Abort', () => {
  it('does not invoke the model when already aborted', async () => {
    const chatStream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
      yield END;
    });
    const controller = new AbortController();
    controller.abort();
    const invocations = new SummaryInvocationCounter();
    await expect(summarizeMessagesWithinBudget({
      messages,
      llmClient: { chatStream },
      model: 'target',
      signal: controller.signal,
      summaryInputBudgetTokens: 5000,
      summaryOutputTokenLimit: 2048,
      invocations,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(chatStream).not.toHaveBeenCalled();
    expect(invocations.used).toBe(0);
  });

  it('stops mid-stream, keeps spent accounting, and does not start a merge', async () => {
    const controller = new AbortController();
    const requests: ModelInvocationRequest[] = [];
    const llmClient = {
      async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        yield { type: 'text_delta', text: 'half' };
        controller.abort();
        yield END;
      },
    };
    const invocations = new SummaryInvocationCounter();
    await expect(summarizeMessagesWithinBudget({
      messages,
      llmClient,
      model: 'target',
      signal: controller.signal,
      summaryInputBudgetTokens: 5000,
      summaryOutputTokenLimit: 2048,
      invocations,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toHaveLength(1);
    expect(invocations.used).toBe(1);
  });
});
