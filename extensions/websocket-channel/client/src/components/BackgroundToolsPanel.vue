<script setup lang="ts">
import type { BackgroundToolRow } from '../client/background-tools';

defineProps<{ tools: readonly BackgroundToolRow[]; error: string }>();
const emit = defineEmits<{ stop: [executionId: string] }>();
</script>

<template>
  <details class="background-tools">
    <summary class="secondary">Background tools &middot; {{ tools.length }}</summary>
    <div class="tool-list">
      <div v-for="tool in tools" :key="tool.executionId" class="tool-row">
        <div class="tool-line">
          <div>
            <code>{{ tool.command }}</code>
            <span class="tool-state">{{ tool.status === 'running' ? 'Running' : 'Stopping...' }}</span>
          </div>
          <button
            type="button"
            class="secondary stop-tool"
            :aria-label="`Stop ${tool.command}`"
            :disabled="tool.status === 'stopping'"
            @click="emit('stop', tool.executionId)"
          />
        </div>
        <pre v-if="tool.preview?.text">{{ tool.preview.text }}</pre>
      </div>
      <p v-if="error" class="tool-error" role="alert">{{ error }}</p>
    </div>
  </details>
</template>

<style scoped>
.background-tools {
  min-width: 0; margin: 0 var(--composer-gutter);
}
summary {
  display: inline-block; width: fit-content; padding: 4px 10px; border-radius: 999px;
  cursor: pointer; font-size: 12px;
}
.tool-list {
  width: min(100%, 505px); max-height: 42dvh; overflow: auto; margin-top: 6px;
  border: 1px solid var(--border); border-radius: 11px; background: var(--panel);
}
.tool-row { padding: 8px 10px; }
.tool-row + .tool-row { border-top: 1px solid var(--border); }
.tool-line { display: flex; justify-content: space-between; align-items: start; gap: 10px; }
code { overflow-wrap: anywhere; }
.tool-state { display: block; color: var(--muted); font-size: 12px; }
.stop-tool {
  display: grid; place-items: center; width: 30px; height: 30px; flex: none; padding: 0;
  background: var(--on-accent);
}
.stop-tool::before { content: ""; width: 9px; height: 9px; background: #000; border-radius: 1px; }
pre {
  margin: 6px 0 0; padding: 6px 8px; overflow: auto; border-radius: 6px;
  background: var(--surface-soft); color: var(--text); font-size: 12px; line-height: 1.5;
}
.tool-error { margin: 6px 10px; color: var(--danger); font-size: 12px; }
</style>
