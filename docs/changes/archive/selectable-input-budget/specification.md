# Selectable Input Budget and Budget-Aware Compaction — Implementation Specification

> Status: **S1 implemented and owner-confirmed as meeting UI requirements; S2 budget-aware Compaction implemented and locally validated for persistable candidates (tail-fold retries and tighter final rewrites); replay estimation fix locally validated and manual smoke test reported no remaining replay issue; S3 zero-retained durable commit deferred and outside this delivery, with the explicit Runner refusal accepted as the boundary; owner-accepted and archived on 2027-01-02**

**Latest verification (after replay estimation fix; documentation closure changes no code):** `npm run test:all` passed (185 files, 2578 passed, 19 skipped), `npm run lint` passed, and `npm run build` passed including client/host verification. A real-browser spot-check of the built-in catalog verified the picker geometry, clean model name and compact context-size subtitle; the owner confirmed S1 meets the UI requirements. On 2027-01-02 the project owner reported that manual testing showed no remaining replay issue, then confirmed that the checked delivered scope passed and accepted it for archive. Acceptance covers this recorded local and manual validation; broader release qualification is not claimed.
> Baseline: `6f3fd39`
> Inputs: [Accepted design](design.md) and [UI prototype](ui-demo.html)
> Nature: temporary delivery specification, not a stable contract. Durable
> contracts belong in the Stable Specifications named below.

This document is the planned source-change contract for the implementation.
The accepted design owns product choices and rationale; this document records
what will be changed, which existing mechanisms are reused, and what is
explicitly left alone. It does not claim that the contracts or implementation
are already delivered.

## 1. Scope and delivery slices

Deliver the accepted core behavior in two reviewable implemented slices. S3
was originally planned as a third slice but is deferred by the owner decision
of 2027-01-02: zero-retained Compaction is not offered, and Runner keeps its
explicit refusal. No special background-task continuity projection, delivery
ledger or zero-retained settlement protocol is authorized.

| Slice | Outcome | Main owners |
| --- | --- | --- |
| S1. Budget entry | A user can see and choose the prepared-input budget; the choice reaches the existing `run_turn.options.inputTokenLimit`; composer focus and sizing match the prototype | Provider catalog projection, Runtime, bundled WebSocket client |
| S2. Budget-aware Compaction | Compaction plans against the effective main budget, summarizes within a separate target-model budget, verifies the actual result, and fails explicitly when it cannot produce a valid candidate | Runner context budgeting and Compaction |
| S3. Zero-retained boundary (deferred) | Not part of this delivery. A candidate retaining zero original messages remains explicitly refused and is never persisted; no special Host projection or settlement mechanism is added for it | None |

Each delivered slice includes its focused tests. Existing behavior outside the
accepted design is not changed. S1 is useful independently and does not depend
on S2. S2 covers persistable candidates only.

## 2. Existing capabilities reused, not rebuilt

- `ProviderModelFacts` and resolved model facts already carry the effective,
  total-context, prompt and output limits. `invocationDefaults.outputTokenLimit`
  already carries the normalized invocation output default.
- `resolveInputTokenBudget` already derives the Runner's model budget from
  those facts. Runner already applies `min(model-derived budget, caller
  inputTokenLimit)` and its existing overflow paths.
- Channel/Runtime already accept, validate and snapshot the optional positive
  integer `run_turn.options.inputTokenLimit`, including the Root Turn boundary
  and steering/Child/Host exclusions.
- The client already owns page-local per-Session model/Reasoning selections,
  `pendingFirstTurn`, delayed `session_created` dispatch, and model/Reasoning
  pickers.
- Session already owns the append-only Transcript, Tail sanitation, per-file
  write serialization and `confirmTranscriptWrite` reconciliation used by
  another record kind.

No second budget formula, caller option, persisted preference, or Turn/Host
inheritance is introduced.

## 3. S1 — Selectable input budget

### 3.1 Internal Provider-to-Runtime budget projection

**Contract.** A model catalog entry published to the client has an optional
`inputTokenBudget?: number`. It is the Runner-derived prepared-input budget for
that model under the catalog's captured configuration generation. It is not a
model identity, not the model's total context window, and not proof of a
Provider-native maximum.

