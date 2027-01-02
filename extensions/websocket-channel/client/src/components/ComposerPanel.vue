<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Plus, Send, Square, X } from '@lucide/vue';

interface Attachment {
  readonly id: string | number;
  readonly name: string;
  readonly previewUrl: string;
  readonly sizeBytes: number;
  readonly animation?: 'animated' | 'still' | 'unknown';
}

const props = defineProps<{
  modelValue: string;
  attachments: Attachment[];
  attachError: string;
  selectedModelSupportsImages: boolean;
  attachmentCapabilityExplanation: string;
  isWaitingForReply: boolean;
  isConnected: boolean;
  canSend: boolean;
  pendingApprovalCount: number;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
  files: [files: FileList | File[]];
  removeAttachment: [id: string | number];
  reset: [];
  abort: [];
  send: [];
}>();

const fileInput = ref<HTMLInputElement>();
const textarea = ref<HTMLTextAreaElement>();
const inputFocused = ref(false);
const MIN_INPUT_HEIGHT = 52;
const MAX_INPUT_HEIGHT = 136;
const dragDepth = ref(0);
const dragHover = ref(false);
const animationHint = computed(() => {
  if (props.attachments.some(attachment => attachment.animation === 'animated')) {
    return 'Animated images will be saved and shown as still images. Animated PNGs may use their cover image.';
  }
  if (props.attachments.some(attachment => attachment.animation === 'unknown')) {
    return 'If an image is animated, only a still image will be saved and shown. Animated PNGs may use their cover image.';
  }
  return '';
});

function onPaste(event: ClipboardEvent): void {
  const files = [...(event.clipboardData?.files ?? [])];
  if (files.length > 0) emit('files', files);
}

function onDragEnter(event: DragEvent): void {
  event.preventDefault();
  if (props.pendingApprovalCount > 0) return;
  dragDepth.value += 1;
  dragHover.value = true;
}

function onDragLeave(): void {
  dragDepth.value = Math.max(0, dragDepth.value - 1);
  if (dragDepth.value === 0) dragHover.value = false;
}

function onDrop(event: DragEvent): void {
  event.preventDefault();
  dragDepth.value = 0;
  dragHover.value = false;
  if (props.pendingApprovalCount > 0) return;
  if (event.dataTransfer?.files.length) emit('files', event.dataTransfer.files);
}

function onFileInputChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) emit('files', input.files);
  input.value = '';
}

function availableInputHeight(): number {
  const viewportCeiling = typeof window === 'undefined'
    ? MAX_INPUT_HEIGHT
    : Math.floor(window.innerHeight * 0.32);
  return Math.max(MIN_INPUT_HEIGHT, Math.min(MAX_INPUT_HEIGHT, viewportCeiling));
}

function resizeInput(): void {
  const element = textarea.value;
  if (!element) return;
  const maximum = availableInputHeight();
  element.style.height = 'auto';
  const contentHeight = Number.isFinite(element.scrollHeight) ? element.scrollHeight : MIN_INPUT_HEIGHT;
  const height = Math.max(MIN_INPUT_HEIGHT, Math.min(contentHeight, maximum));
  element.style.height = `${height}px`;
  element.style.overflowY = contentHeight > maximum ? 'auto' : 'hidden';
}

function updateDraft(event: Event): void {
  emit('update:modelValue', (event.target as HTMLTextAreaElement).value);
  resizeInput();
}

watch(() => props.modelValue, () => nextTick(resizeInput));
onMounted(() => {
  resizeInput();
  window.addEventListener('resize', resizeInput);
});
onBeforeUnmount(() => window.removeEventListener('resize', resizeInput));

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}
</script>

<template>
  <footer
    class="composer"
    :class="{ 'is-dragging': dragHover, 'is-input-focused': inputFocused }"
    @dragenter="onDragEnter"
    @dragover.prevent
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <slot v-if="pendingApprovalCount > 0" />
    <template v-else>
    <div
      v-if="attachments.length > 0 || attachError || !selectedModelSupportsImages"
      class="composer-attachments"
    >
      <div v-if="attachError" class="composer-attach-error">{{ attachError }}</div>
      <div v-if="!selectedModelSupportsImages" class="composer-attach-error">
        {{ attachmentCapabilityExplanation }}
      </div>
      <div v-if="attachments.length > 0" class="attachment-chip-row">
        <div v-for="attachment in attachments" :key="attachment.id" class="attachment-chip">
          <img :src="attachment.previewUrl" :alt="attachment.name" />
          <div class="attachment-chip-meta">
            <span class="attachment-chip-name">{{ attachment.name }}</span>
            <span class="attachment-chip-size">{{ formatBytes(attachment.sizeBytes) }}</span>
          </div>
          <p v-if="animationHint" role="status">{{ animationHint }}</p>
          <button
            class="attachment-chip-remove"
            aria-label="Remove attachment"
            @click="emit('removeAttachment', attachment.id)"
          ><X aria-hidden="true" /></button>
        </div>
      </div>
      <div
        v-if="isWaitingForReply && attachments.length > 0"
        class="composer-attach-error"
      >
        Steering messages cannot include attachments. Remove them before sending.
      </div>
    </div>

    <label>
      <span class="composer-message-label">Message</span>
      <textarea
        ref="textarea"
        :value="modelValue"
        rows="1"
        @focus="inputFocused = true; resizeInput()"
        @blur="inputFocused = false"
        placeholder="Message my-agent… (Shift+Enter for a new line)"
        @input="updateDraft"
        @keydown.enter.exact.prevent="emit('send')"
        @paste="onPaste"
      ></textarea>
    </label>

    <input
      ref="fileInput"
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif"
      multiple
      hidden
      @change="onFileInputChange"
    />

    <div class="composer-row">
      <div class="composer-tools">
        <button
          class="composer-attach-button"
          type="button"
          aria-label="Add images"
          :disabled="!isConnected || isWaitingForReply || !selectedModelSupportsImages"
          :title="isWaitingForReply ? 'Steering does not support attachments' : attachmentCapabilityExplanation"
          @click="fileInput?.click()"
        ><Plus aria-hidden="true" /></button>
        <slot name="controls" />
      </div>
      <div class="button-row composer-actions">
        <button
          class="secondary"
          :disabled="!modelValue && attachments.length === 0"
          @click="emit('reset')"
        >Reset</button>
        <button
          v-if="isWaitingForReply"
          class="secondary abort-btn"
          :disabled="!isConnected"
          title="Abort the current turn and discard queued messages"
          @click="emit('abort')"
        ><Square aria-hidden="true" /> Stop</button>
        <button class="primary" :disabled="!canSend" @click="emit('send')">
          <Send v-if="pendingApprovalCount === 0" aria-hidden="true" />
          {{ pendingApprovalCount > 0 ? 'Approval pending…' : isWaitingForReply ? 'Steer' : 'Send' }}
        </button>
      </div>
    </div>
    </template>
  </footer>
</template>
