import { compilePortableToolSchema } from './portable-schema.js';

export const TOOL_CTL_NAME = 'tool_ctl';
export const TOOL_CTL_DESCRIPTION = 'Manage accepted Tool executions in the current Session. '
  + 'list takes no IDs and lists nonterminal executions. '
  + 'abort takes executionIds and requests cancellation without waiting for termination. '
  + 'snapshot takes executionId and reads status and any available snapshot content without consuming the result.';

export const TOOL_CTL_INPUT_SCHEMA = compilePortableToolSchema({
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['abort', 'snapshot', 'list'] },
    executionIds: {
      type: 'array',
      minItems: 1,
      maxItems: 64,
      uniqueItems: true,
      items: { type: 'string', minLength: 1, maxLength: 256 },
    },
    executionId: { type: 'string', minLength: 1, maxLength: 256 },
  },
  required: ['op'],
  additionalProperties: false,
}).schema;

export function parseToolControlOperation(input: Readonly<Record<string, unknown>>) {
  const { op, executionId, executionIds } = input;
  switch (op) {
    case 'list':
      return !Object.hasOwn(input, 'executionId') && !Object.hasOwn(input, 'executionIds')
        ? { op } as const
        : { op: 'invalid', message: 'list does not accept executionId or executionIds.' } as const;
    case 'abort':
      return !Object.hasOwn(input, 'executionId') && Array.isArray(executionIds)
        && executionIds.every((id: unknown) => typeof id === 'string')
        ? { op, executionIds } as const
        : { op: 'invalid', message: 'abort requires executionIds and does not accept executionId.' } as const;
    case 'snapshot':
      return !Object.hasOwn(input, 'executionIds') && typeof executionId === 'string'
        ? { op, executionId } as const
        : { op: 'invalid', message: 'snapshot requires executionId and does not accept executionIds.' } as const;
    default:
      return { op: 'invalid', message: 'Expected op to be list, abort, or snapshot.' } as const;
  }
}
