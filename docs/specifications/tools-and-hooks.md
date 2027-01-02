# Tools and Hooks Specification

> Status: Stable Authority
> Contract status: Implemented; tool-owned authorization locally verified
> Accepted: 2026-12-03
> Validation status: Local regression, types and build verified; real Reviewer evidence remains limited to the earlier Exec-only implementation
> Authority: Stable Tool and Hook contract
> Decision: [ADR-030](../decisions/adr-030-tool-owned-authorization.md), [ADR-040](../decisions/adr-040-tool-yield-and-cancellation.md)

This document owns the Tool/Hook contract and public authorization API.
The tool-owned amendment is implemented and locally verified; new-action real
Reviewer quality and owner acceptance remain unverified. Current implementation
facts remain in [Runner](../architecture/runner.md).

## Scope

Own canonical Tool definitions/calls/results/context, portable schemas and validation, Tool/Hook contribution staging, immutable projections, Hook identity/order, before-interceptor transformation, policy/approval ordering, observer settlement, and Tool Result closure boundaries.

Provider wire codecs, Channel lifecycle, Runtime generation management, Transcript storage, and arbitrary Hook dependency graphs are excluded.

## Tool contract

The canonical Tool Result type admits `success`, `unknown_tool`, `denied`, `invalid_input`, `unavailable`, `failed`, `aborted`, `not_executed`, and `outcome_unknown`. An admitted execution has one terminal fact: `success`, `failed`, `aborted` or `outcome_unknown`, with its terminal reason when applicable. New writes do not collapse unknown outcomes into Abort. Older completion records that did so remain readable and are not rewritten.

```ts
interface ToolExecutionContext {
  readonly sessionId: string;
  readonly subagentDepth: number;
  readonly turnId: string;
  readonly callId: string;
  readonly executionId: string;
  readonly signal: AbortSignal;
  registerSnapshot(provider: () => string | undefined): void;
  reportOutput?(text: string): void;
  authorize(request: ToolAuthorizationRequest): Promise<void>;
}
```

The author's portable schema describes business input. The Registry projects
every named Model-facing Tool as `{ input, control? }`, without mutating the
author's schema. `input` is required; `control` may be omitted or empty. Only
Tools declaring `capabilities.yield` allow `control.yieldAfterMs` (integer
0–3,600,000; default 300,000). Snapshot content is a separate capability.
Provider adapters encode the projected definition independently.

The Host validates the envelope before before-Hooks. Hooks, business validation,
policy, authorization and the Tool implementation see only `input`. A business
`input.control` or one added by a Hook is not Host control. Transcript replay
retains the original Model arguments, including historical flat calls; raw
arguments in traces or history are not re-admitted or treated as authority.

## Hook contract and ordering

Hook kinds are `before_tool_call`, `after_tool_call`, `before_compaction`, and `after_compaction`. Ordering is priority descending, then Unit ID ascending, then contribution ID ascending. Registration order never breaks ties.

`before_tool_call` interceptors run sequentially and may transform input. Observers start concurrently and do not transform canonical results or Compaction candidates.

## Tool execution pipeline

1. Decode and resolve the Tool Call.
2. Pair unknown/malformed calls without entering before hooks.
3. Run each complete before-interceptor chain serially in Provider call order.
4. Validate the complete effective input and apply final Tool deny, cancellation and necessary binding checks independently of sibling calls. Do not generate an automatic invocation-level Approval.
5. Submit the captured input/implementation to the Async Tool Execution Framework. Accepted persistence and `executionId` precede implementation start; acceptance does not authorize later operations.
6. Framework supplies the execution-bound authorization capability and actual signal. Tools or controlled adapters submit necessary operations and await authorization before performing them.
7. Let implementations and independent authorization requests run concurrently under the total deadline and cancellation-grace period. Waiting does not pause or reset the total deadline.
8. Persist one terminal fact before delivery. Only the original Runner observing that outcome within its Turn invokes bounded `after_tool_call` observers. Deferred delivery does not replay or backfill observers. A trusted Host completion is not a second Provider Tool Result for the original call ID.
9. After Abort, do not start later Tools; close unstarted calls as `not_executed`, and isolate a noncooperative started execution in quarantine after grace.

A real terminal Tool result wins an Abort race. `signal.aborted` alone does not prove cancellation. Recovery runs on existing Runner attempts, skips live supervised work, and never replays Tool effects. An orphaned acceptance without terminal outcome becomes `outcome_unknown`; a durable terminal without delivery can be recovered. Only calls without accepted ownership receive synthetic unavailable pairing.

## Session supervision and Tool control

The Session owns each accepted execution until terminal handling. Eight ordinary
slots and the 60-minute total deadline apply regardless of waits or Yield; there
is no inactivity timeout. Cancellation starts a 10-second grace period. Work
without a confirmed outcome at grace expiry is quarantined and its slot stays
occupied until settlement.

