// @vitest-environment happy-dom

import { afterEach, expect, it } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import type { ConversationItem } from '../client/conversation';
import ConversationPanel from './ConversationPanel.vue';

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

async function mount() {
  host = document.createElement('div');
  document.body.append(host);
  app = createApp({
    setup: () => () => h(ConversationPanel, {
      currentSessionLabel: 'Test',
      pendingApprovalCount: 0,
      isConnected: true,
      connectionStatus: 'connected',
      historyStatus: 'loaded',
      displayedChatItems: [] as ConversationItem[],
      sessionId: 'session',
      itemsBySession: {},
      scopes: [],
      historyHasMore: false,
      historyError: '',
      canRetryHistory: false,
      ref: instance => {
        panel = isPanelHandle(instance) ? instance : undefined;
      },
    }),
  });
  app.mount(host);
  await nextTick();

  const chatLog = host.querySelector<HTMLElement>('.chat-log');
  if (!chatLog) throw new Error('Missing chat log.');
  let scrollHeight = 1000;
  let scrollTop = 0;
  Object.defineProperties(chatLog, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, get: () => 400 },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = Math.max(0, Math.min(value, scrollHeight - 400)); },
    },
  });

  return {
    chatLog,
    setScrollHeight: (value: number) => { scrollHeight = value; },
    loadImage: async () => {
      const image = document.createElement('img');
      chatLog.append(image);
      image.dispatchEvent(new Event('load'));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    },
  };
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
