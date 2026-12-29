# Tool Yield, Snapshot, and Session-Owned Completion Specification

> Status: Delivered and archived on 2026-12-29; see Plan for validation scope and exception
> Date: 2026-12-27 (accepted by owner at G0)
> Amendment: Accepted by owner on 2026-12-28
> Owner: Project owner
> Related Plan/Decision: [Tool Yield and Cancellation Plan](plan.md), [ADR-040](../../../decisions/adr-040-tool-yield-and-cancellation.md)
> Discussion record: [design.md](design.md)

This record preserves the Change-local contract and the accepted amendments.
See the [Plan](plan.md#7-gates-and-validation) for delivery and validation
evidence and the [Runner Turn Flow](../../../specifications/runner-turn-flow.md)
and [Tools and Hooks](../../../specifications/tools-and-hooks.md) for current
contracts.

## Accepted amendment

The owner accepted the following amendment on 2026-12-28. It supersedes any
conflicting G0 baseline text below and in ADR-040; that text is retained as the
historical G0 record. Acceptance of the amendment did not itself authorize
implementation.

### Unified Model-facing Tool input

- Every named Tool Call uses `{ input, control? }` in its Model-facing schema.
  `input` is the Tool author's existing business schema; the Host-owned
  `control` is a sibling and is never part of that schema. The author's
  definition is not mutated.
- The Host validates the envelope, passes only `input` to before-Hooks,
  business validation, policy, authorization and Tool execution, and handles
  `control` separately. A business `input.control` is ordinary Tool input and
  is independent of the sibling Host `control`.
- `control` may be omitted or empty for every Tool. Yield-capable Tools may
  additionally use `control.yieldAfterMs` under the existing range and
  default in section 5.3. A non-Yield Tool rejects unsupported nonempty
  control rather than silently ignoring it. The envelope is not a new
  model-facing `invoke` Tool.
- Persist and replay the Model's actual Tool Call arguments in existing
  history; do not rewrite historical flat calls or revalidate them as new
  calls. Generated schemas, current calls and their validation change; Tool
  authors' business schemas and `execute` inputs do not change because of the
  envelope.

### Execution list

Add `tool_ctl({ input: { op: "list" } })`. It reads the caller's Session registry and
returns nonterminal executions' `executionId`, `toolName` and Host status
(`active` or `waiting_approval`), excluding all `tool_ctl` executions. It is a
point-in-time read, not a history query, and does not change execution or
delivery. `list` accepts neither `executionId` nor `executionIds`; no pagination
or additional retention is introduced.

### Terminal snapshot copy

A terminal `tool_ctl.snapshot` returns the most recent successful live snapshot
content, already bounded according to section 5.6, if one was read. A live read
with no content or with a provider error does not replace that copy. Without a
successful live read, the terminal response contains status alone. The Host
does not invoke the provider at or after settlement to create or refresh a
terminal copy. The copy is not persisted and is discarded on record retirement.

### Host-origin steering and authorization

- A Host-origin Turn starts with the internal completion as its input, using the
  existing Session scheduler and Runner. Like the Agent-authored initial task
  of a Child Turn, this input is not a user-authored message or user authority,
  regardless of message encoding. The new Turn does not inherit old user
  authorization or an old approval route.
- The Turn may claim actual Channel user steering at the existing boundaries,
  subject to FIFO, compatibility and the existing user-steering setting.
  Claimed user input updates the current authorization context under the
  existing policy; it is not itself an approval and does not automatically
  cancel an already-started operation. Pending authorization follows the
  existing rules for changes in user context.
- Use the existing approval and origin-routing rules rather than introducing a
  special Host-origin denial or a new steering-based route. In particular,
  where there is no Origin Channel, the existing approval contract permits
  delivery to eligible candidate Channels. Smart review must not treat a Host
  completion or Agent-authored task as a user request; when required trusted
  user facts are unavailable, apply the existing authorization and human
  fallback rules. A new user message invalidates stale authorization
  evaluations as in an ordinary Turn.

### Unknown outcome and retirement

Retiring a queryable execution record after `outcome_unknown` does not establish
that an `exec` process has exited. Quarantine and the existing process/resource
owners retain their respective responsibilities for work that has not actually
settled. This corrects the contrary parenthetical in section 7; it introduces
no new process management mechanism.

## 1. Purpose and observable outcome

- A Tool author can declare on a registered Tool that the Host may return
  control after an initial wait while the execution continues under Host
  supervision (Yield), and that the execution can expose bounded in-memory
  content on demand (Snapshot content).
- A Model calls every Tool in its existing named, flat input shape. Only
  Yield-capable Tools accept one additional optional Host-owned top-level
  `control` field. The Model continues working or ends its Turn; when the work
  finishes, the owning Session delivers a Host completion automatically. If
  the Session is idle, the completion starts a new Turn.
- The Model cannot list or poll executions. It may call `tool_ctl` with
  `abort` to request cancellation of one or more execution IDs, or with
  `snapshot` to read current Host status and optional bounded content.
- `exec` has one lifecycle until process exit: `command`, optional `cwd` and
  optional `env`; no Tool-specific timeout, yield or background input, and no
  separate `process` Tool. A silent still-working command is not cancelled by
  inactivity.
- Tools without Yield behave exactly as before; `task` and Child Sessions do
  not Yield in this delivery.

## 2. Scope

- Tool registration capability declarations, generated Model-facing
  description and schema projection, Host-only `control` validation and removal.
- Session-owned Host supervision of admitted executions across Turns,
  including a single slot/capacity rule, the total deadline, removal of the
  inactivity clock and `reportActivity()`, cancellation and `outcome_unknown`.
- Host completion delivery through the existing Session scheduler with a second
  queued-message variant, including automatic start of a Host-origin
  continuation Turn with no user authority.
- `tool_ctl` `abort` and `snapshot`, including read-only status, synchronous
  per-execution snapshot callback, bounded content and failure reporting.
- Root Abort scoping and drop of unclaimed completions; persisted
  `turn_aborted` on every active-Turn Abort path and its Model-history
  projection.
- Per-attempt recovery that respects live Session-owned executions and retains
  read-time tolerance for legacy records.
- `exec` input and lifecycle convergence, removal of the `process` Tool and
  `processEnabled` option, flat `exec` authorization facts and migration notes.

## 3. Non-goals

- Cross-Turn `task` or Child Agent continuation, Child continuation Turns, or
  Yield inside Child Sessions.
- Per-Session background capacity, reservations, capacity queues or a second
  capacity-rejection path.
- A universal `{ input, control }` wrapper or any Host `control` on non-Yield
  Tools.
- New Transcript record types, persisted completion-disposition state,
  migrations, feature flags or dual execution/approval paths.
- A separate approval timeout, approval after Yield, or approval authority
  moving to another Turn.
- Streaming subscriptions, automatic progress polling, snapshot pagination,
  caller-selected size/cursor, interactive stdin or remote job ownership.
- Removing `agents.maxLlmCallsPerTurn` (separate companion Change).

## 4. Boundaries and dependency direction

| Owner | Responsibility |
|---|---|
| Tool author (`Tool` implementation) | Declare `capabilities` truthfully; accept only business input; issue every authorization request before the execution may Yield; register the snapshot provider; honor the execution signal cooperatively; produce one canonical output or rejection. |
| Registry snapshot | Validate author capability declarations and reserved Tool names once; generate Model-facing Tool definitions and guidance without mutating author data; compile the author business validator. Host `control` projection is independent of author business schema. |
| Core execution framework (Runner-owned module) | Admit a call, validate/remove Host `control`, supervise the implementation Promise, record authorization in-flight state, apply the total deadline/cancellation grace, persist terminal fact, arbitrate quarantine. It no longer ends ownership at Turn end. |
| Session execution registry | The single Host-owned store of live and recently terminal executions for a Session, their snapshot providers and completion handoff state. It is process-local, not a Transcript journal and not a history query surface. |
| Session scheduler and Runtime | Existing one private FIFO; queues `QueuedUserMessage` and `QueuedHostMessage`; atomic claim/enqueue/drop; starts the next Turn when idle with explicit user or Host origin; Root Abort and shutdown scope. Runtime does not execute Tools; a Host continuation binds no old user route. |
| Runner | Existing Turn loop; pairs accepted receipts; waits for terminal or Yield decisions; consumes Host completions at boundaries; projects `turn_aborted`; never directly owns implementation Promises or process resources. |
| Session Transcript | Existing records only: accepted, terminal, Host completion, `turn_aborted`, messages. Full content preserved; no new type. |
| ProcessRegistry | Sole owner of OS process control, bounded output buffer, Session/Host cleanup and sandbox resources for `exec`; exposes synchronous in-memory output read for snapshot. It no longer accepts Turns' background handoff. |
| Model Invocation, Smart Reviewer, Provider adapters, Channels | Existing roles; Host completions keep trusted Host origin distinct from user input; content projection shared by Model and Reviewer; Channel presentation does not infer execution state. |

Dependency direction: `Runtime/Session scheduler → Runner → execution framework →
Tool implementation`. Session execution registry is written only by the
framework/supervisor and read by Runner, `tool_ctl` and recovery. Provider
adapters do not observe execution state. Tool implementations do not import
Runtime, Session or scheduler modules. `ProcessRegistry` is used only by `exec`
(and Runtime cleanup), not by the generic framework.

## 5. Public and structural contracts

### 5.1 Tool registration

```ts
interface ToolCapabilities {
  /** Model may use Host control.yieldAfterMs and the execution may outlive its Turn. */
  readonly yield?: boolean;
  /** Declares bounded in-memory snapshot content and what it represents. */
  readonly snapshot?: { readonly represents: string };
}

interface Tool {
  // Existing identity, description, business inputSchema and execute remain.
  readonly capabilities?: ToolCapabilities;
}

type ToolSnapshotProvider = () => string | undefined;

interface ToolExecutionContext {
  // Existing identity, signal and authorize remain; reportActivity is removed.
  registerSnapshot(provider: ToolSnapshotProvider): void;
}
```

- `snapshot.represents` is a non-empty author sentence naming the content
  (for `exec`: recent combined stdout/stderr still held in memory).
- Author schema describes business input only; it does not define, permit or
  reject Host scheduling fields. On a Tool declaring Yield, the top-level
  `control` key in raw Model call arguments always belongs to the Host,
  whether the author schema omits it, declares it, or uses any
  `additionalProperties`. Registration does not inspect author business
  schemas to decide Host control rules. An author-declared `control` property
  can only describe business data after Host extraction (for example supplied
  by a before-Hook); the Model-facing projection exposes the Host field under
  that name, never a second business field. If the Model must directly supply
  business `control` at top level, the Tool cannot declare Yield. For
  non-Yield Tools, `control` has no Host meaning and is ordinary business
  data under the author schema.
- Registration field names above are the proposed final names. Extension API
  exports `ToolCapabilities`, `ToolSnapshotProvider` and updated `Tool` /
  `ToolExecutionContext`; executable output shape is otherwise unchanged.
- `registerSnapshot` is valid only while the execution is nonterminal. The
  latest registration replaces any earlier one; calls after settlement have no
  effect. The provider is memory-only, synchronous, side-effect free and
  returns `undefined` when no content exists at this point.

### 5.2 Model-facing projection and validation

For every registry snapshot, `visibleDefinitions` returns:

- Non-Yield Tool without `snapshot`: the author definition unchanged.
- Yield-capable Tool: the Model-facing wire schema projects the business
  schema together with one optional Host field `control`. Other business
  properties and their `required` constraints remain. The business schema is
  not the validator for this wire object, and its `additionalProperties` never
  applies to the Host field. Only the Host projection exposes `control`; any
  author declaration for that name, including a business requirement, remains
  only in the author business validator and is never satisfied by the Host
  field. The Host-owned schema is:

```json
{
  "type": "object",
  "description": "Host scheduling control. Not business input.",
  "properties": {
    "yieldAfterMs": {
      "type": "integer",
      "minimum": 0,
      "maximum": 3600000,
      "description": "Initial wait before the Host may return control; omit for 300000 ms; 0 requests earliest Yield."
    }
  },
  "additionalProperties": false
}
```

- The description is the author description followed by Host-generated,
  Provider-neutral guidance: the accepted receipt and `executionId`, optional
  cross-Turn continuation, one Host completion on terminal outcome, and how to
  use `tool_ctl` `snapshot`/`abort`. The Yield/continuation guidance states that
  this behavior applies only to a Root Turn; in a delegated Child Session the
  call waits for its terminal result. This is Model guidance only, with no
  per-agent schema branch. When `capabilities.snapshot` is declared (with or
  without Yield), append one sentence stating that `tool_ctl` `snapshot` may
  return bounded in-memory content representing `snapshot.represents`. No
  generated text is added for other Tools.
- Generation occurs once per built snapshot; author `Tool` objects and schemas
  are frozen/not mutated. Provider encoders continue to send `inputSchema`
  unchanged (`input_schema` for Messages, `parameters` for Chat Completions and
  Responses); no Provider branch exists.
- Author business validator is compiled from the author schema only and is
  invoked only on the business object, never on the raw wire object. For a
  Yield-capable Tool, the Host handles its raw Model input before Hooks and
  independently of the author schema:
  1. raw input must be a JSON object in existing decode rules;
  2. if a top-level `control` property is present, it must satisfy 5.3;
     otherwise the call receives an immediate paired `invalid_input` result
     naming the control error and no Hook, approval, execution ID or start
     occurs;
  3. `control` is removed and never reaches before-Hooks, business validation,
     authorization facts, policy, `tool_execute`, execution record input or
     Smart Reviewer operation/decision facts derived from business input.
     Raw Provider arguments are a separate, untrusted representation: the
     existing `tool_call_requested` event and UI/trace presentation may include
     raw `control`, and a Reviewer's bounded raw transcript history may contain
     historical arguments including it. Neither presentation nor historical
     text interprets it as Host control or authority, and no cross-layer
     historical scrubber is promised. Only the raw Model top-level field is
     extracted; raw text later read from history or added by a Hook is never
     re-extracted.
- Existing before-Hook transformation and validation then apply to the business
  object. Only the raw Model-supplied `control` is Host control. If a Hook adds
  or modifies a `control` key after extraction, it is ordinary business input
  governed by the author schema and implementation, not a Host scheduling
  field, and is never extracted again.
- The persisted Assistant message keeps the raw Tool Call input exactly as
  emitted, including `control`, because it is the Provider's own history.
  Historical flat inputs and inputs to non-Yield Tools are never revalidated
  against a generated schema.

### 5.3 Control values

- Valid `yieldAfterMs`: integer 0..3,600,000 inclusive. Omit → 300,000 ms
  initial wait. Zero → immediate Yield eligibility at invocation. Fractional,
  negative, > 3,600,000, string, `null`, or non-finite values are invalid.
- Empty `control: {}` is valid and uses the default wait. Any other property in
  `control` is invalid.
- `control` has no effect on authorization, approval, `exec` command/cwd/env,
  Tool policy or total deadline. It never extends the 60-minute total deadline
  and never creates capacity.

### 5.4 Host completion and terminal vocabulary

```ts
type HostCompletionStatus = 'success' | 'failed' | 'aborted' | 'outcome_unknown';

interface HostCompletion {
  readonly executionId: string;
  readonly toolName: string;
  readonly status: HostCompletionStatus;
  readonly content: string;
  readonly reason?: string; // preserved terminal reason when present
}
```

- `status` equals the persisted terminal outcome without folding. `reason` is
  copied from the terminal fact when present (for example
  `cancellation_grace_expired`, `host_recovery`, `cancelled`,
  `start_interrupted`). No new terminal reason is invented for approval; there
  is no separate approval timer.
- Host completion keeps trusted Host origin and renders through existing
  `renderHostTaskCompletion` semantics (now carrying all four statuses and
  optional reason). Tool content remains untrusted data inside it.
- Existing `host_task_completion` Transcript record and validation remain.
  Its `turnId` is always the ID of the original Turn that accepted the Tool
  Call, including when a later Turn consumes the completion or a Host-origin
  continuation Turn is started from it. The receiving Turn identity and
  placement fields such as `parentId` describe where the completion is
  written; they never replace the accepted Turn ID. The Host obtains the
  original ID from its live execution record or, after restart, the persisted
  accepted fact. No Root context is copied into the queue item for this
  lookup. Validation accepts a historical completion whose terminal is
  `outcome_unknown` and whose stored status is `aborted`; new writes store
  `outcome_unknown`. No rewrite occurs.

### 5.5 `tool_ctl` contract

`tool_ctl` is a reserved Host-provided Tool name; contribution registration of
the same name is rejected. It is accepted and executed through the common
framework, receives an `executionId` and follows accepted/receipt/Host
completion pairing like any Tool, but is exempt from ordinary execution-slot
reservation and any separate concurrency limit. Its admission never fails for
slot capacity and it never occupies, reserves or releases a slot. It declares
neither Yield nor snapshot content. It is not implicitly removed by Subagent
profile filtering; the ordinary deny-only Application Tool policy applies to it
as to every Tool.

Portable input schema (flat because portable schemas have no `oneOf`):

```json
{
  "type": "object",
  "properties": {
    "op": { "type": "string", "enum": ["abort", "snapshot", "list"] },
    "executionIds": {
      "type": "array", "minItems": 1, "maxItems": 64, "uniqueItems": true,
      "items": { "type": "string", "minLength": 1, "maxLength": 256 }
    },
    "executionId": { "type": "string", "minLength": 1, "maxLength": 256 }
  },
  "required": ["op"],
  "additionalProperties": false
}
```

The Host validates cross-field constraints at `tool_ctl` admission, before
submitting it to the common execution framework and before any lookup:

- `op: "abort"` requires `executionIds` and forbids `executionId`.
- `op: "snapshot"` requires `executionId` and forbids `executionIds`.
- `op: "list"` forbids both ID fields.
- Violations (including duplicates, empty list or wrong field) are returned
  immediately as a paired `invalid_input` result. They create no execution ID,
  start no `tool_ctl` execution or lookup and return no per-ID error. This
  conditional validation is Host-owned; the portable schema stays flat and no
  generic conditional or `oneOf` schema support is added.

Success content is one JSON object encoded as text:

```ts
interface AbortResult {
  readonly notAccepted: ReadonlyArray<{
    readonly executionId: string;
    readonly reason: 'unavailable' | 'internal_error';
  }>;
}

interface SnapshotResult {
  readonly executionId: string;
  readonly status: 'active' | 'waiting_approval' | 'success' | 'failed' | 'aborted' | 'outcome_unknown';
  readonly content?: string;
  readonly contentTruncated?: true;
  readonly contentError?: string;
}

interface ListResult {
  readonly executions: ReadonlyArray<{
    readonly executionId: string;
    readonly toolName: string;
    readonly status: 'active' | 'waiting_approval';
  }>;
}
```

**abort**

- Looks up each ID only in the caller's Session execution registry.
- Already terminal (including terminal persistence/handoff in progress) or
  already having a cancellation request: treated as accepted/no-op; omitted
  from `notAccepted`.
- Live execution: Host synchronously records the cancellation request on that
  execution and delivers the existing execution signal/reason to its
  implementation. Acceptance is returned without awaiting termination.
  Requests are dispatched independently and concurrently; acceptance or failure
  for one ID never prevents another. Cancellation requests are idempotent; a
  later `abort` for the same live ID is accepted again.
- Missing, retired, foreign-Session, wrong-Session or never-existent ID:
  `reason: 'unavailable'`, indistinguishable. An unexpected failure while
  accepting an otherwise addressable ID: `reason: 'internal_error'`.
- `notAccepted` order follows request array order. Empty array means every ID
  was live-accepted, already cancelling, or already terminal.
- An abort request cannot undo side effects, cannot change a persisted
  terminal result and is not proof of termination.

**snapshot**

- Read-only: never consumes result, marks delivery, cancels, requests Yield,
  alters deadline, wakes an Agent or creates a queue item.
- `waiting_approval` iff the execution is nonterminal and at least one of its
  authorization requests is currently awaiting an explicit user decision.
  During automatic policy/Smart evaluation or filesystem checks the status is
  `active`. Startup, implementation running, background continuation and
  cancellation requested/grace all project `active`. There is no separate
  `cancelling` status.
- Terminal status is available while the terminal record remains addressable
  in the Session registry, including while its completion is pending handoff
  or queued. It matches `success | failed | aborted | outcome_unknown`. Once
  the completion is delivered/claimed into Model input or dropped and the
  record retires, the ID is unavailable; no separate terminal-query retention
  is added. Unavailable IDs produce a failed Tool result with JSON content
  `{ executionId, reason: "unavailable" }`, regardless of why the ID is unavailable.
- While the execution is nonterminal, content is obtained by invoking the
  registered provider synchronously in memory. No provider registration or
  `undefined` return: omit `content`; omitting error fields means no content
  was available, not an error. Provider throws or returns a value other than
  string/undefined: omit `content`, set `contentError` to a bounded Host
  diagnostic string; status is still returned. Never present a failure as
  absent content. At settlement the provider is no longer called; any content
  on a terminal read is only a self-contained bounded copy captured before
  the admitting generation was released. Without such a copy, terminal status
  has no content and no content error.

### 5.6 Snapshot content bound

- Let `raw` be the provider's returned string. If `raw.length <= 15000` UTF-16
  code units, return `raw` unchanged and omit `contentTruncated`.
- Otherwise return `contentTruncated: true` and content
  `head + marker + tail`, where:
  - `head` is the longest prefix of at most 10,000 code units that does not
    end in a high surrogate (a trailing high surrogate is dropped);
  - `tail` is the longest suffix of at most 5,000 code units that does not
    begin with a low surrogate (a leading low surrogate is dropped);
  - `marker` is one Host-owned constant text explicitly stating that the Host
    truncated snapshot content; it is not Tool output;
  - if `head.length + marker.length + tail.length` exceeds 15,000, remove
    leading code units from `tail` without splitting a surrogate pair until
    the total including marker is at most 15,000.
- The Host call and returned object are synchronous; there is no callback
  timeout because a blocking same-process callback cannot be interrupted. A
  Tool that violates the memory-only rule is an implementation defect outside
  Host containment.

### 5.7 `exec` business input and authorization facts

New business schema is the only accepted input; `additionalProperties` is
false:

```ts
interface ExecInput {
  readonly command: string; // non-empty trimmed command
  readonly cwd?: string;    // resolves relative to Agent Home as today
  readonly env?: Readonly<Record<string, string>>;
}
```

- `timeout`, `yieldMs`, `background` and any other unknown key are ordinary
  `invalid_input` before authorization or start; no aliases or warnings-only.
- `exec` declares `capabilities: { yield: true, snapshot: { represents: "recent stdout/stderr retained in memory" } }`.
- New authorization fact shape:

```ts
interface ExecAuthorizationOperation {
  readonly action: 'exec';
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}
```

  `mode`, `yieldMs` and `timeoutMs` no longer exist on new facts. The Tool
  submits the same facts derived from its captured business input; Smart
  approval validates exact equality against actual captured input as today.
- Live authorization capture, new Transcript writes, and Transcript reads
  accept only the flat `exec` authorization fact. A record using the former
  `foreground`/`background`/`yield` variants fails Transcript validation.
  This owner decision supersedes ADR-040's read tolerance for these facts
  only. The implementation does not delete or migrate existing data.
- Approval/Reviewer invocation input is the Host-control-free effective
  business input. The Smart Reviewer environment fields (shell, cwd, resource
  constraints) and operation facts otherwise remain unchanged.

## 6. Behavior and invariants

### 6.1 Admission, initial wait and Yield decision

1. Existing decode, Resolution, ordered before-Hook stage, policy/approval
   preconditions and framework admission remain. Host `control` is handled per
   5.2 before Hooks. An admission rejection still pairs an immediate result to
   the original call and creates no `executionId`.
2. Successful admission persists accepted ownership and reserves an ordinary
   execution slot for every Tool except exempt `tool_ctl`; failure to reserve
   yields existing immediate `unavailable` regardless of `control`.
3. The implementation Promise is invoked once with business input. The
   initial wait timer begins immediately and runs continuously, including time
   in authorization evaluation, user approval wait, startup or work.
4. Effective wait is default 300,000 ms, or explicit `yieldAfterMs`.
5. A completion before the implementation can Yield (including during initial
   wait) is a normal terminal outcome and Host completion; it never yields.
6. "Yield-eligible" means all are true: Tool declares Yield; execution was
   started by a Root Turn (`subagentDepth === 0`); effective wait has elapsed
   since invocation; the implementation Promise has not settled; the execution
   is not cancelling; no authorization request of this execution is in flight
   (either automatic evaluation or explicit user approval).
7. While the wait elapses the Runner continues waiting. At the moment it has
   elapsed and whenever a blocking authorization request later settles, the
   Host re-evaluates eligibility. If eligible, the execution becomes yielded:
   the initial wait ends, the Turn may finish normally, and the execution
   remains supervised by the Session with the same `executionId`, slot,
   implementation Promise and total deadline. No new execution record or
   status transition visible as a terminal event occurs.
8. If an execution is `waiting_approval` when the wait elapses, it never
   Yields while approval is pending. The Runner keeps waiting within the
   initiating Turn. Once approval settles:
   - denied/failed/aborted: the Tool settles or rejects normally; no Yield;
   - approved and work still running: if the wait already elapsed, it is now
     Yield-eligible at once (so `yieldAfterMs: 0` on a long-lived command in
     manual mode returns control once the user approves and the command keeps
     running); otherwise it continues until the remaining wait elapses.
9. Authorization requests are allowed only before Yield. After an execution
   has yielded, a further `authorize` request rejects with existing
   `ToolAuthorizationError` code `approval_unavailable` and does not create an
   approval request. Yield-capable Tools must therefore request all approvals
   before they can Yield. `exec` authorizes before starting the command.
10. If the wait elapses while the execution is not Yield-eligible for a
    reason other than in-flight authorization (for example it is already
    requesting cancellation, or it is a Child execution), the Runner simply
    continues waiting for terminal settlement under the total deadline; there
    is no periodic retry or later automatic Yield. A non-Yield Tool's wait is
    the existing completion boundary and `control` is not accepted. A timer
    cannot fire during a synchronous startup call; if the Tool yields its
    thread start without an authorization request, eligibility follows 6.

### 6.2 Turn boundaries, accepted receipts and steering

- Existing Provider pairing barrier and accepted receipt protocol are
  unchanged. `accepted + executionId` closes the original Tool Call; terminal
  outcome is one Host completion, never a second result. Accepted receipt does
  not mean the execution has yielded or can outlive its Turn.
- Runner normally continues to the next serialized Model call after pairing;
  while any admitted execution of this Turn is nonterminal and not Yielded, the
  normal boundary waits for it. Yielded executions do not hold their
  initiating Turn open.
- Existing steering in an ordinary Turn can still provide an earlier serialized
  Model call during Tool waiting and is not itself Yield or cancellation. A
  Host-origin Turn claims no Channel user steering (6.4). UI output alone never
  triggers a Model call.
- If steering already caused a Model response after the accepted receipt, a
  later Yield alone triggers no additional Model call; the Turn may end when
  no other Turn-owned work remains. Admission errors, including zero-wait slot
  unavailable, follow existing Model-call boundaries.
- Yield is not a separate Model-facing notification and creates no synthetic
  message to the Model.
- **Turn-local after-observation is not detached:** existing bounded
  `afterToolCall` observers run only when the original Runner is still active
  and observes that terminal outcome under that original Turn. Yielding does
  not move an observer into a background execution or a later receiving Turn.
  Settlement after that Runner/Turn has released its observation point,
  deferred consumption by steering or a continuation Turn, and dropped
  notifications do not invoke or replay `afterToolCall`. Ordinary Tool calls
  and terminal outcomes observed in their own Turn keep existing observer
  ordering, bounds and failure isolation. This adds no captured Hook
  projection, detached Hook execution or audit backfill.

### 6.3 Host completion handoff and Session queue

- Every accepted execution has exactly one terminal fact persisted before any
  delivery. The Session execution registry owns completion delivery state.
- **Direct consumption by the still-waiting initiating Turn:** when an
  execution settles while the Runner that started it is still waiting for that
  execution in the same Turn, the terminal event is consumed by that wait as
  today and recorded as an ordinary Host completion for that Turn. It is
  claimed and cannot later be dropped by Root Abort.
- **All other completions:** a terminal completion not consumable by the
  currently waiting initiating Runner (including any execution that yielded
  and settled after its Turn ended, or an earlier-Turn execution settling during
  a later active Turn) is enqueued as a `QueuedHostMessage` in the owning
  Session's FIFO. Enqueue and direct claim are mutually exclusive in one
  synchronous decision.
- `QueuedHostMessage` carries only the Host completion
  identity/status/content/reason and owning Session. It is not a
  `QueuedUserMessage` and has no Channel `requestId`, client request gate or
  `user_message_bound` event. It carries no old authorization context,
  steering, model choice or approval route for a new Turn.
- FIFO is one ordered queue of both variants. Claim and dispatch logic is shared:
  - The active ordinary Turn may claim eligible items at its existing two
    boundaries: normal Model-call boundary and while waiting for Tool results.
    Claiming a Host item there is ordered steering with Host origin; a claimed
    Host completion is appended to Model input after steering already claimed
    by that Turn and before later claimed steering. It does not cancel the
    waited Tool and does not interrupt an in-flight Model call.
  - A Host-origin continuation Turn has no `userAuthorization` and no Channel
    steering source. It may claim only Host items at those boundaries, never a
    queued Channel user item. Strict FIFO applies: any queued user item at the
    head blocks Host items behind it for that claim and remains for a later
    ordinary Turn. Newly arriving user input therefore neither steers nor
    authorizes an already-active Host-origin Turn. Root Abort can interrupt
    that Turn, but it clears all unclaimed queue items including the queued
    user message; it does not deliver that message. The user must resend it
    after Abort if still desired. No Host-origin steering source is added.
  - Host items are always Provider-compatible. Contiguous compatible prefix is
    claimed as today; an earlier incompatible user item (for example an image
    message on a non-image Model) still blocks later items, including Host
    items, for that active claim. No priority, skip or reorder exists.
  - Host items are consumable regardless of `agents.steeringEnabled`; that
    setting gates Channel user steering only. Wake notification for a pending
    Host item is delivered to the active Runner at Tool-wait boundaries even
    when user steering is disabled.
  - At the final boundary with no outstanding Turn-owned work, the Runner
    claims any eligible queued Host items before considering the Turn complete
    (Host items always compatible; a blocked incompatible user head remains
    queued as today).
- **Idle start of a Host continuation Turn:** if the Session has no active
  Turn and the next FIFO item is a Host completion (for example after
  releasing a Turn that yielded work), the normal scheduler reserves the
  Session and starts one Host-origin continuation Root Turn through the same
  Runner, Session lock and FIFO from that item. Enqueue on an idle, unreserved
  Session invokes the same normal start path; there is no independent wake
  policy, polling, second Agent loop or parallel Turn. If a user item is ahead
  in FIFO, it starts its ordinary Turn instead and the Host completion is
  consumed at that Turn's boundaries.
- Consumed Host items are projected as Host completions with Host origin, never
  as user instructions, user authorization or a second Provider Tool Result.
- **Convergence/handoff ordering invariant:** when the initiating Turn is about
  to release the Session (no active Turn) and a completion of its execution
  will require another Turn, the Registry must hand the completion to the
  scheduler and enqueue it before or atomically with the Session release. The
  scheduler's release hook must observe either a still-busy Session or a queued
  item; there must be no interleaving where an external observer concludes no
  work exists and the queue remains empty. Handoff failure is reported as a
  Turn/scheduling failure, never as clean convergence. An execution whose
  implementation already settled is not reported as running to force this
  ordering; pending handoff is represented as delivery work, not as a live
  execution.
- If a Root Runner releases with unclaimed terminal events still in its
  Turn-local framework queue, it hands them to the same Session FIFO before
  release, without invoking or replaying `afterToolCall`. A failed or
  unavailable handoff retires registry delivery ownership for later recovery
  and is reported along with any existing Turn or drain failure. Child
  execution delivery is unchanged.
- **Session outstanding work and deletion:** a Session is not idle while it
  has an active Turn, queued user or Host items, or any accepted execution whose
  terminal handling has not finished. Outstanding work includes a nonterminal
  execution (including one waiting for approval) and an execution whose
  implementation settled but whose terminal persistence or completion handoff
  is still in progress. This is one authoritative condition, not a sample of
  process liveness. Existing idle-gated deletion returns `SESSION_BUSY` while
  such work exists; it does not terminate or discard the live work. Once the
  work is handed off or dropped and the queue is empty, existing delete cleanup
  remains authoritative for residual processes and persistence; no live
  execution can then persist a terminal fact or enqueue into the deleted
  Session. No completion is promised for a deleted Session, and no new deleting
  or quiescence state is introduced. Host shutdown uses the same outstanding
  execution scope plus terminal convergence rules below.

### 6.4 Host-origin continuation Turn

A Host-origin continuation Turn is a top-level Root Turn triggered by a Host
completion, not by a user message. It reuses the same AgentRunner, one active
Session Turn lock and FIFO; it adds only a distinct Turn origin and input path.

- The Turn has a Runtime-generated `turnId` and internal Host-origin request
  identity for the existing Turn event/cancellation plumbing. It is not a
  Channel request, is not registered as a user request gate, and does not
  represent or synthesize a user message. Nothing in existing user-message
  persistence appends this input as `role:'user'`; the explicit Host-origin
  input path supplies Host completion context to the Runner. Turn events may
  identify Host origin; they must not present the continuation as a
  user-authored message.
- It has no `userAuthorization`. The originating user request, claimed
  steering and old approval route are neither copied nor bound to the new
  Turn. They remain ordinary history only, subject to normal retention and
  Compaction. The new Turn selects current model, policy, snapshot and channel
  state when it starts; no old Runtime generation pin is retained.
- The Host completion is input context and a trusted lifecycle notification,
  not a user request or authorization. The Model's subsequent output and Tool
  proposals are untrusted model intent. A Host-origin continuation is still a
  Root Turn and uses the ordinary Yield eligibility rule. Its Model may start
  new Yield-capable executions, whose completions may start further
  Host-origin continuations. Such a chain is intended, with no implicit round
  cap or Host-origin Yield exception. Authorization-gated operations still
  fail `approval_unavailable`; existing Root Abort and Model-facing
  `tool_ctl` cancellation scopes are unchanged.
- A Tool operation that requires user authorization or approval in this Turn
  fails with existing `approval_unavailable`; Smart or human approval is not
  invoked under stale user intent and no old route is used. Executions already
  approved keep their own lifecycle and do not re-request approval after Yield.
  Operations that do not require user authorization proceed normally under
  current policy.
- Queued Channel user steering is not claimed by this Turn; it waits in FIFO
  for an ordinary Turn as 6.3 describes. Even if a Host-origin Turn is the
  active attempt that runs per-attempt recovery, that recovery is governed by
  the same no-user-authority contract. Recovery does not independently start a
  separate Turn.
- This contract does not change Child Turn origins or add Child continuation
  Turns; existing nested Child behavior remains separate.

### 6.5 User authority and Smart Reviewer context

- No execution retains a `userAuthorization`, claimed-steering list or
  approval-route reference after its initiating Root Turn ends. Authorization
  during a live Tool Call is checked as today while that Turn owns the work;
  after Yield no further authorization request is accepted (6.1).
- A Host-origin continuation Turn never occupies the trusted user-message
  slot with an LLM message. Original user intent is ordinary historical
  evidence; the current proposed Tool Call and any model rationale stay in the
  invocation/model-output side as untrusted context. No new Reviewer-specific
  context-transfer or replay mechanism is introduced.
- Smart Reviewer and human approval in an ordinary Turn continue to use that
  Turn's own trusted user authorization. Smart rules may read existing history
  as today, but old user intent does not grant current authority.

### 6.6 Root Abort and `turn_aborted`

- Root Abort (`abortTurn(sessionId)`):
  - signals the active Turn's abort controller (existing semantics);
  - clears all currently unclaimed FIFO items for the Session, user and Host
    variants. User items settle request gates with existing cancellation reason
    as today; Host items are dropped in memory without delivery;
  - requests cancellation of live executions initiated by that active Turn,
    including already yielded ones. It never cancels executions started by
    earlier Turns. Because execution ownership is Session-wide, cancellation
    dispatch uses the execution's originating Turn identity, not simply "all
    Session executions";
  - returns synchronously with existing `{ aborted, dropped }` shape where
    `dropped` counts all unclaimed removed items; remains non-throwing.
- Claim/enqueue/drop order within the running Runtime is one synchronous
  JavaScript turn: an item claimed before Abort is owned by the Turn and not
  dropped; enqueued after Abort follows normal scheduling. Dropping a Host item
  never changes terminal outcome or deletes persisted terminal/Transcript facts.
- Dropped Host notifications are not replayed by this Runtime. Dropping records
  a process-local suppression marker by terminal execution identity; later
  attempt recovery in the same Runtime consults it and does not reconstruct the
  dropped notification. The marker is not persisted. No discard state is
  persisted. After a Host restart, existing recovery that materializes
  a completion from a terminal fact without delivered completion may produce
  that notification again: a notification dropped or queued before the crash
  can be delivered once after recovery; repeated crashes may repeat this. This
  is accepted, not a bug.
- Abort is not a paused state. Later user messages and later Host completions
  (including outcomes produced by the cancelled work or by earlier-Turn yielded
  work finishing afterward) enqueue and schedule normally; a Host completion
  may start another Turn. Abort itself requests no Model call.
- Every active-Turn Abort path persists the existing structural
  `turn_aborted` record for that Turn at most once. This includes Abort during
  Model streaming/partial response, during Tool wait or approval waiting,
  between Tool rounds, while a Host-origin Turn is active, and a Turn signalled
  before start. Existing `drainToolFrameworkAfterAbort`-only coverage is
  extended; persistence is attempted on all paths before the aborted Turn
  result is published. Failure is surfaced through existing error reporting/log
  while Abort stays non-throwing.
- If a Root Turn's own signal interrupts Runtime preparation before the Runner
  starts, Runtime persists the same abort fact and publishes the normal
  `run_start` / aborted `run_end` pair through Channel fanout without invoking
  the Runner. The Root Abort controller is registered before `turn_start`,
  so a synchronous subscriber can cancel before preparation begins.
  Unrelated preparation failures remain failures, and a late cancellation
  cannot replace an already sealed public outcome.
- `turn_aborted` is projected into history for subsequent Model calls as a
  trusted Host indication that the named earlier Turn was aborted. It states
  only the interruption: no cause, no claim that Tools stopped, no side-effect
  rollback, and never user authorization. Normal history retention, replay and
  Compaction rules apply to this projected fact; it is omitted or summarized
  under Compaction like other historical context, not pinned as undelivered
  steering. It never suppresses/reconstructs Host completions.

### 6.7 Deadline, cancellation, unknown outcome and quarantine

- Total deadline: 60 minutes from implementation invocation, immutable across
  Yield, new Turns, steering, snapshot, abort acceptance or restart recovery
  only as existing persisted facts allow. Expiry requests cancellation with
  existing reason `total_timeout`; it is a request, not proof.
- Inactivity deadline and `reportActivity()` are removed from framework,
  ToolExecutionContext, Task delegation activity plumbing and Tools; silence
  and output neither fail nor extend. 10-second cancellation grace and existing
  `TOOL_CANCELLATION_GRACE_MS` behavior remain; non-cooperative Tool keeps
  occupying its slot and quarantines with `outcome_unknown` after grace as
  ADR-018 defines. The Session registry records the terminal
  `outcome_unknown` fact; quarantine continues to hold the slot until real
  settlement or Host exit and late settlement cannot deliver a second outcome.
- A real terminal result wins any cancellation/Abort race. Requested
  cancellation leaves status `active` (never a separate terminal); settlement
  may be success/failed/aborted/outcome_unknown truthfully.
- `exec` currently maps spawn timeout/error/abort to process control; migration
  keeps existing process termination and reports failures through normal Tool
  outcome. Non-zero exit remains Tool `failed` as today. Actual process exit
  after Yield produces exactly one Host completion.
- A Tool that ignores signal or a remote service unreachable remains outside
  termination guarantee; no cancellation claim may be synthesized from
  elapsed time or acceptance.

### 6.8 Snapshot and completion content projection

- `snapshot` content bound is exactly 5.6. It is independent from Yield and
  read on demand only. Snapshot does not wake an idle Session and does not
  create automatic progress updates. Accepted receipts follow ordinary Session
  history and Compaction, with no special retention; if the Model no longer
  sees an execution ID it relies on Host completion.
- Transcript stores full terminal fact content and full Host completion
  content. Never truncate actual Tool operation, user request or user steering.
- When supplying completion content to the main Model and Smart Reviewer, use
  the existing Tool Result projection rule with the existing configured
  `toolResultHeadChars`/`toolResultTailChars` (defaults 10,000 and 5,000 UTF-16
  code units) only when both configured limits are nonzero: keep head and tail
  with existing explicit truncation marker. Preserve `executionId`, Tool name,
  status and terminal `reason` outside the projected text. Both consumers use
  the same projected result and truncation indication; a truncated result is
  incomplete evidence and neither may assume omitted content was inspected. No
  new setting is introduced.
- If required Smart Reviewer context still exceeds capacity after existing
  rules, reuse review-failure/human approval path; do not silently drop
  steering or auto-approve on incomplete facts; if human approval is
  unavailable return `approval_unavailable`. Existing bounded Reviewer history
  window for historical Tool data remains; it is not rewritten by this change.
  In an ordinary Turn, the current user authorization request and claimed
  steering are already supplied separately from bounded history. A Host-origin
  continuation Turn has no user authorization and no seeded old steering; its
  original user request remains only ordinary history under the same window.
  Claiming new steering in an ordinary Turn still changes the authorization
  context identity so an in-flight Reviewer result based on older context
  cannot be released.

### 6.9 `exec` lifecycle and `ProcessRegistry`

- `exec` runs under common Session-owned lifecycle from start until process
  exit; no separate foreground path, yield race, background-visible promotion or
  handoff. Implementation creates/registers managed process record, awaits
  spawn, streams combined stdout/stderr in observed order to bounded memory,
  settles on exit/error/cancel. Old `timeout` seconds and default 30-second
  foreground deadline are removed; only Host 60-minute total and cancellation
  grace apply. The command is not killed/aborted by inactivity.
- Both the ordinary and Sandbox command runners forward stdout/stderr as it
  arrives and return process exit information, without accumulating a
  separate output buffer. `ProcessRegistry` is the sole owner of captured
  output. `exec` reads from the same bounded buffer for live snapshots and
  takes the final output from it at process settlement, before terminal
  retention can evict the record. Process-tree termination and Sandbox
  resource cleanup keep their existing ownership and behavior.
- If the Host has requested cancellation and the command runner confirms
  cancellation, `exec` uses an internal cancellation result to preserve the
  captured output in the Host's `aborted` terminal fact. This adds no public
  Tool output variant and does not change how other Tools report
  cancellation. A cancellation request is not confirmation. The runner must
  confirm that startup stopped before launching a command or that the
  command exited following cancellation. A failure to observe process exit
  is not itself a confirmed command failure. An already-observed normal
  exit or an independent confirmed process failure keeps its original
  outcome. If no terminal outcome is confirmed by the Host's grace deadline,
  the existing `outcome_unknown` behavior applies and a late result does not
  replace it. Independently of the Host outcome, `ProcessRegistry` retains
  any resources whose release has not been confirmed for existing cleanup.
- `ProcessRegistry` invariants preserved: `MAX_ACTIVE_MANAGED_PROCESSES = 8`
  active managed process bound, newest 1 MiB combined output with existing
  truncation marker, 32 retained terminal records, Session ownership checks,
  cleanup on Session delete, bounded Host shutdown cleanup, sandbox controls.
  These are process-management limits; they do not replace or duplicate
  execution slots. If registry capacity is exhausted when starting a managed
  process, `exec` fails as today with its capacity error; that is independent
  from ordinary execution-slot admission and reported as Tool failure, not
  `tool_ctl.notAccepted`.
- `exec` snapshot provider synchronously reads the registry's current in-memory
  bounded output for its own record and returns `undefined` if record/output
  not yet available; provider never performs I/O. Host applies 5.6 bound. With
  output up to 1 MiB, Model sees bounded recent head/tail snapshot, not
  terminal-log query. Completion carries actual final output (full in
  Transcript; Model/Reviewer projection per 6.8).
- Removing the `process` Tool removes its registration, Model-facing
  description, `ProcessToolInput`, tests for that Tool and `processEnabled`
  option from Environment contribution and Runtime builtin Tool options.
  Background-visible listing/status/log/kill operations no longer exist for the
  Model; `tool_ctl` abort is the targeted stop request. Underlying process
  termination, cleanup/sandbox resource behavior stays. Existing explicit old
  `process` calls receive ordinary unknown-Tool pairing; no alias.
- Obsolete background handoff/visibility helpers of ProcessRegistry may be
  removed with their tests; retained record/control internals are those needed
  for `exec` supervision, cleanup and bounded output. No new generic process
  lifecycle is introduced.

### 6.10 Recovery

- Existing startup/attempt recovery in Runner runs each attempt including
  Compaction retries. Before applying persisted lifecycle recovery it consults
  the Session execution registry for this Runtime:
  - skip any accepted execution still supervised (nonterminal or terminal
    persistence/handoff in progress) even if no terminal record exists yet; do
    not synthesize `outcome_unknown` and do not bypass queue/handoff;
  - skip any terminal execution whose completion is already owned by the
    live registry/queue, or whose notification was dropped by Root Abort in
    this Runtime (process-local suppression marker);
  - for an accepted execution with no live supervisor (for example after Host
    restart) follow existing recovery: synthesize persisted terminal
    `outcome_unknown` with `host_recovery`, then materialize Host completion.
- Recovery materializes completion for every terminal fact without a persisted
  delivered completion except notifications still live or suppressed above, as
  today. It may consequently redeliver a notification queued in memory before
  restart (6.3). Recovery runs only within an existing Runner attempt (the
  next Turn, a retry or Compaction), never as an idle-Session background scan.
  The triggering attempt is already active and keeps its own origin: an
  ordinary Turn retains its authority, a Host-origin Turn remains without
  user authority. Materialized completion enters that attempt through the
  existing Host-completion projection/input path and does not independently
  start another Turn. Recovery never fabricates a user message or user
  authorization.
- Recovery never replays execution side effects, never mutates a real terminal
  fact, never maps `outcome_unknown` completion status to `aborted` for new
  writes and never turns a completion into a second Provider Tool Result for
  accepted calls. Persistence failures surfaced explicitly; legacy tolerance is
  read-only.

### 6.11 Turn-end background presentation

- When a Root Turn ends and its Session owns at least one nonterminal
  execution, Root presentation exposes that fact and a live count of all the
  Session's currently nonterminal executions (`active` or `waiting_approval`;
  yielded background work is `active`). Count at emission is computed from
  current registry state. It is live presentation only: not persisted, not a
  historical tally, not replayed after restart, not sent to Model and not a
  resume mechanism. Terminal executions whose handoff is pending do not count
  as running. Re-presenting later follows ordinary live state, not a stored
  snapshot.