Yield releases the Root Runner's wait, not execution ownership, the slot or the
deadline. Child executions wait without Yield. No execution yields while an
authorization request is outstanding, and a new request after Yield fails with
`approval_unavailable`. An accepted execution may finish in its original Turn or
deliver through the Session FIFO. See [Runner Turn Flow](runner-turn-flow.md)
for delivery and recovery boundaries.

`tool_ctl` is a registered Host Tool, subject to ordinary Tool deny policy but
exempt from ordinary execution slots. Host admission rejects incompatible
operation fields before allocating an execution ID or looking up an execution.
All operations are scoped to the calling Session:

- `list` takes no IDs and reports nonterminal executions other than `tool_ctl`,
  with `executionId`, `toolName` and `active` or `waiting_approval` status. The
  latter denotes a pending human decision, not background evaluation.
- `abort` takes 1–64 unique `executionIds` and independently requests
  cancellation for each. It reports only requests not accepted, in input order,
  and does not wait for termination. Already cancelling or terminal executions
  are no-ops; missing, retired and foreign IDs are indistinguishable.
- `snapshot` takes one `executionId` and returns status and any available
  content without consuming or advancing the execution. A live provider reads
  existing memory synchronously, without I/O or mutation. The Host bounds
  content to 15,000 UTF-16 code units including its truncation marker, keeping up
  to the first 10,000 and last 5,000 without splitting surrogate pairs. A
  provider error reports a content error alongside status. A terminal record
  returns only the last successful bounded live copy, if any, without calling
  the provider again. The copy is discarded on retirement, not persisted.

### Live Tool output

**Accepted on 2026-12-29; implemented locally. Release validation is pending.**

The optional `reportOutput?(text: string): void` method already shown on the
execution context reports newly produced plain text without waiting for delivery.
The Host binds it to the accepted execution; callers supply no identity or
routing and obtain no authorization by reporting. `exec` is the first
producer and reports its existing combined stdout/stderr from the authorized
process. `ProcessRegistry` continues to own captured and final process output.

