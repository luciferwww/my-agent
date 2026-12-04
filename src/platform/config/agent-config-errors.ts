export type AgentConfigErrorCode =
  | 'AGENT_HOME_CREATE_FAILED'
  | 'FILE_CREATE_FAILED'
  | 'FILE_MISSING'
  | 'FILE_UNREADABLE'
  | 'INVALID_JSON'
  | 'ROOT_INVALID'
  | 'SECRET_UNAVAILABLE'
  | 'UNKNOWN_NAMESPACE'
  | 'NAMESPACE_INVALID';

const MAX_FIELD_PATH_LENGTH = 200;

/** A secret-free, document-level Agent configuration failure. */
export class AgentConfigError extends Error {
  readonly code: AgentConfigErrorCode;
  readonly fieldPath?: string;

  constructor(code: AgentConfigErrorCode, message: string, fieldPath?: string) {
    super(message);
    this.name = 'AgentConfigError';
    this.code = code;
    if (fieldPath !== undefined) this.fieldPath = boundFieldPath(fieldPath);
  }
}

export function invalidAgentConfigField(fieldPath: string): AgentConfigError {
  const boundedPath = boundFieldPath(fieldPath);
  return new AgentConfigError(
    'NAMESPACE_INVALID',
    `Agent configuration field ${JSON.stringify(boundedPath)} has invalid structure.`,
    boundedPath,
  );
}

export function removedGlobalExtensionsSwitch(): AgentConfigError {
  return new AgentConfigError(
    'NAMESPACE_INVALID',
    'The global extensions.enabled switch has been removed. Set extensions.entries.<id>.enabled for each Extension, then remove extensions.enabled.',
    'extensions.enabled',
  );
}

export function removedToolAllow(fieldPath: string): AgentConfigError {
  const boundedPath = boundFieldPath(fieldPath);
  return new AgentConfigError(
    'NAMESPACE_INVALID',
    `Tool allow at ${JSON.stringify(boundedPath)} is no longer supported. Remove it; Tool deny controls availability, not approval.`,
    boundedPath,
  );
}

export function unknownAgentConfigNamespace(namespace: string): AgentConfigError {
  const boundedNamespace = boundFieldPath(namespace);
  return new AgentConfigError(
    'UNKNOWN_NAMESPACE',
    `Agent configuration contains unknown top-level namespace ${JSON.stringify(boundedNamespace)}.`,
    boundedNamespace,
  );
}

export function unavailableConfigSecret(
  fieldPath: string,
  environmentVariable: string,
): AgentConfigError {
  const boundedPath = boundFieldPath(fieldPath);
  const boundedVariable = boundFieldPath(environmentVariable);
  return new AgentConfigError(
    'SECRET_UNAVAILABLE',
    `Agent configuration secret ${JSON.stringify(boundedVariable)} referenced by ${JSON.stringify(boundedPath)} is unavailable.`,
    boundedPath,
  );
}

function boundFieldPath(value: string): string {
  const codePoints = Array.from(value);
  if (codePoints.length <= MAX_FIELD_PATH_LENGTH) return value;
  return `${codePoints.slice(0, MAX_FIELD_PATH_LENGTH - 3).join('')}...`;
}