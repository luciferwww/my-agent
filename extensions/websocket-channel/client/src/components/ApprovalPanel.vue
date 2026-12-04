<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ChevronLeft, ChevronRight, Square } from '@lucide/vue';
import { prettyJson, type PendingApproval } from '../client/conversation';

const props = defineProps<{
  sessionId: string;
  approvals: PendingApproval[];
  sources: Record<string, string>;
  isConnected: boolean;
}>();
const emit = defineEmits<{
  resolveApproval: [id: string, decision: 'allow' | 'deny'];
  abort: [];
}>();

const selectedId = ref<string>();
const selectedIndex = computed(() => Math.max(0,
  props.approvals.findIndex(request => request.id === selectedId.value)));
const selected = computed(() => props.approvals[selectedIndex.value]);

watch(() => props.sessionId, () => { selectedId.value = undefined; }, { flush: 'sync' });
watch(() => props.approvals.map(request => request.id), (ids, previous) => {
  if (selectedId.value && ids.includes(selectedId.value)) return;
  const index = previous?.indexOf(selectedId.value ?? '') ?? 0;
  selectedId.value = ids[Math.min(Math.max(0, index), ids.length - 1)];
}, { immediate: true, flush: 'sync' });

function move(offset: number): void {
  const request = props.approvals[selectedIndex.value + offset];
  if (request) selectedId.value = request.id;
}
</script>

<template>
  <template v-if="selected">
  <section class="approval-deck" aria-label="Pending approvals">
    <header class="approval-deck-header">
      <strong>Approval required</strong>
      <nav v-if="approvals.length > 1" class="approval-deck-navigation" aria-label="Approval navigation">
        <button type="button" class="secondary" aria-label="Previous approval"
          :disabled="selectedIndex === 0" @click="move(-1)"><ChevronLeft aria-hidden="true" /></button>
        <span aria-live="polite">{{ selectedIndex + 1 }} / {{ approvals.length }}</span>
        <button type="button" class="secondary" aria-label="Next approval"
          :disabled="selectedIndex === approvals.length - 1" @click="move(1)"><ChevronRight aria-hidden="true" /></button>
      </nav>
    </header>
    <div :key="selected.id" class="approval-deck-request" :data-approval-id="selected.id">
      <div class="approval-deck-source">{{ sources[selected.id] ?? 'Source unavailable' }}</div>
      <div class="approval-operation-list">
        <template v-for="(operation, index) in selected.operations" :key="index">
          <ul v-if="operation.action === 'read'" class="approval-operation-group">
            <li v-for="(target, targetIndex) in operation.targets" :key="targetIndex">
              <template v-if="target.type === 'file'">Read file <code>{{ target.path }}</code></template>
              <template v-else>
                {{ target.access === 'entries' ? 'List directory' : 'Read directory contents' }}
                <code>{{ target.path }}</code><span v-if="target.recursive"> recursively</span>
              </template>
            </li>
          </ul>
          <ul v-else-if="operation.action === 'write'" class="approval-operation-group">
            <li v-for="(file, fileIndex) in operation.files" :key="fileIndex">
              <template v-if="file.operation === 'edit' && file.moveTo">
                Move file <code>{{ file.path }}</code> to <code>{{ file.moveTo }}</code>
              </template>
              <template v-else>
                {{ file.operation === 'create' ? 'Create file' : file.operation === 'delete' ? 'Delete file' : 'Write file' }}
                <code>{{ file.path }}</code>
              </template>
            </li>
          </ul>
          <pre v-else-if="operation.action === 'exec'" class="approval-deck-command">{{ operation.command }}</pre>
          <ul v-else-if="operation.action === 'webfetch'" class="approval-operation-group">
            <li>
              Fetch URL <code>{{ operation.url }}</code>
              <span v-if="operation.redirectedFrom"> (redirected from <code>{{ operation.redirectedFrom }}</code>)</span>
            </li>
          </ul>
          <div v-else class="approval-deck-default">
            <div class="tool-result-name">{{ selected.toolName }}</div>
            <p>{{ selected.summary }}</p>
            <pre class="approval-deck-input">{{ prettyJson(operation) }}</pre>
          </div>
        </template>
      </div>
      <p v-if="selected.reason" class="approval-deck-reason">Why confirmation is needed: {{ selected.reason }}</p>
      <details class="approval-deck-details">
        <summary>Details</summary>
        <div class="approval-deck-source">Tool: <code>{{ selected.toolName }}</code></div>
        <div class="approval-deck-source">Request: <code>{{ selected.id }}</code></div>
        <pre class="approval-deck-input">{{ prettyJson(selected.operations) }}</pre>
      </details>
    </div>
  </section>
  <div class="approval-actions">
    <span v-if="!isConnected" role="status">Reconnect to respond</span>
    <button type="button" class="secondary abort-btn" :disabled="!isConnected"
      title="Abort the current turn and discard queued messages"
      @click="emit('abort')"><Square aria-hidden="true" /> Stop</button>
    <button type="button" class="secondary" :disabled="!isConnected"
      @click="emit('resolveApproval', selected!.id, 'deny')">Deny</button>
    <button type="button" class="primary" :disabled="!isConnected"
      @click="emit('resolveApproval', selected!.id, 'allow')">Allow</button>
  </div>
  </template>
</template>
