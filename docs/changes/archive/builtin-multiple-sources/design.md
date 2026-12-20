# Built-in Multiple Sources

> Status: Completed; validated on 2026-12-19; owner-accepted and archived on 2026-12-20
> Date: 2026-12-18
> Classification: Architecture Slice
> Supersedes: No authority document until accepted
> Validation: [Validation Record](validation.md)

## 1. Problem and confirmed direction

The Built-in LLM Provider currently registers models under one `baseURL` and
one optional `apiKey`. Model registrations can select different protocols and
relative operation paths, but cannot independently target multiple upstream
services. Its model IDs are also unique within the single Built-in Provider,
so two upstreams cannot both expose the same model ID.

The proposed direction is one Built-in Provider with multiple named sources.
Each source is a stable connection and credential boundary with an explicit
API prefix; its models share that connection. Each model declares its upstream
model ID and wire protocol, and may declare a relative operation endpoint when
the protocol-default path is not correct. The Provider continues to expose one
application-owned model identity, generated from the source ID and the opaque
upstream model ID:

```text
<sourceId>:<escapedUpstreamModelId>
```

The generated ID exists at the Built-in Provider boundary and is the Catalog
ID used by Agent configuration, defaults, and model selection. After resolving
that ID, Built-in passes the original `<upstreamModelId>` as the model selector
to the source and protocol client; they do not parse or use the
source-qualified ID for upstream routing.

This Change records the owner-confirmed design and delivered implementation:
Delivery was authorized on 2026-12-18, and implementation plus validation
completed on 2026-12-19. It does not itself amend the accepted ADR or stable
Specifications; those authority updates are tracked in §9.

## Owner-confirmed design constraints

- The public Provider/Extension API does not change. Source selection,
  connection configuration, upstream model mapping, and route identity remain
  private to the Built-in Provider.
- The source-qualified model ID is a Built-in Provider identity only. A
  selected source and protocol client receive the original upstream model ID.
- Sources own their `baseURL` and optional shared `apiKey`; each model has an
  explicit protocol and may override the operation path with a relative
  endpoint.
- Generated model IDs use `:` between source ID and escaped upstream model ID.
- Both the `sources` collection and each source's `models` collection may be
  empty, preserving the existing optional/empty Built-in lifecycle.
- Settings uses nested `LLM -> Built-in -> source -> model` editing while
  retaining one atomic LLM draft/save transaction.
- Preserve compatible Thinking across Turns and model switches. Keep a stable
  Built-in Provider connection identity for Core's existing filter. Each
  source owns its protocol-specific replay state and decides whether its
  Thinking is compatible with that source's current route. A route change
  affects only incompatible Thinking owned by that source. Do not clear
  Thinking on every Turn or rewrite transcripts.

## 2. Proposed scope

### In scope

- Replace `llm.builtin.baseURL`, provider-wide `apiKey`, and flat `models[]`
  with `llm.builtin.sources[]`.
- Give each source a stable `id`, optional `displayName`, required `baseURL`,
  optional `apiKey`, and zero or more model registrations.
- Require each model to declare an opaque upstream `modelId` and explicit
  supported `protocol`. An optional relative `endpoint` replaces the
  protocol-default operation path; otherwise that path is appended to the
  source's `baseURL`.
- Keep existing per-model display name, capability, reasoning, and output
  policy fields on the model registration.
- Preserve the public Provider identity `builtin` and the structured
  `{ providerId, modelId }` reference shape. The Built-in `modelId` value
  becomes source-qualified.
- Update configuration validation/materialization, LLM Settings editing and
  Model Test, the model Catalog projection, and user configuration guidance.
- Keep source and endpoint routing inside Built-in while preserving the
  existing Turn binding and Thinking-history filter.
- Keep Settings editing within the existing atomic LLM section: Built-in opens
  to a source list; each source detail edits its connection, credential, and
  models in the same LLM draft/save transaction.

### Non-goals

- Separate public Provider registration for each source, or changes to the
  Extension Provider API, Core Resolver, or Thinking-history filter.
- Vendor inference, automatic `/models` discovery, protocol inference, or
  fallback to another source's URL/credential.
- Per-model credentials, credential inheritance across sources, or a generic
  credential-store abstraction. A source key applies to every model endpoint
  in that source; a model needing another credential belongs in another source.
- Runtime/provider-side replacement of an unavailable model, automatic retry
  on another source, or rewriting historical transcripts. Client-side model
  selection and stale-selection reconciliation are UX behavior and may evolve;
  they do not change the server's exact model-resolution contract.
- General multi-upstream load balancing, retries, or failover.

## 3. Proposed configuration contract

```json
{
  "llm": {
    "builtin": {
      "sources": [
        {
          "id": "relay",
          "displayName": "Local Relay",
          "baseURL": "http://127.0.0.1:4011/v1",
          "apiKey": "${RELAY_API_KEY}",
          "models": [
            {
              "modelId": "deepseek-v4.1-flash",
              "protocol": "openai-chat-completions",
              "displayName": "DeepSeek V4.1 Flash",
              "maximumContextTokens": 262144
            }
          ]
        }
      ]
    },
    "defaultModel": {
      "providerId": "builtin",
      "modelId": "relay:deepseek-v4.1-flash"
    }
  }
}
```

