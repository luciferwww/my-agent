<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Menu } from '@lucide/vue';

import type {
  ConversationItem,
} from '../client/conversation';
import MessageItem from './MessageItem.vue';
import type { SubagentScope } from '../client/history';

const CHAT_FOLLOW_THRESHOLD_PX = 80;

interface HistoryScrollAnchor {
  itemId: string;
  viewportOffset: number;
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
let userScrollRevision = 0;
let scrollbarPointerId: number | undefined;

watch(() => props.sessionId, sessionId => {
  userScrollRevision++;
  scrollbarPointerId = undefined;
  scrollToBottom(sessionId, true);
}, { flush: 'sync' });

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
});

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', handleScrollbarPointerMove);
  window.removeEventListener('pointerup', clearScrollbarPointer);
  window.removeEventListener('pointercancel', clearScrollbarPointer);
});

function distanceFromBottom(element: HTMLElement): number {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

function noteUserScroll(): void {
  const element = chatLogElement.value;
  if (!element) return;
  const revision = ++userScrollRevision;
  requestAnimationFrame(() => {
    if (revision !== userScrollRevision || chatLogElement.value !== element) return;
    isFollowingBottom.value = distanceFromBottom(element) <= CHAT_FOLLOW_THRESHOLD_PX;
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
  if (!(event.target instanceof HTMLImageElement) || !isFollowingBottom.value) return;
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
  });
}

function scrollToBottom(sessionId: string, force = false): void {
  const element = chatLogElement.value;
  if (force) {
    if (sessionId !== props.sessionId) return;
    isFollowingBottom.value = true;
    const revision = userScrollRevision;
    nextTick(() => {
      if (sessionId === props.sessionId && revision === userScrollRevision && chatLogElement.value) {
        chatLogElement.value.scrollTop = chatLogElement.value.scrollHeight;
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
  });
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

  <section
    ref="chatLogElement"
    class="chat-log"
    @wheel.passive="noteUserScroll"
    @touchmove.passive="noteUserScroll"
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
</template>