**Baseline gap.** `ProviderCatalogModel` contains only identity and public UI
capabilities. Provider model records have the facts, but catalog listing does
not return them. Runtime must not resolve every listed model or reproduce
Provider defaults.

**Planned change.**

- Extend the internal `ProviderCatalogModel` with an optional budget-fact
  projection. Define that projection by reusing/deriving from existing
  `ProviderModelFacts` fields instead of maintaining a second independent set
  of limit declarations. It consists of the effective fallback, whichever raw
  limits are known, and the normalized invocation output default (an omitted
  default may itself be known).
- Built-in and Copilot catalog builders project the facts they already hold.
  A Provider with no such projection keeps it absent. Facts are supplied only
  when the captured snapshot knows the values; unknown facts are never filled
  with guesses or with a different model's defaults.
- Validate and normalize supplied facts at the catalog boundary using the same
  rules as model resolution: positive safe integers, required effective limit,
  valid limit relationships, and output default clamped to maximum output when
  present. Malformed supplied facts fail the catalog read rather than being
  silently ignored as "unknown".
- Runtime computes the public value with the existing
  `resolveInputTokenBudget(facts, captured reserveTokens, normalized output
  default)`. It publishes `inputTokenBudget` only for a positive safe integer.
  Otherwise the field is absent. The captured configuration generation supplies
  the reserve; refreshing the catalog recomputes the value.
- `ModelCatalogEntry` gains only the optional computed field. Raw facts,
  reserve configuration and output defaults do not cross the Channel boundary.
  A Provider extension may pass the internal projection to the host Runtime;
  that is not a client publication.
- The WebSocket Channel's explicit `model_catalog` wire projection is a
  required hop: its field-by-field allow-list must forward only a valid
  positive safe-integer `inputTokenBudget` from the public Runtime entry. A
  channel-level test must prove the field is not filtered out and that raw
  facts, reserve configuration and output defaults never appear on the wire.

**Parity requirement.** For the same captured facts, reserve and normalized
output default, the Catalog value equals Runner's model-derived budget used
before any caller cap. Cover effective-only fallback, prompt limit, context
with output headroom, output-default clamping, insufficient/missing facts and
a changed configuration generation. Unknown facts omit the public value.

### 3.2 Client budget policy

Keep it as one pure, framework-independent client module with no catalog,
DOM or Session dependencies; the Vue layer only stores and dispatches values.
It does not contain Provider IDs, the Runner formula or token estimation.

- Numeric unit is binary: `K = 1024`. Candidate presets start at `128K` and
  double: `131072, 262144, 524288, 1048576, ...`.
- For a known budget `B`, offer every candidate strictly less than `B`, plus
  the model-default sentinel. For an unknown budget, offer only model default.
- A preset label is presentation. Request values are the exact candidate
  integer, never the label or list index.
- Default policy for a selected model targets the effective limit
  `min(B, 512K)` when `B` is known: at or below `512K`, select the model-default
  sentinel so the model's full derived budget is available without an explicit
  cap; above `512K`, select the offered numeric `512K` preset so large models
  start capped. An unknown budget uses the model-default sentinel.
- Formatting is separated from selection policy: every visible budget label,
  including non-multiple model-derived values, uses compact `K`/`M` units with
  `K` as the minimum displayed unit; raw token counts are available only for
  exact tooltips. A known model-default option and its shared-trigger label
  display the compact model-derived budget directly instead of the words
  `Model default`; unknown displays `Model default`. Neither label claims a
  native maximum where the value is only Runner's effective fallback.

### 3.3 Session-local state, reconciliation and dispatch

- Add a page-local budget selection to each `SessionUiState`: either the
  model-default sentinel or an accepted numeric preset. It is not a localized
  label or preset index and is never written to Settings, the Session, local
  storage or another client.
- A new/uninitialized Session applies the default policy for its selected
  model. Creating a Session from existing UI preferences carries model and
  Reasoning only, never the previous numeric budget.
- Selecting a different model explicitly resets to the default policy for the
  new model, even if both models happen to offer the same number. Clearing the
  model selection clears the resolved budget choice back to uninitialized.
