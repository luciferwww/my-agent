import { describe, expect, it } from 'vitest';
import type { ChatContentBlock, ChatMessage } from '../../model-invocation/index.js';
import { estimatePromptTokens } from './token-estimation.js';
import {
  CompactionPlanError,
  buildChunkSummaryPrompt,
  buildMergeSummaryPrompt,
  chunkSummaryInput,
  estimateSummaryRequestTokens,
  isCompactionSummaryMessage,
  planCompactionRetention,
  planSummaryMergeRound,
  serializeMessagesForSummary,
  verifyCompactionCandidate,
  wrapCompactionSummary,
} from './compaction-plan.js';

const user = (content: string): ChatMessage => ({ role: 'user', content });
const assistant = (content: string): ChatMessage => ({ role: 'assistant', content });

function expectPlanError(callback: () => unknown, code: CompactionPlanError['code']): CompactionPlanError {
  let caught: unknown;
  try {
    callback();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CompactionPlanError);
  expect((caught as CompactionPlanError).code).toBe(code);
  return caught as CompactionPlanError;
}

describe('compaction text projection', () => {
  it('labels prior summaries and host facts and keeps the existing concise Tool preview', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: wrapCompactionSummary('Earlier work') },
      user('Question'),
      { role: 'user', origin: 'host', content: '<host_task_completion>done</host_task_completion>' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', status: 'complete', text: 'hidden reasoning' } as ChatContentBlock,
          { type: 'text', text: 'Checking' },
          { type: 'tool_use', id: 'call-1', name: 'search', input: { secret: 'do not project input' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-1', content: `HEAD${'x'.repeat(600)}`, status: 'success' }],
      },
      {
        role: 'user',
        content: [{
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
          dimensions: { width: 29, height: 28 },
        }],
      },
    ];

    const projected = serializeMessagesForSummary(messages);

    expect(projected).toContain('[Prior Summary]: Earlier work');
    expect(projected).not.toContain('[User]: [Previous conversation summary]');
    expect(projected).toContain('[Host Tool Completion]: <host_task_completion>done');
    expect(projected).toContain('[Assistant]: Checking');
    expect(projected).toContain('[Tool Use]: search');
    expect(projected).not.toContain('do not project input');
    expect(projected).toContain(`[Tool Result]: HEAD${'x'.repeat(496)}...[truncated]`);
    expect(projected).not.toContain(`${'x'.repeat(500)}`);
    expect(projected).toContain('[Image]: media_type=image/png, ~2 tokens');
    expect(projected).not.toContain('hidden reasoning');
    expect(isCompactionSummaryMessage(messages[0]!)).toBe(true);
    expect(isCompactionSummaryMessage(user('ordinary'))).toBe(false);
  });
});

