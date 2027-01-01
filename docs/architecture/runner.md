# Runner Execution

> Status: Current Authority
> Authority: Current implemented Runner behavior
> Verified: 2026-11-04 (Assistant message identity and LLM-call presentation metadata)
> Ownership: Turn loop, context budgeting, Compaction, Tool and Hook invocation, recovery, and Runner events
> Ownership key: runner-execution-and-context

## 1. Boundary

`src/core/runner/` is the Agent execution engine and owns `RunnerConfig` plus the Compaction leaf contract, immutable defaults, and semantic validation. For one Turn it consumes a resolved Provider-neutral invocation Port, immutable Tool and Hook projections, deny-only Tool policy and a Runtime-composed operation authorization Port. It joins [Session persistence](session.md), [Tool execution](tools.md), streaming Model invocation, context management, and steering into the conversation loop.

Runner does not load configuration, read environment variables, discover or register Units, select Providers, infer Model facts, manage Channel transport, or own root request-tree admission. Those responsibilities belong to [Runtime](runtime.md), [Model Resolution](model-resolution.md), and [Channels](channels.md).

## 2. Inputs and result

Runtime supplies Session and request identity, normalized input, one Turn-bound `ResolvedModel`, immutable Tool/Hook projections, Tool policy, operation authorization and optional steering capabilities, optional `maxLlmCalls`, Compaction policy, and Abort signal. Runner neither calls configuration loaders nor reads `process.env`. Omitted `maxLlmCalls` means no Model-call count limit.

`RunResult` contains final text, complete final Assistant blocks, stop reason, total reported usage, Tool-round count, and whether any Compaction retry occurred. Optional Reviewer attempt/usage statistics are separate from the main `maxLlmCalls` counter and included in total usage. Detailed Compaction statistics remain events and persisted records.

Hook transformation, schema validation and final deny precede Framework
submission; they do not manufacture an authorization request. Framework gives
the Tool an isolated copy of the captured effective input and an execution-bound
authorization callback. Each explicit request records its scope and final result
under its own ID, separately from accepted ownership and the unique Tool
terminal. Authorization waits do not pause or refresh execution deadlines.
Legacy accepted-record authorization remains readable but is not produced by
the new request path. Core does not import Tree-sitter or a concrete Provider
for this evaluation.

## 3. Top-level lifecycle and recovery

`run()` builds an immutable `TurnContext`, emits lifecycle events, invokes `runAttempt()`, and routes normalized context overflow through `compactHistory()` before retry. `TurnContext` carries `sessionId`, `turnId`, and the effective `requestId` explicitly; Runner stores no mutable "current run" field.

An already-aborted Turn still emits the `run_start`/`run_end` pair but performs no Session append or Model call. Context recovery may perform at most three Compactions; each retry reloads persisted history.

## 4. Attempt preflight

Each `runAttempt()` performs these steps before Model invocation:

1. If the active Session branch ends in an isolated `user` message from a failed attempt, `sanitizeSessionTail()` branches back to its parent and emits `session_tail_sanitized`.
2. Lifecycle recovery reconstructs accepted ownership, terminal facts, and trusted Host completions. It skips still-supervised work and notifications dropped in this Runtime. After restart an undelivered terminal may be recovered; an orphaned acceptance without terminal outcome becomes `outcome_unknown`. Tool effects are not replayed. Only Tool Uses with no accepted ownership receive synthetic unavailable pairing.
3. Runner reloads the current Session branch and applies Layer 1 in-memory Tool Result pruning.
4. Layer 2 estimates System prompt, Tool definitions, history, and the current prompt separately.
5. If Tool-only reduction can cover overflow, Layer 1.5 aggregate pruning runs; if summary Compaction is required, preflight throws before persisting the current message.
6. After preflight succeeds, Runner persists ordinary user input and appends
   `userPrompt ?? message` to Model input. The optional prompt is used for
   budgeting, not saved as message content. A Child's initial Agent task goes
   directly to the Child Runner; an idle Host continuation supplies an explicit
   Host completion. Neither is persisted as user input.

This delayed append keeps the initiating prompt out of summary input and prevents preemptive retries from duplicating it. Overflow later in an attempt can leave a trailing user; `compactHistory()` and the next attempt sanitize it before loading and re-appending, except for already-claimed steering awaiting Model acceptance.

### 4.1 Image projection and replay

Persisted user image references point to files under their owning Session's
work directory; image bytes are not stored in Transcript records. Runner reads
and validates the referenced files when building Model input, projects
request-only image bytes within the required-image budgets, and may replay
eligible images from recent user Turns within the optional replay budget.
Missing required images fail explicitly; unavailable optional replay images are
omitted. `read_image` remains a separate authorized Tool for Model-directed
local file reads.

### 4.2 Tail sanitation

Only a trailing `user` record is removed from the active branch. The JSONL record remains on disk because `branch()` changes only the in-memory leaf. A trailing `toolResult` is not discarded: Tool side effects may already have happened, so Runner logs and preserves it.