- On catalog refresh, a still-offered numeric selection survives unchanged;
  the sentinel remains the sentinel. A selection no longer offered, including
  one invalidated by a changed model budget, reapplies the default policy.
  Refreshing does not rewrite a live numeric selection merely because another
  higher preset became available.
- Snapshot the concrete choice with the message alongside model and Reasoning
  in `pendingFirstTurn` and ordinary dispatch. The concrete choice is either
  an exact positive integer to send or "omit `inputTokenLimit`". Delayed
  `session_created` handling and queued Turns use the snapshot, never the live
  picker or refreshed catalog. A later picker change affects only later
  messages.
- Extend the existing `run_turn.options` object with `inputTokenLimit` only for
  a numeric choice. Model default omits the property. Server validation,
  min-with-model-budget behavior, overflow tightening and steering eligibility
  remain owned by the existing server path. Resetting the composer draft does
  not reset the model/Reasoning/budget selection; switching to another
  existing Session shows that Session's own page-local choice.

### 3.4 Picker presentation and interaction

`ModelReasoningPicker.vue` keeps the Model menu separate. Existing Thinking
controls remain separate; Effort Level and Context Size become two independent
selections in one popup with one shared trigger. The prototype is the visual
and interaction reference.

- Model menu: when known, show the model-derived context budget as exactly one
  small muted subtitle beside the model name, formatted with only a compact K
  or M unit. Do not append labels such as "input budget" or capability names
  such as "Effort", and do not invent a number for an unknown budget. Built-in
  source qualification belongs to selection/reference data, not the composer's
  visible model label: show the model name alone and let the adjacent shared
  trigger show the context size. Do not change displayed identity/matching or
  treat the budget as part of model selection.
- Shared trigger: show the selected Context Size label; prefix the Effort
  selection only when it is non-default and effort is offered. The trigger
  reflects both selections without making either one change the other.
- Popup: meaningful group headings and independent selected states for Effort
  Level and Context Size, with the groups scrollable horizontally when narrow.
  Selecting within these controls does not dismiss the popup or steal useful
  keyboard focus; keyboard navigation, Escape/outside dismissal and disabled
  states remain accessible. Popup sizing stays within the viewport.
- Context options: model default is always present and distinct from every
  numeric tier. Its label follows §3.2; its tooltip gives the exact token
  count when known and explains that the option omits the cap. Numeric options
  show compact labels and exact token counts, and are exactly the presets from
  §3.2. Unknown-budget models never show a numeric option.
- Include the static note: the limit applies to each main model call in the
  Session's next turns, lower values may trigger earlier Compaction, and it
  does not change the output limit. Do not compute overflow from browser
  history, show an estimated-failure warning, or block Send.

### 3.5 Composer focus and dynamic height

`ComposerPanel.vue` and client CSS, following the prototype:

- Style focus on the outer composer while its textarea is focused. The
  textarea itself does not draw the old inner focus outline; focus remains
  visibly indicated in light/dark themes and existing controls keep their own
  focus indications.
- The textarea is non-resizable by the user and sizes from its actual content
  up to a bounded maximum approximating the prototype's compact composer
  height. Beyond it, the textarea scrolls internally.
- Re-measure on programmatic and user content changes, including typing,
  paste, Send clearing, reset, restoring a draft and switching Sessions.
  Shrinking must not depend only on user input events; resetting or switching
  to a shorter value restores the smaller height.
- The maximum respects available viewport height as well as the prototype
  ceiling, so composer actions and attachments remain reachable at short or
  narrow viewports. Send, Stop, reset, attachments and approval-inactive
  behavior continue through their existing paths.

## 4. S2 — Budget-aware Compaction

Compaction is one budget-driven flow. Target-model compatibility belongs to
existing request preparation (`filterIncompatibleThinking` and model policy);
Compaction consumes those already prepared messages and never branches on
whether the model changed or clears/keeps Thinking itself. A cap reduction and
a switch to a smaller model differ only in capacity and resulting work items.

### 4.1 Two capacities and the summary allowance