describe('ordered summary chunks', () => {
  it('covers the entire projection without truncation and fits every chunk before output allowance', () => {
    const conversation = Array.from({ length: 40 }, (_, index) =>
      `Record ${index}: important decision and context ${'界'.repeat(8)}`).join('\n\n');
    const instructionOnly = estimateSummaryRequestTokens(buildChunkSummaryPrompt('', 'Preserve identifiers.'));
    const budget = instructionOnly + 35;
    const chunks = chunkSummaryInput(conversation, budget, 'Preserve identifiers.');

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(conversation);
    for (const chunk of chunks) {
      expect(estimateSummaryRequestTokens(buildChunkSummaryPrompt(chunk, 'Preserve identifiers.'))).toBeLessThanOrEqual(budget);
      expect(chunk.length).toBeGreaterThan(0);
    }
  });

  it('splits a single oversized record at code-point boundaries', () => {
    const record = `[User]: ${'a'.repeat(40)}${'😀'.repeat(150)}${'b'.repeat(40)}`;
    const budget = estimateSummaryRequestTokens(buildChunkSummaryPrompt('', undefined)) + 30;
    const chunks = chunkSummaryInput(record, budget);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(record);
    for (const chunk of chunks) {
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });

  it('fails explicitly when the summary instruction itself exceeds the target-model capacity', () => {
    const instructionOnly = estimateSummaryRequestTokens(buildChunkSummaryPrompt('', undefined));
    const error = expectPlanError(
      () => chunkSummaryInput('some history', instructionOnly - 1),
      'summary-input-bound',
    );
    expect(error.message).toContain(`${instructionOnly - 1} tokens`);
    expect(chunkSummaryInput('', 0)).toEqual([]);
  });
});

describe('ordered partial-summary merge', () => {
  it('groups as many adjacent partials as fit and passes remaining singletons through', () => {
    const partials = ['A'.repeat(200), 'B'.repeat(200), 'C'.repeat(200)];
    const pairPrompt = buildMergeSummaryPrompt(partials.slice(0, 2));
    const budget = estimateSummaryRequestTokens(pairPrompt);

    expect(estimateSummaryRequestTokens(buildMergeSummaryPrompt(partials))).toBeGreaterThan(budget);
    expect(planSummaryMergeRound(partials, budget)).toEqual([
      { start: 0, end: 2, prompt: pairPrompt },
      { start: 2, end: 3, passThrough: partials[2] },
    ]);
  });

  it('fails instead of resubmitting an identical rejection when no pair can make progress', () => {
    const partials = ['A'.repeat(400), 'B'.repeat(400)];
    const single = estimateSummaryRequestTokens(buildMergeSummaryPrompt([partials[0]!]));
    expect(estimateSummaryRequestTokens(buildMergeSummaryPrompt(partials))).toBeGreaterThan(single);
    expectPlanError(() => planSummaryMergeRound(partials, single), 'summary-merge-no-progress');
    expect(planSummaryMergeRound(['only'], 0)).toEqual([]);
  });

  it('fails when an individual partial cannot fit even before merging', () => {
    expectPlanError(() => planSummaryMergeRound(['oversized', 'other'], 1), 'summary-input-bound');
  });
});

describe('budget-driven retention planning', () => {
  const history: ChatMessage[] = [
    user('old question'),
    assistant('old answer'),
    user('middle question'),
    assistant('middle answer'),
    user('recent question'),
    assistant('recent answer'),
  ];
  const generous = 100_000;

  it('keeps the most recent complete turns up to keepRecentTurns', () => {
    const plan = planCompactionRetention({
      messages: history,
      keepRecentTurns: 1,
      mainBudgetTokens: generous,
      summaryOutputAllowance: 2048,
    });

    expect(plan.keptRecentTurns).toBe(1);
    expect(plan.toSummarize).toEqual(history.slice(0, 4));
    expect(plan.toKeep).toEqual(history.slice(4));
    expect(plan.tokensBefore).toBeGreaterThan(0);
    expect(plan.plannedTokens).toBeLessThanOrEqual(generous);
    expect(plan.plannedSummaryOutputTokens).toBe(2048);
  });

  it('reduces the recent tail as needed and can plan zero retained eligible turns', () => {
    const emptyBase = estimatePromptTokens({
      messages: [{ role: 'user', content: wrapCompactionSummary('') }],
    });
    const plan = planCompactionRetention({
      messages: history,
      keepRecentTurns: 3,
      mainBudgetTokens: emptyBase + 10,
      summaryOutputAllowance: 2048,
    });

    expect(plan.keptRecentTurns).toBe(0);
    expect(plan.toSummarize).toEqual(history);
    expect(plan.toKeep).toEqual([]);
    expect(plan.plannedSummaryOutputTokens).toBe(10);
    expect(plan.plannedTokens).toBe(emptyBase + 10);
  });

  it('tightens the final summary output bound to positive main-model room', () => {
    const keepOneBase = estimatePromptTokens({ messages: [user(wrapCompactionSummary('')), ...history.slice(4)] });
    const plan = planCompactionRetention({
      messages: history,
      keepRecentTurns: 1,
      mainBudgetTokens: keepOneBase + 256,
      summaryOutputAllowance: 2048,
    });

    expect(plan.keptRecentTurns).toBe(1);
    expect(plan.plannedSummaryOutputTokens).toBe(256);
    expect(plan.plannedTokens).toBe(keepOneBase + 256);
  });

  it('never moves protected pending input into the summarized prefix', () => {
    const plan = planCompactionRetention({
      messages: history,
      protectedMessageIndexes: [4, 5],
      keepRecentTurns: 1,
      mainBudgetTokens: generous,
      summaryOutputAllowance: 2048,
    });

    expect(plan.toSummarize).toEqual(history.slice(0, 2));
    expect(plan.toKeep).toEqual(history.slice(2));
    expect(plan.keptRecentTurns).toBe(1);
    expect(plan.toSummarize).not.toContain(history[4]);
  });

  it('treats one Tool call, its result, and the following answer as one indivisible unit', () => {
    const toolUse: ChatMessage = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking' },
        { type: 'tool_use', id: 'call-1', name: 'lookup', input: {} },
      ],
    };
    const toolResult: ChatMessage = {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'found', status: 'success' }],
    };
    const messages = [user('first'), toolUse, toolResult, assistant('first complete answer'), user('second'), assistant('second answer')];
    const keepSecond = estimatePromptTokens({ messages: [user(wrapCompactionSummary('')), ...messages.slice(4)] });
    const plan = planCompactionRetention({
      messages,
      keepRecentTurns: 2,
      mainBudgetTokens: keepSecond + 128,
      summaryOutputAllowance: 2048,
    });

    expect(plan.keptRecentTurns).toBe(1);
    expect(plan.toSummarize).toEqual(messages.slice(0, 4));
    expect(plan.toKeep).toEqual(messages.slice(4));
    expect(plan.toSummarize[1]).toBe(toolUse);
    expect(plan.toSummarize[2]).toBe(toolResult);
  });

  it('folds the previous summary with old history and labels it separately from new turns', () => {
    const messages = [user(wrapCompactionSummary('Earlier summary')), ...history];
    const plan = planCompactionRetention({
      messages,
      keepRecentTurns: 1,
      mainBudgetTokens: generous,
      summaryOutputAllowance: 2048,
    });

    expect(plan.toSummarize[0]).toBe(messages[0]);
    expect(plan.toSummarize.slice(1)).toEqual(history.slice(0, 4));
    expect(plan.toKeep).toEqual(history.slice(4));
    expect(serializeMessagesForSummary(plan.toSummarize)).toContain('[Prior Summary]: Earlier summary');
  });

  it('fails before summary work when fixed prompt and protected input leave no positive summary room', () => {
    const error = expectPlanError(() => planCompactionRetention({
      messages: history,
      protectedMessageIndexes: [4, 5],
      currentPrompt: 'pending '.repeat(5000),
      keepRecentTurns: 1,
      mainBudgetTokens: 100,
      summaryOutputAllowance: 2048,
      systemPrompt: 'system',
    }), 'protected-input-fit');

    expect(error.message).toContain('100 tokens');
    expect(error.message).toContain('about');
  });

  it('rejects a conversation with no eligible foldable history', () => {
    expectPlanError(() => planCompactionRetention({
      messages: [user('only current'), assistant('only answer')],
      protectedMessageIndexes: [0, 1],
      keepRecentTurns: 1,
      mainBudgetTokens: generous,
      summaryOutputAllowance: 2048,
    }), 'no-eligible-history');
    expectPlanError(() => planCompactionRetention({
      messages: [user(wrapCompactionSummary('already summarized'))],
      keepRecentTurns: 1,
      mainBudgetTokens: generous,
      summaryOutputAllowance: 2048,
    }), 'no-eligible-history');
  });
});

