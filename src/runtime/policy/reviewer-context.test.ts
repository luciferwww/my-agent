import { describe, expect, it } from 'vitest';
import type { MessageRecord } from '../../core/session/types.js';
import { projectToolResultContent } from '../../core/model-invocation/index.js';
import { renderReviewerHistory } from './reviewer-context.js';

function message(id: string, content: MessageRecord['message']['content'], role: MessageRecord['message']['role'] = 'user'): MessageRecord {
  return { type: 'message', id, parentId: null, timestamp: id, turnId: 'past', message: { role, content } };
}

function render(messages: MessageRecord[], child = false) {
  return renderReviewerHistory({ messages, lifecycle: [], currentTurnId: 'now', child });
}

describe('Reviewer attached history', () => {
  it('uses the existing head and tail limits only when both are nonzero', () => {
    const content = 'HEAD-middle-TAIL';
    expect(projectToolResultContent(content, { toolResultHeadChars: 0, toolResultTailChars: 4 })).toBe(content);
    expect(projectToolResultContent(content, { toolResultHeadChars: 4, toolResultTailChars: 0 })).toBe(content);
    expect(projectToolResultContent('short', { toolResultHeadChars: 4, toolResultTailChars: 4 })).toBe('short');
    expect(projectToolResultContent(content, { toolResultHeadChars: 4, toolResultTailChars: 4 }))
      .toBe('HEAD\n\n...\n\nTAIL\n\n[Tool result trimmed: kept first 4 and last 4 of 16 chars]');
  });

  it('measures exact UTF-8 bytes including source and omits whole oversized items', () => {
    const available = 16 * 1024 - Buffer.byteLength(JSON.stringify({ history: 'user:\n' }), 'utf8');
    const text = '你'.repeat(Math.floor(available / 3)) + 'x'.repeat(available % 3);
    const exact = render([message('a', text)]);
    expect(Buffer.byteLength(JSON.stringify({ history: exact }), 'utf8')).toBe(16 * 1024);
    expect(exact).toContain(text);
    const oversized = render([message('a', text + 'x')]);
    expect(oversized).toBe('[History items omitted]\n\n');
    const escaped = render([message('a', '\\'.repeat(16000))]);
    expect(escaped).toBe('[History items omitted]\n\n');
    const mixed = render([message('older', 'keep'), message('newer', '"\\\n'.repeat(4000))]);
    expect(mixed).toContain('keep');
    expect(Buffer.byteLength(JSON.stringify({ history: mixed }), 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  it('selects only the latest twenty and does not promote Child user-role task data', () => {
    const output = render(Array.from({ length: 21 }, (_, index) => message(`${index}`, `item-${index}`)), true);
    expect(output).not.toContain('item-0\n');
    expect(output).toContain('item-20');
    expect(output).toContain('[History items omitted]');
    expect(output).toContain('agent_task:');
    expect(output).not.toContain('user:');
  });

  it('keeps call/result as one group and never invents a pending result or hidden thinking', () => {
    const output = render([
      message('a', [
        { type: 'thinking', id: 't', status: 'partial', text: 'hidden' },
        { type: 'tool_use', id: 'done', name: 'write_file', input: { path: 'script' } },
        { type: 'tool_use', id: 'pending', name: 'exec', input: { command: 'test' } },
      ], 'assistant'),
      message('b', [{ type: 'tool_result', tool_use_id: 'done', status: 'success', content: 'written' }], 'toolResult'),
    ]);
    expect(output).toContain('"result":{"status":"success","content":"written"}');
    expect(output).toContain('"unfinished":true');
    expect(output).not.toContain('hidden');
  });

  it('associates repeated call IDs only with the matching Turn result', () => {
    const call = (id: string, turnId: string) => ({
      ...message(id, [{ type: 'tool_use' as const, id: 'same', name: 'write_file', input: { path: id } }], 'assistant'), turnId,
    });
    const result = (turnId: string, status: 'success' | 'error', content: string) => ({
      ...message(`${turnId}-result`, [{ type: 'tool_result' as const, tool_use_id: 'same', status, content }], 'toolResult'), turnId,
    });
    const output = render([
      call('old-script', 'old'), result('old', 'error', 'old write failed'),
      call('new-script', 'new'), result('new', 'success', 'new write succeeded'),
    ]);
    expect(output.split('\n\n')).toEqual([
      expect.stringMatching(/old-script.*old write failed/u),
      expect.stringMatching(/new-script.*new write succeeded/u),
    ]);
    const asynchronous = renderReviewerHistory({
      messages: [call('old-script', 'old'), result('old', 'error', 'old write failed'), call('new-script', 'new')],
      lifecycle: [
        { type: 'tool_execution_accepted', id: 'accepted', parentId: null, timestamp: '', turnId: 'new', callId: 'same', toolName: 'write_file', executionId: 'execution' },
        { type: 'tool_execution_terminal', id: 'terminal', parentId: null, timestamp: '', executionId: 'execution', outcome: 'success', content: 'new write succeeded' },
      ],
      currentTurnId: 'now', child: false,
    });
    expect(asynchronous.split('\n\n')).toEqual([
      expect.stringMatching(/old-script.*old write failed/u),
      expect.stringMatching(/new-script.*new write succeeded/u),
    ]);
  });
});
