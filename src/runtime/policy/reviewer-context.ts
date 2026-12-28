import { resolve } from 'node:path';
import { projectToolResultContent } from '../../core/model-invocation/index.js';
import { DEFAULT_COMPACTION_CONFIG } from '../../core/runner/compaction-config.js';
import type { CompactionConfig } from '../../core/runner/compaction-config.js';
import type { AsyncToolTranscriptRecord, ContentBlock, MessageRecord } from '../../core/session/types.js';

function credentialField(name: string): boolean {
  return /(?:apikey|token|password|passwd|secret|privatekey|credentials?|authorization|cookie)$/iu.test(name.replace(/[_-]/gu, ''));
}

export function containsReviewCredentials(value: unknown, agentHome?: string): boolean {
  if (typeof value === 'string') {
    if (/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/u.test(value)) return true;
    return [...value.matchAll(/\b([A-Za-z_][\w-]*)["']?\s*[:=]\s*(?:"[^"]+"|'[^']+'|[^\s"',;}]+)/gu)]
      .some(match => credentialField(match[1]!));
  }
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => containsReviewCredentials(item, agentHome));
  return Object.entries(value).some(([key, entry]) => {
    if (typeof entry === 'string' && entry.trim()) {
      if (credentialField(key)) return true;
      if (key === 'path' || key === 'filePath' || key === 'moveTo') {
        const path = entry.replace(/\\/gu, '/');
        if (/(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519))(?:\/|$)/iu.test(path)
          || /(?:^|\/)(?:\.ssh|\.aws|\.azure)(?:\/|$)/iu.test(path)) return true;
        if (agentHome) {
          const actual = resolve(agentHome, entry);
          const configuration = resolve(agentHome, 'config.json');
          if (process.platform === 'win32'
            ? actual.toLowerCase() === configuration.toLowerCase()
            : actual === configuration) return true;
        }
      }
    }
    return containsReviewCredentials(entry, agentHome);
  });
}

export function reviewText(content: string | readonly ContentBlock[]): string {
  if (typeof content === 'string') return content;
  const text = content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  return content.some(block => block.type !== 'text')
    ? `${text}\n[Nontext content omitted]`
    : text;
}

export function renderReviewerHistory(input: {
  readonly messages: readonly MessageRecord[];
  readonly lifecycle: readonly AsyncToolTranscriptRecord[];
  readonly currentTurnId: string;
  readonly child: boolean;
  readonly agentHome?: string;
  readonly compaction?: Pick<CompactionConfig, 'toolResultHeadChars' | 'toolResultTailChars'>;
}): string {
  const results = new Map<string, unknown>();
  const callKey = (turnId: string, callId: string) => JSON.stringify([turnId, callId]);
  for (const record of input.messages) {
    if (record.message.role !== 'toolResult' || !Array.isArray(record.message.content)) continue;
    for (const block of record.message.content) {
      if (block.type === 'tool_result') results.set(callKey(record.turnId, block.tool_use_id), { status: block.status, content: block.content });
    }
  }
  const terminals = new Map(input.lifecycle.filter(record => record.type === 'tool_execution_terminal')
    .map(record => [record.executionId, record]));
  for (const record of input.lifecycle) {
    if (record.type !== 'tool_execution_accepted') continue;
    const terminal = terminals.get(record.executionId);
    if (terminal?.type === 'tool_execution_terminal') {
      results.set(callKey(record.turnId, record.callId), {
        outcome: terminal.outcome,
        ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
        content: projectToolResultContent(terminal.content, input.compaction ?? DEFAULT_COMPACTION_CONFIG),
      });
    }
  }

  const items: string[] = [];
  for (const record of [...input.messages].reverse()) {
    const message = record.message;
    const recordItems: string[] = [];
    if (message.role === 'user') {
      if (record.turnId !== input.currentTurnId) {
        const text = reviewText(message.content);
        recordItems.push(containsReviewCredentials(text, input.agentHome)
          ? '[Sensitive history item omitted]'
          : `${input.child ? 'agent_task' : 'user'}:\n${text}`);
      }
    } else if (typeof message.content === 'string') {
      recordItems.push(containsReviewCredentials(message.content, input.agentHome)
        ? '[Sensitive history item omitted]'
        : `${message.role === 'assistant' ? 'agent' : 'tool_data'}:\n${message.content}`);
    } else if (message.role === 'assistant') {
      const visible = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
      if (visible || message.content.some(block => block.type === 'image')) {
        recordItems.push(containsReviewCredentials(visible, input.agentHome)
          ? '[Sensitive history item omitted]'
          : `agent:\n${visible}${message.content.some(block => block.type === 'image') ? '\n[Image omitted]' : ''}`);
      }
      for (const block of message.content.filter(block => block.type === 'tool_use').slice(-21)) {
        const key = callKey(record.turnId, block.id);
        const group = {
          call: { id: block.id, name: block.name, input: block.input },
          ...(results.has(key) ? { result: results.get(key) } : { unfinished: true }),
        };
        recordItems.push(containsReviewCredentials(group, input.agentHome)
          ? '[Sensitive history item omitted]'
          : `tool_data:\n${JSON.stringify(group)}`);
      }
    }
    items.push(...recordItems.reverse());
    if (items.length > 20) break;
  }

  const window = items.slice(0, 20).reverse();
  const complete = window.join('\n\n');
  const promptBytes = (history: string) => Buffer.byteLength(JSON.stringify({ history }), 'utf8');
  if (items.length <= 20 && promptBytes(complete) <= 16 * 1024) return complete;
  const marker = '[History items omitted]\n\n';
  const selected: string[] = [];
  for (const item of [...window].reverse()) {
    if (promptBytes(marker + [item, ...selected].join('\n\n')) > 16 * 1024) continue;
    selected.unshift(item);
  }
  return marker + selected.join('\n\n');
}