### 4.3 Orphan Tool Use repair

Runner repairs two tail forms:

- an Assistant tail containing Tool Uses and no Tool Result batch;
- an Assistant/Tool Result tail whose result IDs cover only some of the preceding Tool Uses.

Missing IDs receive `[tool call interrupted; session recovered]`. The event source is `abort` when the Assistant has partial-abort metadata and `recovered` otherwise. Repair is best-effort: persistence failure is logged and does not block the new Turn, so a later attempt can retry. Clean tails are unchanged.

## 5. Model and Tool loop

Each loop iteration must check Abort before quota, steering injection, event emission, and invocation. `AgentRunner` streams through the bound invocation Port and persists Assistant blocks before emitting `tool_call_requested`. Complete before-hook chains run serially in Provider order; validation, final deny, cancellation checks and Framework submission then progress independently per call. The original response remains a pairing barrier: accepted receipts or immediate results are projected in Provider order before the next Model invocation even though accepted Tool Promises execute concurrently.

Runner assigns each Assistant message a presentation messageId before its
llm_call event. The same ID accompanies text/Thinking events, the persisted
normal or abort-partial message, and tool_call_requested for that response.
It is not the Transcript entry ID, invocation ID, Turn ID or round. Runtime
input IDs are persisted unchanged, including claimed steering; steering
identity is removed before constructing Provider messages. At the shared
`run()` entry, Runner preserves a supplied `originMessageId` or generates one
before `run_start`, without mutating caller parameters. The same initial-input
identity is reused by every compaction attempt, including Child and direct
execution; future Agent kinds use this same contract. No synthetic
`user_message` event is emitted for retry or for inputs without Channel intake.
An attempt replaying the initiating input appends its own Transcript entry, while
sanitation removes the earlier trailing input from the source active branch.
A retry with unaccepted steering instead resumes that persisted input without
appending the older initiating input after it.

For a real Model response, Runner also persists the call's zero-based round as
top-level `llmRound` on both normal and abort-partial Assistant records.
It is presentation metadata, not Provider content or a unique call identity:
an overflow retry may reset the round. Synthetic Assistant messages do not
invent this field. Clients use each actual `llm_call` boundary in realtime
and each marked Assistant entry in History, never round equality, to group Tools.

