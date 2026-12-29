import { accumulateOutputPreview, type ToolOutputPreview } from './conversation';

export interface BackgroundToolRow {
  readonly executionId: string;
  readonly command: string;
  readonly status: 'running' | 'stopping';
  preview?: ToolOutputPreview;
}

export function replaceBackgroundTools(
  previous: readonly BackgroundToolRow[],
  tools: unknown,
): BackgroundToolRow[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const previews = new Map(previous.map(row => [row.executionId, row.preview]));
  const rows: BackgroundToolRow[] = [];
  for (const row of tools) {
    if (!isBackgroundToolRow(row)) return undefined;
    const { executionId, command, status } = row;
    rows.push({ executionId, command, status, preview: previews.get(executionId) });
  }
  return rows;
}

function isBackgroundToolRow(value: unknown): value is Omit<BackgroundToolRow, 'preview'> {
  return typeof value === 'object' && value !== null
    && 'executionId' in value && typeof value.executionId === 'string' && value.executionId.length > 0
    && 'command' in value && typeof value.command === 'string'
    && 'status' in value && (value.status === 'running' || value.status === 'stopping');
}

export function applyBackgroundToolDelta(
  rows: readonly BackgroundToolRow[],
  event: Readonly<Record<string, unknown>>,
): boolean {
  const row = rows.find(row => row.executionId === event.executionId);
  if (!row) return true;
  const { seq, text } = event;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || typeof text !== 'string') return false;
  row.preview = accumulateOutputPreview(row.preview, seq, text, event.truncated === true, 5);
  return true;
}
