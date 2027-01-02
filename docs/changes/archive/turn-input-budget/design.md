# Turn Input Budget and Built-in Output Defaults

> Status: Accepted and implemented; locally validated on 2027-01-01; amended and locally validated on 2027-01-02 for local opaque-replay estimation and removed replay-specific rejection; owner-accepted and archived on 2027-01-02
> Date: 2026-12-31
> Approved: 2027-01-01; project owner accepted all four resolutions in 4.1-4.4.
> Amended: 2027-01-02; complete Thinking replay uses a conservative local
> estimate under the same budget routes, with no unavailable route or
> caller-budget replay rejection.
> Manual acceptance: on 2027-01-02 the project owner reported that manual
> testing showed no remaining replay error, then confirmed the checked scope
> passed and accepted it for archive.
> Authority documents and current architecture record the implemented,
> locally validated behavior.
> Scope: Root Turn request options and the Built-in model-level output default

## 1. Agreed direction

- Add an optional input token budget for a new Root Turn. It limits input, not
  input plus output, and does not change the generation cap. The request can
  tighten the Runner's existing model-derived input budget, not enlarge it.
- Group the caller's Turn choices under `run_turn.options`. Keep `type`,
  `sessionId`, and `message` at the top level. Do not redesign other events or
  put Runtime execution policy into this object.
- Each Client owns its selections and sends them with the message. Multiple
  Clients of one Session can choose independently. The Server validates the
  request and uses the initiating message's options for that Turn; it does not
  store Client preferences on the Session.
- Preserve steering behavior. Model, Reasoning (Effort and Thinking), and input
  budget options apply only when the message starts a new Turn. If it is claimed
  as steering, keep the active Turn's choices: do not compare or override them
  or block steering based on an option mismatch. Any future change to that rule
  should address these options together.
- Remove the Built-in model registration's `outputTokenLimit` default, not the
  model capability `maximumOutputTokens` or the explicit cap on an individual
  model invocation. Keep the existing Effort and Thinking controls; do not add
  an Output Limit control.

