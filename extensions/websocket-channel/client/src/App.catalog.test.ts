// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import ClientApp from './App.vue';

const socket = vi.hoisted(() => ({
  send: vi.fn(),
  callbacks: undefined as undefined | {
    onStatusChange(status: string): void;
    onMessage(data: string): void;
    onClose(detail: string): void;
  },
}));

vi.mock('./client/socket', () => ({
  configuredWebSocketUrl: () => 'ws://localhost/ws',
  SocketClient: class {
    constructor(_url: string, callbacks: NonNullable<typeof socket.callbacks>) {
      socket.callbacks = callbacks;
    }
    start() {}
    stop() {}
    markConnected() {}
    sendJson(payload: unknown) { socket.send(payload); }
  },
}));

let app: App;
let host: HTMLDivElement;

function receive(message: object) {
  if (!socket.callbacks) throw new Error('Socket not initialized.');
  socket.callbacks.onMessage(JSON.stringify(message));
}

function requests(): { type: string; requestId: string }[] {
  return socket.send.mock.calls.map(([payload]) => payload)
    .filter(payload => payload.type === 'get_model_catalog');
}

async function togglePicker() {
  const trigger = host.querySelector<HTMLButtonElement>('.composer .model-picker-trigger');
  if (!trigger) throw new Error('Missing model picker.');
  expect(trigger.disabled).toBe(false);
  trigger.click();
  await nextTick();
}

function lastRequest(type: string): { type: string; requestId: string; sessionId?: string } {
  const request = socket.send.mock.calls.map(([payload]) => payload)
    .filter(payload => payload.type === type).at(-1);
  if (!request) throw new Error(`Missing ${type} request.`);
  return request;
}

function button(selector: string, label: string): HTMLButtonElement {
  const element = [...document.querySelectorAll<HTMLButtonElement>(selector)]
    .find(candidate => candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label);
  if (!element) throw new Error(`Missing ${label} button.`);
  return element;
}

async function selectSession(title: string) {
  const element = [...host.querySelectorAll<HTMLButtonElement>('.session-select-button')]
    .find(candidate => candidate.textContent?.includes(title));
  if (!element) throw new Error(`Missing ${title} Session.`);
  element.click();
  await nextTick();
  const request = socket.send.mock.calls.at(-1)?.[0];
  if (request?.type === 'unsubscribe_session') {
    receive({ ...request, type: 'session_unsubscribed' });
  }
  receive({ ...lastRequest('subscribe_session'), type: 'session_subscribed' });
  await nextTick();
}

async function prepareApprovalSession(models: Array<Record<string, unknown>> = [{ modelId: 'model', capabilities: {
  reasoning: { thinking: ['on', 'off'], efforts: ['low', 'high'] },
} }]) {
  vi.setSystemTime(60_000);
  await togglePicker();
  receive({
    type: 'model_catalog', requestId: requests().at(-1)!.requestId,
    catalog: {
      generation: 2, defaultSelection: { state: 'unset' },
      providers: [{
        providerId: 'builtin', displayName: 'Built-in',
        models,
      }],
    },
  });
  receive({
    type: 'sessions_listed', requestId: lastRequest('list_sessions').requestId,
    sessions: [
      { sessionId: 'root', title: 'Root Session', updatedAt: 1 },
      { sessionId: 'other', title: 'Other Session', updatedAt: 2 },
    ],
  });
  await nextTick();
  await selectSession('Root Session');
}