- `B_main` remains the effective budget for the next main request:
  `min(model-derived budget, accepted caller cap)`, further tightened by an
  applicable Provider overflow correction. It covers System, Tools, protocol
  scaffold, summary wrapper, retained history and protected pending/claimed
  inputs as they will be composed.
- `B_summary` comes from the Compaction target model's resolved facts and
  configured reserve, never from the caller's `B_main`. Requesting a lower
  main cap must not shrink how much history the same model can summarize.
- The summary output request is `2048` tokens, bounded by known model maximum
  output and any smaller resolved invocation default. It is passed as an
  explicit output limit on every summary call, not a new setting, and is not
  silently removed to retry unbounded.
- The summary-only input capacity rule is accepted for implementation. It
  reuses `resolveInputTokenBudget` with the output limit above without changing
  the main budget: when total `maximumContextTokens` is known, cap at total context
  minus the requested allowance even if a Prompt limit is also known; when
  only the effective fallback is known, subtract the allowance; a Prompt-only
  limit is not misrepresented as total context. Clamp planning capacity at
  zero. Actual text still determines fit and Provider overflow remains
  possible.

### 4.2 Pure planning and work items

Separate planning/serialization/verification from Provider calls and
persistence so Runner only orchestrates.

- Plan from the same composed main prompt as the existing budget check:
  System/Tools/scaffold, actual pending user input, already claimed steering,
  protected Host facts, existing summary, and candidate retained turns. The
  pending input and claimed steering are never summarized. Protected inputs
  that cannot fit fail; they are not discarded.
- `keepRecentTurns` is a maximum tail target. Keeping recent complete turns is
  selected against remaining capacity, reducing the tail as necessary down to
  zero eligible recent turns. Never separate an assistant Tool Call from its
  accepted/immediate result or another indivisible exchange.
- Reserve for the final summary beginning at the output allowance; the final
  rewrite may request a tighter positive output bound when `B_main` leaves
  less room. If fixed prompt content plus protected inputs leave no positive
  room for summary wrapper and bounded summary even at zero retained recent
  turns, fail before any summary call with the selected/effective limit and
  approximate footprint. A conversation with too few eligible messages to
  compact is not success.
- Serialize compactable history in order through the existing concise text
  projection. The previous Compaction summary is included as a prior summary,
  not discarded or regenerated from older originals. `B_summary` is already the
  prepared-input capacity after excluding the requested summary output
  allowance. Split into ordered chunks satisfying `summary instruction input +
  chunk input <= B_summary`; never subtract the output allowance again. A
  single oversized textual record is split at safe character
  boundaries into pieces without silently dropping text or breaking Tool
  meaning; bounded Tool-result preview behavior stays as existing projection.
- Summarize chunks in order, then merge partials in source order until one
  summary remains. Partial outputs are identified as prior summaries, not new
  user requests. Work and Provider calls are sequential and participate in the
  Turn's Abort signal.

### 4.3 Invocation limit, recovery and progress

- At most `24` summary Provider invocations per Root Turn, shared by every
  Compaction attempt and every chunk, merge, fold/rewrite and overflow-split
  retry. This and the existing maximum of three Compaction attempts are Runner
  limits, not Settings.
- Count each actual invocation, including failed/overflow responses. Reuse
  already successful partial results where still applicable instead of
  regenerating them. Exhausting a bound stops with an explicit failure and no
  further model call.
- A Provider context-overflow response to a specific summary item may split
  only that item and retry within the remaining allowance. Non-overflow
  Provider errors, empty output, abort, and length-truncated output are not
  treated as size errors and do not spawn split retries. The existing legacy
  placeholder fallback for summary failure remains unchanged and deferred:
  Provider errors or empty output handled by that fallback are not propagated
  failures and this Change does not promise they reach the `error` event or
  repair every unusable Provider completion. Failures of the new planning,
  verification and invocation-bound checks are separate and must propagate.
- After producing the actual final summary, compose the next main prompt with
  the chosen retained history through the same estimator used for `B_main`.
  The candidate must fit `B_main`, be strictly smaller under that same
  estimator, and preserve atomic Tool exchanges. The planning reserve is not
  proof.
