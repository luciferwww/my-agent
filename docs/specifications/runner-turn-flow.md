# Runner Turn Flow Specification

> Status: Stable Authority
> Contract status: Existing contract implemented and validated; caller input-budget amendment accepted on 2027-01-01, implemented and locally validated on 2027-01-01
> Verified: 2026-10-02 (existing contract); 2027-01-01 (caller input-budget amendment)
> Authority: Stable Runner Turn-flow contract

## Scope

Runner owns one Turn's Provider-neutral execution loop, delayed current-user persistence, Tool/Hook execution, steering consumption, context budgeting, Compaction recovery, Usage accumulation, and correlated Runner events. Runtime owns admission, queues, routes, generation capture, and Shutdown.

## Flow

```text
run
  -> create TurnContext and emit run_start
  -> early Abort check
  -> runAttempt
      -> sanitize trailing user
      -> recover accepted/terminal/Host-completion lifecycle
      -> load persisted branch
      -> prune / budget preflight
      -> persist current user
      -> Model / Tool / steering loop
      -> persist Assistant and ordered accepted/immediate pairing
      -> supervise concurrent executions and wakeable steering
      -> persist terminal facts and trusted Host completions
  -> emit run_end
```

On normalized context overflow, Runner performs blocking Compaction, commits through Session, settles bounded observers, and retries. Current implementation permits at most three Compaction retries.

## Invariants

- Preflight failure does not persist current user input; current user text is excluded from Compaction input. A Host completion or Child's initial Agent task is not persisted as a user message.
- A failed attempt detaches its trailing user from the active in-memory branch; append-only JSONL remains unchanged.
- `sanitizeSessionTail()` runs at attempt and Compaction entry; a trailing Tool Result is preserved because side effects may have occurred.
- Already-claimed steering awaiting Model acceptance is preserved verbatim
  through both predictive and Provider-overflow Compaction, along with its
  preceding user turn and Tool exchange. Retry reuses its prepared Model-only
  prompt without persisting that prompt, re-claiming input, or appending the older
  initiating input after it.
- Persistence metadata such as `abortMeta` is omitted from Provider history.
- One Turn uses one Resolved Model binding through Tool rounds and Compaction retries; Runner never selects Providers or infers facts.
- One Turn also uses one resolved reasoning policy and one effective input
  budget. Runtime snapshots the initiating message's options before enqueue.
  Message `modelReference`, `reasoning`, and `inputTokenLimit` apply only when
  that message starts a new Turn; steering neither compares them with nor
  changes the active Turn's Model, reasoning policy, or input budget. Child
  Turns and idle Host continuations inherit no caller `inputTokenLimit`; an
  active Turn's budget is unchanged when it claims a Host completion.
  Compaction omits user reasoning controls and does not request readable Thinking.
- Every actual Model call receives a fresh invocation identity. Runner uses the
  shared stream collector to preserve text/Tool/Thinking order, persists the
  internal replay envelope, and projects only safe Thinking text/status in
  public results.
- Complete before-hook chains execute sequentially in Provider order. Calls then pass validation/policy/Approval and enter the Framework independently; implementation Promises may settle out of order.
- The original response is a Provider-order pairing barrier. Accepted ownership closes an admitted call once; its real terminal outcome is a later trusted Host completion, not a second result for the original call ID.
- Abort prevents later Tool starts and waits for Framework terminalization or quarantine isolation before the Turn returns.
- Compaction keeps atomic Tool Call/accepted-or-immediate-result exchanges intact, retains undelivered Host completions, and must make measurable progress.
- Runtime places accepted Channel user messages and deferred Host completions
  in one per-Session FIFO. Host completions are eligible at Model-call and
  Tool-wait boundaries even when user steering is disabled. They do not skip
  an incompatible user item ahead of them.
- At an eligible safe point Runner synchronously claims the largest contiguous
  compatible FIFO prefix, persists each user message separately, and performs
  one continuation Model call for the batch. Host items are recorded as
  trusted completions, never as user messages.
- Runner checks Abort and Model-call capacity before claim. An empty claim is
  the final user-steering boundary for that Turn; claimed input is at-most-once.
- `maxLlmCalls` is an optional positive integer. Omission means no Model-call
  count limit; there is no hidden fallback. Active Tool work holds one shared
  completion reserve. Tool Calls returned by the last available call are paired
  unavailable without running Hook, Approval, or Tool work, and return with
  `stopReason='max_llm_calls'`.
- Nested and concurrent runs keep event correlation through explicit Turn context.
- Predictive budgeting includes System prompt, Tool definitions, and the actual
  model-only current input. Before a continuation call, Runner may anchor an
  unchanged request prefix to that attempt's reported input usage and estimate
  only uncovered content. It does not substitute cumulative usage or blindly
  add output/reasoning usage. Covered request changes invalidate the anchor;
  retries and new Turns do not reuse it.
