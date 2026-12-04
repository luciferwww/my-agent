import type { ToolAuthorizationMetadata } from './types.js';

const sources = new Set([
  'tool_policy', 'user', 'session_allow_all', 'smart_rule', 'smart_reviewer',
]);

export function isToolAuthorizationMetadata(value: unknown): value is ToolAuthorizationMetadata {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  return typeof record.source === 'string'
    && sources.has(record.source)
    && (record.reason === undefined || typeof record.reason === 'string')
    && Object.keys(record).every(key => key === 'source' || key === 'reason');
}