- If verification rejects the candidate, bounded additional folding of
  removable eligible tail or a tighter final rewrite may proceed only when it
  can make new progress: remove eligible history or lower an exceeded output
  bound. Never resubmit the same rejected candidate unchanged. If no such
  progress remains, fail explicitly. Natural model-derived Compaction and
  caller-capped Compaction follow the same rules; disabled Compaction is
  unchanged. Complete Thinking replay is charged by the local estimator and
  has no unavailable or deferred route outside this enabled-Compaction path.

### 4.4 Runner integration and observable behavior

- Compute budget context for the Turn once from its resolved target model and
  immutable policy; keep the shared invocation counter across the outer
  attempt loop. Existing three-attempt overflow retry stays, but a retry on
  already compacted history must make measurable progress or return the
  overflow/fit failure.
- Keep existing retry-tail sanitation separate and before planning. Its
  post-sanitation active branch is the baseline for Compaction atomicity; a
  failed attempt does not restore a discarded unaccepted tail. Claimed steering
  remains protected.
- Do all Provider work before persistence. Success commits exactly one
  Compaction record containing the final summary and one validated retained
  boundary, then runs post-commit hooks and emits the existing end event.
  Before commit, Abort, rejection or any propagated failure writes no summary
  and preserves post-sanitation history and the previous record. Calls already
  spent are not refunded.
- Preserve hook/event authority and shapes. Each Compaction attempt invokes
  `before_compaction` first, including an attempt that pre-call fit planning
  then rejects. `compaction_start` retains its shape and is emitted only after
  that observer and the pre-call plan succeed, before the attempt's first
  summary invocation; a planning/fit rejection therefore does not emit it.
  `compaction_end` and `after_compaction` occur only after a successful commit.
  Failed/aborted attempts never emit success signals.
- A stale candidate rejected at commit may replan only as a new attempt using
  the remaining part of the same three-attempt budget; it never resets the
  attempt or invocation counters. If no attempt remains, fail explicitly
  without writing. Exhausted bounds, propagated fit/verification failures and
  persistence failures reach the existing `error` event with distinct
  actionable messages. Preserve the existing aborted Turn result on Abort;
  Provider failures or empty output swallowed by the unchanged legacy
  placeholder fallback are excluded from this error-event promise. No
  per-chunk event or new public field is added. Diagnostic logs omit summary
  text and credentials.

## 5. S3 — Deferred: explicit zero-retained boundary and safe commit

> **Owner decision (2027-01-02): deferred and outside this delivery.** The
> owner accepted the existing explicit zero-retained refusal instead of adding
> special long-lived task preservation or settlement infrastructure. This
> section preserves the earlier proposal for context only; its implementation
> requirements, verification scenarios and candidate protocols are not
> authorized or pending work.

### 5.1 Persisted boundary and reconstruction

`CompactionRecord.firstKeptEntryId: string` cannot express "nothing eligible
retained" without fabricating a message ID, and current load/Runner fallbacks
would silently retain or drop the wrong history. **Accepted behavior:** the
new-write representation must explicitly distinguish the following cases
without fabricating an ID. **Candidate representation to validate:** an
explicit versioned boundary distinguishes:

- retain from a validated message ID on the active branch; and
- retain zero messages at the commit checkpoint, anchored to the validated
  parent leaf through which those messages were considered.

A missing, empty or invalid retained ID never means zero. The marker is
append-only Transcript metadata, not a conversation message and not the active
message leaf.

On projection/reload: select applicable Compaction markers on the active branch
in Transcript order; a marker from another branch must not truncate that
branch. Validate its parent and retained boundary against the branch. At a
committed zero-retained marker, reconstruct the summary at the captured parent
checkpoint; later messages on that branch follow it. A marker restores that
checkpoint on reload/restart while later appends advance normally. Include the
previous summary as input to later Compaction. Fork continues to copy only its
selected source message path and does not implicitly copy the source
Session's Compaction marker. Malformed or unverifiable boundaries fail
explicitly. Existing data is not deleted or migrated; old-transcript
compatibility is outside this Change's acceptance scope.

### 5.2 Host-origin facts remain protected

