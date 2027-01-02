// @vitest-environment happy-dom

import { afterEach, expect, it } from 'vitest';
import { createApp, h, nextTick, reactive, type App } from 'vue';
import type { ConversationItem } from '../client/conversation';
import ConversationPanel from './ConversationPanel.vue';

const CHAT_VIEWPORT_TOP = 50;
const CHAT_VIEWPORT_HEIGHT = 400;

let app: App | undefined;
let host: HTMLDivElement;
type PanelHandle = Pick<InstanceType<typeof ConversationPanel>, 'scrollToBottom'>;
let panel: PanelHandle | undefined;

function isPanelHandle(value: unknown): value is PanelHandle {
  return typeof value === 'object'
    && value !== null
    && 'scrollToBottom' in value
    && typeof value.scrollToBottom === 'function';
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  panel = undefined;
  host?.remove();
});

function userItem(id: string, text: string, extra: Partial<ConversationItem> = {}): ConversationItem {
  return { id, kind: 'user', label: 'You', timestamp: 1, text, ...extra };
}

function assistantItem(id: string): ConversationItem {
  return { id, kind: 'turn', label: 'Assistant', timestamp: 1, turnId: null, segments: [] };
}

async function nextFrame(): Promise<void> {
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
}

function latestButton(): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>('.chat-scroll-latest');
}

function previousUserButton(): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>('.chat-previous-user');
}

interface MountOptions {
  items?: ConversationItem[];
  sessionId?: string;
  scrollHeight?: number;
}

async function mount(options: MountOptions = {}) {
  host = document.createElement('div');
  document.body.append(host);
  const props = reactive({
    currentSessionLabel: 'Test',
    pendingApprovalCount: 0,
    isConnected: true,
    connectionStatus: 'connected',
    historyStatus: 'loaded',
    displayedChatItems: options.items ?? [],
    sessionId: options.sessionId ?? 'session',
    itemsBySession: {},
    scopes: [],
    historyHasMore: false,
    historyError: '',
    canRetryHistory: false,
  });
  app = createApp({
    setup: () => () => h(ConversationPanel, {
      ...props,
      ref: instance => {
        panel = isPanelHandle(instance) ? instance : undefined;
      },
    }),
  });
  app.mount(host);
  await nextTick();

  const chatLog = host.querySelector<HTMLElement>('.chat-log');
  if (!chatLog) throw new Error('Missing chat log.');
  let scrollHeight = options.scrollHeight ?? 1000;
  let scrollTop = 0;
  Object.defineProperties(chatLog, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, get: () => CHAT_VIEWPORT_HEIGHT },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, Math.max(0, scrollHeight - CHAT_VIEWPORT_HEIGHT)));
      },
    },
  });
  Object.defineProperty(chatLog, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(0, CHAT_VIEWPORT_TOP, 600, CHAT_VIEWPORT_HEIGHT),
  });

  return {
    chatLog,
    props,
    setScrollHeight: (value: number) => { scrollHeight = value; },
    loadImage: async () => {
      const image = document.createElement('img');
      chatLog.append(image);
      image.dispatchEvent(new Event('load'));
      await nextFrame();
    },
  };
}

function positionMessage(
  chatLog: HTMLElement,
  id: string,
  initial: { top: number; height: number },
) {
  const element = [...chatLog.children].find(child =>
    child instanceof HTMLElement && child.dataset.chatItemId === id);
  if (!element) throw new Error(`Missing message ${id}.`);
  let top = initial.top;
  let height = initial.height;
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(
      0,
      CHAT_VIEWPORT_TOP + top - chatLog.scrollTop,
      500,
      height,
    ),
  });
  return {
    setHeight: (value: number) => { height = value; },
  };
}

function scrollTo(chatLog: HTMLElement, top: number): void {
  chatLog.scrollTop = top;
  chatLog.dispatchEvent(new Event('scroll'));
}

it('follows the bottom when an image loads after the initial scroll', async () => {
  const { chatLog, setScrollHeight, loadImage } = await mount();
  chatLog.scrollTop = 600;
  setScrollHeight(1200);

  await loadImage();

  expect(chatLog.scrollTop).toBe(800);
});

it('does not pull the conversation down after the user scrolls up', async () => {
  const { chatLog, setScrollHeight, loadImage } = await mount();
  chatLog.scrollTop = 500;
  chatLog.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  panel?.scrollToBottom('session');
  await nextTick();
  expect(chatLog.scrollTop).toBe(500);
  setScrollHeight(1300);

  await loadImage();

  expect(chatLog.scrollTop).toBe(500);
});

it('shows the jump-to-latest button only after follow pauses and resumes following on click', async () => {
  const { chatLog, setScrollHeight } = await mount();
  expect(latestButton()).toBeNull();

  chatLog.scrollTop = 550;
  chatLog.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
  await nextFrame();
  expect(latestButton()).toBeNull();

  chatLog.scrollTop = 500;
  chatLog.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
  await nextFrame();

  const button = latestButton();
  expect(button).not.toBeNull();
  expect(button?.getAttribute('title')).toBe('Scroll to latest message');
  expect(button?.getAttribute('aria-label')).toBe('Scroll to latest message');
  button?.click();
  await nextTick();

  expect(latestButton()).toBeNull();
  expect(chatLog.scrollTop).toBe(600);

  setScrollHeight(1200);
  panel?.scrollToBottom('session');
  await nextTick();
  expect(chatLog.scrollTop).toBe(800);
});

