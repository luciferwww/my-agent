import { describe, it, expect, vi } from 'vitest';
import type { ChatMessage } from '../../model-invocation/index.js';
import { ContextOverflowError } from '../../model-invocation/index.js';
import {
  compactMessages,
  CompactionVerificationError,
  type CompactionBudgetContext,
} from './compaction.js';
import { CompactionPlanError, wrapCompactionSummary } from './compaction-plan.js';
import { estimatePromptTokens } from './token-estimation.js';
import { SummaryInvocationCounter, SummaryWorkError } from './summary-work.js';
import type { CompactionConfig } from '../compaction-config.js';

// ── 测试用常量 ────────────────────────────────────────────

function testBudget(): CompactionBudgetContext {
  return {
    mainBudgetTokens: 1_000_000,
    summaryInputBudgetTokens: 1_000_000,
    summaryOutputTokenLimit: 2048,
    invocations: new SummaryInvocationCounter(),
  };
}

const BASE_CONFIG: CompactionConfig = {
  enabled: true,
  reserveTokens: 20_000,
  keepRecentTurns: 2,
  toolResultContextShare: 0.5,
  toolResultHeadChars: 10_000,
  toolResultTailChars: 5_000,
  timeoutSeconds: 300,
};

/** 构造一条普通用户消息（非 tool_result） */
function userMsg(content: string): ChatMessage {
  return { role: 'user', content };
}

/** 构造一条 assistant 纯文本消息 */
function assistantMsg(content: string): ChatMessage {
  return { role: 'assistant', content: [{ type: 'text', text: content }] };
}

// ── compactMessages ───────────────────────────────────────