Persisted position or original accepting `turnId` does not prove that a Host
completion was supplied to a model call or represented in a summary. The
protection and truthful-reconstruction outcomes below are accepted behavior;
the specific identity-tracking and marker-extension mechanisms are candidates
to prove with tests before committing to a persisted shape.

- Candidate runtime mechanism: keep identities of the current Turn's claimed Host facts
  with pending inputs until a non-aborted, non-error main call containing them
  succeeds; do not infer delivery from an Assistant record alone where
  metadata cannot distinguish `end_turn` from `error`.
- On reload/restart, derive what ordered records and the chosen boundary
  establish. Preserve uncertain protected completions instead of assuming they
  were delivered or summarized. If protected inputs cannot fit, fail fit
  explicitly rather than drop them.
- Candidate marker mechanism: the committed boundary should retain enough
  validated identity/order information to reconstruct still-protected
  pre-marker Host facts once,
  including when their parent message was compacted or zero messages were
  retained. Facts appended after the marker are included independently in
  order. Facts actually supplied to a committed summary are not replayed a
  second time. Invalid/duplicate/inapplicable recorded identities fail.
  Prefer deriving from existing grouped Host projection and the smallest marker
  extension that proves these cases; do not add a general delivery ledger or
  Public/Provider fields. Preserve existing recovery semantics without
  promising exactly-once delivery across failed calls or restarts.

### 5.3 Commit barrier, staleness and failure truthfulness

The barrier, stale-candidate rejection and truthful outcome rules are accepted
behavior. The lock sequence and reconciliation details below are implementation
guidance to validate against the existing Session/Transcript primitives, not
new architecture decisions.

- Runner owns candidate planning/verification; Session owns persistence
  serialization. Before the barrier, a valid candidate is only preparable
  data; any failure or Abort prevents the write.
- During summarization do not hold the Transcript write lock. For commit,
  acquire Session/Transcript serialization, then perform the final check after
  acquiring the Transcript file lock because waiting can yield. Revalidate
  captured branch/candidate/Abort and that the source projection used for the
  summary still matches, including any lifecycle/Host fact appended without
  moving the message leaf. A stale candidate is not committed; replan is a new
  Compaction attempt consuming the remaining part of the same three-attempt and
  twenty-four-invocation limits, without resetting either counter.
- Enter the barrier immediately before the first irreversible write: no
  intervening asynchronous yield between the final cancellation check and
  initiating that write. Use a lock-aware write path; the per-file lock is not
  reentrant. Keep the lock through write settlement and any confirmation read.
  No new branch lock is needed for Runtime's reserved Root Session and
  per-Child Session ownership; this does not claim safety for unsupported
  concurrent direct Session calls.
- Once the write begins, let it settle before the Turn ends. If acknowledgement
  fails, reconcile under the same serialization by unique marker identity and
  full record. A complete, correctly framed matching record proves committed;
  a fully framed valid reread proving it absent proves uncommitted. An
  unreadable, unterminated, malformed or conflicting Transcript is
  indeterminate. Do not treat a final JSON object without the terminating
  newline as safely committed, retry blindly, report a confirmed marker as
  rolled back, or continue appends from unverified cached state. No silent
  repair or data deletion.
- Transcript marker persistence and Session metadata refresh are distinct.
  A metadata failure after a confirmed marker does not undo it and is not a
  successful Compaction. Non-Abort failures go to the existing `error` event
  with committed versus indeterminate status. If Abort races the barrier, the
  Turn keeps its existing aborted result and no new event field; log Session,
  Turn, phase and known committed/indeterminate outcome without summary text.
  Neither case emits success hooks/events.

## 6. Files expected to change

