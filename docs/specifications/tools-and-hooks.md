# Tools and Hooks Specification

> Status: Stable Authority
> Contract status: Implemented
> Accepted: 2026-11-30
> Validation status: Controlled engineering and bounded Windows/WebSocket Smart Root owner scope accepted; not full platform/Tool adoption certification
> Authority: Stable Tool and Hook contract

This document owns the implemented Tool/Hook contract, including Runtime-bound
asynchronous authorization and optional Host source projections.

## Scope

Own canonical Tool definitions/calls/results/context, portable schemas and validation, Tool/Hook contribution staging, immutable projections, Hook identity/order, before-interceptor transformation, policy/approval ordering, observer settlement, and Tool Result closure boundaries.

Provider wire codecs, Channel lifecycle, Runtime generations, parallel Tool execution, durable Tool journals/replay, and arbitrary Hook dependency graphs are excluded.

## Tool contract

The canonical Tool Result type admits `success`, `unknown_tool`, `denied`, `invalid_input`, `unavailable`, `failed`, `aborted`, `not_executed`, and `outcome_unknown`. Current in-Turn execution produces the first eight outcomes. `outcome_unknown` is reserved for a canonical representation of unknown execution state; next-Turn transcript repair currently persists a neutral Provider-facing Tool Result block rather than emitting that canonical outcome.

```ts
interface ToolExecutionContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly executionId: string;
  readonly signal: AbortSignal;
  reportActivity(): void;
}
```

Definitions use the portable schema profile accepted by Registry validation. Provider adapters encode that canonical definition independently.

## Hook contract and ordering

Hook kinds are `before_tool_call`, `after_tool_call`, `before_compaction`, and `after_compaction`. Ordering is priority descending, then Unit ID ascending, then contribution ID ascending. Registration order never breaks ties.

`before_tool_call` interceptors run sequentially and may transform input. Observers start concurrently and do not transform canonical results or Compaction candidates.

## Tool execution pipeline

1. Decode and resolve the Tool Call.
2. Pair unknown/malformed calls without entering before hooks.
3. Run each complete before-interceptor chain serially in Provider call order.
4. After a call leaves that ordered stage, validate and apply final deny and the Runtime-composed asynchronous authorization evaluation using Root live mode, independently of sibling calls.
5. Use a current automatic grant or request user Approval when required; Smart negative/failure without interaction returns the call unexecuted. One review/pending Approval does not block an independently admitted sibling.
6. Submit an authorized call to the Async Tool Execution Framework. Accepted persistence and `executionId` precede implementation start.
7. Let Framework-owned implementation Promises run and settle concurrently under fixed activity, total, and cancellation-grace deadlines.
8. Persist one canonical terminal fact, run bounded after observers, and deliver one trusted Host completion. The original call ID receives no second Provider Tool Result.
9. After Abort, do not start later Tools; close unstarted calls as `not_executed`, and isolate a noncooperative started execution in quarantine after grace.

A real terminal Tool result wins an Abort race. `signal.aborted` alone does not prove cancellation. Unknown crash/persistence recovery synthesizes only missing same-ID transcript pairings with neutral recovery content, never replaces a real result, and never replays automatically. Tool implementations report only real activity; synthetic heartbeat is forbidden.

## Policy and visibility