describe('compactMessages', () => {
  /** 构建一个简单的 mock LLM client（总是返回固定摘要文本） */
  function makeMockLLMClient(summaryText: string) {
    return {
      chatStream: vi.fn().mockImplementation(async function* () {
        yield { type: 'text_delta', text: summaryText };
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20 } };
      }),
    };
  }

  /** 构建一个总是抛出错误的 mock LLM client（用于测试降级） */
  function makeFailingLLMClient() {
    return {
      chatStream: vi.fn().mockImplementation(async function* () {
        throw new Error('LLM service unavailable');
        yield; // TypeScript 需要 generator 函数有 yield
      }),
    };
  }

  it('returns compacted messages with summary + kept messages', async () => {
    const messages: ChatMessage[] = [
      userMsg('turn 1 '.repeat(100)), assistantMsg('reply 1 '.repeat(100)),
      userMsg('turn 2'), assistantMsg('reply 2'),
      userMsg('turn 3'), assistantMsg('reply 3'),
    ];

    const llmClient = makeMockLLMClient('Summary of turns 1 and 2.');
    const result = await compactMessages({
      messages,
      config: BASE_CONFIG,  // keepRecentTurns=2
      llmClient: llmClient as any,
      model: 'claude-test',
      trigger: 'preemptive',
      budget: testBudget(),
    });

    // 结果消息：[摘要消息, turn 2 及之后的消息（共 4 条）]
    expect(result.messages).toHaveLength(5);
    expect((result.messages[0] as any).content).toContain('[Previous conversation summary]');
    expect((result.messages[0] as any).content).toContain('Summary of turns 1 and 2.');
    expect(llmClient.chatStream).toHaveBeenCalledWith(
      expect.not.objectContaining({ maxTokens: expect.anything() }),
    );
  });

  it('stats reflect tokensBefore > tokensAfter after compression', async () => {
    // 构造足够多的消息使压缩前后有差异
    const messages: ChatMessage[] = Array.from({ length: 10 }, (_, i) =>
      i % 2 === 0 ? userMsg(`turn ${i / 2 + 1}`) : assistantMsg(`reply ${Math.floor(i / 2) + 1}`),
    );

    const llmClient = makeMockLLMClient('Compressed summary.');
    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 2 },
      llmClient: llmClient as any,
      model: 'claude-test',
      trigger: 'overflow',
      budget: testBudget(),
    });

    expect(result.stats.tokensBefore).toBeGreaterThan(0);
    expect(result.stats.tokensAfter).toBeGreaterThan(0);
    expect(result.stats.tokensBefore).toBeGreaterThan(result.stats.tokensAfter);
    expect(result.stats.trigger).toBe('overflow');
  });

  it('records droppedMessages count correctly', async () => {
    const messages: ChatMessage[] = [
      userMsg('turn 1 '.repeat(100)), assistantMsg('reply 1 '.repeat(100)),
      userMsg('turn 2'), assistantMsg('reply 2'),
    ];

    const llmClient = makeMockLLMClient('Short summary.');
    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient: llmClient as any,
      model: 'claude-test',
      trigger: 'preemptive',
      budget: testBudget(),
    });

    expect(result.stats.droppedMessages).toBe(2); // turn 1 + reply 1
  });

  it('passes the session ID and the computed explicit summary output bound', async () => {
    const messages: ChatMessage[] = [
      userMsg('turn 1 '.repeat(100)), assistantMsg('reply 1 '.repeat(100)),
      userMsg('turn 2'), assistantMsg('reply 2'),
    ];
    let capturedLimit: number | undefined;
    let capturedSession: string | undefined;
    const llmClient = {
      async *chatStream(request: { outputTokenLimit?: number; sessionId?: string }) {
        capturedLimit = request.outputTokenLimit;
        capturedSession = request.sessionId;
        yield { type: 'text_delta', text: 'Summary.' };
      },
    };

    await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient: llmClient as any,
      model: 'claude-test',
      sessionId: 'summary-session',
      trigger: 'preemptive',
      budget: testBudget(),
    });

    expect(capturedLimit).toBe(2048);
    expect(capturedSession).toBe('summary-session');
  });

  it('falls back to placeholder summary when LLM fails', async () => {
    const messages: ChatMessage[] = [
      userMsg('turn 1 '.repeat(100)), assistantMsg('reply 1 '.repeat(100)),
      userMsg('turn 2'), assistantMsg('reply 2'),
    ];

    const llmClient = makeFailingLLMClient();
    // LLM 调用失败时，不应抛出错误，而是降级为兜底文本
    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient: llmClient as any,
      model: 'claude-test',
      trigger: 'overflow',
      budget: testBudget(),
    });

    expect(result.messages[0]).toBeDefined();
    const summaryContent = (result.messages[0] as any).content as string;
    // 兜底文本包含消息条数描述
    expect(summaryContent).toContain('[Conversation summary unavailable');
    expect(summaryContent).toContain('messages');
  });

  it('throws when there are not enough messages to compress', async () => {
    // keepRecentTurns=5 但只有 2 条消息 → toCompress 为空 → 抛出
    const messages: ChatMessage[] = [
      userMsg('only turn'),
      assistantMsg('only reply'),
    ];

    const llmClient = makeMockLLMClient('should not be called');
    await expect(
      compactMessages({
        messages,
        config: { ...BASE_CONFIG, keepRecentTurns: 5 },
        llmClient: llmClient as any,
        model: 'claude-test',
        trigger: 'preemptive',
        budget: { ...testBudget(), protectedMessageIndexes: [0, 1] },
      }),
    ).rejects.toThrow('Cannot compact');
  });

  it('record has correct type and trigger', async () => {
    const messages: ChatMessage[] = [
      userMsg('turn 1 '.repeat(100)), assistantMsg('reply 1 '.repeat(100)),
      userMsg('turn 2'), assistantMsg('reply 2'),
    ];

    const llmClient = makeMockLLMClient('Summary.');
    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient: llmClient as any,
      model: 'claude-test',
      trigger: 'manual',
      budget: testBudget(),
    });

    expect(result.record.type).toBe('compaction');
    expect(result.record.trigger).toBe('manual');
    expect(result.record.summary).toBe('Summary.');
    expect(result.record.id).toBeTruthy();
    expect(result.record.timestamp).toBeTruthy();
  });

  it('dehydrates image blocks in summary prompt (no base64; patch-formula token estimate)', async () => {
    // Capture the summary prompt sent to the LLM.
    let capturedPrompt = '';
    const llmClient = {
      chatStream: vi.fn().mockImplementation(async function* (params: { messages: ChatMessage[] }) {
        capturedPrompt = params.messages[0]!.content as string;
        yield { type: 'text_delta', text: 'Summary.' };
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      }),
    };

    const BIG_BASE64 = 'AAAA'.repeat(500); // 2000 chars — must NOT appear in prompt
    const imageMsg: ChatMessage = {
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: BIG_BASE64 },
          dimensions: { width: 200, height: 200 },
        },
      ],
    };
    const originalImageBlock = (imageMsg.content as any[])[0];

    const messages: ChatMessage[] = [
      userMsg('turn 1'),
      imageMsg,
      userMsg('turn 2'), assistantMsg('reply 2'),
    ];

    await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient: llmClient as any,
      model: 'claude-test',
      trigger: 'preemptive',
      budget: testBudget(),
    });

    // ceil(200/28) * ceil(200/28) = 8 * 8 = 64
    expect(capturedPrompt).toContain('[Image]: media_type=image/png, ~64 tokens');
    expect(capturedPrompt).not.toContain(BIG_BASE64);

    // Input message not mutated.
    expect((imageMsg.content as any[])[0]).toBe(originalImageBlock);
    expect(originalImageBlock.source.data).toBe(BIG_BASE64);
    expect(originalImageBlock.dimensions).toEqual({ width: 200, height: 200 });
  });

  it('silently skips unknown / incomplete blocks in summary prompt', async () => {
    let capturedPrompt = '';
    const llmClient = {
      chatStream: vi.fn().mockImplementation(async function* (params: { messages: ChatMessage[] }) {
        capturedPrompt = params.messages[0]!.content as string;
        yield { type: 'text_delta', text: 'Summary.' };
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      }),
    };

    const messages: ChatMessage[] = [
      userMsg('turn 1 '.repeat(100)),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: `hello ${'context '.repeat(100)}` },
          // Unknown block type — must be silently skipped, no throw.
          { type: 'mystery' } as any,
          // tool_result with falsy content — falsy guard skips it (no throw).
          { type: 'tool_result', tool_use_id: 'x', content: '' } as any,
        ],
      },
      userMsg('turn 2'), assistantMsg('reply 2'),
      userMsg('turn 3'), assistantMsg('reply 3'),
    ];

    await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient: llmClient as any,
      model: 'claude-test',
      trigger: 'preemptive',
      budget: testBudget(),
    });

    expect(capturedPrompt).toContain('hello');
    expect(capturedPrompt).not.toContain('mystery');
  });
});