| Area | Primary files | Nature |
| --- | --- | --- |
| Internal catalog projection | `src/core/model-resolution/types.ts`, `provider-catalog.ts`, `src/builtins/providers/builtin/BuiltinLlmProvider.ts`, `extensions/copilot-provider/entry.ts`, extension API type export if required | Optional internal facts, validation, reuse of normalized provider data |
| Public catalog fact | `src/core/channel/types.ts`, `src/runtime/RuntimeApp.ts` | Compute optional `inputTokenBudget`; no raw-fact publication |
| Client policy/state | new `extensions/websocket-channel/client/src/client/input-budget.ts`, `session-state.ts`, `App.vue` | Pure presets/default/reconciliation/formatting; per-Session choice and dispatch snapshot |
| Client presentation | `components/ModelReasoningPicker.vue`, `components/ComposerPanel.vue`, `style.css` | Combined Effort/Context popup, model budget label, outer focus and bounded auto-height |
| Runner budgeting | `src/core/runner/context/input-budget.ts`, `compaction.ts`, `AgentRunner.ts` and existing composition/estimator helpers | Summary capacity/work planning, verification, accounting and error routing |
| Persistence | `src/core/session/types.ts`, `transcript.ts`, `SessionManager.ts`, Runner history loading | Explicit boundary representation, append/reconciliation, branch/restart projection and protected Host facts |
| Tests | Existing co-located test suites plus focused pure tests for the new client module, compaction planner and boundary projection | See §7 |

Names are ownership targets, not a requirement to create parallel
infrastructure. Extend existing estimator/composition, hook, serialization and
reconciliation helpers rather than adding a second stack. UI code must not
import or mirror Runner token logic.

## 7. Verification and completion gates

- **S1:** focused Provider/Runtime catalog and parity tests; client unit tests
  for boundaries and exact table defaults; App dispatch tests for delayed
  first-Session creation, refresh reconciliation, model/Session switches and
  exact wire options; component tests for picker groups/keyboard/viewport and
  textarea growth/shrink/reset/viewport. Then real browser check of the
  prototype flows against the bundled client.
- **S2:** pure tests for summary-only reserve, chunk boundaries and ordered
  merge, zero-tail planning, protected-input fit failure, strict same-estimator
  shrink, Tool-exchange atomicity, bounded folds/rewrites and abort. Runner
  tests for shared counter across retries, reuse, overflow-only split, error
  classification/events, failure-before-commit and legitimate success; include
  natural and caller-capped main budgets.
- **S3 (deferred, not a delivery gate):** the earlier zero-retained marker,
  commit-barrier and protected Host scenarios below are historical proposals,
  not required validation for this delivery:
  Transcript/Session tests for explicit zero retained marker across
  reload, restart, later append, branch changes and Fork; protected Host facts
  before/after marker across repeated Compaction; stale candidate, lock-wait
  Abort, pre/post-write acknowledgement failure including bad framing,
  committed/absent/indeterminate reconciliation and metadata failure.
  Accepted behavior is the existing focused refusal test: a verified
  zero-retained candidate never writes a marker or summary.
- After the relevant slices, run focused tests continuously, then existing
  lint, production build and full suites. Update implementation/validation
  records and only the affected stable owners (`model-resolution`, `channel`,
  `runner-turn-flow`, architecture) with actually verified behavior. No
  status may claim delivery before code and evidence exist.

## 8. Explicitly not changing

- `run_turn.options.inputTokenLimit` wire shape/validation or Root Turn
  ownership; no per-call/per-Session persisted budget setting.
- Model identity, Reasoning behavior, generation cap, Provider output policy or
  the main budget formula for previously supported cases.
- Arbitrary numeric UI entry, client-side token counting/overflow prediction or
  Send blocking.
- Existing summary-failure placeholder fallback or terminal-reason correction;
  that is deferred.
- Automatic migration/deletion of old Session records, a new user-facing
  Compaction setting, per-chunk public events, new hook authority, or an
  exactly-once Host delivery promise.
- Zero-retained Compaction commits, or any special background-task continuity
  projection, delivery ledger or marker extension introduced solely to enable
  them. Those are deferred and outside this delivery.

## 9. Review points before Delivery

1. S1 is the owner-confirmed implementation/review checkpoint; S2 is
   independent and covers persistable candidates only.
2. S3 is deferred, not awaiting completion. The earlier zero-retained
   requirements in Section 5 are retained as historical proposals only; their
   candidate record shape, Host tracking and lock/reconciliation mechanics are
   not authorized follow-up work. Accepting the current explicit refusal
   avoids adding a background-task continuity projection or a general delivery
   ledger.