- Runtime emits a Root-only `background_executions` presentation event with
  `sessionId`, `turnId`, `requestId`, and a positive `count` after the Root
  terminal gate is sealed. This applies to completion, Abort, failure, and
  shutdown nonconvergence; no event is emitted for a zero count. The event uses
  the Root's existing Channel fanout and terminal-delivery accounting. CLI and
  WebSocket present the count as a transient observation at Turn end.

## 7. Lifecycle and resource ownership

- **Record creation:** admission creates one process-local execution record
  with `executionId`, owning Session ID, originating Root Turn ID and depth,
  Tool name, Host-removed business input, capability snapshot, implementation
  handle, deadline, slot lease (unless exempt), authorization in-flight
  tracking and snapshot provider slot. The live record also retains the
  originating Turn's resolved `providerId` and `modelId` for idle Host
  continuation only. It retains no Root context, Provider instance,
  authorization object or approval route. The model reference is not written
  to the Transcript.
- **Supervision:** registry entry lives in Session registry, not Turn-local
  registry. Framework uses it for implementation settlement and cancellation;
  quarantine moves slot lease to Runtime quarantine retaining registry terminal
  `outcome_unknown` fact and late-settlement isolation.
- **Settlement:** terminal candidate freezes; terminal fact appended before
  delivery. Slot released according to ADR-018 (settlement, not delivery);
  quarantine keeps until real settlement.