The Framework supervises implementation Promises on behalf of their Session,
including slots, deadlines, cancellation grace, terminal persistence and
quarantine. Runner waits on Framework events and wakeable FIFO input, not Tool
Promises. Accepted ownership closes the original Provider Tool Call with
`execution_accepted`. A Yield-capable Root execution can continue across Turns
under the same ownership and deadline. Once a terminal fact is durable, the
original Runner observes it or the Framework hands it to the Session FIFO.
Only the original Runner observing the outcome runs its `after_tool_call`
observers. The [Runner Turn Flow Specification](../specifications/runner-turn-flow.md#host-completion-delivery-and-recovery)
owns the delivery contract.

An explicit positive quota counts actual Model calls and reserves one shared completion call while a Tool batch owns unfinished work. The last available Model call cannot start Hook, Approval, or Tool work: any Tool Calls it returns are paired as unavailable and the Assistant persists `turnStopReason='max_llm_calls'`. Abort releases the reserve without a later Model call. With no quota, Runner has no hidden numeric cutoff. Usage is summed from `message_end` records; if a later execution error occurs, `AgentExecutionFailure` carries usage already accumulated.

Runner claims ready input at Model-call and Tool-wait boundaries. Runtime
supplies the contiguous FIFO prefix, including Host completions even when
user steering is disabled. Runner persists user messages and Host completions
separately and projects each under its actual origin before continuing.

Steering preparation preserves original `content` for Session storage and may
add a model-only `userPrompt`. Both injection paths append that prompt to the
running Model conversation without persisting it. Until a Model call accepts the
input, a Turn-local map keyed by Transcript entry ID protects it from tail
sanitation and summary replacement, and preserves its prepared Model view across
Compaction retries without claiming or preparing it again. The retained range
also includes the preceding user turn to protect its Tool exchange. After
acceptance, ordinary history loading reads the original messages; it neither
persists nor regenerates prompt sections.

## 6. Tool and Hook semantics

Runner implements the pipeline described by [Tools and Hooks](../specifications/tools-and-hooks.md): ordered interceptors, independent post-Hook admission, Framework-owned Promise concurrency, accepted-first Provider pairing, isolated bounded observers, and exactly one public terminal presentation. Approval remains a separate capability rather than a Hook.

## 7. Context management

`resolveInputTokenBudget`, `pruneToolResults`,
`pruneToolResultsAggregate`, `checkContextBudget`, and `compactMessages`
implement the current context-management stages. A known Prompt limit is the
input budget directly. Otherwise, a known total Context limit reserves the
smallest of configured headroom, ten percent of Context, and known maximum
output, preferring a resolved invocation output limit when one exists. If
neither raw limit is known, Runner uses the Provider effective fallback
directly. The model-derived input budget bounds normal calls; any resolved
invocation output limit is passed separately to normal and summary-Compaction
model calls. Built-in now publishes no invocation output default, so its
reserve uses the known `maximumOutputTokens` capability fallback when needed.
Budgeting runs before current-message persistence; only summary Compaction
makes another Model call.

When the initiating message supplies `inputTokenLimit`, a Root Turn resolves
its effective budget once as `min(model-derived input budget, inputTokenLimit)`.
The value can only tighten the model-derived budget and the same effective
budget governs preflight, tool-round continuations, and Compaction retries. It
bounds each prepared main-model input, is not cumulative, is not forwarded to a
Provider as a generation parameter, and changes no output cap. The Compaction
summary invocation and Child or Host-origin invocations are outside the caller
budget. With Compaction disabled, an active caller budget is checked at
preflight even for text-only input and at eligible continuations; overflow
fails explicitly before persistence or invocation.

Preflight uses the full input budget. With Compaction enabled, continuations
use the existing 90% input threshold; with Compaction disabled, an active
caller budget still checks eligible continuations at the full effective budget.
Continuation budgeting checks only before another Model call, after steering
has been included, and never while the Framework has unsettled work. A
completed answer or exhausted Model-call quota does not trigger a speculative
Compaction. Caller-budget overflow after exhausted bounded retries fails
without sending the over-budget request.

Within an attempt, Runner captures the actual logical request before invocation.
Positive reported input usage anchors that request; only appended content is
estimated, with the safety margin applied to that increment rather than to
already measured input. Output usage is not blindly added: the next request may
replay a different amount of reasoning. Covered System/Tool definitions are not
counted twice. Anthropic input accounting includes cache creation and cache reads.

The anchor is invalidated if covered messages, replay source, System prompt, or
Tool definitions change. It is local to the attempt and Turn-bound Model; retry,
Compaction, and a new Turn start without it. Persisted invocation usage alone is
not reused because it lacks the corresponding request snapshot. Missing/zero
input usage falls back to heuristic estimation. Complete Thinking not covered by
a valid anchor is charged locally: visible text at `chars/4` plus serialized
Provider replay at `chars/3`, then the overall safety margin. Core measures
serialization length without interpreting the opaque payload; this is a
predictive heuristic, not an exact tokenizer count. Replay follows the ordinary
fits, pruning and Compaction routes with or without a caller budget. There is
no unavailable state, warning-and-defer bypass, or replay-specific rejection.
The Provider still enforces the real context window and its normalized overflow
uses the existing recovery path.

A `ContextOverflowError` can come from predictive budgeting (`preemptive`) or a
Provider-neutral invocation Port that canonicalizes a Provider context overflow.
Other Provider failures are not treated as context overflow.

## 8. Compaction

`compactHistory()` sanitizes a trailing user, reloads history, runs bounded pre-Compaction Observers, emits `compaction_start`, and calls `compactMessages()` through the same resolved invocation Port and Model identity.

Runtime supplies resolved Compaction policy. A direct Runner call that omits it uses the same Runner-owned `DEFAULT_COMPACTION_CONFIG`; there is no Platform copy of those literals.

The implementation protects Tool Use/accepted or immediate-result exchanges, retains undelivered Host completion authority, excludes trusted Host completion from Channel user-turn counting, writes a Compaction marker without deleting history, and reloads only the retained range on retry. Compaction cannot abandon unsettled Framework work. [Runner Turn Flow](../specifications/runner-turn-flow.md) owns retry, persistence, and fallback semantics.

## 9. Abort and errors

`signal` reaches Model invocation, Tool execution, Interceptors, and Observer settlement. Runner stops scheduling new work, preserves completed Usage, and normalizes non-Abort execution failures as `AgentExecutionFailure`; [Abort](../specifications/abort.md) owns cancellation and closure semantics.

## 10. Events

Runner emits Turn-scoped Run, stream, context, recovery, and call-correlated Tool lifecycle events. Tool presentation order is `tool_call_requested(callId)`, then `tool_use(callId, executionId)` after accepted persistence when admitted, then one `tool_result(callId, executionId?, status)` where status is `success | error | denied | aborted`. Runtime emits queue, input, and Subagent lifecycle members of the same `AgentEvent` union; `request_end` closes a queued request that never started and carries request identity only.

## 11. Evidence

| Kind | Evidence |
|---|---|
| Source | [AgentRunner](../../src/core/runner/AgentRunner.ts), [Runner config](../../src/core/runner/config.ts), [context budget](../../src/core/runner/context/context-budget.ts) |
| Tests | [Runner tests](../../src/core/runner/AgentRunner.test.ts), [Tool pipeline tests](../../src/core/runner/AgentRunner.tool-pipeline.test.ts) |
| Controlling authority | [Runner Turn Flow](../specifications/runner-turn-flow.md), [Tools and Hooks](../specifications/tools-and-hooks.md), [Abort](../specifications/abort.md) |