function approval(id: string, sessionId = 'root', reason?: string) {
  const request = {
    id, sessionId, turnId: `turn-${id}`,
    callId: `call-${id}`, toolName: 'exec', executionId: `execution-${`call-${id}`}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: { command: `echo ${id}` } }],
    ...(reason === undefined ? {} : { reason }),
  };
  receive({ type: 'approval_requested', ...request });
  return request;
}

const preferenceModels = ['alpha', 'beta'].map(modelId => ({
  modelId,
  capabilities: { reasoning: { thinking: ['on', 'off'], efforts: ['none', 'low', 'high'] } },
}));

async function selectModel(modelId: string) {
  await togglePicker();
  const option = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Select model"] button')]
    .find(candidate => candidate.textContent?.includes(modelId));
  if (!option) throw new Error(`Missing ${modelId} model option.`);
  option.click();
  await nextTick();
}

async function selectReasoning(thinking: string, effort: string) {
  for (const [prefix, value] of [['Reasoning and context:', effort], ['Thinking:', thinking]]) {
    const trigger = [...host.querySelectorAll<HTMLButtonElement>('.reasoning-picker-trigger')]
      .find(candidate => candidate.getAttribute('aria-label')?.startsWith(prefix));
    if (!trigger) throw new Error(`Missing ${prefix} picker.`);
    trigger.click();
    await nextTick();
    button('button', value).click();
    await nextTick();
  }
}

function expectSelection(modelId: string, thinking: string, effort: string) {
  expect(host.querySelector('.composer .model-picker-trigger')?.textContent).toContain(modelId);
  expect(host.querySelector(`.composer [aria-label="Thinking: ${thinking}"]`)).not.toBeNull();
  if (effort !== 'Default') {
    expect(host.querySelector('.composer [aria-label^="Reasoning and context:"]')
      ?.getAttribute('aria-label')).toContain(effort);
  }
}

async function startNewSession() {
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="New Session"]');
  if (!trigger) throw new Error('Missing New Session button.');
  trigger.click();
  await nextTick();
  const request = socket.send.mock.calls.at(-1)?.[0];
  if (request?.type === 'unsubscribe_session') receive({ ...request, type: 'session_unsubscribed' });
  await nextTick();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  socket.send.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  app = createApp(ClientApp);
  app.mount(host);
  socket.callbacks!.onStatusChange('connected');
  receive({ type: 'hello_ack', clientId: 'client' });
  receive({
    type: 'model_catalog', requestId: requests()[0].requestId,
    catalog: { generation: 1, defaultSelection: { state: 'unset' }, providers: [] },
  });
  await nextTick();
});

afterEach(() => {
  app.unmount();
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Background tools panel', () => {
  it('keeps a bounded live preview without a Tool Card and clears it with the subscription', async () => {
    await prepareApprovalSession();
    const row = { executionId: 'silent', command: 'test', status: 'running' };
    const snapshot = (tools: object[], sessionId = 'root') => receive({ type: 'background_tools', sessionId, tools });
    const delta = (seq: number, text: string, sessionId = 'root') => receive({
      type: 'tool_output_delta', sessionId, executionId: 'silent', turnId: 'unloaded', callId: 'tool', seq, text,
    });
    const panel = () => host.querySelector<HTMLDetailsElement>('.background-tools');
    const preview = () => panel()?.querySelector('pre')?.textContent;
    snapshot([row], 'other');
    await nextTick();
    expect(panel()).toBeNull();
    snapshot([row]);
    delta(1, '1\n2\n3\n4\n5\n6\n');
    delta(1, 'duplicate');
    delta(2, 'wrong source', 'other');
    await nextTick();
    expect(panel()?.open).toBe(false);
    expect(panel()?.querySelector('summary')?.textContent).toContain('Background tools · 1');
    expect(preview()).toBe('2\n3\n4\n5\n6\n');
    snapshot([{ ...row, status: 'stopping' }]);
    await nextTick();
    expect(button('.background-tools button', 'Stop test').disabled).toBe(true);
    expect(preview()).toBe('2\n3\n4\n5\n6\n');
    delta(3, '汉'.repeat(12_000));
    await nextTick();
    expect(preview()).toBe('汉'.repeat(Math.floor(32 * 1024 / 3)));
    snapshot([]);
    await nextTick();
    expect(panel()).toBeNull();
    snapshot([row]);
    await nextTick();
    expect(preview()).toBeUndefined();
    await selectSession('Other Session');
    expect(panel()).toBeNull();
    await selectSession('Root Session');
    expect(panel()).toBeNull();
    snapshot([row]);
    socket.callbacks!.onClose('disconnected');
    await nextTick();
    expect(panel()).toBeNull();
  });

  it('sends only the execution ID and does not clear an unrelated pending send on Stop error', async () => {
    await prepareApprovalSession();
    receive({
      type: 'background_tools', sessionId: 'root',
      tools: [{ executionId: 'background', command: 'test', status: 'running' }],
    });
    const input = host.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    const send = host.querySelector<HTMLButtonElement>('.composer .primary')!;
    const draft = async (text: string) => {
      input.value = text;
      input.dispatchEvent(new Event('input'));
      await nextTick();
    };
    await draft('first');
    expect(send.disabled).toBe(false);
    send.click();
    await draft('second');
    expect(send.disabled).toBe(true);
    button('.background-tools button', 'Stop test').click();
    expect(socket.send.mock.calls.at(-1)?.[0]).toEqual({ type: 'abort_tool', executionId: 'background' });
    receive({
      type: 'channel_error', code: 'TOOL_EXECUTION_UNAVAILABLE', message: 'Tool execution is unavailable.',
      executionId: 'background',
    });
    await nextTick();
    expect(send.disabled).toBe(true);
    expect(button('.background-tools button', 'Stop test').disabled).toBe(false);
    expect(host.querySelector('.background-tools [role="alert"]')?.textContent).toContain('Tool execution is unavailable.');
  });
});

describe('display-time model catalogs', () => {
  it('can reopen an empty picker and queries at exactly 60 seconds, coalescing pending reads', async () => {
    vi.setSystemTime(59_999);
    await togglePicker();
    expect(document.querySelector('[aria-label="Select model"]')).not.toBeNull();
    expect(requests()).toHaveLength(1);
    await togglePicker();
    vi.setSystemTime(60_000);
    await togglePicker();
    expect(requests()).toHaveLength(2);
    await togglePicker();
    await togglePicker();
    expect(requests()).toHaveLength(2);
  });

  it('settles a correlated query error and permits another display-time attempt after 60 seconds', async () => {
    vi.setSystemTime(60_000);
    await togglePicker();
    receive({
      type: 'channel_error', requestId: requests()[1].requestId,
      code: 'CATALOG_FAILED', message: 'Catalog unavailable',
    });
    await nextTick();
    expect(host.textContent).toContain('Catalog unavailable');
    await togglePicker();
    vi.setSystemTime(119_999);
    await togglePicker();
    expect(requests()).toHaveLength(2);
    await togglePicker();
    vi.setSystemTime(120_000);
    await togglePicker();
    expect(requests()).toHaveLength(3);
  });
});

describe('approval composer mode', () => {
  it('replaces input and upload controls with the approval card and footer actions, then restores the draft', async () => {
    await prepareApprovalSession();
    const textarea = host.querySelector('textarea')!;
    textarea.value = 'Keep this draft';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await togglePicker();
    const request = approval('a', 'root', 'Original Smart reason');
    await nextTick();
    const composer = host.querySelector('.composer')!;
    const card = composer.querySelector('.approval-deck')!;
    expect(card).not.toBeNull();
    expect(host.querySelector('[data-chat-item-id="pending-a"]')).toBeNull();
    expect(card.querySelector('.approval-deck-reason')?.textContent).toContain('Original Smart reason');
    receive({
      type: 'session_approvals', requestId: lastRequest('get_session_approvals').requestId,
      approvals: [request],
    });
    await nextTick();
    expect(composer.querySelector('.approval-deck-reason')?.textContent).toContain('Original Smart reason');
    expect(composer.querySelector('textarea')).toBeNull();
    expect(composer.querySelector('input[type="file"]')).toBeNull();
    expect(composer.querySelector('.composer-hint')).toBeNull();
    expect(card.querySelector('.approval-actions')).toBeNull();
    expect([...composer.querySelectorAll<HTMLButtonElement>('.approval-actions button')]
      .map(action => action.textContent?.trim())).toEqual(['Stop', 'Deny', 'Allow']);
    expect(host.querySelector('.chat-log')?.closest('[inert]')).toBeNull();
    expect(document.querySelector('[aria-label="Select model"]')).toBeNull();
    expect(host.querySelector('.composer .model-picker-trigger')).toBeNull();
    expect(host.querySelector('.reasoning-picker-trigger')).toBeNull();

    approval('b');
    await nextTick();
    expect(host.querySelector('[data-approval-id]')?.getAttribute('data-approval-id')).toBe('a');
    button('.approval-deck-navigation button', 'Next approval').click();
    await nextTick();
    expect(composer.querySelector('.approval-deck-reason')).toBeNull();
    button('.approval-actions button', 'Allow').click();
    expect(socket.send).toHaveBeenCalledWith({ type: 'approval_resolve', id: 'b', decision: 'allow' });
    receive({
      type: 'approval_closed', id: 'b', result: { code: 'approved', source: 'user' },
    });

    await nextTick();
    expect(host.querySelector('[data-approval-id]')?.getAttribute('data-approval-id')).toBe('a');
    button('.approval-actions button', 'Stop').click();
    expect(socket.send).toHaveBeenCalledWith({ type: 'abort_turn', sessionId: 'root' });
    expect(composer.querySelector('textarea')).toBeNull();
    receive({
      type: 'approval_closed', id: 'a', result: { code: 'aborted', message: 'Turn aborted.' },
    });
    await nextTick();
    expect(composer.querySelector('.approval-deck')).toBeNull();
    expect(composer.querySelector('textarea')?.value).toBe('Keep this draft');
    expect(composer.querySelector('input[type="file"]')).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>('.composer .model-picker-trigger')?.disabled).toBe(false);
  });

  it('does not present an approval with a malformed optional reason', async () => {
    await prepareApprovalSession();
    receive({
      type: 'approval_requested', id: 'invalid', sessionId: 'root', turnId: 'turn-invalid',
      callId: 'call-invalid', toolName: 'exec', executionId: `execution-${'call-invalid'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }], reason: 42,
    });
    await nextTick();
    expect(host.querySelector('.approval-deck')).toBeNull();
    expect(host.querySelector('.composer textarea')).not.toBeNull();
  });

  it('keeps session switching usable and scopes the replacement and disabled actions to pending approvals', async () => {
    await prepareApprovalSession();
    approval('other-approval', 'other');
    await nextTick();
    expect(host.querySelector('.composer textarea')).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>('.composer .model-picker-trigger')?.disabled).toBe(false);
    host.querySelector<HTMLButtonElement>('[aria-label^="Reasoning and context:"]')!.click();
    await nextTick();
    expect(document.querySelector('[aria-label="Effort and context size options"]')).not.toBeNull();
    approval('a');
    await nextTick();
    expect(document.querySelector('[aria-label="Effort and context size options"]')).toBeNull();
    expect([...host.querySelectorAll<HTMLButtonElement>('.session-select-button')]
      .every(trigger => !trigger.disabled)).toBe(true);
    await selectSession('Other Session');
    expect(host.querySelector('[data-approval-id]')?.getAttribute('data-approval-id')).toBe('other-approval');
    button('.approval-actions button', 'Deny').click();
    expect(socket.send).toHaveBeenCalledWith({
      type: 'approval_resolve', id: 'other-approval', decision: 'deny',
    });
    receive({
      type: 'approval_closed', id: 'other-approval', result: { code: 'user_denied', message: 'User denied.' },
    });
    await nextTick();
    expect(host.querySelector('.composer textarea')).not.toBeNull();
    await selectSession('Root Session');
    expect(host.querySelector('[data-approval-id]')?.getAttribute('data-approval-id')).toBe('a');
    socket.callbacks!.onStatusChange('disconnected');
    await nextTick();
    expect([...host.querySelectorAll<HTMLButtonElement>('.approval-actions button')]
      .every(trigger => trigger.disabled)).toBe(true);
  });
});