- **Delivery and retirement:** direct claim by waiting initiating Runner or
  enqueue as Host item. Terminal record remains addressable by snapshot/abort
  until its completion is delivered/claimed into Model input or dropped by
  Root Abort; it is then retired from live registry. A Host-origin
  continuation Turn gets its own current context from the Host item and
  current Session state. Runtime looks up the model reference by execution ID
  and resolves it in the current generation. A missing reference or an
  unavailable model fails the idle continuation without falling back to the
  configured default; the persisted terminal fact remains recoverable. An
  already-running Turn that claims the Host item keeps its own model.
  Retirement transfers no earlier Turn context. An execution that settled
  and was discarded without delivery retires after drop. After retirement,
  `tool_ctl` returns unavailable; it is not a history query. A Host item dropped
  by Root Abort retires its addressable execution record but leaves one process-local
  suppression marker for that execution/terminal fact until Host exit, so this
  Runtime's later attempt recovery skips it; the marker is not a discard record.
  Transcript retains all facts under existing retention. ProcessRegistry record
  cleanup on Session
  delete/shutdown unchanged; retiring execution record does not prematurely kill
  process (process already exited at settlement).
- **Runtime generation and bounded cleanup:** an admitted execution holds the
  resource pin of the Runtime generation that admitted it for as long as its
  implementation or terminal handling can still call that generation's Tool
  callbacks or read its resources. This applies equally while yielded and after
  the initiating Turn has ended. The implementation must have settled, the
  snapshot provider must no longer be callable, and any terminal snapshot copy
  must be captured as self-contained bounded data before terminal persistence
  and completion handoff finish and that pin is released. The completion item
  and any later snapshot read carry no generation pin or callable reference to
  the old Tool implementation. Consuming a completion by steering or starting a
  Turn selects the current Runtime generation for that work; no generation
  handoff is designed into the queue. Generation retirement stops new work for
  the retiring generation, requests cancellation of its live execution holders
  and waits within existing bounded retirement rules before stopping its
  contributions. Host shutdown likewise signals and converges live execution
  holders before closing the stores and process resources needed for their
  terminal persistence and handoff. Timeout follows existing residual,
  quarantine and `outcome_unknown` rules; an uncooperative execution is not
  reported as safely released. If execution convergence times out, Session and
  managed-process resources remain retained until Host exit and are reported
  as residuals. Cancellation is still requested, but an uncooperative external
  process is not guaranteed to exit. This resource dependency retains no user
  authorization, steering or approval route and adds no second supervisor.