describe('budget-aware compactMessages', () => {
  function budget(overrides: Partial<CompactionBudgetContext> = {}): CompactionBudgetContext {
    return {
      mainBudgetTokens: 10_000,
      summaryInputBudgetTokens: 5_000,
      summaryOutputTokenLimit: 2048,
      invocations: new SummaryInvocationCounter(),
      ...overrides,
    };
  }

  function clientFrom(handler: (request: { outputTokenLimit?: number; messages: ChatMessage[]; model: string }) =>
    AsyncGenerator<unknown>) {
    return {
      chatStream: vi.fn(handler),
      chat: vi.fn(async () => { throw new Error('Not used'); }),
    } as any;
  }

  it('sends one explicit output bound and verifies against the actual composed main prompt', async () => {
    const messages = [
      userMsg('old question '.repeat(30)),
      assistantMsg('old answer '.repeat(30)),
      userMsg('recent question'),
      assistantMsg('recent answer'),
    ];
    const requests: Array<{ outputTokenLimit?: number; messages: ChatMessage[]; model: string }> = [];
    const llmClient = clientFrom(async function* (request) {
      requests.push(request);
      yield { type: 'text_delta', text: 'Short verified summary.' };
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const shared = budget({ systemPrompt: 'System instructions', tools: [], currentPrompt: 'Pending input' });

    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient,
      model: 'target-model',
      trigger: 'preemptive',
      budget: shared,
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.outputTokenLimit).toBe(2048);
    expect(result.messages[0]?.content).toContain('Short verified summary.');
    expect(result.messages.slice(1)).toEqual(messages.slice(2));
    expect(result.stats.droppedMessages).toBe(2);
    expect(result.stats.tokensAfter).toBeLessThanOrEqual(10_000);
    expect(result.stats.tokensBefore).toBeGreaterThan(result.stats.tokensAfter);
    expect(shared.invocations.used).toBe(1);
  });

  it('keeps the legacy placeholder for request failures, counting the spent call', async () => {
    const messages = [
      userMsg('old question '.repeat(200)),
      assistantMsg('old answer '.repeat(200)),
      userMsg('recent question'),
      assistantMsg('recent answer'),
    ];
    const llmClient = clientFrom(async function* () {
      throw new Error('Provider request failed');
    });
    const shared = budget();

    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient,
      model: 'target-model',
      trigger: 'overflow',
      budget: shared,
    });

    expect(String(result.messages[0]?.content)).toContain('[Conversation summary unavailable.');
    expect(result.record.summary).toContain('[Conversation summary unavailable.');
    expect(shared.invocations.used).toBe(1);
  });

  it('propagates pre-call planning failures without calling the model or using fallback', async () => {
    const messages = [userMsg('protected current'), assistantMsg('protected answer')];
    const llmClient = clientFrom(async function* () {
      yield { type: 'text_delta', text: 'must not run' };
    });
    const shared = budget({ protectedMessageIndexes: [0, 1], mainBudgetTokens: 1 });

    await expect(compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient,
      model: 'target-model',
      trigger: 'preemptive',
      budget: shared,
    })).rejects.toBeInstanceOf(CompactionPlanError);
    expect(llmClient.chatStream).not.toHaveBeenCalled();
    expect(shared.invocations.used).toBe(0);
  });

  it('propagates shared allowance exhaustion instead of hiding it in the placeholder', async () => {
    const messages = [
      userMsg('old history '.repeat(200)),
      assistantMsg('old answer '.repeat(200)),
    ];
    let calls = 0;
    const llmClient = clientFrom(async function* () {
      calls++;
      throw new ContextOverflowError('summary input overflow');
    });
    const shared = budget({ invocations: new SummaryInvocationCounter(1) });

    let caught: unknown;
    try {
      await compactMessages({
        messages,
        config: { ...BASE_CONFIG, keepRecentTurns: 0 },
        llmClient,
        model: 'target-model',
        trigger: 'overflow',
        budget: shared,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SummaryWorkError);
    expect((caught as SummaryWorkError).code).toBe('invocation-limit');
    expect(calls).toBe(1);
    expect(shared.invocations.used).toBe(1);
  });

  it('fails a repeatedly verbose candidate once no tighter positive rewrite bound remains', async () => {
    const messages = [userMsg('old question '.repeat(20)), assistantMsg('old answer '.repeat(20))];
    const limits: Array<number | undefined> = [];
    const llmClient = clientFrom(async function* (request) {
      limits.push(request.outputTokenLimit);
      yield { type: 'text_delta', text: 'V'.repeat(4000) };
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const shared = budget({ mainBudgetTokens: 200, invocations: new SummaryInvocationCounter(24) });

    let caught: unknown;
    try {
      await compactMessages({
        messages,
        config: { ...BASE_CONFIG, keepRecentTurns: 0 },
        llmClient,
        model: 'target-model',
        trigger: 'preemptive',
        budget: shared,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CompactionVerificationError);
    expect((caught as CompactionVerificationError).failures).toContain('exceeds-main-budget');
    expect(limits).toHaveLength(2);
    expect(limits[0]).toBeGreaterThan(1);
    expect(limits[1]).toBe(1);
    expect(shared.invocations.used).toBe(2);
  });

  it('rewrites a rejected final summary with a tighter bound and only the prior summary as input', async () => {
    const messages = [userMsg('old question '.repeat(20)), assistantMsg('old answer '.repeat(20))];
    const requests: Array<{ outputTokenLimit?: number; messages: ChatMessage[] }> = [];
    const llmClient = clientFrom(async function* (request) {
      requests.push(request);
      yield {
        type: 'text_delta',
        text: requests.length === 1 ? 'V'.repeat(1600) : 'Tight final summary.',
      };
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const shared = budget({
      mainBudgetTokens: 200,
      summaryOutputTokenLimit: 512,
      invocations: new SummaryInvocationCounter(24),
    });

    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 0, customInstructions: 'Keep identifiers exact.' },
      llmClient,
      model: 'target-model',
      trigger: 'preemptive',
      budget: shared,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.outputTokenLimit).toBeGreaterThan(1);
    expect(requests[1]?.outputTokenLimit).toBe(1);
    const rewritePrompt = requests[1]?.messages[0]?.content;
    expect(typeof rewritePrompt).toBe('string');
    expect(String(rewritePrompt)).toContain('[Prior Summary]: VVVVV');
    expect(String(rewritePrompt)).toContain('Rewrite the prior summary into a shorter, tighter final summary.');
    expect(String(rewritePrompt)).toContain('Keep identifiers exact.');
    expect(String(rewritePrompt)).not.toContain('old question');
    expect(result.record.summary).toBe('Tight final summary.');
    expect(result.messages).toHaveLength(1);
    expect(result.stats.droppedMessages).toBe(2);
    expect(result.stats.tokensAfter).toBeLessThanOrEqual(200);
    expect(shared.invocations.used).toBe(2);
  });

  it('folds the rejected tail before rewriting, then tightens only the folded summary', async () => {
    const messages = [
      userMsg('old question '.repeat(20)),
      assistantMsg('old answer '.repeat(20)),
      userMsg('recent question'),
      assistantMsg('recent answer'),
    ];
    const requests: Array<{ outputTokenLimit?: number; messages: ChatMessage[] }> = [];
    const llmClient = clientFrom(async function* (request) {
      requests.push(request);
      yield {
        type: 'text_delta',
        text: requests.length === 1
          ? `V`.repeat(1600)
          : requests.length === 2 ? `W`.repeat(1600) : 'Condensed final summary.',
      };
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const shared = budget({
      mainBudgetTokens: 200,
      summaryOutputTokenLimit: 512,
      invocations: new SummaryInvocationCounter(24),
    });

    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 1 },
      llmClient,
      model: 'target-model',
      trigger: 'preemptive',
      budget: shared,
    });

    expect(requests).toHaveLength(3);
    const foldPrompt = String(requests[1]?.messages[0]?.content);
    expect(foldPrompt).toContain('[Prior Summary]: VVVVV');
    expect(foldPrompt).toContain('recent question');
    const rewritePrompt = String(requests[2]?.messages[0]?.content);
    expect(rewritePrompt).toContain('[Prior Summary]: WWWWW');
    expect(rewritePrompt).not.toContain('recent question');
    expect(requests[2]?.outputTokenLimit).toBe(1);
    expect(requests[2]?.outputTokenLimit).toBeLessThan(requests[1]?.outputTokenLimit ?? 0);
    expect(result.record.summary).toBe('Condensed final summary.');
    expect(result.messages).toHaveLength(1);
    expect(result.stats.droppedMessages).toBe(4);
    expect(shared.invocations.used).toBe(3);
  });

  it('counts rejected rewrites against the shared allowance and stops before another call', async () => {
    const messages = [userMsg('old question '.repeat(20)), assistantMsg('old answer '.repeat(20))];
    let calls = 0;
    const limits: Array<number | undefined> = [];
    const llmClient = clientFrom(async function* (request) {
      calls++;
      limits.push(request.outputTokenLimit);
      // Only slightly over budget: a tighter positive bound still exists.
      yield { type: 'text_delta', text: 'V'.repeat(600) };
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const shared = budget({ mainBudgetTokens: 200, invocations: new SummaryInvocationCounter(2) });

    const caught = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 0 },
      llmClient,
      model: 'target-model',
      trigger: 'preemptive',
      budget: shared,
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(SummaryWorkError);
    expect((caught as SummaryWorkError).code).toBe('invocation-limit');
    expect(calls).toBe(2);
    expect(limits[1]).toBeGreaterThan(1);
    expect(limits[1]).toBeLessThan(limits[0] ?? 0);
    expect(shared.invocations.used).toBe(2);
    expect(shared.invocations.remaining).toBe(0);
  });

  it('folds a rejected verbose summary together with the next tail turn, then verifies the shorter result', async () => {
    const messages = [
      userMsg('a'.repeat(200)),
      assistantMsg('b'.repeat(200)),
      userMsg('c'.repeat(200)),
      assistantMsg('d'.repeat(200)),
      userMsg('e'.repeat(100)),
      assistantMsg('f'.repeat(100)),
    ];
    const emptyWrapper: ChatMessage = { role: 'user', content: wrapCompactionSummary('') };
    const keepTwoBase = estimatePromptTokens({ messages: [emptyWrapper, ...messages.slice(2)] });
    const mainBudgetTokens = keepTwoBase + 180;
    const requests: Array<{ outputTokenLimit?: number; messages: ChatMessage[] }> = [];
    const llmClient = clientFrom(async function* (request) {
      requests.push(request);
      yield {
        type: 'text_delta',
        text: requests.length === 1 ? `V`.repeat(1600) : 'Tight final summary.',
      };
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const shared = budget({ mainBudgetTokens, summaryInputBudgetTokens: 5000 });

    const result = await compactMessages({
      messages,
      config: { ...BASE_CONFIG, keepRecentTurns: 2 },
      llmClient,
      model: 'target-model',
      trigger: 'preemptive',
      budget: shared,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.outputTokenLimit).toBe(180);
    const secondPrompt = requests[1]?.messages[0]?.content;
    expect(typeof secondPrompt).toBe('string');
    expect(String(secondPrompt)).toContain('[Prior Summary]: VVVVV');
    // The fold adds the next retained complete turn, not the original prefix.
    expect(String(secondPrompt)).toContain('c'.repeat(200));
    expect(String(secondPrompt)).toContain('d'.repeat(200));
    expect(String(secondPrompt)).not.toContain('a'.repeat(200));
    expect(String(secondPrompt)).not.toContain('e'.repeat(100));
    expect(result.record.summary).toBe('Tight final summary.');
    expect(result.messages).toHaveLength(3);
    expect(result.messages.slice(1)).toEqual(messages.slice(4));
    expect(result.stats.droppedMessages).toBe(4);
    expect(shared.invocations.used).toBe(2);
  });
});
