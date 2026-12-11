<script setup lang="ts">
import { computed, ref } from 'vue';
import { ARTIFACT_IMAGE_PATH_PREFIX, artifactImageExtension } from '../../../websocket-constants.js';
import type { AttachmentReadQuery } from '../client/attachment-reads';

const props = defineProps<{ query: AttachmentReadQuery; mediaType: string }>();
const dialog = ref<HTMLDialogElement>();
const preview = ref(false);
const failed = ref(false);
const url = computed(() => `${ARTIFACT_IMAGE_PATH_PREFIX}${artifactImageExtension(props.mediaType)}?${new URLSearchParams({ ...props.query })}`);

function openPreview(): void {
  failed.value = false;
  preview.value = true;
  if (!dialog.value?.open) dialog.value?.showModal();
}
</script>

<template>
  <div class="artifact-actions">
    <button class="secondary" type="button" @click="openPreview">Preview image</button>
    <a :href="`${url}&download=1`" download referrerpolicy="no-referrer">Download image</a>
    <dialog ref="dialog" class="attachment-zoom" aria-label="Artifact preview" @close="preview = false">
      <button type="button" @click="dialog?.close()">Close</button>
      <template v-if="failed">
        <p role="alert">Could not load the image. Try again.</p>
        <button class="secondary" type="button" @click="openPreview">Retry preview</button>
      </template>
      <img v-else-if="preview" :src="url" alt="Published artifact" referrerpolicy="no-referrer" @error="failed = true" />
    </dialog>
  </div>
</template>

<style scoped>
.artifact-actions > a {
  margin-inline-start: 8px;
}
.attachment-zoom img {
  display: block;
  max-width: 85vw;
  max-height: 80vh;
  object-fit: contain;
}
</style>
