import { describe, expect, it } from 'vitest';

import {
  ATTACHMENT_RAW_MAX_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  base64DecodedSize,
  detectAttachmentAnimation,
  validateAttachmentSelection,
} from '../attachments';
import {
  applyAgentEvent,
  parseTaskSubagentSessionId,
  resolveEventSessionId,
} from './conversation';
import {
  applyHistoryPage,
  beginHistoryRequest,
  buildHistoryItems,
  mergeRealtimeWithHistory,
  preserveRealtimePresentationIdentity,
  type PresentationItem,
} from './history';
import { renderAssistantMarkdown } from './markdown';
import { parseServerMessage } from './protocol';
import { createSessionUiState } from './session-state';
import { createWebSocketUrl, reconnectDelay } from './socket';
import {
  DEFAULT_APPEARANCE,
  isAppearancePreference,
  resolveAppearancePreference,
} from './theme';

describe('detectAttachmentAnimation', () => {
  it.each([
    ['image/png',
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACGFjVEwAAAACAAAAAPONk3AAAAANSURBVHicY/jPwPAfAAUAAf+JmT0d' +
      'AAAAGmZjVEwAAAAAAAAAAQAAAAEAAAAAAAAAAAABAAoAAFp/MNAAAAARZmRBVAAAAAF4nGNgYPj/HwADAgH/iRqADAAAABpmY1RMAAAA' +
      'AgAAAAEAAAABAAAAAAAAAAAAAQAKAAC36eM5AAAAEWZkQVQAAAADeJxjYPjP8B8ABAEB///oCOoAAAAASUVORK5CYII=',
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ1kAAAAASUVORK5CYII='],
    ['image/webp',
      'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5JTQYAAAD/////AQBBTk1GKAAAAAAAAAAAAAAAAAAAAGQAAAJWUDhMDwAA' +
      'AC8AAAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAAAAAAAAGQAAABWUDhMDwAAAC8AAAAABxDR//4HIqL/AQA=',
      'UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEA'],
    ['image/gif',
      'R0lGODlhAQABAIAAAP8AAAAAACwAAAAAAQABAAACAkQBACwAAAAAAQABAIAAAP8AAAACAkQBADs=',
      'R0lGODlhAQABAIAAAP8AAAAAACwAAAAAAQABAAACAkQBADs='],
  ])('distinguishes animated and still %s without relying on its MIME alone', async (type, animated, still) => {
    const image = (base64: string) => new Blob([Uint8Array.from(atob(base64), ch => ch.charCodeAt(0))], { type });
    await expect(detectAttachmentAnimation(image(animated))).resolves.toBe('animated');
    await expect(detectAttachmentAnimation(image(still))).resolves.toBe('still');
    await expect(detectAttachmentAnimation(image(animated).slice(0, 24, type))).resolves.toBe('unknown');
  });
});

describe('WebSocket Client core', () => {
  it('shows a transient Turn-end background observation and rejects invalid counts', () => {
    const state = createSessionUiState();
    let nextId = 0;
    const context = { clientId: 'browser', nextId: () => ++nextId };
    applyAgentEvent(state, {
      type: 'background_executions', sessionId: 'root', turnId: 'turn', count: 1,
    }, context);
    expect(state.chatItems).toContainEqual(expect.objectContaining({
      kind: 'system', label: 'Background', text: 'At Turn end: 1 background execution still running',
    }));
    const effects = applyAgentEvent(state, {
      type: 'background_executions', sessionId: 'root', turnId: 'turn', count: 0,
    }, context);
    expect(effects).toContainEqual(expect.objectContaining({ type: 'protocol_error' }));
    applyAgentEvent(state, { type: 'run_start', sessionId: 'root', turnId: 'next' }, context);
    expect(state.chatItems.some(item => item.label === 'Background')).toBe(false);
  });

  it('preserves upload metadata when merging a realtime placeholder with Session image history', () => {
    const [historyItem] = buildHistoryItems([{
      entryId: 'observer-entry', sourceSessionId: 'child', sourceEntryId: 'child-entry',
      messageId: 'message', turnId: 'turn', role: 'user',
      content: [{ type: 'image_file', path: 'work/session/files/attachments/image.png', mediaType: 'image/png', byteLength: 32 }],
    }], 'child');
    expect(historyItem?.attachmentSummaries).toEqual([{ type: 'image', mime: 'image/png', bytes: 32 }]);
    const [merged] = mergeRealtimeWithHistory([historyItem!], [{
      id: 'local', kind: 'user', label: 'You', timestamp: 1, messageId: 'message',
      attachmentSummaries: [{ type: 'image', bytes: 32 }],
    }]);
    expect(merged).toMatchObject({
      id: 'local', entryId: 'observer-entry', attachmentSummaries: [{ type: 'image', bytes: 32 }],
    });
  });

  it.each([
    { successor: 'text_delta', endFirst: false },
    { successor: 'tool_call_requested', endFirst: false },
    { successor: 'text_delta', endFirst: true },
    { successor: 'tool_call_requested', endFirst: true },
    { successor: undefined, endFirst: false },
  ])('collapses Thinking only with subsequent content: $successor, endFirst=$endFirst', ({
    successor, endFirst,
  }) => {
    const state = createSessionUiState();
    let nextId = 0;
    const context = { clientId: 'browser', nextId: () => ++nextId };
    applyAgentEvent(state, {
      type: 'text_delta', turnId: 'turn', text: 'Earlier content',
    }, context);
    applyAgentEvent(state, {
      type: 'thinking_start', turnId: 'turn', thinkingId: 'thinking',
    }, context);
    const thinking = state.turnMap.turn.segments!.find(segment => segment.type === 'thinking')!;
    const end = {
      type: 'thinking_end', turnId: 'turn', thinkingId: 'thinking',
      text: 'Reasoning', status: 'complete',
    };
    if (endFirst) {
      applyAgentEvent(state, end, context);
      expect(thinking.expanded).toBe(true);
    }
    if (successor) {
      applyAgentEvent(state, {
        type: successor, turnId: 'turn', text: 'Answer', callId: 'call', name: 'read_file',
      }, context);
    }
    if (!endFirst) {
      expect(thinking.expanded).toBe(true);
      applyAgentEvent(state, end, context);
    }
    applyAgentEvent(state, {
      type: 'run_end', turnId: 'turn', result: { stopReason: 'end_turn' },
    }, context);
    expect(thinking.expanded).toBe(successor === undefined);
  });

  it('refreshes catalogs only for explicit missing/unregistered/rejected model errors', () => {
    for (const category of ['model_not_found', 'provider_unregistered', 'model_rejected', 'transport']) {
      let nextId = 0;
      const effects = applyAgentEvent(createSessionUiState(), {
        type: 'error', turnId: 'turn', error: 'Request failed', category,
      }, { clientId: 'client', nextId: () => ++nextId });
      expect(effects.some(effect => effect.type === 'refresh_model_catalog')).toBe(category !== 'transport');
    }
  });
  it('keeps richer realtime text and its stable presentation identity', () => {
    const history: PresentationItem[] = [{
      id: 'history-turn',
      kind: 'turn',
      label: 'Assistant',
      timestamp: 1,
      turnId: 'turn-1',
      segments: [{ id: 'history-text', type: 'text', text: 'partial' }],
    }];
    const realtime: PresentationItem[] = [{
      id: 'live-turn',
      kind: 'turn',
      label: 'Assistant',
      timestamp: 1,
      turnId: 'turn-1',
      segments: [{ id: 'live-text', type: 'text', text: 'partial response' }],
    }];

    const merged = mergeRealtimeWithHistory(history, realtime);

    expect(merged).toEqual([{
      id: 'live-turn',
      kind: 'turn',
      label: 'Assistant',
      timestamp: 1,
      turnId: 'turn-1',
      segments: [{ id: 'live-text', type: 'text', text: 'partial response' }],
    }]);

    const settledHistory: PresentationItem[] = [{
      id: 'history-turn',
      kind: 'turn',
      label: 'Assistant',
      timestamp: 1,
      turnId: 'turn-1',
      segments: [{ id: 'history-tool', type: 'tool_call' }],
    }];
    const settledRealtime: PresentationItem[] = [{
      id: 'live-turn',
      kind: 'turn',
      label: 'Assistant',
      timestamp: 1,
      turnId: 'turn-1',
      segments: [{ id: 'live-tool', type: 'tool_call' }],
    }];

    preserveRealtimePresentationIdentity(settledHistory, settledRealtime, ['turn-1']);

    expect(settledHistory[0]?.id).toBe('live-turn');
    expect(settledHistory[0]?.segments?.[0]?.id).toBe('live-tool');

    const state = createSessionUiState();
    expect(beginHistoryRequest(state, 'history-1', {
      latest: true,
      terminalTurnId: 'turn-1',
    })?.requestId).toBe('history-1');
    expect(beginHistoryRequest(state, '', {
      latest: true,
      terminalTurnId: 'turn-2',
    })).toBeNull();

    const settlement = applyHistoryPage(state, {
      items: [{
        entryId: 'entry-1',
        turnId: 'turn-1',
        role: 'assistant',
        timestamp: '2026-10-12T00:00:00.000Z',
        content: 'done',
      }],
      hasMore: false,
    });

    expect(state.historyStatus).toBe('loaded');
    expect(state.historyItems).toHaveLength(1);
    expect(settlement.deferredTerminalTurnIds).toEqual(['turn-2']);

    const conversation = createSessionUiState();
    let nextId = 1;
    const context = { clientId: 'browser-1', nextId: () => nextId++ };
    applyAgentEvent(conversation, {
      type: 'run_start',
      turnId: 'turn-2',
    }, context);
    applyAgentEvent(conversation, {
      type: 'thinking_start',
      turnId: 'turn-2',
      thinkingId: 'thinking-1',
    }, context);
    applyAgentEvent(conversation, {
      type: 'thinking_end',
      turnId: 'turn-2',
      thinkingId: 'thinking-1',
      text: 'considered',
      status: 'complete',
    }, context);
    applyAgentEvent(conversation, {
      type: 'text_delta',
      turnId: 'turn-2',
      text: 'answer',
    }, context);
    const effects = applyAgentEvent(conversation, {
      type: 'run_end',
      turnId: 'turn-2',
      result: { stopReason: 'end_turn' },
    }, context);

    expect(conversation.activeTurnId).toBeNull();
    expect(conversation.turnMap['turn-2']?.segments).toMatchObject([
      { type: 'thinking', text: 'considered', status: 'complete' },
      { type: 'text', text: 'answer' },
    ]);
    expect(effects).toContainEqual({ type: 'refresh_history', turnId: 'turn-2' });
  });

  it('creates independent per-Session state with conservative permissions', () => {
    const first = createSessionUiState();
    const second = createSessionUiState();
    first.draft = 'only first';
    first.chatItems.push({
      id: 'message-1',
      kind: 'user',
      label: 'You',
      timestamp: 1,
    });

    expect(second.draft).toBe('');
    expect(second.chatItems).toEqual([]);
    expect(second.permissionMode).toBe('manual');
    expect(second.historyStatus).toBe('notLoaded');
  });

  it('discovers a running Child from Parent lifecycle events', () => {
    const state = createSessionUiState();
    let nextId = 1;
    const context = { clientId: 'browser-1', nextId: () => nextId++ };
    applyAgentEvent(state, {
      type: 'tool_call_requested',
      turnId: 'parent-turn',
      callId: 'task-call',
      name: 'task',
      input: { prompt: 'review' },
    }, context);

    applyAgentEvent(state, {
      type: 'subagent_start',
      sessionId: '5cb8b687-f263-4355-9d09-7749064e3319',
      parentTurnId: 'parent-turn',
      parentToolUseId: 'task-call',
      subagentType: 'reviewer',
    }, context);

    const segment = state.turnMap['parent-turn']?.segments?.[0];
    expect(segment).toMatchObject({
      subagentSessionId: '5cb8b687-f263-4355-9d09-7749064e3319',
      subagentStatus: 'running',
    });

    applyAgentEvent(state, {
      type: 'subagent_end',
      sessionId: '5cb8b687-f263-4355-9d09-7749064e3319',
      parentTurnId: 'parent-turn',
      parentToolUseId: 'task-call',
      outcome: 'ok',
    }, context);
    expect(segment).toMatchObject({
      subagentStatus: 'terminal',
      subagentOutcome: 'ok',
    });
  });

  it('recovers a Child handle only from the stable task Result header', () => {
    const sessionId = '5cb8b687-f263-4355-9d09-7749064e3319';
    const result = `Subagent completed.\nsessionId: ${sessionId}\nResult:\nreviewed`;

    expect(parseTaskSubagentSessionId('task', result)).toBe(sessionId);
    expect(parseTaskSubagentSessionId('other', result)).toBeNull();
    expect(parseTaskSubagentSessionId('task', `prefix\n${result}`)).toBeNull();

    const items = buildHistoryItems([{
      entryId: 'assistant-entry',
      turnId: 'parent-turn',
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'task-call',
        name: 'task',
        input: { prompt: 'review' },
        status: 'success',
        result_content: result,
      }],
    }]);
    expect(items[0]?.segments?.[0]).toMatchObject({
      subagentSessionId: sessionId,
      subagentStatus: 'terminal',
      subagentExpanded: false,
    });

  });

  it('routes lifecycle discovery to the Parent and ordinary events to the Child', () => {
    const childSessionId = '5cb8b687-f263-4355-9d09-7749064e3319';
    expect(resolveEventSessionId({
      type: 'subagent_start',
      sessionId: childSessionId,
      callerSessionId: 'parent',
    }, 'focused')).toBe('parent');
    expect(resolveEventSessionId({
      type: 'text_delta',
      sessionId: childSessionId,
      callerSessionId: 'parent',
    }, 'focused')).toBe(childSessionId);
  });

  it('does not terminate the Root when a descendant run_end arrives through its audience', () => {
    const root = createSessionUiState();
    const child = createSessionUiState();
    let id = 0;
    const context = { clientId: 'observer', nextId: () => ++id };
    applyAgentEvent(root, { type: 'run_start', sessionId: 'root', turnId: 'root-turn' }, context);
    const rootBefore = structuredClone(root);
    applyAgentEvent(child, { type: 'run_start', sessionId: 'child', turnId: 'child-turn' }, context);
    const event = {
      type: 'run_end', sessionId: 'child', turnId: 'child-turn',
      rootTurnId: 'root-turn', ancestorSessionIds: ['root'], result: { stopReason: 'end_turn' },
    };
    expect(resolveEventSessionId(event, 'root')).toBe('child');
    const effects = applyAgentEvent(child, event, context);
    expect(root.activeTurnId).toBe('root-turn');
    expect(root).toEqual(rootBefore);
    expect(child.activeTurnId).toBeNull();
    expect(effects).toContainEqual({ type: 'refresh_history', turnId: 'child-turn' });
  });

  it('keeps protocol parsing and socket derivation bounded', () => {
    expect(parseServerMessage('{"type":"hello_ack","clientId":"browser-1"}')).toEqual({
      ok: true,
      message: { type: 'hello_ack', clientId: 'browser-1' },
    });
    expect(parseServerMessage('{')).toEqual({ ok: false, reason: 'invalid_json' });
    expect(parseServerMessage('[]')).toEqual({ ok: false, reason: 'non_object' });
    expect(parseServerMessage('{}')).toEqual({ ok: true, message: {} });
    expect(createWebSocketUrl('/ws', {
      protocol: 'https:',
      host: 'agent.example:8443',
    })).toBe('wss://agent.example:8443/ws');
    expect(createWebSocketUrl('/nested/ws', {
      protocol: 'http:',
      host: 'localhost:4317',
    })).toBe('ws://localhost:4317/nested/ws');
    expect([0, 1, 2, 3, 4, 8].map(reconnectDelay)).toEqual([
      750,
      1_500,
      3_000,
      6_000,
      12_000,
      12_000,
    ]);
    expect(isAppearancePreference('dark')).toBe(true);
    expect(resolveAppearancePreference('dark')).toBe('dark');
    expect(resolveAppearancePreference('unknown')).toBe(DEFAULT_APPEARANCE);
  });

  it('renders Markdown without executable HTML or unsafe links', () => {
    expect(renderAssistantMarkdown('<img src=x onerror=alert(1)>')).toContain(
      '&lt;img src=x onerror=alert(1)&gt;',
    );
    expect(renderAssistantMarkdown('<script>alert(1)</script>')).not.toContain('<script>');
    expect(renderAssistantMarkdown('[unsafe](javascript:alert(1))')).not.toContain('href=');
    expect(renderAssistantMarkdown('[safe](https://example.com)')).toContain(
      'rel="noopener noreferrer"',
    );
  });

  it('renders only absolute local Markdown image paths through the Channel preview route', () => {
    const windowsPath = renderAssistantMarkdown('![diagram](C:/Users/alice/diagram.png)');
    expect(windowsPath).toContain(
      '<img src="/_my_agent/preview/image?path=C%3A%2FUsers%2Falice%2Fdiagram.png" alt="diagram"',
    );

    const fileUrl = renderAssistantMarkdown('![photo](file:///C:/Users/alice/my%20photo.png)');
    expect(fileUrl).toContain(
      'src="/_my_agent/preview/image?path=C%3A%5CUsers%5Calice%5Cmy+photo.png"',
    );
    expect(fileUrl).not.toContain('file://');

    for (const source of [
      'relative.png',
      '//example.com/image.png',
      'file://server/share/image.png',
      'https://example.com/image.png',
      'data:image/png;base64,abc',
    ]) {
      const rendered = renderAssistantMarkdown(`![fallback](${source})`);
      expect(rendered).not.toContain('<img');
      expect(rendered).not.toContain('file://');
      expect(rendered).toContain('fallback');
    }
  });

  it('renders complete math while preserving incomplete and invalid formulas', () => {
    expect(renderAssistantMarkdown('PID chooses \\(f\\).')).toContain('class="katex"');
    expect(renderAssistantMarkdown(
      'Before\n\n\\[\n\\text{error}=\\text{target}-\\text{measurement}\n\\]\n\nAfter',
    )).toContain('class="katex-display"');

    const incompleteStages = [
      ['PID chooses \\(f', '(f'],
      ['Before\n\n\\[\n\\text{error}=', '[\n\\text{error}='],
    ];
    for (const [source, expectedSource] of incompleteStages) {
      const rendered = renderAssistantMarkdown(source);
      expect(rendered).not.toContain('class="katex"');
      expect(rendered).toContain(expectedSource);
    }

    const invalid = renderAssistantMarkdown('Invalid \\(\\frac{x\\).');
    expect(invalid).toContain('class="katex-error"');
    expect(invalid).toContain('\\frac{x');
  });

  it('leaves dollar syntax and code spans untouched and rejects trusted KaTeX links', () => {
    const dollarSyntax = renderAssistantMarkdown(
      'Price $20$ and formula $e = mc^2$ stay literal.',
    );
    expect(dollarSyntax).not.toContain('class="katex"');
    expect(dollarSyntax).toContain('$e = mc^2$');
    expect(renderAssistantMarkdown('`\\(x\\)`')).not.toContain('class="katex"');
    const untrusted = renderAssistantMarkdown(
      'Unsafe \\(\\href{javascript:alert(1)}{click}\\).',
    );
    expect(untrusted).not.toContain('href="javascript:');
  });

  it('validates an attachment selection atomically', () => {
    const valid = file('diagram.png', 'image/png', 1024);
    expect(validateAttachmentSelection([], [valid])).toEqual([]);

    const unsupported = file('notes.txt', 'text/plain', 20);
    const oversized = file('large.jpg', 'image/jpeg', ATTACHMENT_RAW_MAX_BYTES + 1);
    expect(validateAttachmentSelection([], [unsupported, oversized])).toEqual([
      'notes.txt: type text/plain is not supported',
      'large.jpg: exceeds the 10 MB per-image limit',
      'Total size exceeds 10 MB',
    ]);

    const existing = Array.from(
      { length: MAX_ATTACHMENTS_PER_MESSAGE },
      () => ({ sizeBytes: 1 }),
    );
    expect(validateAttachmentSelection(existing, [valid])).toEqual([
      `Maximum ${MAX_ATTACHMENTS_PER_MESSAGE} images`,
    ]);
    expect(base64DecodedSize('aGVsbG8=')).toBe(5);
  });
});

function file(name: string, type: string, size: number): File {
  return { name, type, size } as File;
}
