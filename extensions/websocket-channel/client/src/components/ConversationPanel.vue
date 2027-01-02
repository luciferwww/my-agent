<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ArrowDown, ArrowUp, Menu } from '@lucide/vue';

import type {
  ConversationItem,
} from '../client/conversation';
import MessageItem from './MessageItem.vue';
import type { SubagentScope } from '../client/history';

const CHAT_FOLLOW_THRESHOLD_PX = 80;
const PREVIOUS_USER_GAP_PX = 48;
const PREVIOUS_USER_TOP_TOLERANCE_PX = 1;

interface HistoryScrollAnchor {
  itemId: string;
  viewportOffset: number;
}

interface PreviousUserTarget {
  key: string;
  label: string;
}

const props = defineProps<{
  currentSessionLabel: string;
  pendingApprovalCount: number;
  isConnected: boolean;
  connectionStatus: string;
  historyStatus: string;
  displayedChatItems: ConversationItem[];
  sessionId: string;
  itemsBySession: Record<string, ConversationItem[]>;
  scopes: SubagentScope[];
  historyHasMore: boolean;
  historyError: string;
  canRetryHistory: boolean;
}>();

const emit = defineEmits<{
  openSidebar: [];
  loadEarlierHistory: [];
  retryHistory: [];
}>();

const chatLogElement = ref<HTMLElement>();
const mobileSidebarTrigger = ref<HTMLButtonElement>();
const sidebarOpen = ref(false);
const isFollowingBottom = ref(true);
const previousUserTarget = ref<PreviousUserTarget | null>(null);
let userScrollRevision = 0;
let scrollbarPointerId: number | undefined;
let viewportUpdateFrame: number | undefined;
let resizeObserver: ResizeObserver | undefined;

watch(() => props.sessionId, sessionId => {
  userScrollRevision++;
  scrollbarPointerId = undefined;
  cancelPreviousUserTargetUpdate();
  previousUserTarget.value = null;
  scrollToBottom(sessionId, true);
}, { flush: 'sync' });

watch(
  () => props.displayedChatItems,
  () => { schedulePreviousUserTargetUpdate(); },
  { flush: 'post' },
);

function handleScrollbarPointerMove(event: PointerEvent): void {
  if (event.pointerId === scrollbarPointerId) noteUserScroll();
}

function clearScrollbarPointer(event: PointerEvent): void {
  if (event.pointerId === scrollbarPointerId) scrollbarPointerId = undefined;
}

onMounted(() => {
  window.addEventListener('pointermove', handleScrollbarPointerMove);
  window.addEventListener('pointerup', clearScrollbarPointer);
  window.addEventListener('pointercancel', clearScrollbarPointer);
  window.addEventListener('resize', schedulePreviousUserTargetUpdate);
  const element = chatLogElement.value;
  if (element && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(schedulePreviousUserTargetUpdate);
    resizeObserver.observe(element);
  }
  schedulePreviousUserTargetUpdate();
});

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', handleScrollbarPointerMove);
  window.removeEventListener('pointerup', clearScrollbarPointer);
  window.removeEventListener('pointercancel', clearScrollbarPointer);
  window.removeEventListener('resize', schedulePreviousUserTargetUpdate);
  resizeObserver?.disconnect();
  resizeObserver = undefined;
  cancelPreviousUserTargetUpdate();
});

