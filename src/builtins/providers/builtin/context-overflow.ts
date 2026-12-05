/**
 * Normalized context-overflow detection for provider and gateway error bodies.
 *
 * Detection is layered so a permissive message table stays safe:
 *
 * 1. An exact provider code wins outright.
 * 2. Credential and rate-limit statuses veto the verdict.
 * 3. A rate-limit message vetoes the verdict even when the body talks about
 *    tokens and limits.
 * 4. A visible 4xx outside the invalid-request family vetoes the verdict.
 * 5. Provider-specific wording matches; generic wording is only trusted when
 *    no 5xx status argues otherwise.
 * 6. A bodyless 413 is accepted, because nothing else can disambiguate it.
 *
 * The tables are curated with one real sample test per entry. Supporting a new
 * provider means adding a line here and a sample, not editing three call sites.
 */

/** Provider codes that unambiguously mean context overflow. */
const OVERFLOW_CODES = new Set([
  'context_length_exceeded', // OpenAI, OpenRouter, vLLM
  'exceed_context_size_error', // llama.cpp server
  'request_too_large', // Anthropic
]);

/**
 * Statuses that may carry an overflow rejection. Other 4xx responses are a
 * different client error and must not be reclassified.
 */
const OVERFLOW_STATUSES = new Set([400, 413, 422]);
const AUTH_STATUSES = new Set([401, 403]);
const RATE_LIMIT_STATUS = 429;

/**
 * Provider-specific overflow vocabulary. These phrases name the context window
 * explicitly, so they are trusted even behind a 5xx status; some local servers
 * reported an oversized prompt as a server error.
 */
const PROVIDER_PATTERNS: readonly RegExp[] = [
  /prompt is too long/i, // Anthropic
  /exceeds the context window/i, // OpenAI
  /maximum context length is \d+ tokens/i, // OpenRouter
  /exceeds the available context size/i, // llama.cpp server
  /greater than the context length/i, // LM Studio
  /context window exceeds limit/i, // MiniMax
  /exceeded model token limit/i, // Kimi
  /input is too long for requested model/i, // Amazon Bedrock
  /exceeds the limit of \d+/i, // GitHub Copilot
  /maximum prompt length is \d+/i, // xAI
  /input token count.*exceeds the maximum/i, // Google Gemini
];

/** Phrases that could describe another failure, so status must not be 5xx. */
const GENERIC_PATTERNS: readonly RegExp[] = [
  /reduce the length of the messages/i, // Groq
  /requested input length.*exceeds.*maximum/i, // gateways
  /too many tokens/i, // generic fallback
];

/**
 * Token-per-minute limit messages also mention tokens being exceeded, so they
 * veto a pattern match.
 */
const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /rate[\s_-]?limit/i,
  /per[\s_-]?minute\b/i,
];

export interface ContextOverflowSignals {
  readonly status?: number;
  /** Provider `code`, `type`, or `name` values, already string-read. */
  readonly codes?: readonly (string | undefined)[];
  /** Human-readable provider text, already string-read. */
  readonly messages?: readonly (string | undefined)[];
}

function collectText(values: readonly (string | undefined)[] | undefined): string[] {
  const collected: string[] = [];
  for (const value of values ?? []) {
    const text = value?.trim();
    if (text) collected.push(text);
  }
  return collected;
}

function matchesAny(messages: readonly string[], patterns: readonly RegExp[]): boolean {
  return messages.some(message => patterns.some(pattern => pattern.test(message)));
}

/**
 * Report whether the provider response denotes a context overflow.
 *
 * Gateways forward upstream failures with their own status and wording, and
 * local OpenAI-compatible servers use their own vocabulary, so the decision
 * reads structured fields first and free-form text last.
 */
export function isContextOverflowSignals(signals: ContextOverflowSignals): boolean {
  const codes = collectText(signals.codes).map(code => code.toLowerCase());
  const messages = collectText(signals.messages);
  const status = signals.status;

  if (codes.some(code => OVERFLOW_CODES.has(code))) return true;

  if (status !== undefined && AUTH_STATUSES.has(status)) return false;
  if (status === RATE_LIMIT_STATUS) return false;
  if (matchesAny(messages, RATE_LIMIT_PATTERNS)) return false;

  const isServerFailure = status !== undefined && status >= 500 && status <= 599;
  if (status !== undefined && !isServerFailure && !OVERFLOW_STATUSES.has(status)) return false;

  if (matchesAny(messages, PROVIDER_PATTERNS)) return true;
  if (isServerFailure) return false;
  if (matchesAny(messages, GENERIC_PATTERNS)) return true;

  // Some servers answer an oversized request with a bodyless 413. There is no
  // competing category to disambiguate, so the status is the only signal.
  return status === 413 && messages.length === 0;
}