The first valid non-empty report while running makes the execution eligible
for [Channel presentation](channel.md#tool-output-presentation), even if it
settles before a preview can flush. Yield and a cancellation request do not
close reporting. The start of terminal sealing closes it; late text is ignored
and unsent preview text may be discarded. Reporting does not reset deadlines,
change authorization or execution ownership, or affect the Tool input schema.
Reports are not persisted, replayed, inserted into Model input, or used to
wake the Model. On-demand `tool_ctl snapshot` and final result delivery are
unchanged.

## Policy and visibility

Tool-name policy has only deny. It removes matching Provider-visible definitions
and rejects stale/hallucinated calls in every mode; it is not resource permission.
The old allow field and its approval-bypass semantics are removed with explicit
configuration errors, not compatibility or automatic file repair.

Modes apply to submitted operation requests under
[Approval Lifecycle](approval-lifecycle.md#session-permission-mode).
No request is forced on a Tool with no new authorization need, including existing
Host Tool control, Memory and task capabilities. Their Session, resource,
depth and cancellation checks remain. This cooperative API is not transparent
I/O enforcement or isolation of same-process extensions/remote services.

## Observer settlement

For `after_tool_call`, `before_compaction`, and `after_compaction`, each handler settles independently as fulfilled, rejected, aborted, or timed out. The default per-handler deadline is five seconds. Turn Abort reaches observer-local signals. Late completion cannot mutate Tool results, Session, events, Compaction, or Turn outcome; failures produce bounded diagnostics only. `after_compaction` runs only after Session commit.

## Acceptance scenarios

Cover portable-schema validation, deterministic contribution conflict/order, transformed-input validation, malformed/unknown pairing, visibility plus runtime deny, approval classifications, sequential interceptors, concurrent observers, timeout/Abort, late isolation, persistence before next invocation, controlled Abort closure, and unknown next-Turn repair.
For the accepted amendment, also cover public type/Schema agreement, whole-request
authorization, shared errors, exact planned execution and absence of an extra
entry Approval. Local tests cover these engineering boundaries; existing
Exec-only real Reviewer results do not validate new-action semantic quality.

## Tool authorization evaluation

Tools and controlled adapters use the following shared public types and matching
runtime Schemas. [Approval Lifecycle](approval-lifecycle.md) owns mode, evaluation,
settlement and source semantics; [Channel](channel.md#approval-protocol) owns the
public human-request projection. Core depends only on shared types and the
Runtime-injected abstraction, never concrete Provider SDKs or Tree-sitter.

```ts
interface ExecAuthorizationOperation {
  readonly action: 'exec';
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

type ReadTarget =
  | { readonly path: string; readonly type: 'file' }
  | {
      readonly path: string;
      readonly type: 'directory';
      readonly access: 'entries' | 'contents';
      readonly recursive: boolean;
    };

interface ReadAuthorizationOperation {
  readonly action: 'read';
  readonly targets: readonly ReadTarget[];
}

type FileWriteChange =
  | {
      readonly operation: 'create' | 'delete';
      readonly path: string;
      readonly diff?: string;
    }
  | {
      readonly operation: 'edit';
      readonly path: string;
      readonly moveTo?: string;
      readonly diff?: string;
    };

interface WriteAuthorizationOperation {
  readonly action: 'write';
  readonly files: readonly FileWriteChange[];
}

interface WebFetchAuthorizationOperation {
  readonly action: 'webfetch';
  readonly url: string;
  readonly redirectedFrom?: string;
}

interface ToolCallAuthorizationOperation {
  readonly action: 'tool_call';
  readonly input: Readonly<Record<string, unknown>>;
}

type ToolAuthorizationOperation =
  | ExecAuthorizationOperation
  | ReadAuthorizationOperation
  | WriteAuthorizationOperation
  | WebFetchAuthorizationOperation
  | ToolCallAuthorizationOperation;

interface ToolAuthorizationRequest {
  readonly operations: readonly ToolAuthorizationOperation[];
}

type ToolAuthorizationErrorCode =
  | 'policy_denied'
  | 'user_denied'
  | 'approval_unavailable'
  | 'invalid_request'
  | 'execution_timeout'
  | 'aborted'
  | 'failed';

type AuthorizationSource =
  | 'user'
  | 'session_allow_all'
  | 'smart_rule'
  | 'smart_reviewer';

type AuthorizationResult =
  | {
      readonly code: 'approved';
      readonly source: AuthorizationSource;
      readonly message?: string;
    }
  | {
      readonly code: ToolAuthorizationErrorCode;
      readonly message: string;
    };

class ToolAuthorizationError extends Error {
  constructor(
    readonly requestId: string,
    readonly code: ToolAuthorizationErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ToolAuthorizationError';
  }
}
```

Use native Promise/Error: approved resolves `void`; every nonapproval rejects
the shared Error with Runtime-assigned requestId and one code. Tools inspect the
type/code, not message text; message/cause explain or diagnose, and cause is not
directly serialized. Tools supply no summary/note or self-assigned source.

operations and targets/files must be nonempty; invalid/unknown fields fail
explicitly. Tools resolve actual absolute paths against their real execution
base. Host captures the snapshot and binds Session/Turn/Call/Execution, Unit,
effective Tool input/implementation, Origin, actual Model and signal. Tools
cannot replace that identity, Root authority or execution cancellation.

### Operation semantics

| Action | Required meaning |
| --- | --- |
| exec | Actual normalized command, absolute cwd and explicit env overrides only. Reject legacy mode/timeout/Yield fields at capture, Transcript writes and reads; no migration is performed. Host verifies implementation/Shell; claiming exec does not confer Builtin rule eligibility. |
| read | File contents, or directory entries/contents with explicit recursive scope. Content search belongs here, not a separate glob/grep action or per-file prompt. |
| write | One or more create/edit/delete items, decided together. Only edit has moveTo: path is source and moveTo destination; assess both. diff is optional. |
| webfetch | HTTP(S) GET target and optional redirectedFrom, for pages, API queries, status and downloads. No new headers/auth fields, response-format restriction or unauthenticated-only rule. |
| tool_call | Opaque invocation's effective input, validated against its public Schema; Host binds real Tool/service identity. |

A file is the minimum resource unit regardless of lines read or characters
changed. diff helps review, not line/byte permission; absent diff means unknown
content, not no change. Decide the whole request once; never execute a locally
allowed subset first. Permission covers no other target or future unknown work.

Tools decide overwrite behavior and must describe the real plan; add no global
overwrite switch. GET is not inherently safe. Request newly followed redirect
targets as needed before following; saving is a separate write operation.
Existing authentication remains Tool-owned; URL permission grants no credentials.
Resource and signal checks still apply at actual access.

### Builtin read and patch integration

read_file awaits file-content authorization before reading, even for a line
range. Refusal reads no content. Authorization errors must be explicitly handled
or propagated, never swallowed by a broad catch into a completed operation.

Builtin patch may read only the necessary targets within existing resource limits
to prepare its preview; it does not add a mandatory separate read Approval.
Preparation performs no mkdir/write/delete and accesses no unrelated data.
Prepare an ordered whole write plan, authorize it once, then commit that same
plan with resource/signal checks. Later hunks see earlier planned state; repeated
paths, delete-then-add and moves retain order and entry/follow semantics.
Report partial failure truthfully; whole-request approval promises neither
business atomicity nor automatic rollback.

## Related authority

[ADR-001](../decisions/adr-001-tool-result-closure-and-recovery.md) owns Tool Result closure and [ADR-002](../decisions/adr-002-context-budgeting-and-compaction-recovery.md) owns context recovery decisions. [Approval Lifecycle](approval-lifecycle.md) owns approval terminalization and [Abort](abort.md) owns cross-cutting cancellation.
