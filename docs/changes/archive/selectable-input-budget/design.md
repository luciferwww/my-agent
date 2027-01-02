# Selectable Input Budget and Budget-Aware Compaction

> Status: Accepted design; S1 budget entry implemented and owner-confirmed as meeting requirements; S2 budget-aware Compaction implemented and locally validated, including tail-fold retries and tighter final rewrites; zero-retained Runner commits explicitly refused and accepted as outside this delivery; complete opaque replay is estimated locally and follows normal budget routes, removing the prior replay-specific rejection; minimal contracts synchronized to Model Resolution, Channel and Runner Turn Flow on 2027-01-02; owner-accepted and archived on 2027-01-02
> Date: 2027-01-01
> Accepted: 2027-01-01. The project owner confirmed the product choices and
> the technical decisions in Section 6. The owner subsequently confirmed the
> UI direction in Section 4.2. The implementation plan and key changes are
> being written down for review in [Implementation Specification](specification.md).
> An earlier implementation attempt was rejected and withdrawn; its source
> changes and validation results do not apply to the current baseline. The
> minimal contracts for
> [Model Resolution](../../../specifications/model-resolution.md),
> [Channel](../../../specifications/channel.md) and
> [Runner Turn Flow](../../../specifications/runner-turn-flow.md) were
> synchronized there on 2027-01-02.
> Confirmed product choices: presets only; all candidate presets strictly
> below the model-derived budget; default to the full model-derived budget
> when it is at or below 512K, otherwise cap at the numeric 512K preset.
> Scope: Architecture Slice covering the bundled WebSocket client, Channel
> model catalog, Runner Compaction and their stable contracts
> Prototype: [Standalone interactive UI demo](ui-demo.html). Local mock data
> only; it neither connects to an Agent nor defines production behavior.

> Owner priority: focus on the input limit and Compaction when a lower limit
> makes the current context exceed it. When `inputTokenLimit` is supplied and
> `maximumPromptTokens` is known, the effective input limit is
> `min(inputTokenLimit, maximumPromptTokens)`; otherwise retain the existing
> omitted-limit and model-budget fallback behavior. Keep the budget
> selection needed to use the limit. Other UI and implementation details are
> not independent objectives; address them only when clearly needed for this
> behavior or to prevent an evident problem. Earlier design choices remain
> recorded below, not an instruction to expand the implementation.