describe('session-scoped composer preferences', () => {
  it('resets scroll following on session switch and follows latest history unless the user scrolls up', async () => {
    await prepareApprovalSession();
    const chatLog = host.querySelector<HTMLElement>('.chat-log');
    if (!chatLog) throw new Error('Missing chat log.');
    let height = 1000;
    let top = 0;
    Object.defineProperties(chatLog, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 400 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => { top = Math.max(0, Math.min(value, height - 400)); },
      },
    });

    top = 100;
    chatLog.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    await vi.advanceTimersByTimeAsync(20);
    await selectSession('Other Session');
    await nextTick();
    expect(top).toBe(600);

    height = 1800;
    receive({
      type: 'session_history', requestId: lastRequest('get_session_history').requestId,
      sessionId: 'other', items: [{ entryId: 'entry', role: 'user', content: 'History' }],
      hasMore: false, nextCursor: null,
    });
    await nextTick();
    await nextTick();
    expect(top).toBe(1400);

    await selectSession('Root Session');
    await nextTick();
    top = 100;
    chatLog.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    await vi.advanceTimersByTimeAsync(20);
    height = 2200;
    receive({
      type: 'session_history', requestId: lastRequest('get_session_history').requestId,
      sessionId: 'root', items: [{ entryId: 'root-entry', role: 'user', content: 'History' }],
      hasMore: false, nextCursor: null,
    });
    await nextTick();
    await nextTick();
    expect(top).toBe(100);
  });

  it('restores independent session choices and lets new sessions inherit a separate snapshot', async () => {
    await prepareApprovalSession(preferenceModels);
    await selectModel('beta');
    await selectReasoning('On', 'High');
    await selectSession('Other Session');
    await selectReasoning('Off', 'None');
    expectSelection('alpha', 'Off', 'None');
    await selectSession('Root Session');
    expectSelection('beta', 'On', 'High');
    await startNewSession();
    expectSelection('beta', 'On', 'High');
    await selectModel('alpha');
    await selectReasoning('Off', 'None');
    await selectSession('Root Session');
    expectSelection('beta', 'On', 'High');
    await selectSession('Other Session');
    expectSelection('alpha', 'Off', 'None');
  });

  it('keeps inherited choices through session creation and snapshots them in the first run', async () => {
    await prepareApprovalSession(preferenceModels);
    await selectModel('beta');
    await selectReasoning('On', 'High');
    await startNewSession();
    expect(socket.send.mock.calls.filter(([payload]) => payload.type === 'create_session')).toHaveLength(0);
    const textarea = host.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    expect(host.querySelector('.composer-hint')).toBeNull();
    expect(host.querySelector('.sidebar [aria-label="Select model"]')).toBeNull();
    textarea.value = 'Test preference snapshot';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    const send = [...host.querySelectorAll<HTMLButtonElement>('.composer button')]
      .find(candidate => candidate.textContent?.trim().endsWith('Send'));
    if (!send) throw new Error('Missing Send button.');
    send.click();
    await nextTick();
    receive({ type: 'session_created', requestId: lastRequest('create_session').requestId, sessionId: 'created' });
    await nextTick();
    expectSelection('beta', 'On', 'High');
    expect(socket.send).toHaveBeenCalledWith({
      type: 'run_turn', sessionId: 'created', message: 'Test preference snapshot',
      options: {
        modelReference: { providerId: 'builtin', modelId: 'beta' },
        reasoning: { thinking: 'on', effort: 'high' },
      },
    });
  });

  it('defaults per model and sends the exact selected input token limit', async () => {
    await prepareApprovalSession([
      { modelId: 'alpha', inputTokenBudget: 1_000_000, capabilities: { reasoning: { thinking: [], efforts: ['low', 'high'] } } },
      { modelId: 'beta', inputTokenBudget: 300 * 1024, capabilities: { reasoning: { thinking: [], efforts: ['low'] } } },
    ]);
    expect(host.querySelector('[aria-label^="Reasoning and context:"]')?.getAttribute('aria-label'))
      .toContain('512K');
    await selectModel('beta');
    expect(host.querySelector('[aria-label^="Reasoning and context:"]')?.getAttribute('aria-label'))
      .toContain('300K');
    expect(host.querySelector<HTMLButtonElement>('[aria-label^="Reasoning and context:"]')?.getAttribute('aria-label'))
      .not.toContain('256K');
    await selectModel('alpha');
    host.querySelector<HTMLButtonElement>('[aria-label^="Reasoning and context:"]')!.click();
    await nextTick();
    const option = [...document.querySelectorAll<HTMLButtonElement>('.composer-picker-panel .segment')]
      .find(button => button.textContent?.trim() === '128K');
    if (!option) throw new Error('Missing 128K preset.');
    option.click();
    await nextTick();
    expect(document.querySelector('.composer-picker-panel')).not.toBeNull();
    expect(host.querySelector('[aria-label^="Reasoning and context:"]')?.getAttribute('aria-label'))
      .toContain('128K');
    const textarea = host.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    textarea.value = 'Exact budget';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    button('.composer button', 'Send').click();
    await nextTick();
    expect(socket.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'run_turn', sessionId: 'root',
      options: expect.objectContaining({ inputTokenLimit: 131072 }),
    }));
  });

  it('shows built-in model names with one compact K-or-M subtitle and no capability labels', async () => {
    await prepareApprovalSession([{
      modelId: 'llm-relay:deepseek-v4.1',
      displayName: 'llm-relay / DeepSeek V4.1 Flash 1017',
      inputTokenBudget: 980_000,
      capabilities: {
        toolUse: true,
        mediaKinds: ['image'],
        reasoning: { thinking: ['on', 'off'], efforts: ['low', 'high'] },
      },
    }]);
    const trigger = host.querySelector('.composer-model-picker .model-picker-trigger');
    expect(trigger?.textContent?.trim()).toBe('DeepSeek V4.1 Flash 1017');
    expect(host.querySelector('[aria-label^="Reasoning and context:"]')?.textContent).toContain('512K');
    await togglePicker();
    const option = document.querySelector<HTMLButtonElement>('[aria-label="Select model"] [role="option"]');
    expect(option?.querySelector('.model-picker-option-name')?.textContent).toBe('DeepSeek V4.1 Flash 1017');
    const subtitles = option ? [...option.querySelectorAll('.model-picker-option-copy > span')].slice(1) : [];
    expect(subtitles.map(subtitle => subtitle.textContent?.trim())).toEqual(['957K']);
    expect(option?.textContent).not.toContain('llm-relay');
    expect(option?.textContent).not.toContain('input budget');
    expect(option?.textContent).not.toContain('Effort');
  });

  it('shows a known model-default budget as a compact number while still omitting the request cap', async () => {
    await prepareApprovalSession([{
      modelId: 'alpha',
      inputTokenBudget: 980_000,
      capabilities: { reasoning: { thinking: [], efforts: ['low', 'high'] } },
    }]);
    host.querySelector<HTMLButtonElement>('[aria-label^="Reasoning and context:"]')!.click();
    await nextTick();
    const labels = [...document.querySelectorAll<HTMLButtonElement>('.effort-picker-panel .segment')]
      .map(button => button.textContent?.trim());
    expect(labels).toEqual(['Default', 'Low', 'High', '128K', '256K', '512K', '957K']);
    const modelDefault = [...document.querySelectorAll<HTMLButtonElement>('.effort-picker-panel .segment')]
      .find(button => button.textContent?.trim() === '957K');
    if (!modelDefault) throw new Error('Missing numeric model-default option.');
    modelDefault.click();
    await nextTick();
    expect(host.querySelector('[aria-label^="Reasoning and context:"]')?.getAttribute('aria-label'))
      .toBe('Reasoning and context: 957K');
    const textarea = host.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    textarea.value = 'Uncapped known budget';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    button('.composer button', 'Send').click();
    await nextTick();
    const sent = lastRequest('run_turn') as { options?: Record<string, unknown> };
    expect(sent.options).not.toHaveProperty('inputTokenLimit');
  });

  it('defaults a model switch to the full small budget or the 512K cap', async () => {
    await prepareApprovalSession([
      { modelId: 'alpha', inputTokenBudget: 1_000_000 },
      { modelId: 'beta', inputTokenBudget: 300 * 1024 },
    ]);
    const contextLabel = () => host.querySelector('[aria-label^="Reasoning and context:"]')?.getAttribute('aria-label');
    expect(contextLabel()).toContain('512K');
    await selectModel('beta');
    expect(contextLabel()).toBe('Reasoning and context: 300K');
    await selectModel('alpha');
    expect(contextLabel()).toBe('Reasoning and context: 512K');
    await selectModel('beta');
    expect(contextLabel()).toBe('Reasoning and context: 300K');
    const textarea = host.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    textarea.value = 'Use the full small-model budget';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    button('.composer button', 'Send').click();
    await nextTick();
    const sent = lastRequest('run_turn') as { options?: Record<string, unknown> };
    expect(sent.options).not.toHaveProperty('inputTokenLimit');
  });

  it('waits for draft permission validation before changing mode or sending', async () => {
    await prepareApprovalSession();
    await startNewSession();
    const textarea = host.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    textarea.value = 'Draft';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    const send = button('.composer button', 'Send');
    const picker = host.querySelector<HTMLButtonElement>('.permission-panel .model-picker-trigger')!;
    const choose = async (option: string) => {
      picker.click();
      await nextTick();
      const choice = [...host.querySelectorAll<HTMLButtonElement>('.permission-panel [role="option"]')]
        .find(candidate => candidate.querySelector('.model-picker-option-name')?.textContent === option);
      if (!choice) throw new Error(`Missing ${option} permission option.`);
      choice.click();
      await nextTick();
      return lastRequest('validate_session_permission_mode');
    };

    const smart = await choose('Smart approvals');
    expect(smart).toEqual({ type: 'validate_session_permission_mode', requestId: smart.requestId, mode: 'smart' });
    expect(picker.textContent).toContain('Manual permissions');
    expect(send.disabled).toBe(true);
    receive({
      type: 'channel_error', requestId: smart.requestId,
      code: 'SANDBOX_REQUIRED', message: 'Sandbox is required.',
    });
    await nextTick();
    expect(picker.textContent).toContain('Manual permissions');
    expect(host.textContent).toContain('Sandbox is required.');
    expect(send.disabled).toBe(false);

    const retry = await choose('Smart approvals');
    receive({ type: 'session_permission_mode_validated', requestId: retry.requestId, mode: 'smart' });
    await nextTick();
    expect(picker.textContent).toContain('Smart approvals');
    const manual = await choose('Manual permissions');
    expect(manual).toMatchObject({ mode: 'manual' });
    expect(picker.textContent).toContain('Smart approvals');
    receive({ type: 'session_permission_mode_validated', requestId: manual.requestId, mode: 'manual' });
    await nextTick();
    expect(picker.textContent).toContain('Manual permissions');
    expect(socket.send.mock.calls.some(([payload]) => payload.type === 'create_session')).toBe(false);
  });

  it('keeps Allow all unavailable until an applied Sandbox snapshot enables it', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const permissionRequests = () => socket.send.mock.calls.map(([payload]) => payload)
      .filter(payload => payload.type === 'validate_session_permission_mode'
        || payload.type === 'set_session_permission_mode');
    const openPermissions = async () => {
      const trigger = host.querySelector<HTMLButtonElement>('.permission-panel .model-picker-trigger')!;
      expect(trigger.disabled).toBe(false);
      trigger.click();
      await nextTick();
    };
    const allowAll = () => {
      const option = [...host.querySelectorAll<HTMLButtonElement>('.permission-panel [role="option"]')]
        .find(candidate => candidate.querySelector('.model-picker-option-name')?.textContent === 'Allow all for this Session');
      if (!option) throw new Error('Missing Allow all permission option.');
      return option;
    };
    const description = (option: HTMLButtonElement) =>
      option.querySelector('.model-picker-option-id')?.textContent?.replace(/\s+/g, ' ').trim();
    const danger = (option: HTMLButtonElement) =>
      option.querySelector('.permission-option-danger')?.textContent?.replace(/\s+/g, ' ').trim();

    await openPermissions();
    expect(allowAll().disabled).toBe(true);
    expect(description(allowAll())).toBe('Sandbox required');
    expect(danger(allowAll())).toBe('Sandbox required');
    allowAll().click();
    await nextTick();
    expect(confirm).not.toHaveBeenCalled();
    expect(permissionRequests()).toEqual([]);

    receive({ type: 'sandbox_mode_changed', mode: 'invalid' });
    await nextTick();
    expect(allowAll().disabled).toBe(true);
    expect(danger(allowAll())).toBe('Sandbox required');

    receive({ type: 'sandbox_mode_changed', mode: 'strict' });
    await nextTick();
    expect(allowAll().disabled).toBe(false);
    expect(description(allowAll())).toBe('Runs tools without asking');
    expect(danger(allowAll())).toBeUndefined();
    allowAll().click();
    await nextTick();
    expect(confirm).toHaveBeenCalledOnce();
    const request = lastRequest('validate_session_permission_mode');
    expect(request).toMatchObject({ mode: 'allow_all' });
    receive({ type: 'session_permission_mode_validated', requestId: request.requestId, mode: 'allow_all' });
    await nextTick();

    receive({ type: 'sandbox_mode_changed', mode: 'off' });
    await nextTick();
    await openPermissions();
    expect(allowAll().disabled).toBe(true);
    expect(description(allowAll())).toBe('Sandbox required');
    expect(danger(allowAll())).toBe('Sandbox required');
    allowAll().click();
    await nextTick();
    expect(confirm).toHaveBeenCalledOnce();
    expect(permissionRequests()).toHaveLength(1);

    receive({ type: 'sandbox_mode_changed', mode: 'permissive' });
    await nextTick();
    expect(allowAll().disabled).toBe(false);
    expect(description(allowAll())).toBe('Runs tools without asking');
    expect(danger(allowAll())).toBeUndefined();
  });

  it('discards applied Sandbox availability on disconnect and waits for a fresh snapshot', async () => {
    receive({ type: 'sandbox_mode_changed', mode: 'strict' });
    await nextTick();
    const opener = async () => {
      const trigger = host.querySelector<HTMLButtonElement>('.permission-panel .model-picker-trigger')!;
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
      await nextTick();
      return [...host.querySelectorAll<HTMLButtonElement>('.permission-panel [role="option"]')]
        .find(candidate => candidate.querySelector('.model-picker-option-name')?.textContent === 'Allow all for this Session')!;
    };
    expect((await opener()).disabled).toBe(false);

    socket.callbacks!.onClose('Disconnected for test');
    await nextTick();
    expect((await opener()).disabled).toBe(true);

    receive({ type: 'hello_ack', clientId: 'client' });
    await nextTick();
    expect((await opener()).disabled).toBe(true);

    receive({ type: 'sandbox_mode_changed', mode: 'permissive' });
    await nextTick();
    expect((await opener()).disabled).toBe(false);
  });

  it('keeps the final server refusal when Sandbox turns off before an Allow all request finishes', async () => {
    await prepareApprovalSession();
    receive({ type: 'session_permission_mode_changed', sessionId: 'root', mode: 'manual', changedAt: 1 });
    await nextTick();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    receive({ type: 'sandbox_mode_changed', mode: 'strict' });
    await nextTick();

    const trigger = host.querySelector<HTMLButtonElement>('.permission-panel .model-picker-trigger')!;
    trigger.click();
    await nextTick();
    const option = () => [...host.querySelectorAll<HTMLButtonElement>('.permission-panel [role="option"]')]
      .find(candidate => candidate.querySelector('.model-picker-option-name')?.textContent === 'Allow all for this Session');
    option()!.click();
    await nextTick();
    expect(confirm).toHaveBeenCalledOnce();
    expect(lastRequest('set_session_permission_mode')).toEqual({
      type: 'set_session_permission_mode', sessionId: 'root', mode: 'allow_all',
    });

    receive({ type: 'sandbox_mode_changed', mode: 'off' });
    receive({ type: 'channel_error', code: 'SANDBOX_REQUIRED', message: 'Sandbox is required.' });
    await nextTick();
    expect(host.textContent).toContain('SANDBOX_REQUIRED: Sandbox is required.');
    expect(trigger.disabled).toBe(false);
    trigger.click();
    await nextTick();
    expect(option()?.disabled).toBe(true);
    expect(option()?.querySelector('.model-picker-option-id')?.textContent?.trim()).toBe('Sandbox required');
    expect(option()?.querySelector('.permission-option-danger')?.textContent?.trim()).toBe('Sandbox required');
    expect(confirm).toHaveBeenCalledOnce();
    expect(socket.send.mock.calls.map(([payload]) => payload)
      .filter(payload => payload.type === 'set_session_permission_mode')).toHaveLength(1);
  });

  it('reconciles inactive choices against new capabilities and preserves valid choices through reconnect', async () => {
    await prepareApprovalSession(preferenceModels);
    await selectModel('beta');
    await selectReasoning('On', 'High');
    await selectSession('Other Session');
    await selectReasoning('Off', 'None');
    socket.callbacks!.onClose('Disconnected for test');
    socket.callbacks!.onStatusChange('connected');
    receive({ type: 'hello_ack', clientId: 'client' });
    receive({ ...lastRequest('subscribe_session'), type: 'session_subscribed' });
    receive({
      type: 'model_catalog', requestId: requests().at(-1)!.requestId,
      catalog: { generation: 3, defaultSelection: { state: 'unset' }, providers: [{
        providerId: 'builtin', displayName: 'Built-in', models: preferenceModels,
      }] },
    });
    await nextTick();
    expectSelection('alpha', 'Off', 'None');
    vi.setSystemTime(120_000);
    await togglePicker();
    receive({
      type: 'model_catalog', requestId: requests().at(-1)!.requestId,
      catalog: { generation: 4, defaultSelection: { state: 'unset' }, providers: [{
        providerId: 'builtin', displayName: 'Built-in',
        models: [{ modelId: 'alpha', capabilities: {
          reasoning: { thinking: ['on'], efforts: ['low'] },
        } }],
      }] },
    });
    await nextTick();
    expectSelection('alpha', 'Default', 'Default');
    await selectSession('Root Session');
    expectSelection('alpha', 'On', 'Default');
    expect(host.textContent).not.toContain('reset to Default because the selected model');
  });
});