it('keeps the previous-user capsule hidden inside the gap and updates its normalized text', async () => {
  const items = [
    userItem('u0', 'Earlier prompt'),
    assistantItem('a0'),
    userItem('u1', '  第一行\n\n第二行\t结束  '),
    userItem('u2', 'Latest prompt'),
  ];
  const { chatLog, props } = await mount({ items });
  positionMessage(chatLog, 'u0', { top: -300, height: 40 });
  positionMessage(chatLog, 'u1', { top: 0, height: 40 });
  positionMessage(chatLog, 'u2', { top: 300, height: 40 });

  scrollTo(chatLog, 87);
  await nextFrame();
  expect(previousUserButton()).toBeNull();

  scrollTo(chatLog, 88);
  await nextFrame();
  const button = previousUserButton();
  expect(button).not.toBeNull();
  expect(button?.querySelector('.chat-previous-user-label')?.textContent).toBe('第一行 第二行 结束');
  expect(button?.getAttribute('title')).toBe('Return to previous user message: 第一行 第二行 结束');

  props.displayedChatItems = [
    items[0]!,
    items[1]!,
    userItem('u1', '  更新后\n提示  '),
    items[3]!,
  ];
  await nextTick();
  scrollTo(chatLog, 88);
  await nextFrame();
  expect(previousUserButton()?.querySelector('.chat-previous-user-label')?.textContent).toBe('更新后 提示');

  positionMessage(chatLog, 'u1', { top: 0, height: 60 });
  window.dispatchEvent(new Event('resize'));
  await nextFrame();
  expect(previousUserButton()).toBeNull();
});

it('returns to the previous User message without resuming bottom following', async () => {
  const items = [
    userItem('u0', 'Earlier prompt'),
    userItem('u1', 'Current prompt'),
    userItem('u2', 'Later prompt'),
  ];
  const { chatLog } = await mount({ items });
  positionMessage(chatLog, 'u0', { top: 0, height: 40 });
  positionMessage(chatLog, 'u1', { top: 200, height: 40 });
  positionMessage(chatLog, 'u2', { top: 500, height: 40 });

  chatLog.scrollTop = 300;
  chatLog.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
  await nextFrame();
  expect(latestButton()).not.toBeNull();
  expect(previousUserButton()?.querySelector('.chat-previous-user-label')?.textContent).toBe('Current prompt');

  previousUserButton()?.click();
  await nextTick();
  await nextFrame();

  expect(chatLog.scrollTop).toBe(200);
  expect(previousUserButton()).toBeNull();
  expect(latestButton()).not.toBeNull();

  panel?.scrollToBottom('session');
  await nextTick();
  expect(chatLog.scrollTop).toBe(200);
});

it('keeps an attachment-only fallback label and the full text for CSS ellipsis', async () => {
  const longText = '很长的用户消息内容 '.repeat(24).trim();
  const items = [
    userItem('attachment', ' \n\t ', {
      attachmentSummaries: [{ type: 'image', mime: 'image/png', bytes: 20 }],
    }),
    userItem('long', longText),
  ];
  const { chatLog } = await mount({ items });
  positionMessage(chatLog, 'attachment', { top: -300, height: 40 });
  positionMessage(chatLog, 'long', { top: 400, height: 40 });

  scrollTo(chatLog, 0);
  await nextFrame();
  expect(previousUserButton()?.querySelector('.chat-previous-user-label')?.textContent).toBe('Attachments');

  scrollTo(chatLog, 500);
  await nextFrame();
  const button = previousUserButton();
  expect(button?.querySelector('.chat-previous-user-label')?.textContent).toBe(longText);
  expect(button?.getAttribute('aria-label')).toBe(`Return to previous user message: ${longText}`);
});

it('clears both controls and returns to the bottom when the Session changes', async () => {
  const items = [userItem('u0', 'First prompt'), userItem('u1', 'Current prompt')];
  const { chatLog, props, setScrollHeight } = await mount({ items });
  positionMessage(chatLog, 'u0', { top: 0, height: 40 });
  positionMessage(chatLog, 'u1', { top: 200, height: 40 });

  chatLog.scrollTop = 300;
  chatLog.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
  await nextFrame();
  expect(previousUserButton()).not.toBeNull();
  expect(latestButton()).not.toBeNull();

  setScrollHeight(300);
  props.sessionId = 'other-session';
  props.displayedChatItems = [userItem('fresh', 'Fresh prompt')];
  await nextTick();
  positionMessage(chatLog, 'fresh', { top: 0, height: 40 });
  await nextFrame();

  expect(chatLog.scrollTop).toBe(0);
  expect(previousUserButton()).toBeNull();
  expect(latestButton()).toBeNull();
});
