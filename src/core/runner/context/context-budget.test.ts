import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '../../model-invocation/index.js';
import { capturePromptSnapshot, checkContextBudget } from './context-budget.js';
import { estimatePromptTokens } from './token-estimation.js';

describe('context-budget', () => {
  const inputBudgetTokens = 1000;
  const baseConfig = {
    toolResultHeadChars: 200,
    toolResultTailChars: 100,
  };

  it('returns fits when messages are within budget', () => {
    // 小消息，远低于 1000 available tokens
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hello' },
    ];
    const result = checkContextBudget({ messages, config: baseConfig, inputBudgetTokens });

    expect(result.route).toBe('fits');
    expect(result.overflowTokens).toBe(0);
    expect(result.availableTokens).toBe(1000);
  });

  it('returns compact when messages exceed budget', () => {
    // 大量内容，超出 1000 available tokens，且无 tool result 可裁剪 → compact
    const messages: ChatMessage[] = [
      { role: 'user', content: 'a'.repeat(4000) },
    ];
    const result = checkContextBudget({ messages, config: baseConfig, inputBudgetTokens });

    expect(result.route).toBe('compact');
    expect(result.overflowTokens).toBeGreaterThan(0);
    expect(result.estimatedTokens).toBeGreaterThan(result.availableTokens);
  });

  it('includes system prompt in token estimation', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi' },
    ];
    const withoutSystem = checkContextBudget({ messages, config: baseConfig, inputBudgetTokens });
    const withSystem = checkContextBudget({
      messages,
      systemPrompt: 'a'.repeat(4000),
      config: baseConfig,
      inputBudgetTokens,
    });

    expect(withSystem.estimatedTokens).toBeGreaterThan(withoutSystem.estimatedTokens);
    const withTools = checkContextBudget({
      messages,
      tools: [{ name: 'lookup', description: 'a'.repeat(4000), inputSchema: { type: 'object' } }],
      config: baseConfig,
      inputBudgetTokens,
    });
    expect(withTools.route).toBe('compact');
    expect(withTools.estimatedTokens).toBeGreaterThan(withoutSystem.estimatedTokens);
  });

  it('uses measured input for covered Thinking and estimates only the uncovered tail', () => {
    const covered: ChatMessage[] = [{
      role: 'assistant',
      content: [{
        type: 'thinking',
        id: 'old-thinking',
        status: 'complete',
        text: 'a'.repeat(8000),
        replay: { format: 'provider.reasoning.v1', payload: { opaque: 'state' } },
      }],
    }];
    const systemPrompt = 'system';
    const tools = [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object' } }];
    const tail: ChatMessage = { role: 'user', content: 'next'.repeat(100) };
    const result = checkContextBudget({
      messages: [...covered, tail],
      systemPrompt,
      tools,
      currentPrompt: 'continue',
      usageAnchor: { prompt: capturePromptSnapshot({ messages: covered, systemPrompt, tools }), inputTokens: 120 },
      config: baseConfig,
      inputBudgetTokens,
    });

    expect(result.route).toBe('fits');
    expect(result.estimateSource).toBe('usage');
    expect(result.estimatedTokens).toBe(120 + estimatePromptTokens({ messages: [tail], currentPrompt: 'continue' }));
  });

  it('compacts when measured input exceeds the budget even though text estimation fits', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'short but token-dense input' }];
    const result = checkContextBudget({
      messages,
      usageAnchor: { prompt: capturePromptSnapshot({ messages }), inputTokens: 1200 },
      config: baseConfig,
      inputBudgetTokens,
    });

    expect(result.route).toBe('compact');
    expect(result.estimateSource).toBe('usage');
    expect(result.estimatedTokens).toBe(1200);
  });

  it.each(['messages', 'system', 'tools', 'source', 'missing usage'])(
    'does not reuse measured input after a covered request changes: %s',
    (change) => {
      const messages: ChatMessage[] = [{
        role: 'assistant',
        content: [{
          type: 'thinking',
          id: 'old-thinking',
          status: 'complete',
          text: 'old',
          replay: { format: 'provider.reasoning.v1', payload: { opaque: 'state' } },
        }],
      }];
      const usageAnchor = {
        prompt: capturePromptSnapshot({ messages, systemPrompt: 'system' }),
        inputTokens: change === 'missing usage' ? 0 : 100,
      };
      const firstMessage = messages[0]!;
      if (change === 'messages' && Array.isArray(firstMessage.content)) {
        firstMessage.content.push({ type: 'text', text: 'changed history' });
      } else if (change === 'source') {
        firstMessage.invocation = {
          id: 'changed-source',
          source: {
            providerId: 'other', connectionId: 'other', requestModelId: 'other', wireProtocol: 'openai-responses',
          },
          completion: { status: 'complete', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 1 } },
        };
      }
      const result = checkContextBudget({
        messages,
        systemPrompt: change === 'system' ? 'different system' : 'system',
        tools: change === 'tools' ? [{ name: 'lookup', description: '', inputSchema: {} }] : [],
        usageAnchor,
        config: baseConfig,
        inputBudgetTokens,
      });

      expect(result.route).toBe('fits');
      expect(result.estimateSource).toBe('heuristic');
    },
  );

  it('uses the supplied input budget without another reserve subtraction', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hello' },
    ];
    const result = checkContextBudget({ messages, config: baseConfig, inputBudgetTokens });

    expect(result.availableTokens).toBe(1000);
    expect(result.route).toBe('fits');
  });

  it('handles edge case where available tokens is zero', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hello' },
    ];
    const result = checkContextBudget({ messages, config: baseConfig, inputBudgetTokens: 0 });

    expect(result.availableTokens).toBe(0);
    expect(result.route).toBe('compact');
  });

  it('returns correct overflow amount', () => {
    // 精确控制：2000 chars → 500 raw tokens → 600 with safety margin
    // available = 1000 → fits
    const fitsMessages: ChatMessage[] = [
      { role: 'user', content: 'a'.repeat(2000) },
    ];
    const fitsResult = checkContextBudget({ messages: fitsMessages, config: baseConfig, inputBudgetTokens });
    expect(fitsResult.route).toBe('fits');

    // 4000 chars → 1000 raw + 4 overhead → ~1205 with safety margin
    // available = 1000 → overflow ≈ 205
    const overflowMessages: ChatMessage[] = [
      { role: 'user', content: 'a'.repeat(4000) },
    ];
    const overflowResult = checkContextBudget({ messages: overflowMessages, config: baseConfig, inputBudgetTokens });
    expect(overflowResult.route).toBe('compact');
    expect(overflowResult.overflowTokens).toBe(overflowResult.estimatedTokens - overflowResult.availableTokens);
  });

  it('routes to truncate_tool_results_only when tool results cover overflow', () => {
    // 数值推导：
    // inputBudgetTokens = availableTokens = 10000
    // tool result = 50000 chars → rawTokens ≈ 12515 → estimatedTokens ≈ 15018
    // overflowTokens = 5218, overflowChars = 20872
    // truncateOnlyThreshold = max(20872+2048, ceil(20872×1.5)) = max(22920, 31308) = 31308
    // aggregateBudgetChars = 10000×4×0.3 = 12000
    // reducibleChars = min(50000-12000, 50000-300) = min(38000, 49700) = 38000
    // 38000 >= 31308 → truncate_tool_results_only
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tu_1',
          content: 'x'.repeat(50_000),
          status: 'success',
        }],
      },
    ];
    const result = checkContextBudget({
      messages,
      config: { toolResultHeadChars: 200, toolResultTailChars: 100 },
      inputBudgetTokens: 10_000,
    });

    expect(result.reducibleChars).toBeGreaterThan(0);
    expect(result.route).toBe('truncate_tool_results_only');
  });

  it('charges uncovered Provider replay on top of measured input', () => {
    const tail: ChatMessage = {
      role: 'assistant',
      content: [{
        type: 'thinking',
        id: 'invocation-1:thinking-0',
        status: 'complete',
        text: 'short summary',
        replay: { format: 'provider.reasoning.v1', payload: { opaque: 's'.repeat(3000) } },
      }],
    };
    const result = checkContextBudget({
      messages: [tail],
      usageAnchor: { prompt: capturePromptSnapshot({ messages: [] }), inputTokens: 100 },
      config: baseConfig,
      inputBudgetTokens,
    });

    expect(result.estimateSource).toBe('usage');
    expect(result.estimatedTokens).toBe(100 + estimatePromptTokens({ messages: [tail] }));
    expect(result.route).toBe('compact');
  });

  it('routes over-budget complete Provider replay through normal Compaction', () => {
    const messages: ChatMessage[] = [{
      role: 'assistant',
      content: [{
        type: 'thinking',
        id: 'invocation-1:thinking-0',
        status: 'complete',
        text: 'short summary',
        replay: { format: 'provider.reasoning.v1', payload: { opaque: 's'.repeat(6000) } },
      }],
    }];
    const overBudget = checkContextBudget({
      messages,
      config: baseConfig,
      inputBudgetTokens,
    });

    expect(overBudget.estimateSource).toBe('heuristic');
    expect(overBudget.estimatedTokens).toBe(estimatePromptTokens({ messages }));
    expect(overBudget.estimatedTokens).toBeGreaterThan(inputBudgetTokens);
    expect(overBudget.route).toBe('compact');
    expect(checkContextBudget({
      messages,
      config: baseConfig,
      inputBudgetTokens: 10_000,
    }).route).toBe('fits');
  });
});
