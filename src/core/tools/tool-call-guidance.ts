import type { PortableToolSchema } from './portable-schema.js';
import type { ToolCapabilities } from './types.js';

const CALL_SHAPE_TYPES = new Set([
  'string', 'integer', 'number', 'boolean', 'null', 'array', 'object',
]);

export function renderExpectedToolCallShape(
  inputSchema: PortableToolSchema,
  capabilities?: Pick<ToolCapabilities, 'yield'>,
): string {
  const input = renderProperties(inputSchema);
  const control = capabilities?.yield === true
    ? ',"control"?:{"yieldAfterMs"?:<integer>}'
    : '';
  return `{"input":${input}${control}}`;
}

export function formatInvalidToolInputGuidance(
  toolName: string,
  inputSchema: PortableToolSchema,
  capabilities?: Pick<ToolCapabilities, 'yield'>,
): string {
  const shape = renderExpectedToolCallShape(inputSchema, capabilities);
  return `Invalid input for tool ${JSON.stringify(toolName)}. Call it again with this shape: ${shape}. `
    + 'Keys marked ? are optional; include only those you need. '
    + 'Replace each <type> placeholder with your actual value.';
}

function renderProperties(schema: PortableToolSchema): string {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === 'string')
      : [],
  );
  return `{${Object.entries(properties).map(([name, propertySchema]) => {
    const optional = required.has(name) ? '' : '?';
    return `${JSON.stringify(name)}${optional}:${renderType(propertySchema)}`;
  }).join(',')}}`;
}

function renderType(propertySchema: unknown): string {
  if (!isRecord(propertySchema)
    || typeof propertySchema.type !== 'string'
    || !CALL_SHAPE_TYPES.has(propertySchema.type)) {
    throw new Error('Expected call shape requires a compiled portable Tool input schema.');
  }
  return `<${propertySchema.type}>`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