- **No retained Turn context:** completion delivery, handoff and registry
  retirement transfer no authorization, steering or approval route. Ordinary
  Turn-local references are released by existing Turn cleanup; an accepted
  execution keeps only its own lifecycle facts and handles.

## 8. Failure, Abort, deadline, and concurrency semantics

- Failure taxonomy unchanged for Tool outputs; malformed control invalid_input
  before start; unknown/unavailable tool unchanged; `tool_ctl` malformed input
  invalid_input; notAccepted reasons defined.
- Queue atomicity: enqueue, claim, drop are synchronous mutations of one FIFO
  in Runtime event loop; no await between reading availability and committing.
  Host listener registration for direct-wait claim and enqueue decision made in
  one synchronous settlement callback before yielding to event loop, so an
  Abort/claim cannot observe partial state. Shutdown stops new admissions,
  aborts live signal per existing, waits existing convergence; process cleanup
  bounded retained.
- Root Abort, total deadline cancellation, shutdown reason precedence matches
  existing first-reason-wins cancellation; unknown outcome after grace.
- Concurrency limits: one active Turn per Session; one FIFO; 8 execution slots
  global; `tool_ctl` exempt; process registry bound independent; no per-session
  execution cap. Completed executions awaiting delivery/handoff do not hold
  execution slots; terminal outcomes awaiting delivery/handoff do not count as
  live running.
