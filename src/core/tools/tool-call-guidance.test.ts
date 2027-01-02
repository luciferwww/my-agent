import { describe, expect, it } from 'vitest';
import { compilePortableToolSchema } from './portable-schema.js';
import {
  formatInvalidToolInputGuidance,
  renderExpectedToolCallShape,
} from './tool-call-guidance.js';

describe('Tool call guidance', () => {
  it('renders declared task arguments inside input', () => {
    const schema = compilePortableToolSchema({
      type: 'object',
      properties: {
        description: { type: 'string' },
        prompt: { type: 'string' },
        subagent_type: { type: 'string' },
      },
      required: ['description', 'prompt'],
    }).schema;

    expect(renderExpectedToolCallShape(schema)).toBe(
      '{"input":{"description":<string>,"prompt":<string>,"subagent_type"?:<string>}}',
    );
  });

  it('renders optional Yield control only for a yielding Tool', () => {
    const schema = compilePortableToolSchema({
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        env: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['command'],
      additionalProperties: false,
    }).schema;

    expect(renderExpectedToolCallShape(schema, { yield: true })).toBe(
      '{"input":{"command":<string>,"cwd"?:<string>,"env"?:<object>},"control"?:{"yieldAfterMs"?:<integer>}}',
    );
    expect(renderExpectedToolCallShape(schema, { yield: false })).toBe(
      '{"input":{"command":<string>,"cwd"?:<string>,"env"?:<object>}}',
    );
  });

  it('keeps declaration order and renders all portable types compactly', () => {
    const schema = compilePortableToolSchema({
      type: 'object',
      properties: {
        text: { type: 'string' },
        count: { type: 'integer' },
        ratio: { type: 'number' },
        enabled: { type: 'boolean' },
        empty: { type: 'null' },
        items: { type: 'array', items: { type: 'string' } },
        metadata: { type: 'object' },
      },
      required: ['count', 'enabled'],
    }).schema;

    expect(renderExpectedToolCallShape(schema)).toBe(
      '{"input":{"text"?:<string>,"count":<integer>,"ratio"?:<number>,"enabled":<boolean>,"empty"?:<null>,"items"?:<array>,"metadata"?:<object>}}',
    );
  });

  it('renders an empty input shape when the Tool declares no properties', () => {
    const schema = compilePortableToolSchema({ type: 'object' }).schema;
    expect(renderExpectedToolCallShape(schema)).toBe('{"input":{}}');
  });

  it('formats forward-looking guidance without rejected data', () => {
    const schema = compilePortableToolSchema({
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    }).schema;

    expect(formatInvalidToolInputGuidance('write_file', schema)).toBe(
      'Invalid input for tool "write_file". Call it again with this shape: '
      + '{"input":{"path":<string>,"content":<string>}}. '
      + 'Keys marked ? are optional; include only those you need. '
      + 'Replace each <type> placeholder with your actual value.',
    );
  });

  it('JSON-quotes Tool and property names in rendered guidance', () => {
    const schema = compilePortableToolSchema({
      type: 'object',
      properties: { 'a"b': { type: 'string' } },
      required: ['a"b'],
    }).schema;

    expect(formatInvalidToolInputGuidance('odd"name', schema)).toContain(
      'Invalid input for tool "odd\\"name". Call it again with this shape: {"input":{"a\\"b":<string>}}.',
    );
  });
});
