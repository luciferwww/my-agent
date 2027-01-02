<script setup lang="ts">
import { computed } from 'vue';
import { BookOpen, ChevronRight, GitFork, Search, Terminal, Wrench } from '@lucide/vue';
import {
  formatBytes,
  formatReasoningSummary,
  formatTime,
  groupConversationSegments,
  itemRoleClass,
  prettyJson,
  segmentResultPreview,
  toolResultText,
  toolStatusLabel,
  type ConversationItem,
  type ConversationSegment,
} from '../client/conversation';
import { renderAssistantMarkdown } from '../client/markdown';
import type { SubagentScope } from '../client/history';
import { toolGroupTitle, toolHeaderPresentation } from '../client/tool-presentation';

const props = defineProps<{
  item: ConversationItem;
  sourceSessionId: string;
  itemsBySession: Record<string, ConversationItem[]>;
  scopes: SubagentScope[];
}>();

const showHeader = computed(() => {
  const item = props.item;
  if (item.kind !== 'turn' || item.label !== 'Assistant' || !item.turnId) return true;
  const first = props.itemsBySession[props.sourceSessionId]?.find(candidate =>
    candidate.kind === 'turn' && candidate.label === 'Assistant' && candidate.turnId === item.turnId);
  return !first || first.id === item.id;
});
function childScope(segment: ConversationSegment): SubagentScope | undefined {
  return props.scopes.find(scope =>
    scope.callerSessionId === props.sourceSessionId
    && scope.parentTurnId === props.item.turnId
    && scope.parentToolUseId === segment.callId);
}

function childSessionId(segment: ConversationSegment): string | undefined {
  return childScope(segment)?.sessionId ?? segment.subagentSessionId;
}

function toolHeader(segment: ConversationSegment) {
  return toolHeaderPresentation(segment, childScope(segment)?.subagentType);
}

function toolIcon(segment: ConversationSegment) {
  switch (segment.name) {
    case 'read_file':
    case 'memory_get':
      return BookOpen;
    case 'file_search':
    case 'grep_search':
    case 'memory_search':
      return Search;
    case 'exec':
      return Terminal;
    case 'task':
      return GitFork;
    default:
      return Wrench;
  }
}
</script>