- Snapshot callback synchronous blocks event loop if implementation violates;
  no timeout or forced interruption promised; event loop blocking outside
  guarantee as ADR-018. It never mutates execution state.
- No approval can remain pending after Yield; if implementation awaits
  authorize after Yield it gets deterministic `approval_unavailable`.

## 9. Security and capabilities

- Host `control` is never business input and cannot authorize, deny, change
  policy/approval rules or bypass Hooks; all authorization facts and Reviewer
  operation/decision inputs constructed for execution are derived from the
  stripped business input. Raw historical Tool arguments shown as untrusted
  transcript history or raw trace/UI are not operation inputs and never grant
  control semantics (5.2). Smart approval validates `exec` facts against actual
  captured input; allow-all still requires actual sandbox as today.
  Mode/allow/deny rules otherwise unchanged.
- `tool_ctl` scope is Host-supplied Session; Model IDs never cross Session.
  Fork copies Transcript history only, never process-local registry entries or
  context refs.
- Host completion is trusted Host origin but its Tool content remains
  untrusted; Host completion is not user authorization. No original request,
  claimed steering or old approval route is seeded into a continuation Turn.
  The original user request is ordinary history only; Host completion never
  becomes a user request, and messages in later Turns never supply
  authorization retroactively for earlier executions. A continuation Turn
  evaluates work under current permission, policy and snapshot state; it has
  no retained old route, generation pin, prior approval or freshness claim.