describe('actual candidate verification', () => {
  const original: ChatMessage[] = [user('O'.repeat(8000)), assistant('older answer'), user('recent'), assistant('recent answer')];
  const retained = original.slice(2);

  it('accepts a summary whose actual composed prompt fits and is strictly smaller', () => {
    const result = verifyCompactionCandidate({
      originalMessages: original,
      retainedMessages: retained,
      summary: 'Short accurate summary.',
      mainBudgetTokens: 1000,
      currentPrompt: 'pending input',
    });

    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.tokensBefore).toBeGreaterThan(result.tokensAfter);
    expect(result.tokensAfter).toBeLessThanOrEqual(1000);
  });

  it('reports verbose summaries that exceed the main budget or fail to shrink', () => {
    const tooLarge = verifyCompactionCandidate({
      originalMessages: original,
      retainedMessages: retained,
      summary: 'V'.repeat(4000),
      mainBudgetTokens: 500,
    });
    expect(tooLarge.failures).toEqual(['exceeds-main-budget']);

    const notSmaller = verifyCompactionCandidate({
      originalMessages: original,
      retainedMessages: retained,
      summary: 'V'.repeat(10000),
      mainBudgetTokens: 1_000_000,
    });
    expect(notSmaller.failures).toEqual(['not-smaller']);
  });

  it('rejects empty summaries even when their wrapper would fit', () => {
    const result = verifyCompactionCandidate({
      originalMessages: original,
      retainedMessages: retained,
      summary: '  ',
      mainBudgetTokens: 1000,
    });
    expect(result).toMatchObject({ ok: false, failures: ['empty-summary'] });
  });
});