- When the initiating message supplies `inputTokenLimit`, Runner resolves the
  Turn's effective input budget once as
  `min(model-derived input budget, inputTokenLimit)`; the caller value can only
  tighten. The same effective budget governs preflight, tool-round
  continuations, and Compaction retries. It bounds each main-model request's
  prepared input, is not cumulative across model calls, is not forwarded to a
  Provider as a generation parameter, and changes no output cap. It covers only
  the Root Turn's main model calls; internal invocations such as the Compaction
  summary call, Smart Approval or Reviewer evaluations, Model Test, and Child
  or Host-origin invocations are outside it.
- Overflow of the effective budget follows the existing pruning and bounded
  Compaction retry routes. Input still over budget after exhausted retries
  fails explicitly without sending the request and without altering output
  caps; a preflight failure leaves current input unpersisted. A caller budget is
  also checked at preflight when Compaction is disabled and input has no images;
  overflow then fails explicitly before persistence or invocation with an error
  stating that Compaction is disabled.
- Complete Provider replay not covered by a valid usage anchor is charged
  locally rather than making token sizing unavailable. Its visible Thinking
  text uses `chars/4`; its serialized Provider replay uses the denser `chars/3`
  heuristic. The overall safety margin then applies to the combined estimate,
  both in preflight and continuations. Core measures serialized length without
  interpreting the opaque payload; this predicts cost and is not
  tokenizer-exact. Every request uses the same fits, pruning and Compaction
  routes with or without a caller `inputTokenLimit`; there is no unavailable
  route, warning-and-defer bypass, or replay-specific rejection. The Provider
  continues to enforce the real context window, and normalized overflow
  continues through the existing bounded Compaction retry path.
- Continuation budgeting runs only before another eligible Model call, after
  steering injection and with no unsettled Framework work. A completed answer or
  exhausted Model-call quota is not a reason to compact.

## Host completion delivery and recovery

Persist the terminal fact before offering a deferred Host completion to the
FIFO. Handoff precedes Session release or remains outstanding work; a failed
handoff is reported, not treated as clean convergence. When the idle FIFO head
is a Host completion, the same scheduler reserves the Session and starts a
Root Turn with current bindings and explicit Host input. This adds no second
loop and inherits no earlier user authorization or route. Real Channel
steering remains eligible under the normal setting and FIFO rules.

Only an idle Host continuation resolves the originating Turn's model
reference in the current Runtime generation. The live execution record holds
the resolved provider and model IDs, not a Provider instance or a Session
model preference. If the reference is missing or cannot be resolved, report
the failure and leave the terminal fact recoverable. Do not substitute the
configured default or rerun the Tool. An already-active Turn that claims the
completion keeps its own model.

The durable completion retains the original accepting `turnId`; the receiving
Turn and Transcript placement are separate. Main Model and Smart Reviewer
use the same bounded head/tail completion projection with a truncation marker;
the Transcript retains full captured content. A later Turn does not run the
original Turn's `after_tool_call` observers.

Recovery runs only inside an existing Runner attempt, retaining its input
origin. It skips still-supervised executions and same-Runtime dropped
notifications. Restart may redeliver a previously queued or dropped durable
completion; no Tool effect is replayed and no idle scan starts a Turn.

## Failure and events

Only normalized context overflow enters bounded Compaction recovery. Other non-Abort failures become `AgentExecutionFailure` with accumulated Usage and are rethrown after an `error` event. Provider `stopReason: 'error'` remains a normal Runner result. Abort returns an aborted result rather than an execution error. Runner does not drain unclaimed steering into a second queue; its Turn-local retry views refer only to already-claimed, persisted inputs.

Events include run/model-call lifecycle, `thinking_start/delta/end`,
call-correlated Tool requested/accepted/terminal presentation, Compaction,
sanitation, recovery, `run_end`, and `error`. Public Thinking events contain a
stable local ID and readable text/status only. Opaque-only blocks emit no public
card lifecycle. Observer settlement is bounded and cannot mutate a settled
result.

## Acceptance scenarios

Cover empty Session, normal Turn, omitted and explicit Model-call limits with completion reserve, preflight overflow, post-persistence overflow and sanitation, multiple bounded retries, trailing-user idempotence, lifecycle recovery without replay, Layer 1 and aggregate pruning, compatible-prefix steering batches, invalid/unknown/denied/unavailable/failed/aborted Tools, ordered hooks plus concurrent multi-Tool settlement, pending sibling Approval, Abort at each phase, quarantine/late settlement, Usage after Abort/failure, Compaction persistence and next-Turn loading, and complete call/execution correlation. For the accepted caller input-budget amendment, also cover budget tightening and non-enlargement, reuse across tool rounds and Compaction retries, steering/Child/Host non-application, conservative local replay charging and normal routing under an active caller budget, disabled-Compaction overflow, exhausted-retry failure without an over-budget request, and unaffected internal summary invocations.

## Related authority

[Abort](abort.md) owns cross-cutting cancellation, [Tools and Hooks](tools-and-hooks.md) owns Tool/Hook contracts, [ADR-002](../decisions/adr-002-context-budgeting-and-compaction-recovery.md) owns budgeting/Compaction decisions, and [Session](../architecture/session.md) records current persistence behavior.
