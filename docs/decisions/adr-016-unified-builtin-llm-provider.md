# ADR-016: Unified Built-in LLM Provider

> Status: Accepted
> Decision date: 2026-09-20
> Owner: Project owner
> Related authority: [Model Resolution Specification](../specifications/model-resolution.md), [Providers and Model Invocation](../architecture/providers.md)
> Supersedes: the built-in Anthropic-only assembly after validated cutover, and ADR-004's requirement that every published model fact retain provenance
> Amendment: Model-Aware Output Control (2026-09-24) supersedes Decision 11 only for the new separate per-model invocation policy; the legacy global control remains removed.
> Amendment: [ADR-027](adr-027-provider-owned-model-catalog.md) supersedes Decision 3 only for the Provider ABI with Provider-owned async catalog reads and model-bound invocation.
> Amendment: [Multiple Built-in Sources](#amendment-multiple-built-in-sources-2026-12-18) (2026-12-18) replaces the single endpoint/credential boundary with source-scoped configuration; public Provider and Core contracts remain unchanged.
> Amendment status: Multiple Built-in Sources implemented, validated on 2026-12-19, and owner-accepted on 2026-12-20.
> Amendment: Remove Built-in Output Token Default (2027-01-01) supersedes the 2026-09-24 Model-Aware Output Control amendment only for per-model `outputTokenLimit` registration policy; the legacy global control remains removed and explicit per-invocation output caps remain part of the invocation contract.
> Amendment status: Remove Built-in Output Token Default accepted, implemented, and locally validated on 2027-01-01.

## Context

The current required Built-in Provider binds every model to one Anthropic Messages Client. Modern gateways can expose Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions through one endpoint and credential boundary. Treating each protocol as a separate Provider would duplicate connection configuration and expose transport choices in Provider identity.

Dynamic `/models` responses do not reliably describe context, output, Tool, Media, or endpoint compatibility. Requiring full capability metadata would make basic custom-gateway configuration burdensome, while silently inventing hard model limits would misrepresent unknown models.

The existing Provider interface already gives callers a stable `{ providerId, modelId }` identity and one invocation Port. Multi-Protocol routing can remain private to the Built-in Provider rather than changing the public Extension ABI.

## Decision drivers

- One user-visible Built-in Provider for one endpoint and credential boundary.
- Explicit, opaque model registration without provider-brand inference.
- Minimal configuration suitable for private and OpenAI-compatible gateways.
- No public Provider ABI migration solely for internal Protocol routing.
- Clear separation between model facts, Runtime assumptions, and protocol-required parameters.
- Failures that preserve user intent rather than silently changing requests.
- Empty-config startup and optional Extension-only deployments.

## Options considered

1. Keep separate Built-in Providers per protocol. This preserves simple adapters but duplicates endpoint identity and conflicts with one logical upstream.
2. Move invocation bindings into every public model descriptor. This supports multi-Protocol Providers directly but changes the Extension ABI and forces unrelated Providers to migrate.
3. Keep the public Provider contract and place a model-aware routing Port inside the Built-in Provider. This preserves external identity and isolates Protocol selection behind the Provider boundary.

## Decision

Adopt option 3 with these durable boundaries:

1. `builtin` is the single Built-in Provider identity. Callers continue to select `{ providerId, modelId }`.
2. A model registration owns its exact opaque ID and one explicit Protocol. The Built-in routing Port selects the corresponding Client internally.
3. The public `ProviderProjectionEntry` shape remains unchanged. Copilot Relay and third-party Extensions do not migrate for this routing design.
4. Built-in model discovery is configuration-only. Standard `/models` responses are not capability authority.
5. `llm.builtin` and `llm.defaultModel` are optional. Empty configuration starts; a configured default is both a Client preference and the Server fallback for requests without an explicit selection.
6. `baseURL` is the complete API prefix before the operation path. Clients append only their operation path and never guess a version segment.
7. `apiKey` remains a string. Exact `${ENV_VAR}` references are resolved only for explicit credential fields through one shared resolver; arbitrary configuration strings are not interpolated. The materialized value is the Protocol Clients' only credential source: vendor SDK environment fallback is disabled, and absent credentials produce no authentication header.
8. A manually registered model may independently declare positive safe-integer
   total Context, Prompt, and output limits. The effective compatibility limit
   is Prompt, otherwise Context, otherwise the conservative `32,768` fallback.
   Unknown Tool and Media capabilities fail open; explicit negative
   capabilities reject.
9. Known capabilities may be projected additively to clients. Client gating improves UX, while Server validation remains authoritative.
10. Inbound text and attachments are atomic. Any attachment-processing failure rejects the complete message before invocation. No valid attachment is silently removed and no failed Media request is retried as text-only.
11. The legacy global output-token control is removed. A later amendment adds optional per-model `outputTokenLimit` as invocation policy separate from model facts. When omitted, OpenAI requests still omit limits and the Anthropic Client privately supplies its required `4,096` fallback. This fallback is not a model fact.
12. Model Invocation Error V1 remains the common failure boundary. Its request diagnostic may omit the retired max-token value.
13. `ModelFactSource` and `SourcedFact<T>` are removed from the public model-fact contract. Provider Integration still owns source precedence and publishes only final plain values. This supersedes ADR-004 only where it requires per-fact provenance; ADR-004's Provider fact ownership and immutable per-Turn binding remain authoritative.
14. A configured Built-in Provider may have an empty model list. It publishes an empty Catalog, creates no Protocol Clients, and performs no network I/O.
15. The Built-in module owns its configuration contract, semantic validation, and operational defaults. Platform Configuration composes and materializes that contract but does not duplicate its defaults. Dependencies point from Platform composition to the module-owned leaf contract; the Built-in module does not import Platform Configuration. This is the project-wide module configuration boundary applied first to Built-in LLM, not an LLM-specific framework; later migrations of existing modules must be able to adopt the same pattern. The implementation also reuses established project naming, domain types, literal values, optionality, immutable projection, boundary serialization, and error conventions instead of introducing LLM-only synonyms.
16. Every Protocol Client makes one upstream HTTP attempt per invocation. SDK or library automatic retries are disabled; existing Runner-owned Context-compaction retry remains unchanged, and no retry changes Model, Protocol, Tools, Media, or content.
17. Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions use project-owned minimal HTTP/SSE Clients. They implement the canonical Agent invocation capabilities and explicit compatibility behavior required by this project, not complete vendor SDK surfaces or unused vendor APIs. New protocol behavior is added only for an accepted Agent use case with contract tests.

## Consequences

### Positive

- One endpoint and credential configure heterogeneous models without duplicating Providers.
- Provider and Extension callers remain insulated from wire Protocol choice.
- Minimal model configuration remains practical when authoritative metadata is unavailable.
- Core model facts are simpler and match the final-value contracts used by mainstream Agent implementations.
- Built-in defaults have one owner, reducing drift between central configuration defaults and actual module behavior.
- Output-token semantics no longer conflate model capability with request policy.
- Unknown capabilities remain usable while explicit negative knowledge is enforced.
- Attachment failures are deterministic and preserve whole-message intent.

### Negative

- Unknown Tool or Media support can produce a first-call upstream error.
- Omitted Prompt and Context limits can underuse larger models or overestimate
  unusually small ones through the conservative `32,768` fallback; explicit
  registration avoids that mismatch.
- Core diagnostics no longer expose the origin of each individual model fact.
- Anthropic's required output fallback remains a protocol-specific constant.
- Reintroducing output control requires a separate policy contract rather than restoring the retired global field.
- Atomic attachment rejection is stricter than the previous partial-message behavior.
- Existing non-LLM module configuration remains centrally declared until a separate change migrates its ownership.

## Validation

- Contract tests prove Provider ABI stability and private model-to-Client routing.
- Configuration tests prove optional startup, strict Built-in validation, bounded credential interpolation, and legacy rejection.
- Resolution and Catalog tests prove three-state capabilities and Client projection.
- Attachment tests prove all-or-nothing admission and no Provider call on failure.
- Protocol tests prove path, authentication, output-limit, streaming, Tool, Media, Abort, and error behavior.
- Integration, Fitness, lint, build, Host, and independent-review gates are defined by the related Plan.

## Migration and rollback

The cutover removes the old Agent-level LLM configuration and required Anthropic Built-in Unit in one delivery. No dual configuration reader or Feature Flag is retained. Before users adopt the new configuration, rollback is a code rollback. After configuration migration, rollback requires restoring the previous configuration shape.

## Amendment: Multiple Built-in Sources (2026-12-18)

This amendment extends Decisions 1, 2, 5–7 and 14. Other decisions and the
public Provider/Extension ABI remain unchanged.

### Context

The original Built-in configuration binds every model to one endpoint and
credential. Users now need multiple upstream endpoints and credentials while
retaining one Built-in Provider and the existing model-resolution contract.

### Decision

- Keep `builtin` as the sole Built-in Provider identity. The Built-in Catalog
  publishes source-qualified model IDs in the existing `{ providerId, modelId }`
  reference shape.
- Configure `llm.builtin.sources[]`. Each source owns its ID, API-prefix
  `baseURL`, optional shared `apiKey`, and zero or more model registrations.
  Each model owns its opaque upstream ID, explicit protocol, optional relative
  operation endpoint, and existing model facts and invocation policy.
- Allow an empty `sources` list and empty per-source model lists. They publish
  an empty Catalog and create no Protocol Clients or network traffic.
- Generate a Catalog ID as `<sourceId>:<escapedUpstreamModelId>`. A source ID
  cannot contain `:`; escape `%` as `%25` and then `:` as `%3A` in the upstream
  ID. Resolve the generated ID through the captured registration and send only
  the original upstream ID to the selected source. Renaming a source changes
  its model identities; old references are not aliased or rewritten.
- Keep source routing, credentials, and protocol selection private to
  Built-in. Do not change `ProviderProjectionEntry`, the Extension API, Core
  Model Resolver, or the Core Thinking-history filter.
- Keep source/model edits in the existing atomic LLM Settings transaction.
  Each source has independent credential keep/replace/clear intent; Model Test
  uses the complete candidate configuration without saving it.
- Keep a stable Built-in Provider connection identity for the Core filter.
  Each source owns compatibility checks for its protocol-specific Thinking
  replay state and omits incompatible or unverifiable Thinking rather than
  failing the Turn. A route change affects only that source's incompatible
  Thinking; it does not clear or rewrite transcripts.
- Reject the old flat `llm.builtin` configuration. Add no legacy reader,
  compatibility alias, automatic migration, or source inference. Settings
  validates a submitted default against the candidate Catalog and rejects
  unresolved references; client-side draft reconciliation remains UX policy.
  Other references are not rewritten.

### Consequences

- Multiple endpoints and credential boundaries are available without
  multiplying public Providers or changing Core resolution.
- The Built-in Catalog model ID changes from a bare upstream ID to a
  source-qualified ID. Configuration and existing references require an
  explicit cutover; old IDs do not silently resolve.
- Source-local replay compatibility avoids invalidating unrelated sources'
  Thinking when one route changes. Incompatible Thinking is omitted from the
  request while the stored transcript remains unchanged.
- Runtime resolution remains exact and does not replace an unavailable
  configured or explicit model. Client-side model selection and reconciliation
  may evolve independently and do not constitute server-side fallback.

### Validation

- Configuration validation proves source/model uniqueness, empty-list
  behavior, source-scoped credentials, endpoint rules, identity escaping, and
  explicit rejection of the old shape.
- Provider tests prove source routing and raw upstream IDs on the wire while
  preserving Catalog IDs in Core-visible metadata.
- Thinking tests prove source-local route invalidation, no Turn failure for
  incompatible replay, unchanged-route reuse, and no invalidation of unrelated
  sources.
- Settings tests prove atomic source/model edits, candidate Model Test, and
  rejection of a submitted default absent from the candidate Catalog.

## Amendment: Remove Built-in Output Token Default (2027-01-01)

Status: Accepted on 2027-01-01; implemented and locally validated on 2027-01-01.

This amendment supersedes the Model-Aware Output Control amendment (2026-09-24)
only for Built-in model registration policy. The legacy global output control
remains removed.

### Decision

- Remove `outputTokenLimit` from the Built-in model registration. The Built-in
  module has no per-model configured output default. Validation rejects an
  existing `llm.builtin.sources[].models[].outputTokenLimit` with the explicit
  composed field path; there is no compatibility reader, silent ignore, or
  automatic rewrite.
- The Server never injected this default: a Provider published an invocation
  default only when one was configured, and the bundled Settings form
  synthesized it by writing `outputTokenLimit = maximumOutputTokens` whenever
  Max output was new or changed while preserving loaded values on unchanged
  Max output. The Settings form now never writes `outputTokenLimit`; editing
  Max output only writes or clears `maximumOutputTokens`, and the hidden value
  round-trip is removed.
- Keep `maximumOutputTokens` as a model capability and keep the invocation
  contract's explicit optional `ModelInvocationRequest.outputTokenLimit`.
  Built-in still clamps an explicit request cap to known
  `maximumOutputTokens`. Only Built-in stops publishing an invocation default;
  the generic Provider descriptor capability is unchanged.
- Preserve protocol behavior when no explicit cap reaches a Protocol Client:
  OpenAI Responses and Chat Completions omit their output-cap parameter, and
  Anthropic Messages privately supplies its required `max_tokens` fallback of
  `4,096`. Preserve Model Test's short explicit cap, which resolves to
  `min(64, maximumOutputTokens ?? 64)` for Built-in. Keep existing Effort and
  Thinking controls and add no Output Limit control.

### Consequences

- A configuration saved by the previous Settings form for a model whose Max
  output was set or changed contains `outputTokenLimit` and fails Built-in
  validation with its explicit field path until that property is deleted. The
  Server cannot distinguish an auto-populated value from a deliberately
  configured explicit cap, so no automatic migration removes it.
- Accepted registrations carry no invocation default. For Runner input
  budgeting where only total Context is known, reserve headroom resolves
  through the existing formula using `maximumOutputTokens`; when the removed
  automatic value equaled that capability, the computed headroom is
  unchanged, while Anthropic and OpenAI request caps change as described
  above. Compaction timing is unchanged for that shape and is explicitly
  re-verified before delivery.

### Validation

Implemented and locally validated on 2027-01-01. Built-in stops publishing an
invocation output default. A registration carrying `outputTokenLimit` follows
ordinary unknown-field validation and is rejected with the composed field path;
there is no removed-field-specific diagnostic, compatibility reader, or
automatic rewrite. Focused tests cover that rejection, Settings saves that
write only `maximumOutputTokens` and strip the legacy field, explicit request
caps clamped to `maximumOutputTokens`, Model Test's short cap, and the
unchanged protocol defaults: OpenAI Responses and Chat Completions omit the
cap when unset, while Anthropic Messages supplies `max_tokens: 4096`. Runner
input-budget and Compaction tests pass with the capability-based reserve
fallback.

## Follow-up

- Review and accept or amend the related Plan and Specification.
- Do not begin production implementation while this ADR remains `Proposed` or the Specification remains `Draft`.
- After validated delivery, transfer current behavior to Architecture and stable Specifications, then archive the Change.

Process authority: [Development Workflow](../governance/development-workflow.md).