- Snapshot content bounded and returned as untrusted tool data; callback
  failure visible. Existing credential redaction/checks on Reviewer transcript
  input continue; raw trace/UI retention of `control` makes no confidentiality
  promise and is never treated as trusted scheduling or authorization input.
- No new inbound network, interactive stdin, shell escape or privilege; `exec`
  authorization facts migration must not silently weaken or strengthen
  permission semantics for any command/cwd/env. Removal of `process` and
  background modes must keep cleanup/termination protections.

## 10. Compatibility and migration

- **No aliases:** removed `exec.timeout`, `exec.yieldMs`, `exec.background`
  are explicit validation errors; unknown `control` on non-Yield Tools is
  handled by author schema like any unknown business field (for Tools whose
  schema forbids extras, existing invalid_input). Extension `Tool` authors
  adding new optional `capabilities` and `registerSnapshot` are source
  compatible. Declaring Yield makes raw Model top-level `control` Host-owned
  on that Tool, even if its author schema declares or permits that property;
  that business field is then only reachable after Host extraction, for
  example from a before-Hook. This is a semantic consequence of opting in, not
  a registration error or schema rewrite. A Tool that needs Model-supplied
  top-level business `control` must not declare Yield. `ToolExecutionContext`
  loses `reportActivity`; Tools/extensions that only call it need update to
  ignore activity (source breaking compile error, not runtime shim). No
  compatibility expiry needed because cutover.