> Owner scope decision (2027-01-02): accept the delivered bounded behavior and
> do not expand the architecture for zero-retained Compaction. S3 durable
> zero-retained commit is deferred and is not part of this delivery. Runner
> continues to refuse a verified zero-retained candidate explicitly before
> persistence. Do not add a background-task continuity projection, delivery
> ledger, or other special retention protocol for that unsupported case.
>
> Owner scope decision: fixing the existing placeholder-summary fallback is
> deferred. It is documented in [Deferred](../../../deferred/README.md#候选方向);
> recording it does not change current production behavior.
> Owner acceptance: on 2027-01-02, after manual checking found no remaining
> issue, the project owner confirmed that the delivered S1/S2 scope passed and
> accepted it for archive. S3 and the placeholder-summary fallback remain
> outside this delivery. Acceptance covers the recorded local and manual
> validation; broader release qualification is not claimed.

## 1. Purpose

The accepted `turn-input-budget` Change added `run_turn.options.inputTokenLimit`
but deliberately added no composer control. A person can select a model and
Reasoning effort, but cannot select the input budget those choices imply.

Lowering an input limit also exposes a second problem. A smaller cap shrinks the
budget the next prompt must satisfy, while older history may still be too large
for one summary request. A same-model cap reduction keeps the model's native
window for summarization; a move to a smaller-window model does not. Fitting
the next prompt and reading the history needed to compact it are separate
budgets.

This Change covers both halves: model-aware budget choices in the composer and
Compaction that plans against the budget it must fit instead of assuming one
summary call succeeds.

## 2. Baseline already in force

- `run_turn.options.inputTokenLimit` is an optional positive safe integer. It
  tightens the Runner's model-derived input budget; it never enlarges it or
  becomes a Provider generation parameter.
- The budget belongs to a new Root Turn started by the message carrying it.
  Steering, Child Turns and idle Host continuations do not inherit it.
- An explicit numeric budget is enforced against predictive estimates at
  preflight and eligible tool-round continuations; overflow with Compaction
  disabled fails explicitly. Complete Thinking replay is charged by the local
  estimator and participates in the same fits, pruning and Compaction routes.
  There is no `unavailable` route or replay-specific rejection to activate.
- Omitting the field adds no caller cap. The Runner still has its model-derived
  budget and may compact on its own overflow path.
- The bundled WebSocket client owns page-local, per-Session selections for
  model and Reasoning. The Server stores no client preferences on a Session.
- Current Compaction serializes older history into one summary request, asks
  for at most about 500 words, and replaces failures with a placeholder
  summary. It then keeps the configured number of recent turns and does not
  check that the result fits the next prompt's effective budget.

## 3. Goals and non-goals

Goals:

- Offer budget choices only where the selected model's Runner-derived budget
  makes them meaningful.
- Make choosing a limit predictable, including when the model changes or the
  model catalog refreshes.
- Give the main composer an outer focus indication and a bounded,
  content-adaptive input height.
- Produce a usable compacted context when history can be bounded to fit a
  smaller budget, whether the model stayed the same or changed.
- Avoid committing a Compaction candidate that still cannot fit.
- Report what cannot fit, and why, without hiding it in repeated retries.

Non-goals for this slice:

- Changing `run_turn` request or event shapes, Provider protocol mapping, or
  adding an output-limit control.
- Letting a caller request a budget above the model-derived budget.
- Persisting preferences across reloads, synchronizing them between clients,
  or changing another Session.
- Adding a configurable summarizer model or provider.
- Exact tokenization or a guarantee that a heuristic estimate matches every
  Provider tokenizer. Provider overflow retry remains necessary.
- CLI controls. The request API already serves other clients; this slice adds
  the control to the bundled browser client only.

## 4. Budget selection: confirmed policy, proposed technical contract

### 4.1 One server-owned model budget fact

The client must not reproduce the Runner formula or hard-code model IDs. The
Catalog needs a model-derived input budget computed once on the Server by the
same owner used by Runner, including the current Compaction reserve and the
model's invocation output reserve where applicable.

The current Provider catalog publishes capabilities, not the limit facts and
invocation defaults needed by that calculation. Runtime also does not have a
resolved invocation connection for every catalog entry. The proposed contract
is therefore an additive optional Catalog field carrying the computed prepared
input budget, supplied from the same model facts as execution, not a second
client-side formula. Providers that cannot state enough facts omit it; their
models offer only the model-default choice until they can. This requires an
explicit Provider catalog-to-Runtime projection rather than resolving models as
a side effect of listing them.

Concretely, the internal Provider catalog projection would carry the budget
facts already held by Provider metadata (prompt limit, total context limit,
total-context fallback, maximum output and any invocation output default).
Runtime applies the shared `resolveInputTokenBudget` function with its current
Compaction configuration. Built-in and Copilot both have the facts in their
model registrations/metadata; their catalog builder must project them. The
public Channel catalog entry would carry only the resulting
`inputTokenBudget?: number`, not the internal Provider facts. A zero/unknown
result is not published as a selectable numeric budget. A parity test must
show the Catalog number equals the Runner's model-derived budget for the same
model and configuration.

A Catalog refresh from a new configuration generation recomputes the value.
The visible model name alone is not an identity for budget reconciliation.
The value is Runner's prepared-input budget, not proof of the Provider's
actual maximum: for example, Built-in currently falls back to `131072` when
neither Prompt nor Context limits are configured. Numeric labels and
tooltips must not claim that such a fallback is the model's native maximum.

### 4.2 Budget choices

The confirmed UI direction uses the existing composer picker: Model remains a
separate menu, while Effort Level and Context Size are independent selections
in one popup. They share a trigger: when Effort is `Default`, the trigger shows
only the selected context size; otherwise it shows both selections. A budget
does not change the generation cap, and Effort does not change the budget.
Normal composer and approval inactive behavior follows the existing controls.

The popup grows with its preset content within viewport and width limits.
Groups scroll horizontally if the available width is too small. When the
model-derived input budget is known, the uncapped option displays that value
(for example, `1M`) and its tooltip shows the exact token count; the heading
does not repeat it. Selecting this option still omits `inputTokenLimit`. When
the budget is unknown, the option displays `Model default`.

The model menu also displays the model-derived input budget alongside the
model name when known, as in the prototype. This is presentation only: it is
not the model's total context window, part of its identity, or a mutation of
its name. Do not invent a numeric value when the budget is unknown. The demo's
model names and budgets are mock data.

The main composer uses an outer focus outline when its text input is focused.
The input grows with its content up to a maximum height and scrolls internally
after reaching that limit; it shrinks again when content is removed or reset.
The maximum also respects the available viewport. Composer actions, attachment
controls, keyboard focus indications and existing Send and approval behavior
remain usable.

For a model with a known model-derived budget `B`, offer:

- The uncapped model-default option: omit `inputTokenLimit`, preserving the
  existing natural path. This is always available and remains distinct from a
  numeric tier, even when its label displays the known model-derived budget.
- Numeric presets from a fixed doubling growth sequence starting at `128K`.
  Owner choice: offer every candidate strictly smaller than `B`, not only those
  below a further headroom ratio. A candidate equal to or larger than `B` is
  omitted. For `B = 240K` this gives `128K`; for `480K`, `128K` and `256K`; for
  `960K`, `128K`, `256K` and `512K`, alongside model default. Option values
  come from `B`, not the selected preset or the latest turn's usage.

Presets only is the confirmed first-version scope. Arbitrary numeric entry can
be added later without changing the wire, but would make invalid choices and
hidden strict-mode effects much more common. The Server keeps accepting any
valid positive integer from other clients; this restriction is only the
bundled UI.

The picker shows a short static note that a numeric limit applies to each main
model call in this Session's next turns, may trigger Compaction earlier, and
does not change the output limit. It does not predict a failure from the
browser's copy of history or block Send: prepared prompt size includes System
and Tools and is owned by Runner, so a second client estimate would be stale
and could disagree. Exact rejection remains a Turn error from the Server.

Design choice for the numeric encoding: `K = 1024`, so the presets are
`131072, 262144, 524288, 1048576, ...`. This matches the power-of-two context
constants already used by model metadata; labels are display only. A model
whose actual budget is decimal `1000000` therefore offers up to `512K`, not
`1M`. The K multiplier is a technical design choice, not a separate owner
policy decision.

### 4.3 Selection rules

Each Session's page-local UI state stores either the model-default sentinel or
an accepted numeric value, not a localized label or an index into a list.

- A model with no published budget allows only model default.
- A new Session and an explicit model change apply the default policy below
  to that Session's selected model. Neither carries the previous model's
  numeric selection.
- A catalog refresh that removes the selected numeric preset or changes its
  availability reconciles the stale selection by reapplying the default
  policy. Adding presets does not disturb a still-valid numeric selection.
- The message snapshots the selected budget with its model and Reasoning, so a
  later catalog refresh or UI change does not alter a queued or pending first
  Turn. Steering still follows Section 2: an already claimed steering message
  does not change the active Turn's budget.
- The value is not written to the Session, Settings, local storage or another
  browser client.

### 4.4 Default policy and its cost

Owner clarification: the default effective limit is `min(B, 512K)`
(`524288` tokens). If the model-derived budget is smaller, keep its full
available budget rather than rounding down to an earlier preset; once it
exceeds `512K`, start at the `512K` cap. With the confirmed all-presets rule:

| Model-derived budget | Default selection | Effective default |
| --- | --- | --- |
| `B <= 512K` (including unknown) | model-default sentinel | `B` when known, otherwise natural model default |
| `B > 512K` | numeric `512K` preset | `512K` |

At exactly `512K` the model-default sentinel already yields the requested
limit and omits `inputTokenLimit`; the numeric preset is not offered because
presets equal to `B` are omitted. Omitting a cap gives the model its full
natural budget and preserves previous behavior. Above the ceiling, choosing
the numeric preset sends that cap and applies the same budget routes earlier.
Complete Thinking replay contributes to that estimate, so it can trigger
earlier pruning or Compaction together with the rest of the prepared input,
but its presence alone never rejects the request. It limits prepared input, not speed
directly; a smaller budget only helps latency to the extent it changes pruning,
image selection or summarization. The confirmed default intentionally accepts
that earlier Compaction so larger models do not begin every browser Session at
a huge context.

Model default remains visible and selectable for each model. With it, the
summary working budget and main budget both derive from the model; there is no
artificial caller cap to resolve.

## 5. Accepted Compaction design (S2 implemented; zero-retained durable boundary deferred)

### 5.1 Two budgets

Let `B_main` be the effective input budget the next main model request must
satisfy: `min(model-derived budget, accepted caller cap)`, tightened further
when an applicable Provider overflow correction supplies a lower retry limit.
It includes system instructions, tools, summary, retained turns and current
pending input.

Let `B_summary` be the prepared-input capacity of a Compaction model request.
It comes from the target model's facts and an explicit summary output
reservation, never from the caller's `B_main`. A 1M-window model lowered to
256K can therefore read old history using its larger native window; a move to a
128K model must split the same history into pieces that model can read.
Start with the same `resolveInputTokenBudget` function, using the resolved
model facts, the configured Compaction reserve and the explicit summary output
limit in place of the main invocation default. Section 7.3 records the
summary-only capacity bound accepted for implementation: the existing function
does not necessarily reserve the full requested summary output.

Summary output allowance: `2048` tokens, bounded by the model's known
maximum output and any smaller resolved invocation default. It is requested on
each summary invocation, is independent of the caller's main budget, and is
not a new user setting. It is generous relative to the existing request for
roughly 500 words. Do not silently drop the bound and retry unbounded.
Planning and verification account for actual summary text, so this ceiling is
not an expectation that a summary always consumes 2048 tokens. The existing
fallback for summary request failure remains a known issue.

Both budgets are estimates. Every actual summary request is checked before it
is sent and still handles a Provider overflow response.

### 5.2 Plan the retained tail before summarizing

A summary is not the only thing in the next prompt. Recent turns, tools and the
new user message may already consume `B_main`. The plan includes System
prompt, Tool definitions and protocol scaffold, the actual pending user input,
the summary wrapper and the recent turns as they will be prepared for the main
model. The pending current input and already claimed steering are protected:
neither may be moved into the summary. Trusted Host completions retain their
existing treatment; persisting a completion alone does not establish that the
main model has received it. The accepted contract retains protection for
undelivered completions; Section 7.2 records implementation guidance for
proving that protection across reload and compaction.

`keepRecentTurns` becomes the maximum tail target. The planner keeps the most
recent complete turns that fit, reducing the tail when needed, down to zero
eligible recent turns if that is the only way to fit. It never splits an
assistant Tool Call from its accepted/immediate result or another indivisible
exchange. Retaining fewer turns is quality loss and is chosen explicitly by
the budget plan, not as a side effect of an overlong summary.

The plan reserves room for the final summary, starting from the 2048-token
allowance. Its final invocation may request a tighter output bound when
`B_main` leaves less room. If fixed prompt content and protected input leave
no positive room for the summary wrapper plus a bounded summary even with no
retained recent turn, Compaction cannot satisfy the request. Fail explicitly
with the limit and approximate footprint before spending summary calls. No
arbitrary smallest tiers apply here: callers can send a small valid limit that
a real System/Tool prompt cannot meet. Likewise, a conversation with too few
eligible messages to fold is not reported as successful Compaction.

### 5.3 Summarize in pieces, then reduce

Serialize compactable history with the existing concise text projection. The
earlier Compaction summary, if any, is an input to this process, not text to
discard or regenerate from original history. Split the projection into ordered
input chunks that each fit `B_summary` after the summary instruction prompt and
output allowance. Because that allowance is already excluded from `B_summary`,
the per-chunk condition is `summary instruction input + chunk input <=
B_summary`; do not subtract the allowance a second time. Chunking must not
silently truncate user or assistant text.
A single oversized serialized message/record is split into textual pieces at
safe character boundaries; Tool Call/result meaning stays ordered and the
existing concise Tool-result preview stays bounded. Summarize each chunk, then
group and merge partial summaries in source order until one final summary
remains. Partial summaries are labeled as prior summaries, not as new user
requests.

Work is sequential and observes the Turn's abort signal. Every Provider
invocation counts against a combined limit of `24` summary invocations
per Root Turn, shared by all Compaction attempts. It covers chunk summaries,
merge summaries, fold-and-retry adjustments and Provider-overflow split
retries; partial work that already succeeded is reused where still applicable,
not charged and regenerated without reason. The existing at-most-three
Compaction attempts also remain. Exhausting either bound fails explicitly and
makes no further model call; these are Runner limits, not new Settings.

A Provider context-overflow response to a summary request may split that work
item smaller and retry within the same invocation allowance. A non-overflow
Provider error, empty output or length-truncated output is not retried as
though it were a size problem. Fixing the existing placeholder fallback for
summary failure is deferred.

### 5.4 Verify before commit

The final actual summary and chosen retained history are projected as the next
prompt using the same composition and estimator as the main budget check. A
candidate must fit `B_main`, be strictly smaller under the same estimator, and
preserve atomic Tool exchanges as required by ADR-002. The plan's reserve is
not proof of the actual result: a verbose final summary or underestimated text
can still exceed it. Within the invocation allowance, Runner may fold more
retained tail into the summary or request a smaller bounded final rewrite.
Each retry must remove eligible tail or tighten an exceeded output bound; the
same rejected candidate is never resubmitted unchanged. If no removable
progress remains, fail explicitly without commit.

The owner confirmed that existing retry-tail sanitation remains separate from
Compaction: an unaccepted trailing user may first be removed from the active
branch, while its append-only record remains. Already-claimed steering is
protected. The post-sanitation state is the baseline for Compaction atomicity;
a failed attempt does not restore the discarded tail to the active branch.

All summary model work happens before the Compaction commit. Success writes one
Compaction record with the final summary and one retained boundary, then runs
existing after-hooks and emits the existing end event. Before the commit starts,
an abort, rejected candidate or propagated failure writes no summary and leaves
the post-sanitation branch and previous Compaction record intact. The existing
summary fallback is not a propagated failure. Summary model calls already
spent are not undone.

The owner accepted a commit barrier for cancellation. Before the barrier,
Abort prevents the summary write. Once the write begins, the operation settles
before the Turn ends as aborted; a confirmed committed summary is not rolled
back merely because Abort arrived during the write. If the write outcome cannot
be established, record that uncertainty in an error log rather than claiming
either success or rollback. Abort retains its existing Turn result and event
shape. This S3 commit-barrier rule remains deferred together with S3 and is
not an active Runner requirement; persistence mechanics remain historical
implementation guidance in Section 7.

### 5.5 Failures and existing hooks/events

The existing `[Conversation summary unavailable...]` fallback is a documented
known issue. Its correction is deferred from this Change; do not treat fixing
it as an acceptance requirement for the input-limit work.

Keep the existing observer contract:

- `before_compaction` remains a bounded, non-vetoing observer run once when a
  Compaction attempt starts, including an attempt later rejected by planning
  or Provider failure because planning happens after it as today. It does not
  run per chunk or gain authority to mutate the summary plan.
- `compaction_start` keeps its existing shape and runs once for each attempt
  that reaches it, before that attempt's summary work. An attempt rejected by
  the pre-call planning fit check does not reach `compaction_start`; no
  `compaction_end` follows a failed attempt. `compaction_end` keeps its
  existing shape and is emitted only after one summary and retained boundary
  are committed. No chunk progress is added to the public event protocol in
  this slice.
- `after_compaction` remains post-commit only and does not run for propagated failure or
  abort, including Abort after the barrier. A failed or aborted attempt emits
  no `compaction_end`. The existing placeholder fallback below is unchanged
  and is not a propagated failure. Non-abort failures that do propagate from
  planning, summary work, verification or persistence reach the existing
  `error` event with a distinct message describing the category, such as the
  selected/effective input limit not fitting protected input, a summary
  capacity/output bound, summary work failing without the legacy fallback, or
  an exhausted attempt/invocation bound. Do not promise that a Provider error
  or empty output caught by the legacy placeholder fallback reaches `error`.
  Abort keeps the existing aborted Turn result, not an error. Logs retain the
  underlying cause without credentials or Provider internals.

The outer Runner retry remains for a main-model Provider overflow that an
estimate did not predict, at most the existing three Compaction attempts and
within the shared 24-invocation allowance. A stale candidate rejected at the
commit check may replan only as a new attempt within those same remaining
attempt and invocation limits; replanning never resets either counter, and if
no attempt remains it fails explicitly without a marker. A retry on already
compacted history must make measurable progress or return the overflow/fit
failure instead of repeating equivalent summary work. These rules apply to
natural model-derived Compaction too, not only a caller-selected numeric cap.
Existing `ContextOverflowError` behavior when Compaction is disabled is
unchanged.

## 6. Accepted technical decisions

The project owner accepted the product choices in 4.2-4.4 and the following
technical rules on 2027-01-01. Acceptance was for this design only and did not
itself mean delivery or contract synchronization; the current implementation
and synchronized contracts are recorded above and in Section 10 of the
Implementation Specification. No ADR amendment is required for the minimal contract,
and ADR-002 and ADR-027 remain accepted.

| Decision | Accepted rule |
| --- | --- |
| Summary output bound | 2048 tokens, bounded by known model/output defaults, requested per summary call, no new setting. |
| Summary work budget | Target model's native model-derived input budget using the explicit summary output bound; caller main cap excluded. |
| Invocation bound | At most 24 summary Provider invocations per Root Turn, shared across existing three Compaction attempts and all retries. |
| Tail planning | `keepRecentTurns` is a maximum target. Reduce eligible recent turns, down to zero, to fit protected input plus bounded summary. |
| UI warning | One static helper note beside the picker; no client-side estimated overflow modal or Send block. Server errors remain authoritative. |
| Hooks and events | Preserve existing shapes and ordering: before observer each attempt, start before work, post-commit after observer/end only on success, existing error/abort on failure. |

## 7. Delivery readiness

The design and UI direction are accepted. Implementation started from the
clean baseline `6f3fd39`; the earlier rejected attempt was withdrawn and its
code and validation results do not apply. Slice S1 (internal catalog budget
projection, explicit WebSocket wire forwarding, Session-local selection and
dispatch snapshot, combined picker and composer focus/auto-height) is
implemented in the working tree and has passed focused tests, lint and the
production build; the owner confirmed S1 meets the UI requirements. Slice
S2 is implemented and locally validated: `compactMessages` uses the capacity
helpers, planner, standalone summary executor and shared Root-Turn counter in
one production flow; the previous second production algorithm was removed.
The unused legacy `splitForCompaction` helper and its old tests were also
removed during scope cleanup. The Runner prepares messages for the target model before Compaction, supplies
provenance/protected inputs and real hook/event ordering, and propagates
planning/accounting/verification failures. Actual candidate verification can
trigger bounded tail-folding retries that reuse the prior summary and only
send newly exposed history. When no tail can be folded, a rejected summary is
rewritten from the prior summary alone under a strictly tighter positive
output bound; each rewrite counts against the same shared allowance, and no
further call is made once the bound cannot be tightened. S3 is deferred by the
owner decision above and is not an unfinished delivery requirement. Transcript
v4 and Session include explicit retained-message and `none` boundary
representation with active-branch reload. Runner uses that projection for
existing nonzero boundaries and continues to refuse a verified zero-retained
plan before persistence. The unimplemented Host coverage, write barrier and
settlement proposals for zero-retained commits are not authorized follow-up
work; no special background-task continuity mechanism is added to support
them. On 2027-01-02 the minimal contracts for the core behavior were
synchronized into
[Model Resolution](../../../specifications/model-resolution.md),
[Channel](../../../specifications/channel.md) and
[Runner Turn Flow](../../../specifications/runner-turn-flow.md): the optional
Catalog input budget, bundled budget selection, conservative complete-replay
charging, and budget-aware Compaction including explicit refusal of
zero-retained durable commits. No ADR amendment is required for this minimal
contract; ADR-002 and ADR-027 remain accepted, and their ownership and
candidate requirements continue to apply.

The delivery covers the bundled client adding Context Size selection
with a 512K default ceiling, Runtime publishing optional Catalog
`inputTokenBudget`, Runner applying the per-Turn effective cap, and
budget-aware Compaction for persistable candidates. Budget-aware Compaction,
including tail folding and tighter final rewrites, is implemented and locally
validated. Session includes explicit Compaction boundaries in Transcript v4
and resolves them per active branch; the zero-retained representation is not
an enabled Runner commit path. Zero-retained Runner commits, Host coverage,
the write barrier and settlement work for that path are not delivered and are
deferred, not pending acceptance items. The composer
picker now follows the prototype's content-sized popup and compact segmented
controls, shows the clean model name beside the context size, and uses one
compact K-or-M context-size subtitle per model option without extra labels or
capability text. Visible Context Size labels, including a known non-multiple
model-default budget, use the same K-or-M minimum-unit formatting and show
that numeric value directly on the shared trigger instead of `Model default`;
exact token counts stay in tooltips. A real-browser spot-check of that presentation
passed, and the owner confirmed the S1 UI meets requirements. On 2027-01-02
the owner confirmed the manually checked delivered scope passed and accepted it
for archive on the recorded local and manual validation. The detailed
proposals below, including all deferred S3 boundary, Host and settlement
guidance, are retained only as historical design context. They are not
authorized work or delivery prerequisites; do not introduce extra machinery
merely because a proposal appears here. The delivery sequence is outlined in
Section 8; concrete S1/S2 changes are recorded in the
[Implementation Specification](specification.md).

1. **No retained message.** `CompactionRecord.firstKeptEntryId` currently
   requires a message ID. `loadHistory()` falls back to retaining all messages
   when the ID is absent, and the current Runner falls back to the first
   message when none is kept. The accepted zero-eligible-tail case therefore
   needs an explicit persisted boundary and reload semantics, including later
   messages and protected Host completions. It cannot use a missing or invented
   ID as a silent success.

   **Proposed representation:** bump the Transcript version so older readers
   reject the new format, and distinguish a retained-message boundary from an
   explicit zero-retained-message boundary. The latter is anchored to the
   active message leaf captured at commit. A later load projects the summary
   followed by messages added after that anchor on the active branch. A marker
   whose anchor is not on the active branch must not truncate that branch;
   malformed or unverifiable boundaries fail explicitly. Preserve protected
   claimed steering and pending Host completions, including completions
   arriving after the marker, without dropping or duplicating delivery.
   Retaining zero eligible user turns does not permit discarding those
   protected inputs. Branching, reload, restart, later appends and Fork need
   tests; a Fork continues to copy its selected source message path rather
   than implicitly sharing the source Session's Compaction marker.
   This representation is a proposal, not yet an accepted format decision.

   The existing `branch()` only changes the in-memory leaf; a reload chooses
   the last message, not the last Compaction marker. Consequently a committed
   marker after tail sanitation needs an explicit restart rule: the marker's
   captured parent restores the active message leaf at that checkpoint, while
   later message appends advance it normally. A pre-commit failure creates no
   such checkpoint and preserves existing sanitation/restart behavior. The
   marker itself must not become a conversation message or active message leaf.

   **Owner-confirmed compatibility scope (2027-01-01):** compatibility and
   migration for old Session Transcripts are not required for this Change; the
   owner will remove old records personally. This is not authorization for the
   implementation or its tests to delete Session data. The Change does not
   promise that new records can be opened by an older binary, or mandate
   removing existing legacy readers when that is unnecessary.
2. **Failure and prior sanitation — owner confirmed.** Existing tail sanitation
   remains in place. Section 5 defines the Compaction atomicity baseline after
   sanitation; tests must cover unaccepted tail cleanup and protected steering
   across failure, Abort and retry.
3. **Persistence outcome — barrier accepted; contract detail open.**
   `appendCompactionRecord()` appends the transcript
   and then updates in-memory state and touches Session metadata. The failure
   contract must distinguish a known uncommitted attempt from a failure after
   the record was persisted; it must not report a persisted record as though
   no commit occurred. Include persistence failures and Abort at the commit
   boundary in the contract and validation. Session already has a
   `confirmTranscriptWrite()` reconciliation helper for another record type.
   A candidate protocol acquires Session and Transcript write serialization,
   checks the expected branch and Abort, and only then enters the barrier
   immediately before the first irreversible Transcript write, without an
   intervening asynchronous yield. Before that point, Abort cancels without a
   marker. After it, the write must settle and be reconciled
   by record identity if its acknowledgement fails. A confirmed matching
   marker remains committed; a valid reread proving it absent is uncommitted;
   an unreadable, partial or conflicting Transcript is indeterminate and must
   not be treated as success or as proof of rollback. Do not retry the write
   blindly or use cached state while the result is indeterminate.

   Metadata update is a separate follow-up: a failure after a confirmed
   Transcript write does not erase the marker. It must surface as a
   persistence failure with the committed status, not as a successful
   Compaction or a claim that no marker was written. While the outcome is
   indeterminate, subsequent Session work must not assume either history
   state; a valid reconciliation is required before proceeding. No automatic
   data deletion or silent repair is authorized.

   **Owner-confirmed Abort reporting:** do not add an event or result field for
   a persistence failure concurrent with Abort. The Turn retains its existing
   aborted result; an error log must identify the Session, Turn, failure phase
   and whether the marker is known committed or its outcome is indeterminate,
   without logging summary text or credentials. Non-Abort persistence
   failures still reach the existing `error` event. Review ADR-002 and Abort
   contracts for the accepted barrier.
4. **Existing recovery invariants.** ADR-002 requires an installable candidate
   to be strictly smaller under the same estimator, to satisfy any tightened
   retry budget, and to preserve atomic Tool exchanges. Make these requirements
   explicit in the future Runner contract alongside the new main-budget check;
   verify Provider-overflow recovery as well as predictive Compaction.

The Catalog budget remains a point-in-time presentation fact. Its projection
must use the same inputs as execution where known, with boundary parity tests;
when the needed facts are unavailable, omit the number rather than invent one.
Changing summary-failure and terminal handling to prevent placeholder or
incomplete summary commits is deferred with the known issue.

### 7.1 ADR-002 clarification

The accepted behavioral rule is now recorded in
[Runner Turn Flow](../../../specifications/runner-turn-flow.md) under
Budget-aware Compaction.
ADR-002's text is not amended: its existing ownership, structural integrity,
strict same-estimator progress and tightened-budget requirements still apply.

- Keep Runner-owned planning and Session-owned persistence. The candidate must
  satisfy ADR-002 before any commit attempt.
- The commit attempt wins the Abort/deadline race when it enters the final
  pre-write barrier before Abort is observed. Abort that wins before the barrier
  prevents the marker write. If the commit attempt wins the barrier first,
  Session settles and reconciles that write before the Turn settles; Abort
  cannot undo a confirmed marker. Starting the commit attempt does not guarantee
  its success. This makes ADR-002's "wins before Abort/deadline" condition
  concrete without changing its decision.
- A known failed or indeterminate persistence operation is not a successful
  Compaction. A failure after a confirmed marker does not imply the marker was
  rolled back. Preserve the existing aborted Turn result and use the accepted
  error-log policy for failures concurrent with Abort.

The detailed persistence mechanics in Section 7.2 remain implementation
guidance; they are not additional accepted Stable Specification requirements.

### 7.2 Deferred S3: Session boundary and settlement implementation guidance

> **Deferred by owner decision on 2027-01-02. Not authorized work and not a
> prerequisite for this delivery.** The material below preserves the earlier
> proposal for historical context only. Accepting current behavior means
> keeping the explicit zero-retained refusal; it does not authorize the
> background-task continuity or settlement machinery described here.

These are delivery mechanics and representation proposals, not implemented
behavior or additional Stable Specification requirements:

- Use a new versioned Compaction boundary with two explicit cases: retain from a
  validated message ID, or retain no message at the commit checkpoint. In the
  latter case the marker's validated parent identifies the active leaf through
  which messages were considered. Never use an absent, invalid or fabricated
  retained ID to mean zero retained messages.
- Select Compaction markers applicable to the active branch and in Transcript
  append order, rather than allowing a marker from a different branch to
  truncate it. Validate the marker's parent and retained boundary against that
  branch. Reconstruct the active leaf at a committed marker as described
  above; later message records advance it. The selected marker's preceding
  summary is included as input to any subsequent Compaction.
- Preserve the ordering and authority of Host-origin facts independently of
  whether their parent message remains in the retained tail. Facts already
  represented in a summary must not also be replayed separately in the same
  reconstructed prompt; protected or newly arriving facts must not disappear
  merely because their parent was compacted.
  Here "represented" means the completion's existing bounded projection was
  included in the successful summary inputs, not that a generated summary
  guarantees semantic preservation of every detail.
- **Host coverage needs a proof, not necessarily a new ledger.** A completion
  can be persisted before the main model call, and its original accepting
  `turnId` does not identify that receiving call. Thus marker position or
  execution ID alone must not be assumed to prove delivery or summary coverage.
  The plan and reload projection must distinguish completions supplied to a
  committed summary from protected completions and from later arrivals,
  including when their message parent is no longer retained. Maintain identity
  inside Runner through the existing grouped Host-message projection; text
  matching is not a reliable substitute, and no new Provider or Channel
  field is implied. A subsequent Compaction must preserve the preceding
  summary's coverage while correctly handling newly eligible or still-protected
  completions. Preserve existing recovery/redelivery semantics: do not promise
  exactly-once delivery across failed calls or restarts.

  Existing ordered records do not always prove a call outcome: invocation
  metadata is optional, and without it an Assistant record can have identical
  content whether the Provider ended with `end_turn` or `error`. The Runner
  already keeps claimed steering pending across an error. The existing Host
  recovery test covers an old completion and work recovered after a marker, but
  not every pre-marker protected or zero-retained case.

  Proposed minimal approach: keep the current Turn's claimed Host completion
  identities with its pending inputs until a non-aborted, non-error main call
  containing them completes. For reload and restart, first derive what can be
  established from ordered records and the chosen boundary; preserve uncertain
  completions rather than guessing that they were delivered. If the protected
  inputs cannot fit, report the fit failure instead of discarding them. Do not
  mark an unproven completion as covered merely because its record precedes
  the marker.

  **Candidate marker design, still to be validated:** keep the proposed
  message boundary and add the ordered record IDs of Host-origin facts retained
  from the pre-commit projection. This is a snapshot of the retained tail, not
  a cumulative delivery or summary-coverage ledger. At planning time, every
  applicable Host fact in that projection must be either an input to the new
  summary or in the retained tail; the prior summary already stands for its
  own previously covered inputs. On reload, replay the listed pre-marker facts
  once in their projected order, even when their parent message was compacted;
  include applicable facts appended after the marker independently. Invalid,
  duplicated or inapplicable IDs fail explicitly. The planner must preserve
  the original order and Tool-exchange integrity when facts currently grouped
  under one parent are split between summary and retained tail. Apply the same
  identity rule to `turn_aborted` facts that share that Host projection.

  This candidate avoids a separate ledger, but adds marker data proportional
  to the retained Host facts. An extended first-retained-item boundary may be
  smaller if it can express the same projection without losing ordering or
  protected inputs. Neither representation is accepted until its branch,
  multi-Compaction and restart behavior is demonstrated.
- **Concurrent changes during summarization.** A completion or another
  relevant lifecycle fact can be appended without changing the message leaf.
  Under the commit serialization, check not only the captured branch but also
  that the applicable source projection and protected inputs still match the
  plan. In particular, a pre-marker fact added after the planning snapshot
  must not be silently treated as already summarized. If they differ, reject
  the stale candidate without writing it; any replan remains within the
  existing attempt and summary-invocation limits. Do not hold the write lock
  across Provider calls.
- Within Session and Transcript write serialization, validate the captured
  branch, candidate and Abort/deadline. Enter the barrier without yielding
  between the final cancellation check and initiating the irreversible write.
  Before the barrier, failures leave no new marker. After it, wait for the
  write to settle and reconcile a failed acknowledgement under the same
  serialization by the unique marker ID and full record.
- The final check must run **after** acquiring the Transcript file lock:
  waiting for that lock yields, so Abort or a relevant change can win while
  queued. The existing per-file lock is not reentrant; calling
  `appendToTranscript()` while holding it would wait on the same lock. Use a
  lock-aware write path rather than acquiring it twice, and keep the lock
  through write settlement and any confirmation read. These locks are
  process-local, as in the existing Session contract; this Change does not
  add inter-process coordination.
- `branch()` currently changes the in-memory leaf synchronously without taking
  the Transcript write queue or file lock. A leaf check alone therefore does
  not serialize a later branch during an asynchronous marker write. In the
  supported Runtime path, the only production caller is Runner's tail
  sanitation: the Root Session is reserved until the actual worker settles,
  and each Child receives its own Session. On that evidence, retain existing
  Session ownership rather than adding a branch lock. This does not claim
  safety for concurrent direct calls outside Runtime's scheduling contract.
  Lifecycle writes may still change the planned projection without branching
  and must be checked as described above.
- A matching valid persisted marker confirms commit only in a complete,
  appendable JSONL Transcript. Under the same serialization, confirmation
  must check complete UTF-8 and line framing, including the final newline,
  before parsing and comparing the unique marker and its full record. The
  current parser accepts a complete final JSON object without a newline, but
  the next append would concatenate another record to it. A valid, fully
  framed reread that proves the marker absent confirms no commit. An
  unreadable, unterminated, malformed or conflicting Transcript leaves the
  outcome indeterminate: invalidate the cached view and prevent subsequent
  appends until it can be reconciled, without blind retry, silent repair or
  data deletion. Missing framing does not prove that the marker was absent.
  Preserve the post-sanitation in-memory branch when a valid reread confirms no
  marker. This read-after-write check does not add a power-loss durability
  guarantee beyond the existing persistence contract.
- Treat Session metadata update as a distinct follow-up after the marker.
  Its failure does not roll back a confirmed marker. Non-Abort failures reach
  the existing error event, with a message that distinguishes committed from
  indeterminate status. Concurrent Abort retains its existing aborted result
  and logs the persistence phase and known outcome. Neither case emits
  `after_compaction` or `compaction_end` as a success.

The implementation must route Compaction failures to that existing error
event: the present `compactHistory()` catch rethrows before the outer error
emission path. This is not a new event type or event field.

### 7.3 Projection, summary and client implementation guidance

The Catalog input-budget and bundled Session-local selection contracts were
synchronized on 2027-01-02 into
[Model Resolution](../../../specifications/model-resolution.md),
[Channel](../../../specifications/channel.md) and
[Runner Turn Flow](../../../specifications/runner-turn-flow.md). The following
code-backed implementation notes are retained as supporting detail; current
behavior is owned by those Stable Specifications and implementation evidence,
not by this planning list:

- **Catalog snapshot.** An optional internal budget-facts projection must carry
  the same effective limit, available raw limits and normalized invocation
  output default used by model resolution. Its presence asserts that those
  values, including an omitted output default, are known for this captured
  Provider snapshot; insufficient facts mean no public numeric budget. Reuse
  the resolution validation and normalization rules. Malformed supplied facts
  must not be silently presented as a valid budget. Runtime computes the public
  value with the same Compaction reserve as the captured configuration, without
  resolving every model during listing. Catalog and subsequent Turn snapshots
  may legitimately differ after refresh or a configuration change; the Runner
  recomputes from the Turn's resolved model and remains authoritative.
- **Summary output reservation.** `resolveInputTokenBudget` returns a Prompt
  limit directly, caps Context headroom at the configured reserve and ten
  percent, and applies no output deduction to the effective fallback. Passing
  `2048` therefore does not guarantee reserving `2048` tokens. Summary-only
  capacity rule accepted for implementation: start with the shared result; when a total Context limit
  is known, additionally cap it at that limit minus the requested summary
  output allowance, even if a Prompt limit is also known. When only an
  effective fallback exists, conservatively subtract the allowance from that
  fallback; when only a Prompt limit is known, do not misrepresent it as a
  known total Context limit. Clamp the planning capacity at zero and fail
  explicitly if the summary request cannot fit. This does not change the main
  budget or claim a guaranteed Provider fit: unknown limits, token estimation
  and Provider overflow still require the existing bounded failure/retry path.
- **Summary completion (deferred).** Validating successful terminal reasons
  and rejecting incomplete summaries belongs with the deferred summary-failure
  fix, not the current input-limit scope. Built-in commonly emits `end_turn`,
  while Copilot Chat can emit `stop`; any later fix must account for both.
- **Session-local selection and dispatch.** Store the sentinel or numeric
  selection in each `SessionUiState`. The existing new-Session preference copy
  includes model and Reasoning but must not copy a previous Session's numeric
  budget. Snapshot the selection into `pendingFirstTurn` and normal dispatch
  along with the model and Reasoning; never read the live selection later when
  the `session_created` response arrives. Reconcile later Catalog changes for
  future messages only. The wire continues to omit the field for model default.

Tests should compare Catalog projection and Runner under the same captured
facts and configuration, including output-default clamping, fallback, missing
facts and changed generations. Test the summary-only reserve with a small or
zero configured reserve, with both Prompt and Context limits, and with an
effective fallback; assert that the main budget is unchanged. Exercise
first-Turn dispatch across a delayed Session creation and Catalog refresh, and
Session switches without selection leakage.

## 8. Delivery outline when implementation is authorized

1. Extend the internal Provider catalog projection and Runtime/Channel model
   catalog with the computed input budget; keep the pure calculation shared
   with Runner and prove parity at threshold boundaries.
2. Add page-local Session budget state and the composer controls, including
   the outer focus indication and bounded input auto-sizing. Snapshot the budget
   with a message, reconcile catalog refreshes, and reset on Session or model
   change according to Section 4. Do not change the `run_turn` wire.
3. Implement a pure, budgeted Compaction plan and work items: chunked ordered
   summaries, merge, main-prompt verification, bounded reconciliation and
   explicit typed failures, without changing the hook authority model or public
   event shapes. The existing summary fallback fix is deferred.
4. Integrate Runner accounting across Compaction attempts, keep atomic commit
   and preserve Abort, steering, Host, disabled-Compaction and Provider-overflow
   behavior. Complete Thinking replay uses the same local estimate and routing;
   remove the special deferral and caller-budget rejection paths. Verify the browser shows Server failures without treating failed
   Compaction as success.
5. After implementation, update implementation/validation status, Current
   Architecture and indexes. Run focused tests, full unit/integration/fitness
   suites, lint, build and a real browser check of model switch, default reset
   and exactly what the wire sends.

## 9. Acceptance and validation scenarios

- A large-budget model offers every preset strictly below its model-derived
  budget plus model default; a small model may offer only default. Unknown
  budget offers only default. Presets use binary K and initial defaults follow
  the `512K` table above.
- The model menu shows the known model-derived input budget alongside its name
  without altering model identity or presenting an unknown budget as numeric.
  The combined picker hides `Default` Effort in its trigger, keeps the two
  selections independent and accommodates many options within the viewport.
  Its uncapped option shows the known budget and exposes the exact count on
  hover, or displays `Model default` when the budget is unknown.
- Focusing the main text input highlights its outer composer. Typing or pasting
  multiple lines grows the input up to its viewport-aware maximum; additional
  content scrolls inside it. Removing text, resetting or switching to a shorter
  draft reduces its height. Composer actions remain accessible, including at
  narrow viewport sizes and while attachments are present.
- A new Session does not inherit another Session's numeric selection.
  Choosing a preset sends that exact positive integer; choosing model default
  omits the field. Model change reapplies the default policy; a still-valid
  explicit selection survives an unrelated catalog refresh, while a removed
  preset reapplies the policy.
- The message's budget reaches only the Root Turn it starts, with existing
  steering and Child/Host exclusions intact.
- A same-model limit reduction with excessive retained history compacts enough
  to fit the numeric main budget while the summary call uses native capacity.
- A move to a smaller model summarizes history in several chunks and merges
  partials when one summary request would exceed its working budget.
- The following earlier S3 scenarios are deferred and are not acceptance
  criteria for this delivery. Before the commit barrier, Abort or a propagated
  rejection leaves the
  post-sanitation history unchanged. An unfixable current input or protected
  claimed steering returns a clear failure rather than a committed unusable
  candidate. The existing summary fallback remains a known issue.
- Abort before the commit barrier prevents a summary write. Abort after it
  waits for persistence to settle; a confirmed committed summary remains
  recorded and the Turn ends aborted. A concurrent persistence error or
  indeterminate result is logged truthfully, not reported as a successful
  rollback; non-Abort persistence failures reach the existing `error` event.
- Cover zero retained messages across reload, restart, later message append,
  branch changes and Fork. Cover both a protected pre-marker Host completion
  and a post-marker completion whose parents are compacted, alongside an
  older completion included in the summary. Each protected completion remains
  available in the reconstructed prompt without duplicating summarized
  completions. Repeat after another Compaction and restart, and distinguish
  original accepting Turn from receiving Turn. Include Provider `error` and
  `end_turn` with no invocation metadata and the same Assistant content; do
  not infer success solely from the presence of that record. Test recovery,
  not an exactly-once guarantee across failed calls.
- Add a relevant Host or lifecycle fact after the planner's snapshot but before
  marker commit, without moving the message leaf. The stale candidate must not
  commit as if that fact had been summarized; any bounded replan must preserve
  it and verify the resulting prompt budget.
- Hold the Transcript file lock while Abort occurs before the candidate
  acquires it; the final check must reject without a marker. Verify that the
  chosen write path does not reacquire its own lock and that the Runtime keeps
  the Session reserved until the Compaction worker settles.
- Inject append acknowledgement failures before and after the marker is
  written, including a complete marker JSON object missing its final newline,
  partial UTF-8 or JSON, an absent marker in a fully framed file, and a complete
  matching marker. Verify that indeterminate framing blocks later appends,
  whereas a valid reread supports the correct absent or committed outcome.
  Also cover metadata failure after commit, stale branch preconditions, and
  Abort on both sides of the barrier; verify diagnostics and the absence of
  false success signals.
- A final summary that is longer than expected is verified from actual text;
  bounded folding or tighter rewrite makes progress and counts against 24.
  Exhausting the allowance leaves the post-sanitation history and cursor intact.
- Summary Provider overflow splits only that work item and counts the retry;
  non-overflow Provider errors, empty output and abort do not spawn size
  retries. The native summary budget still ignores a lower caller main cap.
- `before_compaction` and `compaction_start` do not become success signals on a
  failed attempt: no `after_compaction` or `compaction_end` occurs without a
  commit. The existing error/abort and bounded observer contracts remain.
- Compaction disabled and natural model-derived overflow retain their existing
  contracts. Complete Thinking replay is conservatively charged locally and
  follows the same fits, pruning and Compaction routes with or without a caller
  cap; there is no `unavailable` route, deferral warning or replay-specific
  rejection. The Provider continues to enforce the real context window.
- Accepted boundary for this delivery: a verified zero-retained candidate is
  refused explicitly before persistence. History stays unchanged, no marker is
  written, and no alternative background-task retention mechanism is required
  because the zero-retained path is not offered.
