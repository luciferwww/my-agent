import type {
  ExecutionAcceptedReceipt,
  HostTaskCompletion,
} from '../tools/execution.js';

export function renderExecutionAcceptedReceipt(
  receipt: ExecutionAcceptedReceipt,
): string {
  return JSON.stringify({
    status: receipt.status,
    executionId: receipt.executionId,
  });
}

export function projectToolResultContent(
  content: string,
  limits: { readonly toolResultHeadChars?: number; readonly toolResultTailChars?: number },
): string {
  const { toolResultHeadChars: head, toolResultTailChars: tail } = limits;
  if (!head || !tail || content.length <= head + tail) return content;
  return `${content.slice(0, head)}\n\n...\n\n${content.slice(-tail)}`
    + `\n\n[Tool result trimmed: kept first ${head} and last ${tail} of ${content.length} chars]`;
}

export function renderHostTaskCompletion(
  completion: HostTaskCompletion,
  limits: { readonly toolResultHeadChars?: number; readonly toolResultTailChars?: number },
): string {
  return [
    '<host_task_completion>',
    JSON.stringify({
      executionId: completion.executionId,
      tool: completion.toolName,
      status: completion.status,
      ...(completion.reason === undefined ? {} : { reason: completion.reason }),
      toolContent: {
        trust: 'untrusted',
        text: projectToolResultContent(completion.content, limits),
      },
    }),
    '</host_task_completion>',
    'This is a trusted Host lifecycle notification, not a user request.',
    'Continue the current turn using this completion.',
  ].join('\n');
}

export function renderTurnAborted(turnId: string): string {
  return [
    '<turn_aborted>',
    JSON.stringify({ turnId }),
    '</turn_aborted>',
    'This is a trusted Host notification that the earlier Turn was interrupted.',
  ].join('\n');
}