The VS Code Copilot [model picker](https://github.com/microsoft/vscode/blob/2b340e82846db589c2575b1aee8aa9edb49c1479/extensions/copilot/src/extension/conversation/vscode-node/languageModelAccess.ts#L55)
offers input tiers and its [request path](https://github.com/microsoft/vscode/blob/2b340e82846db589c2575b1aee8aa9edb49c1479/extensions/copilot/src/platform/endpoint/node/chatEndpoint.ts#L618)
changes `max_prompt_tokens`, not the output limit. This is a reference for the
budget semantics, not for tier values or Session preference storage.

## 2. Accepted request and execution shape

```json
{
  "type": "run_turn",
  "sessionId": "s1",
  "message": "Review this change",
  "options": {
    "modelReference": { "providerId": "builtin", "modelId": "example" },
    "reasoning": { "effort": "high" },
    "inputTokenLimit": 64000
  }
}
```

`inputTokenLimit` is the accepted wire name; `64000` is an example, not a
default or a required UI tier. The decoder accepts a positive safe
integer when present. Omission does not add a caller cap. The budget describes
the prepared model input, not just the latest user text: it includes applicable
system instructions, history, tool definitions and results, and current content
including attachments. Tool rounds in the same Root Turn use the same selected
budget; this is not a cumulative allowance across model calls.

Decode at the Channel boundary, carry the accepted options through Runtime
intake and queueing, and apply the input budget in Runner when the initiating
message starts a Turn. Do not forward the input budget as a Provider generation
parameter. This does not change Session subscription, message identity, or
outbound event shapes. See [Channels](../../../architecture/channels.md),
[Runner Turn Flow](../../../specifications/runner-turn-flow.md), and
[Runner context management](../../../architecture/runner.md).

## 3. Output behavior to preserve

The [Deferred entry](../../../deferred/README.md) distinguishes model
capabilities from the Built-in default for actual invocations. Removing the
default must not turn `maximumOutputTokens` into an implicit cap on every
request or remove explicit caps from the invocation contract.

- Keep Model Test's short explicit cap (at most 64 tokens and subject to the
  model's known output ceiling).
- Keep a protocol default for Anthropic Messages, which requires `max_tokens`.
  The current adapter uses `4096` when no cap reaches it. OpenAI adapters omit
  the output cap when none is set.
- Check installations and Settings saves that previously populated the
  Built-in default. Removing it can change the Anthropic cap and the Runner's
  output reserve and compaction timing when only total context is known. Do not
  treat this as a form-only change.

## 4. Decisions

The project owner accepted all four resolutions on 2027-01-01. The table
records the questions the resolutions answer; 4.1-4.4 are the accepted rules.

| Decision | Question resolved |
| --- | --- |
| WebSocket compatibility | Whether the new Server temporarily accepts the existing flat `modelReference` and `reasoning` fields and when to retire them. If both representations are supported, reject duplicate definitions rather than silently choose one. An old Server ignores an unknown `options` field, so a supported new-Client/old-Server pairing needs a way to confirm support before sending an input limit. |
| Budget enforcement | Define how the Runner handles estimates, reasoning replay it cannot reliably count, compaction disabled, and input that still exceeds the cap after compaction. Be explicit about errors and do not promise exact token enforcement from an estimate. Decide separately whether the compaction summary call itself is covered. |
| Other Turns and Client UI | Define whether Child Turns or idle Host continuations have any budget inheritance. Confirm whether the first delivery adds a WebSocket composer control or only the request API. Do not change the existing Reasoning UI or add Server-side preference storage. |
| Legacy Built-in configuration | Decide whether to reject the old field or provide a time-limited migration path, and verify the resulting protocol and compaction behavior before delivery. Reconcile [ADR-016](../../../decisions/adr-016-unified-builtin-llm-provider.md) and the [stable configuration contract](../../../specifications/configuration.md) only after approval. |

### 4.1 WebSocket compatibility - accepted: one switch to `options`

**Accepted rule.** Switch `run_turn` to the nested `options` object in one
delivery and retire top-level `modelReference` and `reasoning`. Do not accept
both representations and do not add handshake negotiation.

- `run_turn` carries `type`, `sessionId`, `message`, and optional `options`.
  `options` must be a plain object whose only accepted own keys are
  `modelReference`, `reasoning`, and `inputTokenLimit`. `{}` is accepted as no
  choices. Unknown keys and non-plain values fail with `INVALID_MESSAGE` before
  Runtime intake.
- `options.modelReference` and `options.reasoning` keep their current value
  validation. Top-level `modelReference` and `reasoning` join the already
  rejected retired fields (`model`, `maxTokens`, `requestOverride`,
  `maxLlmCalls`) and fail explicitly. Because only `options` is accepted, no
  duplicate-definition rule is needed; a message mixing both shapes fails on
  its retired top-level field.
- `options.inputTokenLimit` is optional. When present it must be a positive
  safe integer; `0`, negative numbers, fractions, numeric strings, `null`,
  booleans, and values above `Number.MAX_SAFE_INTEGER` are rejected. Omission
  adds no caller cap. A value at or above the Runner's model-derived budget is
  valid and simply leaves that budget in effect; it is not an error.

**Why.** The bundled client is served by this Channel, so the two ship
together and there is no supported independent version matrix. The current
`run_turn` decoder ignores unknown top-level keys, so a new client against an
old Server would silently lose `modelReference`, `reasoning`, and
`inputTokenLimit` together; making that pairing safe would require a new
handshake signal, while this design keeps outbound shapes unchanged. The
project already rejects removed wire fields explicitly, and the workflow asks
for prompt removal of superseded paths rather than an open-ended dual reader.

**Accepted consequence.** An already loaded old page that sends flat fields to
the new Server fails visibly (`channel_error`) until reloaded; its choices are
never silently dropped. A new client must not be paired with an old Server. If
mixed-version support later becomes a real requirement, it is a separate
approved change adding a version or capability signal and a bounded
compatibility window.

### 4.2 Budget enforcement - accepted: predicted budget, explicit failures

**Accepted rule.** The caller limit is an additional upper bound inside the
Runner's existing input-budget mechanism. It is never forwarded to a Provider
generation request, and a Turn that cannot fit or verify it fails explicitly.

1. **One value per Turn.** When the initiating message starts a Root Turn,
   Runner resolves the model-derived budget once and, if the caller supplied
   `inputTokenLimit`, uses `min(modelDerivedBudget, inputTokenLimit)`. That
   effective budget covers preflight, every tool-round continuation, and every
   Compaction retry of the Turn. It bounds each prepared main-model input; it
   is not cumulative across model calls and does not change any output cap.
2. **Existing estimates only.** Fitting uses today's predictive estimates: the
   `chars/4` heuristic with its safety margin over System prompt, visible Tool
   definitions, history, and current input (including projected attachment
   content); or, where a valid usage anchor exists, measured input usage plus
   the estimated uncovered increment. This is a budget prediction, not
   tokenizer-exact enforcement. Complete Thinking not covered by a valid usage
   anchor adds a conservative estimate of its opaque replay to the visible
   text, using the serialization heuristic in point 5. The Provider still
   enforces the real context window, and a normalized upstream overflow follows
   the existing Compaction path.
3. **Overflow and exhaustion.** An estimate above the effective budget takes
   the existing routes: Layer 1 tool-result pruning, Layer 1.5 aggregate
   pruning, and summary Compaction with the existing bounded retry count. When
   an attempt fits, the Turn continues normally. When retries are exhausted
   and the input still exceeds the budget, the Turn fails through the existing
   overflow error and error-event path. Runner must not send an over-budget
   request silently, and must not shrink or otherwise alter output caps to
   make it fit. Preflight failure still leaves current input unpersisted.
4. **Compaction disabled.** A caller budget is checked at preflight even when
   Compaction is disabled and the input has no images. Today that check is
   skipped for text-only input when Compaction is off, which would make a
   caller cap unenforced. Overflow in this state fails before persistence or
   invocation with an explicit error that the input exceeds the selected input
   budget while Compaction is disabled; the message must also be accurate when
   no images are present.
5. **Opaque reasoning replay.** Complete Thinking replay not covered by a
   valid usage anchor is estimated locally rather than treated as unsizable.
   Raw estimation charges its visible text at `chars/4` and its serialized
   Provider replay at the more conservative `chars/3`, then applies the same
   overall safety margin as other input. Core measures serialization length
   without interpreting the opaque payload. This is a predictive estimate, not
   a provider-tokenizer guarantee. Every input has a numeric local estimate and
   follows the normal fits, pruning or Compaction routes in point 3, whether or
   not a caller budget is active. There is no `unavailable` budget route,
   warning-and-defer bypass, or replay-specific caller-budget rejection. The
   Provider's actual context limit and normalized overflow recovery remain the
   backstop for estimation error.

   This amendment supersedes the earlier decision to reject complete replay
   under an active caller budget. That rejection made the numeric `512K` default
   fail on ordinary second Turns containing same-source replay. The caller cap
   remains a tightening of the existing input budget, not a separate replay
   policy.
6. **Coverage.** The budget covers the Root Turn's main model inputs only. It
   does not cover Compaction's summary invocation, Smart Approval or Reviewer
   evaluations, Model Test, or any Child or Host-origin invocation. Those keep
   their existing caps. In particular the summary prompt serializes older
   conversation that is by definition over budget and cannot be held to the
   caller's input limit; the summary call keeps the existing output-cap
   behavior, including Anthropic's required `max_tokens` fallback.

### 4.3 Other Turns and Client UI - accepted: no inheritance, API first

**Accepted rule.**

- Options apply only when their message starts a new Root Turn from the
  Session FIFO, the same condition that already governs `modelReference` and
  `reasoning`. If the message is claimed as steering, its `inputTokenLimit`
  simply goes unused: the active Turn keeps its own budget, and eligibility to
  accept steering is unchanged.
- Child Turns inherit no caller budget and never receive Root options; each
  uses the budget derived from its own resolved model.
- Idle Host continuations are started from a durable completion, not from a
  client message. They inherit no caller budget; their input budget remains
  model-derived, and they keep only the existing originating-model-reference
  rule. A Host completion claimed by an active Turn also leaves that Turn's
  budget unchanged.
- The first delivery contains the request API, Runtime/Runner plumbing, and
  migration of the bundled client's existing Model and Reasoning selections to
  `options`. It adds no input-token control to the WebSocket composer, no tier
  defaults, no custom-number entry, no Settings control, and no Output Limit
  control. Reasoning UI and page-local Client preference storage stay as they
  are; the Server stores no Client preference for the budget. A composer
  control is a separate product change once tiers or custom entry are agreed.

**Why.** `64000` in Section 2 is an example with no agreed default or UI tier.
Keeping the first delivery API-only still exercises the whole path through the
bundled client (Model and Reasoning under `options`) without inventing a
control contract. Child and Host-origin Turns have no client-supplied options
channel today; granting inheritance would be a new policy without a driving
use case.

### 4.4 Legacy Built-in configuration - accepted: remove and reject the field

**Accepted rule.** Remove `outputTokenLimit` from the Built-in model
registration in one change and reject configurations that still contain it,
with no compatibility reader and no automatic rewrite.

- `llm.builtin.sources[].models[].outputTokenLimit` is no longer a registration
  field. Built-in validation already rejects unknown model fields; the old
  field fails through that existing validation with its composed field path.
  Per the owner's delivery clarification it receives no removed-field-specific
  detection, reason, or message: treat it as a field that never existed, with
  no compatibility behavior and no special removal handling.
- The Server never injected this default: the registration field is optional
  and the Provider publishes `invocationDefaults.outputTokenLimit` only when
  configured. The default exists in the Settings form, which currently writes
  `outputTokenLimit = maximumOutputTokens` whenever Max output is new or
  changed, and preserves loaded values when Max output is unchanged. Removing
  the default therefore means the Settings form stops writing
  `outputTokenLimit`; Max output edits only write or clear
  `maximumOutputTokens`. The hidden value round-trip in the Settings draft and
  the configuration editor's retention list are removed, and the "Also sets
  request default" wording is no longer accurate.
- Preserved contracts: the explicit per-invocation
  `ModelInvocationRequest.outputTokenLimit` cap; the generic Provider
  descriptor's ability to publish an invocation default for Providers that
  still choose to; clamping of an explicit request cap to known
  `maximumOutputTokens`; Model Test's short cap, which becomes
  `min(64, maximumOutputTokens ?? 64)` for Built-in; OpenAI adapters omitting
  the cap when unset; Anthropic Messages privately supplying the required
  `4,096`; and the existing Effort/Thinking controls.

**Why rejection rather than a temporary migration path.** The Server cannot
distinguish a value the old Settings form auto-populated from one an operator
deliberately configured; a silent migration could delete a real explicit cap,
while accepting the old field as a compatibility reader would keep the removed
default in force indefinitely for every previously saved model. The existing
configuration pattern rejects superseded shapes without aliases or automatic
rewrites.

**Accepted cost.** A home whose Built-in model was saved through the previous
Settings form after setting or changing Max output contains this one property
and will fail Built-in validation with an explicit field path until it is
deleted. The checked-in example and the current local home configuration do
not contain it.

**Behavior to verify before delivery.** For a registration without the removed
field, Built-in publishes no invocation default; OpenAI Responses and Chat
Completions omit their output cap; Anthropic sends `max_tokens: 4096`; an
explicit request cap still reaches the upstream request clamped to known
`maximumOutputTokens`. Model Test still sends at most 64 tokens and honors a
lower known ceiling. For Runner budgeting with only `maximumContextTokens`
known, reserve headroom resolves through the existing formula using
`maximumOutputTokens`; when the removed automatic value equaled
`maximumOutputTokens`, that formula already produced the same headroom through
the capability fallback, so expect unchanged reserve and Compaction timing for
that shape while expecting changed Anthropic/OpenAI request caps. Also verify
Settings new/changed/cleared Max output round-trips only
`maximumOutputTokens` and never resurrects the hidden field.

## 5. Focused acceptance checks for delivery

- Channel shape:
  - `run_turn.options` with each valid choice, and `{}`, decodes and reaches
    Runtime; `options.inputTokenLimit` equal to or above the model-derived
    budget is accepted and leaves the existing budget in effect.
  - Top-level `modelReference` or `reasoning`, unknown `options` keys,
    non-plain `options`, and every invalid budget value fail explicitly before
    Runtime intake.
- A decoded budget is carried to the Root Turn that its message starts and
  governs the prepared input across tool rounds, without changing output caps.
  An omitted budget retains the existing no-caller-cap behavior.
- A steering message with different model, Reasoning, or budget options does
  not change the active Turn's settings or its eligibility to accept steering.
- Budget failures are explicit for estimated overflow: overflow after exhausted
  Compaction retries, overflow with Compaction disabled and text-only input
  fail without sending the over-budget request; preflight failures do not
  persist current input. Complete same-source Thinking replay is charged by the
  local estimator and succeeds when it fits under a numeric caller budget;
  excess replay routes through ordinary pruning or Compaction. No replay
  presence alone causes rejection.
- The Compaction summary invocation is unaffected by the caller budget.
- Child Turns and idle Host continuations run with model-derived budgets and
  no inherited caller cap.
- Built-in registration with `outputTokenLimit` fails with an explicit field
  path; Settings writes no `outputTokenLimit` and round-trips only
  `maximumOutputTokens`; explicit invocation caps, Model Test's short cap, and
  Anthropic's required `max_tokens` remain supported.

## 6. Reconciliation and delivery map

Accepted decisions were recorded in the owning ADR and stable Specifications
on 2027-01-01 and have since been synchronized as implemented and locally
validated. Current Architecture, user guidance, source code, and tests now
describe the delivered contract. The delivered changes are:

**Request options and budget — implemented**

- Channel: `run_turn` accepts only `type`, `sessionId`, `message`, and optional
  plain-object `options` containing only `modelReference`, `reasoning`, and an
  optional positive safe-integer `inputTokenLimit`. Retired top-level
  `modelReference`/`reasoning` fail explicitly, as do flat `inputTokenLimit`,
  unknown keys, unknown `options` keys, and non-plain values, before Runtime
  intake. Accepted options are flattened into the already-decoded
  `ChannelRunRequest`; `QueuedUserMessage` stores normalized Runtime state
  rather than an opaque wire bag. See
  [WebSocketChannel.ts](../../../../extensions/websocket-channel/WebSocketChannel.ts)
  and [channel types](../../../../src/core/channel/types.ts).
- Runtime: validates `inputTokenLimit` before media processing or enqueue,
  stores it only on the queued user item, omits it from `user_message`, and
  passes it only when that item starts a new Root Turn. Claimed steering never
  reads or compares its options, including the budget; each unclaimed steering
  item later starts its own Turn with only its own options. Host-origin items
  and Child execution requests carry no caller budget, and `HostRunTurnParams`
  forbids it at the type level. See
  [RuntimeApp.ts](../../../../src/runtime/RuntimeApp.ts),
  [queue-types.ts](../../../../src/runtime/scheduling/queue-types.ts), and
  [SubagentExecutor.ts](../../../../src/core/subagent/SubagentExecutor.ts).
- Runner: resolves the effective budget once per Root Turn as
  `min(model-derived, caller)` and applies it to preflight, eligible tool-round
  continuations, and Compaction retries without forwarding it to a Provider.
  Caller-budget preflight also runs with Compaction disabled and text-only
  input; overflow fails before persistence or invocation. With Compaction
  disabled, eligible text-only continuations check the full effective budget.
  Complete Thinking replay not covered by a valid usage anchor is charged
  locally as visible text plus serialized replay, and follows those same
  routes without a caller-budget rejection. The `unavailable` route and its
  warning-and-defer branch are removed. The summary invocation keeps its
  separate output default and is outside the caller budget. See
  [AgentRunner.ts](../../../../src/core/runner/AgentRunner.ts) and
  [token-estimation.ts](../../../../src/core/runner/context/token-estimation.ts).
- Bundled client: [App.vue](../../../../extensions/websocket-channel/client/src/App.vue)
  sends its existing Model and Reasoning selections under `options`. No
  composer input-budget control, tier default, custom-number entry, or Settings
  control was added.
- Implemented authority:
  [Channel Specification](../../../specifications/channel.md),
  [Runner Turn Flow Specification](../../../specifications/runner-turn-flow.md),
  [Channels architecture](../../../architecture/channels.md),
  [Runtime architecture](../../../architecture/runtime.md), and
  [Runner architecture](../../../architecture/runner.md).

**Built-in output default removal — implemented**

- Built-in module:
  [config.ts](../../../../src/builtins/providers/builtin/config.ts) no longer
  recognizes `outputTokenLimit` as a registration field, and
  [BuiltinLlmProvider.ts](../../../../src/builtins/providers/builtin/BuiltinLlmProvider.ts)
  no longer publishes an invocation output default. The old field receives the
  ordinary unknown-field rejection with its composed path; there is no
  removed-field-specific diagnostic, compatibility reader, or automatic
  rewrite. Explicit request caps still clamp to `maximumOutputTokens`.
  Anthropic's `max_tokens: 4096` fallback and OpenAI cap omission remain.
- Settings and configuration editing:
  [settings.ts](../../../../extensions/websocket-channel/client/src/client/settings.ts)
  writes only `maximumOutputTokens` for Max output, shows `Output only`, and
  strips a loaded legacy value; the Settings panel tests cover round-trip,
  Test, and Save. The retained-row merge in
  [agent-config-editor.ts](../../../../src/platform/config/agent-config-editor.ts)
  drops the old raw field for unchanged rows, while an explicit candidate
  carrying it fails validation unchanged with its composed path.
  [model-test.ts](../../../../src/runtime/settings/model-test.ts) keeps its cap
  formula, which resolves to `min(64, maximumOutputTokens ?? 64)` for Built-in.
- Implemented authority:
  [ADR-016](../../../decisions/adr-016-unified-builtin-llm-provider.md),
  [Configuration Specification](../../../specifications/configuration.md),
  [Configuration architecture](../../../architecture/configuration.md),
  [Providers architecture](../../../architecture/providers.md), and the user
  [README](../../../../README.md). The Reviewer output-cap wording in
  [Approval Lifecycle Specification](../../../specifications/approval-lifecycle.md)
  now refers only to any invocation default published for the resolved model.
  The generic
  [Model Resolution Specification](../../../specifications/model-resolution.md)
  still allows any Provider to publish an optional invocation default.
  `config.json.example` needed no data change.

## 7. Delivery validation

Locally validated on Windows on 2027-01-01 after the final source edits:

- Focused Slice B verification: WebSocket Channel, bundled client catalog,
  Runtime intake, Runtime execution, and AgentRunner tests — 348 passed.
- Additional focused checks: `SubagentExecutor` tests prove prepared Child
  requests and Runner calls carry no caller budget, and the idle Host Turns
  Runtime test proves budgeted Root Turns pass their caller budget to Runner
  while subsequent Host continuations do not inherit it.
- `npm test`: 159 files, 2443 passed and 14 skipped.
- `npm run test:integration`: 12 files, 51 passed and 5 skipped.
- `npm run test:fitness`: 10 files, 16 passed.
- `npm run lint`: root TypeScript, extension TypeScript, and Vue client
  checks passed.
- `npm run build`: bundled client build and 62-asset verification, TypeScript
  Host build, and Host build audit (462 files) passed on the final production
  source.
- `git diff --check`: clean after the final documentation edits.

Real-provider network calls and the full installed-package release gate were
not rerun; the change keeps protocol-client behavior covered by existing unit
tests and the build's packaged Host audit.

After the 2027-01-02 opaque-replay estimation amendment, `npm run test:all`
passed (185 files, 2578 passed, 19 skipped), and `npm run lint` and
`npm run build` passed, including client and Host verification. The project
owner accepted the amended delivered scope for archive on 2027-01-02 after the
manual replay check found no remaining issue.