- **Configuration/options:** `processEnabled` option removed; callers/tests
  updated. No config.json key for it existed; no silent migration.
- **Transcript compatibility:** existing accepted/terminal/Host completion/
  `turn_aborted` records remain same types. Read tolerance old outcome mapping
  is unchanged. Old `exec` authorization facts are rejected as specified in
  section 5.7; no schema version bump or data rewrite.
  Old `exec` Tool Call envelopes in history replay as stored;
  historical Tool Calls never revalidated under new schema.
- **Process cleanup:** process records that were background-visible from prior
  versions are process-local and never restored after restart; no
  compatibility needed. Within same running process, after cutover all new
  `exec` executions Session-owned; old state not carried across runtime
  update (deployment restart).
- **Rollback:** pre-release revert cutover together. Post-release new
  transcripts `HostCompletion.status='outcome_unknown'` old code that folds
  might reject; rollback requires explicit reader plan; not silently
  reinterpreted. No feature flag.

## 11. Acceptance and validation

The owner accepted ADR-040, this Specification and the Plan at G0 on
2026-12-27; implementation is not yet released. Focused validation per approved
Plan slices, at minimum:

- **Contract/Unit:** Tool registration validation reserved Tool names and
  capabilities, with no rejection based on author business `control` or
  `additionalProperties`; projection immutability per snapshot and
  descriptions for all Tools, including independent Host field overriding any
  author business declaration in the wire projection; portable control schema
  acceptance/rejection table; author validator runs only on business remainder
  for closed, open and schema-valued `additionalProperties`, Host control never
  judged by it; Hook-added or modified `control` after extraction is business
  input, not re-extracted; business consumers (Hooks, authorization, policy,
  Smart Reviewer operation facts) receive no raw Host control while raw
  persisted calls/events/historical Reviewer text may retain raw arguments and
  are never re-extracted; persisted raw input replay; sample Provider schema
  encoders snapshot; generated Root-only guidance has no schema branch;
  `tool_ctl` Host cross-field admission returns immediate paired
  `invalid_input` with no execution, lookup or per-ID result; snapshot exact
  truncation boundary incl surrogate pairs and marker budget; live
  error/undefined providers and terminal captured-copy-only reads; completion
  renderer all statuses/reasons and original accepted `turnId`; Transcript
  validation preserves legacy outcome tolerance; `exec` input normalization
  rejects removed/unknown fields; flat authorization facts match captured
  input and legacy `exec` facts are rejected on capture, write, and read.