Explicit deny removes matching Provider-visible definitions and rejects
stale/hallucinated calls at execution. Deny is final in all three modes.
In legal Allow All, every other registered Tool is authorized.
Manual requires current-call Exec approval even when statically allowed;
other allowed Tools bypass approval regardless of Home-relative/external
targets, while unmatched Tools request approval. Smart changes only Exec,
using the [authorization contract](approval-lifecycle.md#smart-exec-authorization);
non-Exec behavior remains manual. Missing interaction does not pre-disable
Smart review. Required human approval fails closed through its existing
classification. Resource checks are never bypassed. Session permission does
not grant Hook authority, provide confinement or verify executable integrity.

## Observer settlement

For `after_tool_call`, `before_compaction`, and `after_compaction`, each handler settles independently as fulfilled, rejected, aborted, or timed out. The default per-handler deadline is five seconds. Turn Abort reaches observer-local signals. Late completion cannot mutate Tool results, Session, events, Compaction, or Turn outcome; failures produce bounded diagnostics only. `after_compaction` runs only after Session commit.

## Acceptance scenarios

Cover portable-schema validation, deterministic contribution conflict/order, transformed-input validation, malformed/unknown pairing, visibility plus runtime deny, approval classifications, sequential interceptors, concurrent observers, timeout/Abort, late isolation, persistence before next invocation, controlled Abort closure, and unknown next-Turn repair.

## Tool authorization evaluation

The
[Approval Lifecycle contract](approval-lifecycle.md#smart-exec-authorization)
owns mode, finite rules, Reviewer input/result, disposition and Host metadata.
This section owns the minimum Core/Runtime boundary and pipeline integration.
It introduces no public Extension/resource-access API.

Runtime composes a Turn-bound asynchronous evaluation capability. Core calls
it after before-interceptors and schema validation, retaining the captured
contribution/implementation. A minimum private request is:

```ts
interface ValidatedToolAuthorizationCall {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly unitId: string;
  readonly input: Readonly<Record<string, unknown>>;
}
```

The input is the complete effective invocation, not the original Provider
arguments. Host supplies IDs/unit binding; payload strings cannot assign
provenance. Core retains the captured executable implementation outside any
Model prompt and submits the same validated input/binding.
The active Turn signal is passed directly to asynchronous evaluation.

The capability retains the execution Turn's actual Model binding, Root live
mode/current user authorization, Child current task input, own-Session bounded
history and concrete Shell/cwd/resource/trust facts in Runtime. Core neither
resolves Models again nor imports concrete Provider/parser implementations.
Runtime evaluates names/modes; Core does not infer arbitrary Tool parameters.
Only eligible Smart Exec may call Reviewer; other Tools preserve manual
semantics, and ordinary allowed/denied calls short-circuit.

The minimum Host result categories are:

| Category | Required information and disposition |
| --- | --- |
| allow | Host authorization source/reason; not directly executable until revalidated |
| requires_approval | Existing manual-policy requirement; retain its normal lifecycle/classification |
| not_allowed | Smart negative/insufficient-facts reason; user fallback or unexecuted result by interaction capability |
| review_failed | Explicit service/protocol/parser/context failure, not a Model false; same interactive fallback policy |
| blocked | Hard policy or required binding/constraint failure with denied/failed classification; no user/Model override |

These are Host control results, not extra fields or a third decision in the
Model's two-field JSON. Method/result tag spellings are private implementation
details; category separation, information and behavior are the contract.
Cancellation uses the existing Abort path, not review_failed or user refusal.
An evaluator cannot invent user authorization; that source requires actual
settlement by the existing human capability.

Each assessment retains a Host-only way to recheck its captured call/mode/Root
authorization binding, such as an ephemeral callback or binding reference.
Core checks current validity after await and before using an automatic
candidate or starting human fallback; obsolete review is discarded and
re-evaluated under the new legal mode/context. Final user authorization
continues through its existing lifecycle plus current call/policy/constraint/
signal checks, not a cached Model decision. The validity mechanism is not
serialized, persisted, self-reported or a new permission-token framework.

Effective name deny, invalid input, Hook rejection or cancellation already
known before evaluation starts neither Reviewer nor implementation.
Cancellation after review begins still prevents implementation submission;
it does not pretend the earlier Model attempt never happened. Missing user
interaction cannot act as a hard-deny prefilter for Smart Exec. Preserve
non-Exec/manual behavior; distinguish a named hard deny from unavailable
interaction instead of allowing Model to override denial.

After final authorization, carry the optional authorization metadata defined
by Approval Lifecycle through existing tool_use, execution-accepted journal
and required history projections. Framework does not assess risk or generate
that source; existing record ownership, accepted-before-start, terminalization
and crash repair remain unchanged. Optional fields do not by themselves prove
compatibility; validate current consumers and leave old missing data unknown.

This occupies admission steps 4-6 of the single pipeline, not a second Tool
executor, Reviewer queue or pending registry. Real execution activity/total/
grace and observer deadlines remain execution/observer concerns, not Reviewer
timeouts or synthetic heartbeat permissions.

## Related authority

[ADR-001](../decisions/adr-001-tool-result-closure-and-recovery.md) owns Tool Result closure and [ADR-002](../decisions/adr-002-context-budgeting-and-compaction-recovery.md) owns context recovery decisions. [Approval Lifecycle](approval-lifecycle.md) owns approval terminalization and [Abort](abort.md) owns cross-cutting cancellation.