Proposed invariants:

- `source.id` is unique, stable, nonblank, and excludes `:`, which is reserved
  as the identity separator. Renaming a source changes the generated model IDs
  and is a user-visible identity migration.
- Each source has one required API prefix and one optional credential shared
  by its models. The source is not an implicit global default: every model is
  explicitly placed in exactly one named source. A source's credential is
  sent only to that source's model requests; different credential boundaries
  require different sources.
- The upstream `modelId` remains opaque and case-sensitive. To generate the
  Catalog ID, replace `%` with `%25` first, then `:` with `%3A`, leaving all
  other characters unchanged. The separator is the only literal `:` in the
  result. For source `relay`, `model:latest` becomes `relay:model%3Alatest`,
  while `model%3Alatest` becomes `relay:model%253Alatest`. Routing looks up
  the generated ID in a captured registration map and uses the original
  upstream ID from the registration rather than decoding the Catalog ID. The
  source and protocol client receive that original ID as their model selector.
- Duplicate upstream model IDs within one source are rejected. The same
  upstream ID in different sources is allowed and produces distinct generated
  identities.
- Each source's optional key is materialized using the existing exact
  environment-reference rules. It is sent only for that source's model
  requests. A missing key means no authentication header; there is no
  provider-wide fallback.
- A source `baseURL` is an explicit HTTP(S) API prefix with no query, fragment,
  or embedded credentials. The protocol operation path is appended when a
  model has no `endpoint`.
- A model `endpoint`, when present, is a relative operation path including
  any version and operation suffix. It replaces, rather than extends, the
  protocol-default path and is joined to its source `baseURL` with one
  boundary slash. Absolute URLs, traversal, query strings, and fragments are
  rejected. No other source or provider URL is inherited.
- Both `sources: []` and an individual source's `models: []` are valid. Keep
  the existing optional Built-in and empty-model lifecycle; empty
  configuration creates no protocol clients and performs no network I/O.

## 4. Proposed Settings behavior

The existing Settings flow remains `LLM -> Built-in -> source -> model`.
Source and model edits share the current LLM draft, revision, save, rollback,
and application-result behavior; adding independent source persistence is out
of scope.

- The Built-in detail view lists configured sources and their model counts.
  Add Source creates a draft source; selecting a source opens its detail.
- Source detail edits source ID, optional display name, base URL, source-scoped
  API key, and that source's model rows. Model detail keeps the existing
  protocol, optional relative endpoint, capability, reasoning, output policy,
  and Model Test controls.
- Source IDs are identity inputs and cannot contain `:`. Editing a source ID
  changes the generated model IDs in that source, just as editing a model ID
  changes that model's identity today. Old references are not aliased or
  silently rewritten; the user updates affected references explicitly.
- The default-model picker labels Built-in models with source display name (or
  source ID) and model display name (or upstream ID), so equal upstream model
  IDs remain distinguishable. The Built-in Catalog's model display name uses
  the same source-qualified presentation; the public Provider identity remains
  `builtin`.
- Each source credential has independent keep/replace/clear intent and
  configured/source metadata. Credential values never enter returned
  Settings values. Credential edit paths are
  `/builtin/sources/<escapedSourceId>/apiKey`, using the existing escaped
  property-path convention.
- Model Test uses the complete candidate source/model draft and only the
  explicitly edited credentials, creating a temporary candidate Built-in
  Provider as today. Keeping a saved source credential requires the existing
  revision check for that source. Test does not save or change the default.
- The client may reconcile a draft default when its source or model is removed.
  The Settings server validates any submitted default against the candidate
  Catalog and rejects unresolved references; it does not select a replacement.
  References in named-Agent configuration or Agent identity files are not
  silently rewritten or replaced.

Source edits do not add a separate save or reload boundary; the current LLM
default and Built-in candidate continue to publish atomically.

## 5. Identity, invocation, and connection contract

1. The application reference and Catalog identity are
   `{ providerId: "builtin", modelId: "<sourceId>:<escapedUpstreamModelId>" }`.
2. The model router resolves that exact generated ID to one captured source,
   model registration, protocol Client, effective endpoint, and credential.
3. The source-qualified ID is resolved only at the Built-in Provider
   boundary. Built-in passes the exact upstream model ID as the model selector
   to its selected source and protocol client. The source does not parse or
   reconstruct the source-qualified ID.
4. At the Provider boundary, Built-in projects invocation metadata returned
   from the source/client to the Catalog ID in `requestModelId` and the stable
   Built-in Provider connection identity in `connectionId`. Core therefore
   applies its existing filter to the selected source-qualified model. The
   source owns compatibility checks for its protocol-specific Thinking replay
   state. Provider error diagnostics retain the Catalog ID rather than
   exposing the upstream ID as another application identity.
5. Existing Turns retain their captured route. A later source or endpoint
   change only affects newly resolved Turns.
6. Source-qualified identity distinguishes same-named upstream models.
   Renaming a source intentionally changes identity; the system must not
   silently alias the old generated ID.