- **Behavior/Integration (controlled runner/framework harness with fake
  clock):** accepted pairing unchanged; completion before initial wait direct;
  default/zero/custom waits; Yield after approved wait for zero-wait command;
  waiting approval never Yields/never loses total deadline; authorize after
  Yield deterministic error; slot held until settlement across Yield; global
  capacity unavailable immediate before Tool start; idle Session Host
  completion starts one Host-origin continuation Turn through the normal
  Runner/FIFO with no fabricated user message, no new user authorization and
  no seeded request, steering or route; approval-gated work there fails
  `approval_unavailable` without Smart/human review, while work not requiring
  user authorization proceeds and already-approved executions keep running;
  active ordinary Turn claims Host item at both boundaries independent of
  steering setting; Host-origin Turn claims only Host items, never queued
  Channel user steering, and a user item at FIFO head blocks Host items behind
  it; incompatible head blocks; FIFO vs user steering order; no priority or
  skip; a queued user item cannot authorize or redirect the active Host-origin
  Turn and remains for a later ordinary Turn; recovery inside an ordinary
  attempt retains its authority while recovery inside a Host-origin attempt
  remains no-auth and starts no separate Turn; no idle recovery scan;
  abort-scoped only current Turn incl yielded;
  earlier Turn yielded survives later Abort; completed after Abort enqueues
  normal; unclaimed Host dropped but terminal remains; turn_aborted persisted
  on each active Abort path and projected history under Compaction; snapshot
  status transitions incl waiting_approval tracked from approval manager;
  handoff vs Turn release races (deterministic promise microtask schedules) no
  lost completion; completion persists original accepted `turnId` when
  consumed by a later ordinary or Host-origin Turn without carrying Root
  context; `afterToolCall` runs only under active original Turn observation,
  never detached for deferred/dropped outcomes; Host-origin Roots may start a
  continuing Yield chain with `approval_unavailable` retained for gated work;
  Root Abort while a user item is queued clears it and does not execute it;
  Session deletion is busy while a Turn, queued item, nonterminal execution
  (including approval-waiting) or unfinished terminal handoff remains, and
  after idle deletion no live execution can persist or enqueue; recovery skip
  live incl Compaction retry, synthesize unknown after simulated restart, extra
  duplicate completion allowed and no replay side effect; `outcome_unknown`
  new status not aborted.
- **Exec/Process:** all old modes consolidated; spawn error/exit/abort/timeout
  outcomes; process exits after Yield produces exactly one completion with
  output; snapshot reads current registry memory before/after output and
  truncation; registry capacity failure returns Tool error not notAccepted; no
  inactivity cancel during silence beyond old 5m while under 60m; total deadline
  ~60m requests cancellation through process termination; ProcessRegistry
  cleanup on Session delete/Host shutdown sandbox; `process` Tool absent from
  registry/snapshot/profile/description; unknown process call paired normally.
- **Subagent regression:** task Child `exec` never yields; Child Turn/task
  result unchanged; no Child continuation Turn; no retained Root context,
  authorization or route on any execution.
- **Documentation/Fitness:** link checks for new ADR/Plan/Spec index entries;
  architecture fitness registry snapshot and tool-contract tests updated
  intentionally with evidence, not brittle prose snapshots. Lint/build after
  implementation approved.
- Explicitly out of scope validation: cross-Turn Child, per-session capacity,
  new transcript disposition, separate approval timer, Model-call limit removal
  (independent companion Change).

## 12. Open questions

No open contract question remains for owner acceptance of this Draft; the
decisions above are proposed together for acceptance or requested revision.
Implementation-level naming that does not change these contracts may follow
repository conventions. Any owner revision returns to Draft before plan
acceptance.

Follow [Development Workflow](../../../governance/development-workflow.md).
Stable delivered contracts belong under Specifications; change-local design
remains with its active Change until closeout.