3. Any code evidence that contradicts accepted S1/S2 behavior pauses that slice
   and returns here with concrete options instead of expanding scope.

## 10. Delivery progress

- **S1:** implemented and owner-confirmed as meeting requirements. The internal catalog projection,
  Runtime-derived public field, explicit WebSocket wire mapping, pure client
  policy, per-Session state/reconciliation/dispatch snapshot, model-menu
  budget label, combined Effort/Context popup, outer composer focus and
  bounded auto-growing textarea are in place. Follow-up presentation fixes
  make the teleported Effort/Context popup content-sized (344px minimum, up to
  600px and the viewport limit, with no visible horizontal scrollbar chrome),
  restore the prototype's compact segmented-control styling, show the clean
  model name plus adjacent context size without source/provider qualification,
  and show one compact K-or-M context-size subtitle per model option without
  extra labels or capability text. All visible budget labels, including the
  known model-default Context Size option, share that K-or-M formatting and
  the trigger shows its numeric value directly rather than `Model default`;
  raw token counts remain only in exact tooltips. Model-switch defaults follow
  the clarified effective target `min(B, 512K)`: a known budget at or below
  `512K` selects model default so its full derived budget is usable without an
  explicit cap, while a larger model selects the numeric `512K` preset.
  Focused server and client tests, workspace lint, the full suite and
  production build passed. A real-browser spot-check verified the
  effort/context popup and model menu on the current built-in catalog in dark
  appearance. The owner then confirmed that S1 meets the UI requirements.
- **S2:** implemented and locally validated. `compactMessages` now uses one
  budget-aware algorithm in production: the Runner prepares messages for the
  target model (including incompatible Thinking filtering before Compaction),
  plans retention against the effective main budget, runs ordered summary work
  within the separate target-model summary input budget with an explicit output
  limit, verifies the actual composed candidate, and retries by folding more
  eligible tail into the prior summary while strictly reducing retained recent
  turns. When no fold can make progress, it requests a tighter final rewrite of
  the prior summary alone with a strictly lower positive output bound derived
  from the observed rejection. Each retry varies the request (removes tail or
  tightens the bound), reuses the shared Root-Turn invocation counter, and
  stops explicitly when the bound cannot be tightened or the allowance is
  exhausted. Planning, shared invocation exhaustion and verification failures
  propagate without the legacy placeholder; only request-level summary failures
  retain the placeholder fallback. Runner supplies per-Root-Turn budgets and
  shared accounting, collects protected-input provenance, and emits
  `compaction_start` only after a successful pre-call plan; failure writes no
  marker and emits no `compaction_end`. Focused suites, full suite (185 files,
  2578 passed, 19 skipped after the replay fix), lint and build passed. The old
  test-only `splitForCompaction` helper was removed during scope cleanup. A
  verified zero-retained candidate is refused before persistence; this refusal
  is now an accepted product boundary rather than a temporary gate.
- **S3:** deferred by owner decision on 2027-01-02 and not delivered. Transcript
  v4 and Session contain explicit `messages` and `none` Compaction boundary
  representation with active-branch reload and tests from the earlier work.
  Runner reads this projection only for existing nonzero boundaries and
  continues to refuse zero-retained commits before persistence. No background
  task continuity projection, Host-fact marker extension, stale-source commit
  protocol or settlement reconciliation is added. The candidate guidance in
  the design and Section 5 above is historical context only; none of it is a
  remaining delivery requirement.
- **Contract synchronization:** on 2027-01-02 the optional Catalog input budget
  and nested invocation-default shape were recorded in Model Resolution; the
  bundled Context Size selection, `inputTokenBudget` boundary and deny-only/new
  Settings facts in Channel; conservative complete-replay charging and
  budget-aware Compaction in Runner Turn Flow; dynamic Skills publication in
  Configuration; and the audited current-API corrections across Multi-client
  User Messages, Subagent, Tools and Hooks, and Agent Management. This was a
  documentation-only synchronization after the code checkpoint; it changes no
  runtime behavior and does not promote S3 or the deferred placeholder-summary
  work into scope.
