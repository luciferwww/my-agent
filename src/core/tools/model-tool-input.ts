import { compilePortableToolSchema } from './portable-schema.js';
import type { ToolCapabilities } from './types.js';

const emptyControl = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const yieldControl = {
  type: 'object',
  properties: {
    yieldAfterMs: {
      type: 'integer',
      minimum: 0,
      maximum: 3_600_000,
    },
  },
  additionalProperties: false,
};

function envelopeSchema(input: Readonly<Record<string, unknown>>, yieldEnabled: boolean) {
  return {
    type: 'object',
    properties: {
      input,
      control: yieldEnabled ? yieldControl : emptyControl,
    },
    required: ['input'],
    additionalProperties: false,
  };
}

const ordinaryEnvelope = compilePortableToolSchema(envelopeSchema({ type: 'object' }, false));
const yieldEnvelope = compilePortableToolSchema(envelopeSchema({ type: 'object' }, true));

export function projectModelToolSchema(
  inputSchema: Readonly<Record<string, unknown>>,
  capabilities?: ToolCapabilities,
): Readonly<Record<string, unknown>> {
  return compilePortableToolSchema(envelopeSchema(inputSchema, capabilities?.yield === true)).schema;
}

export function validateModelToolEnvelope(
  input: Record<string, unknown>,
  capabilities?: ToolCapabilities,
) {
  return (capabilities?.yield === true ? yieldEnvelope : ordinaryEnvelope).validate(input);
}