<template>
  <article
    :data-chat-item-id="item.id"
    class="message"
    :class="[itemRoleClass(item), { 'is-interrupted': item.kind === 'turn' && item.interrupted }]"
  >
    <div
      v-if="showHeader || item.kind === 'turn' && (item.isContinuation || item.interrupted)"
      class="message-meta"
    >
      <span v-if="showHeader" class="message-role">{{ item.label }}</span>
      <span v-if="item.kind === 'user' && item.isSteer" class="meta-tag">steer</span>
      <span v-if="item.kind === 'turn' && item.isContinuation" class="meta-tag meta-tag-muted">continued</span>
      <span v-if="item.kind === 'turn' && item.interrupted" class="meta-tag meta-tag-warn">steered</span>
      <details v-if="showHeader && (item.turnId || item.kind === 'user')" class="message-turn-id">
        <summary
          :title="[
            item.kind === 'user' ? formatReasoningSummary(item.reasoning) : '',
            item.turnId ? `Turn ID: ${item.turnId.slice(0, 8)}` : '',
          ].filter(Boolean).join(' · ')"
        >
          <time>{{ formatTime(item.timestamp) }}</time>
        </summary>
        <div class="message-turn-details">
          <code v-if="item.turnId">turn {{ item.turnId.slice(0, 8) }}</code>
          <span v-if="item.kind === 'user'" class="message-turn-reasoning">
            {{ formatReasoningSummary(item.reasoning) }}
          </span>
        </div>
      </details>
      <time v-else-if="showHeader">{{ formatTime(item.timestamp) }}</time>
    </div>

    <template v-if="item.kind === 'turn'">
      <section
        v-for="block in groupConversationSegments(item.segments ?? [])"
        :key="block.id"
        :class="block.group && block.segments.length > 1 ? 'tool-call-group' : 'message-segment'"
        :data-tool-group-id="block.group?.id"
        :data-llm-round="block.group?.round"
      >
        <button
          v-if="block.group && block.segments.length > 1"
          class="tool-group-header"
          type="button"
          :aria-expanded="block.group.expanded"
          @click="block.group.expanded = !block.group.expanded"
        >
          <span class="tool-group-title">{{ toolGroupTitle(block.segments) }}</span>
          <span v-if="block.segments.some(segment => segment.approvals?.some(approval => approval.status === 'pending'))">
            Approval required
          </span>
          <ChevronRight class="message-disclosure-icon" aria-hidden="true" />
        </button>
        <template
          v-for="segment in block.group && block.segments.length > 1 && block.group.expanded === false ? [] : block.segments"
          :key="segment.id"
        >
        <div v-if="segment.type === 'text'" class="bubble">
          <div class="rich-text" v-html="renderAssistantMarkdown(segment.text)"></div>
        </div>

        <section v-if="segment.type === 'thinking'" class="thinking-card">
          <button
            class="thinking-header"
            type="button"
            :aria-expanded="Boolean(segment.expanded)"
            @click="segment.expanded = !segment.expanded"
          >
            <span>{{ segment.status === 'running' ? 'Thinking…' : 'Thinking' }}</span>
            <ChevronRight class="message-disclosure-icon" aria-hidden="true" />
          </button>
          <pre v-if="segment.expanded" class="thinking-text">{{ segment.text }}</pre>
        </section>

        <section
          v-if="segment.type === 'tool_call'"
          class="tool-result-card"
          :class="{ 'is-error': segment.isError }"
          :data-tool-call-id="segment.callId"
        >
          <button
            class="tool-result-header"
            type="button"
            :aria-expanded="Boolean(segment.expanded)"
            @click="segment.expanded = !segment.expanded"
          >
            <span class="tool-result-title">
              <component :is="toolIcon(segment)" class="tool-result-icon" aria-hidden="true" />
              <span v-if="segment.name === 'task'" class="tool-agent-label">
                {{ toolHeader(segment).agentLabel }}
              </span>
              <span class="tool-result-name" :title="toolHeader(segment).title">
                {{ toolHeader(segment).title }}
              </span>
              <span class="tool-result-badge" :data-status="segment.status">
                {{ toolStatusLabel(segment.outputTerminal?.outcome === 'outcome_unknown' ? 'outcome_unknown' : segment.status) }}
              </span>
            </span>
            <ChevronRight class="message-disclosure-icon" aria-hidden="true" />
          </button>
          <template v-if="segment.expanded">
            <div class="tool-card-section-label">Input</div>
            <div class="tool-result-preview">
              <pre class="tool-result-scroll">{{ prettyJson(segment.input) }}</pre>
            </div>
            <template v-if="toolResultText(segment)">
              <div class="tool-card-section-label">{{ segment.isError ? 'Error' : 'Result' }}</div>
              <div v-if="segment.status === 'running' && segment.outputPreview?.incomplete" class="tool-card-section-label">
                Preview incomplete
              </div>
              <div v-if="!segment.resultExpanded" class="tool-result-preview">
                <pre class="tool-result-scroll">{{ segmentResultPreview(segment).text }}</pre>
              </div>
              <div v-else class="tool-result-body">
                <pre class="tool-result-scroll">{{ toolResultText(segment) }}</pre>
              </div>
              <button
                v-if="segmentResultPreview(segment).omittedCount > 0"
                class="secondary"
                @click="segment.resultExpanded = !segment.resultExpanded"
              >{{ segment.resultExpanded ? 'Show preview' : 'Show full result' }}</button>
            </template>
          </template>
          <section
            v-if="childSessionId(segment)"
            class="subagent-execution"
            :data-subagent-session-id="childSessionId(segment)"
            :data-subagent-status="childScope(segment)?.status ?? segment.subagentStatus ?? 'unknown'"
          >
            <button
              class="subagent-header"
              type="button"
              :aria-expanded="segment.subagentExpanded !== false"
              @click="segment.subagentExpanded = segment.subagentExpanded === false"
            >
              <span>{{ childScope(segment)?.subagentType ?? 'Subagent' }}</span>
              <span
                class="tool-result-badge"
                :data-status="childScope(segment)?.outcome ?? segment.subagentOutcome
                  ?? childScope(segment)?.status ?? segment.subagentStatus"
              >
                {{ childScope(segment)?.outcome ?? segment.subagentOutcome
                  ?? childScope(segment)?.status ?? segment.subagentStatus ?? 'unknown' }}
              </span>
              <ChevronRight class="message-disclosure-icon" aria-hidden="true" />
            </button>
            <div v-if="segment.subagentExpanded !== false" class="subagent-content">
              <MessageItem
                v-for="childItem in itemsBySession[childSessionId(segment)!] ?? []"
                :key="childItem.id"
                :item="childItem"
                :source-session-id="childSessionId(segment)!"
                :items-by-session="itemsBySession"
                :scopes="scopes"
              />
              <p
                v-if="!itemsBySession[childSessionId(segment)!]?.length"
                class="subagent-empty"
              >{{ childScope(segment)?.status === 'running'
                ? 'Waiting for Subagent output…'
                : 'No retained Subagent output.' }}</p>
            </div>
          </section>
        </section>
        </template>
      </section>
    </template>

    <template v-else>
      <div class="bubble">
        <div v-if="item.text" class="bubble-text">{{ item.text }}</div>
        <div v-if="item.attachments?.length" class="bubble-attachments">
          <div v-for="attachment in item.attachments" :key="attachment.id" class="bubble-attachment">
            <img :src="attachment.previewUrl" :alt="attachment.name" />
            <div class="bubble-attachment-meta">
              <span>{{ attachment.name }}</span>
              <span>{{ formatBytes(attachment.sizeBytes) }}{{ attachment.willResize ? ' · compressed' : '' }}</span>
            </div>
          </div>
        </div>
        <div v-if="item.attachmentSummaries?.length" class="bubble-attachments">
          <div
            v-for="(summary, index) in item.attachmentSummaries"
            :key="index"
            class="attachment-chip"
          >
            <div class="attachment-chip-meta">
              <span class="attachment-chip-name">{{ summary.type }}{{ summary.mime ? ' · ' + summary.mime : '' }}</span>
              <span v-if="summary.bytes != null" class="attachment-chip-size">{{ formatBytes(summary.bytes) }}</span>
            </div>
          </div>
        </div>
      </div>
    </template>
  </article>
</template>