function distanceFromBottom(element: HTMLElement): number {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

function previousUserLabel(item: ConversationItem): string {
  const text = item.text?.replace(/\s+/g, ' ').trim();
  if (text) return text;
  if ((item.attachments?.length ?? 0) > 0 || (item.attachmentSummaries?.length ?? 0) > 0) {
    return 'Attachments';
  }
  return 'Previous message';
}

function updatePreviousUserTarget(): void {
  const element = chatLogElement.value;
  if (!element) {
    previousUserTarget.value = null;
    return;
  }
  const items = new Map<string, ConversationItem>();
  for (const item of props.displayedChatItems) {
    if (item.kind === 'user') items.set(String(item.id), item);
  }
  const viewportTop = element.getBoundingClientRect().top;
  let nearest: { item: ConversationItem; bottom: number } | undefined;
  for (const child of element.children) {
    if (
      !(child instanceof HTMLElement)
      || !child.matches('.message.user[data-chat-item-id]')
    ) {
      continue;
    }
    const item = items.get(child.dataset.chatItemId ?? '');
    if (!item) continue;
    const rect = child.getBoundingClientRect();
    if (rect.top > viewportTop + PREVIOUS_USER_TOP_TOLERANCE_PX) break;
    nearest = { item, bottom: rect.bottom };
  }
  if (!nearest || viewportTop - nearest.bottom < PREVIOUS_USER_GAP_PX) {
    previousUserTarget.value = null;
    return;
  }
  previousUserTarget.value = {
    key: String(nearest.item.id),
    label: previousUserLabel(nearest.item),
  };
}

function schedulePreviousUserTargetUpdate(): void {
  if (viewportUpdateFrame !== undefined) return;
  viewportUpdateFrame = requestAnimationFrame(() => {
    viewportUpdateFrame = undefined;
    updatePreviousUserTarget();
  });
}

function cancelPreviousUserTargetUpdate(): void {
  if (viewportUpdateFrame === undefined) return;
  cancelAnimationFrame(viewportUpdateFrame);
  viewportUpdateFrame = undefined;
}

function handleScroll(): void {
  schedulePreviousUserTargetUpdate();
}

function noteUserScroll(): void {
  const element = chatLogElement.value;
  if (!element) return;
  const revision = ++userScrollRevision;
  requestAnimationFrame(() => {
    if (revision !== userScrollRevision || chatLogElement.value !== element) return;
    isFollowingBottom.value = distanceFromBottom(element) <= CHAT_FOLLOW_THRESHOLD_PX;
    updatePreviousUserTarget();
  });
}

function handleScrollKeydown(event: KeyboardEvent): void {
  if (['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp', ' '].includes(event.key)) {
    noteUserScroll();
  }
}

function handleScrollbarPointerDown(event: PointerEvent): void {
  const element = chatLogElement.value;
  if (!element || event.pointerType === 'touch') return;
  const scrollbarWidth = element.offsetWidth - element.clientWidth;
  if (scrollbarWidth <= 0) return;
  const bounds = element.getBoundingClientRect();
  const isRightToLeft = getComputedStyle(element).direction === 'rtl';
  const onScrollbar = isRightToLeft
    ? event.clientX <= bounds.left + scrollbarWidth
    : event.clientX >= bounds.right - scrollbarWidth;
  if (onScrollbar) scrollbarPointerId = event.pointerId;
}

function handleImageLoad(event: Event): void {
  if (!(event.target instanceof HTMLImageElement)) return;
  if (!isFollowingBottom.value) {
    schedulePreviousUserTargetUpdate();
    return;
  }
  const sessionId = props.sessionId;
  const revision = userScrollRevision;
  requestAnimationFrame(() => {
    const element = chatLogElement.value;
    if (
      revision !== userScrollRevision
      || !isFollowingBottom.value
      || sessionId !== props.sessionId
      || !element
    ) {
      return;
    }
    element.scrollTop = element.scrollHeight;
    updatePreviousUserTarget();
  });
}

function scrollToBottom(sessionId: string, force = false): void {
  const element = chatLogElement.value;
  if (force) {
    if (sessionId !== props.sessionId) return;
    isFollowingBottom.value = true;
    const revision = userScrollRevision;
    nextTick(() => {
      const currentElement = chatLogElement.value;
      if (sessionId === props.sessionId && revision === userScrollRevision && currentElement) {
        currentElement.scrollTop = currentElement.scrollHeight;
        updatePreviousUserTarget();
      }
    });
    return;
  }
  if (sessionId !== props.sessionId || !element) return;
  const initialScrollTop = element.scrollTop;
  if (distanceFromBottom(element) <= CHAT_FOLLOW_THRESHOLD_PX) {
    isFollowingBottom.value = true;
  } else if (!isFollowingBottom.value) {
    return;
  }
  nextTick(() => {
    const currentElement = chatLogElement.value;
    if (
      sessionId !== props.sessionId
      || !currentElement
      || !isFollowingBottom.value
      || currentElement.scrollTop < initialScrollTop
    ) {
      return;
    }
    currentElement.scrollTop = currentElement.scrollHeight;
    updatePreviousUserTarget();
  });
}

function scrollToLatest(): void {
  scrollToBottom(props.sessionId, true);
}

function scrollToPreviousUser(): void {
  const target = previousUserTarget.value;
  const element = chatLogElement.value;
  if (!target || !element) return;
  const targetElement = [...element.children].find(child =>
    child instanceof HTMLElement
    && child.matches('.message.user[data-chat-item-id]')
    && child.dataset.chatItemId === target.key);
  if (!targetElement) return;
  const viewportTop = element.getBoundingClientRect().top;
  const targetTop = targetElement.getBoundingClientRect().top;
  element.scrollTop += targetTop - viewportTop;
  updatePreviousUserTarget();
  schedulePreviousUserTargetUpdate();
}

function captureHistoryScrollAnchor(sessionId: string): HistoryScrollAnchor | null {
  const element = chatLogElement.value;
  if (sessionId !== props.sessionId || !element) return null;
  const containerRect = element.getBoundingClientRect();
  const anchor = [...element.querySelectorAll<HTMLElement>('[data-chat-item-id]')]
    .find(candidate => {
      const rect = candidate.getBoundingClientRect();
      return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
    });
  const itemId = anchor?.dataset.chatItemId;
  if (!anchor || !itemId) return null;
  return {
    itemId,
    viewportOffset: anchor.getBoundingClientRect().top - containerRect.top,
  };
}

function restoreHistoryScrollAnchor(
  sessionId: string,
  anchor: HistoryScrollAnchor | null,
): void {
  if (!anchor || sessionId !== props.sessionId) return;
  nextTick(() => {
    const element = chatLogElement.value;
    if (sessionId !== props.sessionId || !element) return;
    const anchoredElement = [...element.querySelectorAll<HTMLElement>('[data-chat-item-id]')]
      .find(candidate => candidate.dataset.chatItemId === anchor.itemId);
    if (!anchoredElement) return;
    const containerTop = element.getBoundingClientRect().top;
    const viewportOffset = anchoredElement.getBoundingClientRect().top - containerTop;
    element.scrollTop += viewportOffset - anchor.viewportOffset;
    updatePreviousUserTarget();
  });
}

defineExpose({
  getMobileSidebarTrigger: () => mobileSidebarTrigger.value,
  setSidebarOpen: (open: boolean) => { sidebarOpen.value = open; },
  scrollToBottom,
  captureHistoryScrollAnchor,
  restoreHistoryScrollAnchor,
});
</script>

<template>
  <div class="chat-top">
    <header class="chat-header">
      <div>
        <h2 class="chat-title">Conversation</h2>
        <p class="chat-subtitle">{{ currentSessionLabel }}</p>
      </div>
      <div class="chat-header-actions">
        <button
          ref="mobileSidebarTrigger"
          class="icon-button mobile-sidebar-trigger"
          type="button"
          title="Open navigation"
          aria-label="Open navigation"
          aria-controls="sidebar-panel"
          :aria-expanded="sidebarOpen"
          @click="emit('openSidebar')"
        ><Menu aria-hidden="true" /></button>
        <div v-if="pendingApprovalCount > 0" class="waiting-badge">
          {{ pendingApprovalCount }} approval request waiting
        </div>
      </div>
    </header>

    <div v-if="!isConnected" class="connection-banner" role="status">
      {{ connectionStatus === 'disconnected'
        ? 'Agent unavailable. Retrying automatically…'
        : 'Connecting to your agent…' }}
    </div>
  </div>

  <div class="chat-viewport">
    <section
      ref="chatLogElement"
      class="chat-log"
      @wheel.passive="noteUserScroll"
      @touchmove.passive="noteUserScroll"
      @scroll.passive="handleScroll"
      @keydown.capture="handleScrollKeydown"
      @load.capture="handleImageLoad"
      @pointerdown.capture="handleScrollbarPointerDown"
    >
      <div
        v-if="historyStatus === 'loading' && displayedChatItems.length === 0"
        class="empty-state"
      >
        <h3>Loading history…</h3>
      </div>
      <div v-else-if="displayedChatItems.length === 0" class="empty-state">
        <h3>{{ sessionId ? 'Session selected' : 'New Session' }}</h3>
        <p>{{ sessionId
          ? 'Send a message to continue this Session.'
          : 'Send the first message to create this Session.' }}</p>
      </div>

      <div v-if="historyHasMore" class="button-row">
        <button
          class="secondary"
          :disabled="historyStatus === 'loading' || historyStatus === 'error'"
          @click="emit('loadEarlierHistory')"
        >
          {{ historyStatus === 'loading' ? 'Loading…' : 'Load earlier messages' }}
        </button>
      </div>

      <div v-if="historyError" class="session-list-state error">
        <div>{{ historyError }}</div>
        <button
          v-if="canRetryHistory"
          class="secondary"
          :disabled="historyStatus === 'loading'"
          @click="emit('retryHistory')"
        >
          {{ historyStatus === 'loading' ? 'Retrying…' : 'Retry history' }}
        </button>
      </div>

      <MessageItem
        v-for="item in displayedChatItems"
        :key="item.id"
        :item="item"
        :source-session-id="sessionId"
        :items-by-session="itemsBySession"
        :scopes="scopes"
      />
    </section>

    <button
      v-if="previousUserTarget"
      type="button"
      class="chat-viewport-control chat-previous-user"
      :title="`Return to previous user message: ${previousUserTarget.label}`"
      :aria-label="`Return to previous user message: ${previousUserTarget.label}`"
      @click="scrollToPreviousUser"
    >
      <ArrowUp aria-hidden="true" />
      <span class="chat-previous-user-label">{{ previousUserTarget.label }}</span>
    </button>

    <button
      v-if="!isFollowingBottom"
      type="button"
      class="chat-viewport-control chat-scroll-latest"
      title="Scroll to latest message"
      aria-label="Scroll to latest message"
      @click="scrollToLatest"
    >
      <ArrowDown aria-hidden="true" />
    </button>
  </div>
</template>