7. Preserve the existing Thinking-history filter: match the Provider ID,
   requested Catalog ID, and connection identity when projecting the Turn
   context. Incompatible Thinking is omitted from the request; stored
   transcripts, ordinary assistant text, and Tool history are unchanged.

### Connection and replay compatibility

Keep `resolveConnection()` and `resolveModel(modelId, connection)` unchanged.
Built-in looks up the Catalog ID and binds the captured source and model to
the invocation port. Core continues to validate the descriptor against the
Provider connection and does not resolve a source or parse a Catalog ID.

The existing Core filter compares Provider ID, requested Catalog ID, and
`connectionId` with the selected model's Provider-level `endpointId`. Keep
that connection identity stable across source route changes. The
source-qualified Catalog ID ensures that Core passes only Thinking associated
with the selected source and model to the Built-in invocation port.

Each source owns route compatibility for its own protocol-specific replay
state. The source records the route information needed to validate a Thinking
block and, when handling later history, compares it with its current effective
route. If a block is incompatible or cannot be validated, the source omits it
from the upstream request rather than failing the Turn. Core persists replay
state as opaque provider-owned data and does not interpret it. A route change
therefore invalidates only incompatible Thinking for that source; it does not
affect other sources, clear stored transcripts, or remove ordinary text/Tool
history. Credential-only or display-name changes do not make route-bound
Thinking incompatible. With an unchanged route, same-model cross-Turn
Thinking remains reusable, including after switching away and back.

## 6. Breaking configuration cutover

The old `llm.builtin` shape is not supported. Do not retain a legacy reader,
compatibility alias, migration utility, or automatic source inference. Strict
configuration validation rejects the old fields with an actionable field path.
The owner will remove old configuration and define the desired source/model
registrations using the new shape.

Generated Built-in model IDs replace old bare IDs. Existing references in
`llm.defaultModel`, named Agent configuration, Agent `IDENTITY.md` files, and
`MY_AGENT_MODEL` are not rewritten or aliased. The owner updates or removes
those references explicitly. Runtime resolution remains exact: it does not
replace an unavailable configured or explicit reference with another model.
Client-side selection and stale-reference reconciliation are UX policy and may
evolve; the current Web client can select a Catalog model for the session
without changing the saved default. The server validates submitted defaults
against the candidate Catalog and rejects unresolved references. Stored
transcripts are not migrated or rewritten; existing Thinking remains subject
to the unchanged Core filter and each source's replay compatibility check.

## 7. Delivery plan and acceptance

| Item | Proposed outcome |
|---|---|
| BMS-1 — Authority | Accepted by the owner; record the source shape, generated identity, unchanged public boundary, Source-owned Thinking behavior, and breaking cutover in ADR-016 and the Configuration and Channel Specifications before Delivery. |
| BMS-2 — Implementation | Update Built-in configuration/routing and the existing LLM Settings transaction; keep provider/Core contracts unchanged and add focused configuration, routing, Settings, and Thinking tests. |
| BMS-3 — Verification | Update the configuration example and verify the accepted scenarios with focused tests, lint, and build. Broader checks follow the approved Specification and project workflow. |

Acceptance must demonstrate:

- Empty `sources` and empty per-source `models` are accepted, start without
  protocol clients, and cause no network I/O.
- Two sources may register the same upstream model ID and expose distinct
  generated Catalog IDs.
- Upstream IDs containing `:` or a literal `%3A` produce distinct Catalog IDs
  and reach the upstream unchanged.
- The selected source and protocol client receive only the original upstream
  model ID; requests send it with the correct full endpoint, protocol, and
  source key, and no other source's key. Core-visible invocation metadata
  retains the generated Catalog ID and Built-in connection identity.
- Invalid or ambiguous explicit references fail exactly; Runtime/provider
  resolution does not replace them or retry another source. Settings rejects
  a submitted default that is absent from the candidate Catalog. Client-side
  model selection may reconcile unavailable choices for UX, but does not
  change server resolution.
- Default and named-Agent references resolve only by exact generated identity.
- Source/endpoint changes do not reroute active Turns. When a Catalog ID stays
  the same but its source route changes, that source omits incompatible old
  Thinking without failing the Turn; other sources' Thinking remains
  unaffected. Compatible Thinking remains reusable on an unchanged route
  after switching away and back. Credential-only rotation does not alter this
  behavior.
- Credential values never appear in Settings views, logs, or reload results.
- Old configuration shape is explicitly rejected; old bare Built-in IDs are
  not aliased. Other stale references are not rewritten and fail exact
  Runtime resolution.

## 8. Open decisions blocking acceptance

No design choice remains open. The design was accepted and Delivery was
authorized by the owner on 2026-12-18. Implementation and validation completed
on 2026-12-19; the owner accepted the delivered result and archived this
Change on 2026-12-20. See the [Validation Record](validation.md).

## 9. Authority transfer

Authority transfer is complete: the durable source-scoped decisions are in
ADR-016, the Configuration and Channel Specifications, and Current
Architecture/user guidance reflect the implemented behavior. The generic Model
Resolution contract did not change. This archived Change retains the delivery
Plan and validation record.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
