/**
 * Token 估算工具。
 *
 * chars/4 is a heuristic, not a model tokenizer. Complete Thinking replay is
 * opaque, so it receives a denser conservative character estimate. The safety
 * margin cannot guarantee a fit, especially for dense text or media.
 *
 * 参考 OpenClaw compaction.ts 中的 estimateTokens / SAFETY_MARGIN 设计。
 */

import type { ChatMessage, ChatContentBlock, ChatToolDefinition } from '../../model-invocation/index.js';
import { renderExecutionAcceptedReceipt } from '../../model-invocation/index.js';

// ── 常量 ────────────────────────────────────────────────────

/** 安全边际：补偿 chars/4 对多字节字符、特殊 token、序列化开销的低估 */
export const SAFETY_MARGIN = 1.2;

/** 每条消息的固定开销（role 标签、格式化 token 等） */
const MESSAGE_OVERHEAD_TOKENS = 4;

/**
 * Anthropic 图像 patch 边长（像素）。token = ceil(w/28) * ceil(h/28)。
 * TODO: provider 化时迁到 compaction config。export 供 compaction dehydrate 复用。
 */
export const ANTHROPIC_PATCH_SIZE = 28;

/** chars / CHARS_PER_TOKEN = 粗略 token 数 */
const CHARS_PER_TOKEN = 4;

/** Serialized opaque replay is charged more densely than visible text. */
const REPLAY_CHARS_PER_TOKEN = 3;

// ── 内部工具 ────────────────────────────────────────────────

/** 估算纯文本的 token 数（不含安全边际） */
function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** 估算单个 ContentBlock 的 token 数（不含安全边际） */
function estimateBlockTokens(block: ChatContentBlock): number {
  switch (block.type) {
    case 'text':
      return estimateTextTokens(block.text);
    case 'tool_use':
      // tool name + JSON.stringify(input)
      try {
        return estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.input));
      } catch {
        return 128; // fallback for non-serializable input
      }
    case 'tool_result':
      return estimateTextTokens(block.content);
    case 'execution_accepted':
      return estimateTextTokens(renderExecutionAcceptedReceipt({
        status: 'accepted',
        executionId: block.execution_id,
      }));
    case 'image':
      return (
        Math.ceil(block.dimensions.width / ANTHROPIC_PATCH_SIZE) *
        Math.ceil(block.dimensions.height / ANTHROPIC_PATCH_SIZE)
      );
    case 'thinking':
      // Partial Thinking has no replay state. Complete Thinking carries visible
      // text plus serialized Provider replay, which is estimated without
      // interpreting its payload.
      return block.status === 'complete'
        ? estimateTextTokens(block.text) + Math.ceil(JSON.stringify(block.replay).length / REPLAY_CHARS_PER_TOKEN)
        : 0;
    default:
      return 0;
  }
}

// ── 公共 API ────────────────────────────────────────────────

/**
 * 估算单条消息的 token 数。
 *
 * 包含消息内容 + 消息格式开销，不含安全边际（由调用方决定是否乘 SAFETY_MARGIN）。
 */
export function estimateMessageTokens(message: ChatMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS;

  if (typeof message.content === 'string') {
    tokens += estimateTextTokens(message.content);
  } else {
    for (const block of message.content) {
      tokens += estimateBlockTokens(block);
    }
  }

  return tokens;
}

/**
 * Estimate System prompt, Tool definitions, messages, and the pending input.
 *
 * currentPrompt 独立传入，不纳入 messages（不会被压缩），单独计入 token 估算。
 * 可传 string（纯文本消息）或 ChatContentBlock[]（含附件的多 block 消息）。
 * 返回值已乘以 SAFETY_MARGIN，可直接与 contextWindowTokens 比较。
 */
export function estimatePromptTokens(params: {
  messages: readonly ChatMessage[];
  systemPrompt?: string;
  tools?: readonly ChatToolDefinition[];
  /** 当前用户消息：string 走旧路径；ChatContentBlock[] 逐 block 累加 */
  currentPrompt?: string | ChatContentBlock[];
}): number {
  let rawTokens = 0;

  // system prompt
  if (params.systemPrompt) {
    rawTokens += estimateTextTokens(params.systemPrompt);
  }

  for (const tool of params.tools ?? []) {
    rawTokens += estimateTextTokens(JSON.stringify(tool));
  }

  // messages
  for (const msg of params.messages) {
    rawTokens += estimateMessageTokens(msg);
  }

  // 当前用户消息（独立计入，不合入 messages）
  // truthy 判据保留：空串 / 空数组都跳过；非空数组 truthy
  if (params.currentPrompt) {
    rawTokens += MESSAGE_OVERHEAD_TOKENS;
    if (typeof params.currentPrompt === 'string') {
      rawTokens += estimateTextTokens(params.currentPrompt);
    } else {
      for (const b of params.currentPrompt) rawTokens += estimateBlockTokens(b);
    }
  }

  // 乘以安全边际并向上取整
  return Math.ceil(rawTokens * SAFETY_MARGIN);
}
