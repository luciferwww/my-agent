<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { AttachmentReadQuery, ReadAttachment } from '../client/attachment-reads';

const props = defineProps<{
  query: AttachmentReadQuery;
  name: string;
  connected: boolean;
  readAttachment: ReadAttachment;
}>();

const container = ref<HTMLElement>();
const dialog = ref<HTMLDialogElement>();
const url = ref('');
const near = ref(false);
const zoomed = ref(false);
const loading = ref(false);
const error = ref('');
let observer: IntersectionObserver | undefined;
let request: AbortController | undefined;
let disposed = false;

function release(): void {
  if (url.value) URL.revokeObjectURL(url.value);
  url.value = '';
}

async function load(): Promise<void> {
  if (!props.connected || url.value || loading.value) return;
  loading.value = true;
  error.value = '';
  const read = new AbortController();
  request = read;
  try {
    const blob = await props.readAttachment(props.query, read.signal);
    if (!disposed && (near.value || zoomed.value)) url.value = URL.createObjectURL(blob);
  } catch (failure) {
    if (!disposed && !read.signal.aborted) error.value = failure instanceof Error ? failure.message : String(failure);
  } finally {
    request = undefined;
    loading.value = false;
    if (!disposed && read.signal.aborted && !url.value && (near.value || zoomed.value)) void load();
  }
}

function releaseOffscreen(): void {
  request?.abort();
  release();
}

function openZoom(): void {
  dialog.value?.showModal();
  zoomed.value = true;
  void load();
}

function closeZoom(): void {
  zoomed.value = false;
  if (!near.value) releaseOffscreen();
}

watch(() => props.connected, (connected) => {
  if (connected && near.value) void load();
});

onMounted(() => {
  if (!container.value) return;
  observer = new IntersectionObserver(([entry]) => {
    near.value = entry?.isIntersecting === true;
    if (near.value) {
      if (!error.value) void load();
    } else if (!zoomed.value) releaseOffscreen();
  }, { rootMargin: '200px' });
  observer.observe(container.value);
});

onBeforeUnmount(() => {
  disposed = true;
  observer?.disconnect();
  releaseOffscreen();
});
</script>

<template>
  <div ref="container" class="bubble-attachment">
    <button v-if="error && !url" type="button" :disabled="!connected" :title="error" @click="load">
      Retry {{ name }}
    </button>
    <button v-else type="button" :disabled="!connected && !url" :aria-label="`Open ${name}`" @click="openZoom">
      <img v-if="url" :src="url" :alt="name" />
      <span v-else>{{ loading ? 'Loading image…' : name }}</span>
    </button>
    <dialog ref="dialog" class="attachment-zoom" @close="closeZoom">
      <button type="button" @click="dialog?.close()">Close</button>
      <img v-if="zoomed && url" :src="url" :alt="name" />
      <button v-else-if="error" type="button" :disabled="!connected" :title="error" @click="load">Retry image</button>
      <p v-else>Loading image…</p>
    </dialog>
  </div>
</template>

<style scoped>
.attachment-zoom img {
  display: block;
  width: auto;
  max-width: 85vw;
  max-height: 80vh;
  object-fit: contain;
}
</style>
