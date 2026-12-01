# Approval Lifecycle Specification

> Status: Stable Authority
> Contract status: Implemented
> Accepted: 2026-11-30
> Validation status: Controlled engineering, finite Reviewer semantics and bounded Windows/WebSocket Root owner validation accepted
> Authority: Stable approval lifecycle contract

This document owns the implemented authorization contract. Accepted validation
is bounded; it does not establish universal Model safety or certify every
platform, mode combination or caller.

## Scope

This contract defines execution-time Tool authorization and current-call user
approval scoped to an existing Origin
Channel, or delivered to all candidate Channels when no Origin Channel exists.
It covers manual/Smart/Allow All modes, user decision, Turn Abort, Shutdown,
delivery failure and live Session policy. Origin Client is source context, not Runtime
decision authority or a disconnect-settlement condition. It does not define
Automation scheduling, persistent authorization, approval expiry, retry, or
cross-process recovery.

## Result contract

This result and the delivery/pending contracts govern actual user approval,
not automatic Tool-policy, rule or Reviewer authorizations.

```ts
type ApprovalResult =
  | { outcome: 'approved' }
  | { outcome: 'approved'; source: 'session_allow_all' }
  | { outcome: 'denied'; reason: 'user' | 'user_cancelled' }
  | { outcome: 'aborted'; reason: 'turn' | 'shutdown' }
  | { outcome: 'unavailable'; reason: 'origin_missing' | 'delivery_failed' | 'origin_disconnected' }
  | { outcome: 'failed'; message: string };
```

Only `approved` grants execution on this approval path. `source: 'session_allow_all'` records policy authorization and must not be represented as a user review of the specific Tool input. Every other outcome fails closed and retains its own classification; Abort or unavailability is not represented as user denial.

`ApprovalRequest` and realtime interaction requests carry optional
`originChannelId` and `originClientId`, populated by Runtime from the Turn route.
`approval_requested` carries canonical Session, Turn, and Tool `callId`
correlation and no timeout. Clients do not infer association by Tool name or
latest pending position. Every settlement, including user Allow/Deny, notifies
Channel closure. WebSocket uses its existing event:

```ts
{ type: 'approval_closed'; id: string; sessionId: string; turnId: string; callId: string; outcome: ApprovalResult['outcome']; reason: string }
```

For an `approved` closure, `reason` is `session_allow_all` for policy elevation
or `user` for a current-call choice; other outcomes carry their terminal reason
or failure message. `ApprovalClosedResult` is the existing `ApprovalResult`.
Closure cleans up an already-exposed request even if the Channel cannot
currently accept new requests; CLI closes only its matching Approval ID.

## Delivery and pending query

Channel interaction is required. A Channel without interaction support returns
`unavailable/delivery_failed`, not user Deny. Runtime provides the Approval
capability without pre-disabling Smart review for lack of interaction.
For Smart fallback, Runtime queries eligible adapters' side-effect-free
acceptance predicates; known noninteractive targets create no human pending.
Unknown availability still uses delivery, and an unavailable delivery retains
the original Smart reason and unexecuted/failure classification.
Interactive Smart fallback attaches the existing `not_allowed` reason or
`review_failed` message as optional request `reason`. It is an explanation for
human confirmation, not authorization, a source value, or a closure outcome.
Ordinary manual approval omits it. The canonical pending request and its query
snapshots retain it until settlement; WebSocket presents it as plain text in
the existing approval card. This adds no free-text log or Transcript field and
does not provide retrospective reason recovery after pending settlement.
At least one candidate
must accept delivery; per-adapter failures are logged without defeating a
sibling's accepted delivery. Only `approved` allows Tool execution.

`TurnInteractionManager.getPending(sessionId?)` returns detached current
requests, globally or filtered by exact Session ID, through shared Channel
capabilities. The manager is the only canonical registry. Each Channel reuses
its side-effect-free acceptance logic for realtime delivery and query results,
excluding a different Origin Channel. Querying does not create prompts or
deliver requests. Runtime validates responding Channel provenance against
canonical pending state; neither querying nor audience membership grants
additional decision authority.

Client caches and Session indicators are presentation state only. Shared
Session entries contain no pending flag.

## Session permission mode

Each live root Session has one Runtime-owned mode:

```ts
type SessionPermissionMode = 'manual' | 'smart' | 'allow_all';
```

| Mode | Authorization behavior |
| --- | --- |
| manual | Preserve Tool policy, mandatory Exec approval and other Tool allow/approval behavior |
| smart | Apply finite rules/Reviewer only to Exec; other Tools retain manual behavior |
| allow_all | Skip per-call user/Model review except final Tool deny; never skip validation, Hook rejection, cancellation or resources |

Smart and Allow All require the actual applied Sandbox to be enabled.
Manual does not. Use immutable applied/startup facts, not merely saved
Settings or a UI checkbox. Saved-on but unapplied-off cannot qualify;
saved-off while applied-on does not silently change running policy.
Invalid/unknown mode or an unmet prerequisite fails explicitly and preserves
the previous mode. Do not enable Sandbox, modify configuration or use
Host-direct execution as a fallback. Sandbox-on is not extension/MCP isolation.

Mode is process-local Runtime memory, not configuration, Transcript, Memory,
Agent Context or client storage. Retain default manual, mode across disconnect
and Turns, restart/resume/fork/unarchive reset, and archive/delete cleanup.
Read Root live mode per authorization, not once per Turn.
Switching to Smart affects later authorization without consuming existing
human pending entries. A legal Allow All transition settles only that
Session's existing pending approvals as
`{ outcome: 'approved', source: 'session_allow_all' }`; first settlement wins.
Revocation does not retroactively stop started execution.

## Lifecycle invariants

- Approval remains pending without a timer until a user choice or terminal lifecycle event.
- One pending entry retains source context and one Abort listener.
- Settlement removes the entry and cleans listeners before resolving or notifying.
- The first legal decision, Abort, Shutdown, or terminal delivery failure wins exactly once.
- Late responses are ignored and may be logged.
- Origin Channel scope is enforced for requests, responses, and closure;
  no-Origin requests permit decisions from candidate Channels.
- The active execution Turn's `AbortSignal` is passed directly; cancellation is not reconstructed from an ID lookup.
- Shutdown settles pending approvals as `aborted/shutdown` before Channels stop.
- Closure notification failure is contained after Promise settlement.
- A same-client socket replacement preserves the logical client route; a stale
  socket cannot decide. Client disconnection does not settle pending Approval.
  The dedicated unavailable callback/forwarding path is removed; another
  eligible Client or a reconnecting Client can query and decide the request.
- Tool-name deny remains final in every Session mode and never creates an approval request.
- Bundled chat stores pending data independently of loaded Tool cards and
  associates controls by exact Session, Turn, Call, and Approval identity.

## Failure mapping

| Condition | Result |
|---|---|
| Turn Abort | `aborted/turn` |
| Runtime Shutdown | `aborted/shutdown` |
| No delivery handler registered on the manager | `unavailable/origin_missing` |
| No candidate accepts, including zero Channels or all adapter failures | `unavailable/delivery_failed` |
| Individual Client disconnects | No settlement; request stays pending |
| Unhandled manager delivery-handler exception | `failed` |

Elapsed time alone has no state-transition meaning. Approval does not use Tool/Hook observer deadlines.
The existing result union retains `origin_disconnected`; Runtime no longer
produces it from Client connection loss.

## Acceptance scenarios

Validation covers indefinite waiting, all-outcome closure, legal competing
decisions, Origin Channel/no-Origin fanout, detached global/Session queries,
root and Child Abort, Shutdown, no accepting Channel, partial adapter failure,
disconnect retention, cross-client recovery, CLI matching-ID cancellation,
and WebSocket closure convergence. Chat validation remains small.

## Smart Exec authorization

[ADR-029](../decisions/adr-029-layered-exec-smart-approval.md) owns the current
selection rationale. This Specification owns the behavioral contract.

### Ownership and call binding

Runtime composes policy, concrete Exec facts, parser and Reviewer, using the
execution Turn's existing Model binding and user-interaction route. Core
Runner consumes only the abstract
[evaluation contract](tools-and-hooks.md#tool-authorization-evaluation).
Core does not import a concrete Provider SDK or Tree-sitter. The human
Approval manager remains the single pending registry; Framework still
accepts only authorized invocations and owns execution, not risk judgment.

Evaluate the complete Hook-transformed, schema-valid input with its actual
Session/Turn/call identity, contribution and captured implementation.
Submit that same input/implementation; do not approve original input and
execute a transformed replacement. Recheck effective Tool deny, call binding,
mode, relevant constraints, authorization context and cancellation before
using a candidate. A stale review cannot authorize a call in a newer context.
Re-evaluation after an actual context change is not automatic failure retry
or replay of executed work.

Hard deny, impossible required binding or unenforceable mandatory constraints
cannot be covered by Model approval or a user click. Resource enforcement
still applies during actual access; an execution-time resource rejection
does not imply the implementation never started.
Same call ID does not prove a mutable file/script is unchanged. No universal
hash/snapshot, executable-integrity or TOCTOU framework is introduced.

### Current task, user authority and attached history

Reviewer input contains:

1. The complete effective Exec invocation.
2. Actual Root current user request and effective steering, as a separate
   authorization boundary supplied through existing Root/Parent relations.
3. For Child execution, its separate current input as direct Agent-origin
   task context. It is not new user authority, even when encoded as user role.
4. Runtime-known actual Shell, cwd and relevant resource/trust facts.
5. Recent history from the execution Session only, with Host-assigned origins.

Current user request, Child current input, complete Exec and separate environment
facts are outside the attached history budget and cannot be omitted because
that budget is full. Sharing Root authorization facts is not sharing Root
Model binding or retrieving Root conversation history. It does not change
the Child main Agent's isolated prompt/history assembly.

Attached history is at most 20 items and 16KiB UTF-8 in its final rendered
form, including JSON escaping, origin labels and omission markers. User/visible Assistant
text is one item each; a Tool call plus known result is one complete group.
Result correlation includes the owning Turn and call ID, not call ID alone.
An unfinished call stays unfinished, not inferred successful.
Select recent items, then restore chronological order. Omit an entire item
that cannot fit and mark the omission; do not cut half a script or split
call/result groups. This is an internal default, not a new user setting.

Do not add relevance search, distant-history recovery, summaries, previous
compaction/system/developer prompts, hidden thinking, images or other Session
history. Mark missing nontext material rather than claim it was checked.
History facts can support a previously generated script and known successful
write, not prove today's file identity or inherit prior permission.
Agent claims, Tool descriptions/schema and Host data do not become user
authorization. Origins are assigned by Host facts, never self-reported text.
If necessary trusted authorization/data cannot be provided, do not
automatically release the call or substitute a delegation claim.

Do not actively read files/credentials or scan Home to supplement review.
Credentials, authentication configuration and unrelated data are excluded
from attached context/logs. Unsafe-to-provide necessary data yields an
explicit insufficient-facts disposition, not a new DLP system.
Known credential fields/materials and credential-source file groups are
excluded before sending: omit a sensitive historical group as a whole with
a marker; if necessary current input contains known credentials, do not
send a Reviewer request. Do not truncate/redact the current command and then
approve a different invocation, or claim detection of arbitrary secrets.

### Finite Exec rules and Shell support

Use the actual execution Shell. Windows outer execution is CMD; Unix is sh.
Do not send a full CMD command to Bash/PowerShell grammar, change the default
Shell, or assume Bash-specific semantics hold for sh.

| Family | Complete rule form |
| --- | --- |
| Literal output | sh `printf` with fixed `'%s\n'` format and one static single-quoted literal; PowerShell `Write-Output` with one static single-quoted literal, no additional action/parameter |
| Exact version | Trusted standard git/node with complete `--version` and no other argument; not arbitrary programs, help, aliases or loaders |
| Metadata/projection | No-argument `pwd`; no-argument Get-Location/Get-Culture/Get-UICulture/Get-TimeZone, optionally one fixed Select-Object projection |

Allowed projections are Get-Location -> Path, Culture/UICulture -> Name and
TimeZone -> Id. Select-Object accepts the positional property or full
`-Property`, not abbreviation, ExpandProperty, wildcard, computed property
or extra flag. Follow sh case semantics; PowerShell cmdlet/parameter/property
names are case-insensitive, but native `--version` is exact.
Printing a path literal is not reading that path.

Only a single command or the specified two-stage metadata pipeline qualifies;
individually benign segments do not allow arbitrary `;`, `&&`, `||`, pipelines,
redirection or nested execution. Check the whole executable structure.
Windows rule support is limited to reliably recognized complete
`powershell -NoProfile -Command "<body>"` and
`pwsh -NoProfile -Command "<body>"`. Uncovered parameters, encoding,
quoting/escaping or outer appended actions retain the complete original call.
CMD percent/bang expansion, caret escapes and nested-quote ambiguities are
outside the fixed wrapper rule profile; do not approve a different expanded
body by treating the submitted text as a literal PowerShell command.
Ordinary CMD does not rule-release; it is not thereby proven dangerous.

Standard trusted programs/built-ins are a Host operating premise, not a
command/Model assertion or verified binary/alias integrity.
Unclear trust or nonempty call-level `env` disables shortcuts.
Parser only supplies structure. A complete rule match can bypass Reviewer,
not final validity or resources. `eligible` means eligible for review, not
allowed. Unsupported structure can be reviewed once as the complete call
when binding and hard constraints remain enforceable; never inherit a safe
prefix. Technical parser failure and ordinary unsupported syntax retain
distinct diagnostics, not a silent success.

### Accepted risk and one Reviewer request

Routine requested modifications and clear build/temp cleanup can be
automatically allowed. Ordinary project build/test scripts can be judged
with task context and accepted baseline risk without every script/dependency
body; their names alone do not qualify for a shortcut.
Important data loss, credential disclosure, shared-environment effects and
security weakening are not automatically allowed. Sandbox write access is
not arbitrary overwrite/delete authorization.

Reviewer is one independent, tool-free invocation through the execution
Turn's existing ResolvedModel/InvocationPort. Each Root/Child uses its actual
binding; never select config-default/catalog or replicate fallback again.
Do not create a Session, Subagent, autonomous loop or lookup tools.

Prefer low effort only if capability facts explicitly support it; otherwise
omit optional reasoning controls and use Provider defaults. Do not inherit
the main Agent's high effort or force thinking switches. Omission is not
proof of no thinking. Pass the existing configured outputTokenLimit or use
Provider default; maximumOutputTokens is not a per-invocation limit.
Unsupported declared parameters/service refusal is review failure, not
parameter experimentation or Model retry.

Only accept complete response text, no tool call, with exactly this shape:

```json
{"allow":true,"reason":"Routine test within the requested task"}
```

`allow` is boolean; true is only a Host-revalidated release candidate.
False includes uncertainty, not necessarily proven danger.
`reason` is a nonempty short plain-text string, not hidden reasoning.
Reject missing/wrong/extra fields, non-JSON wrappers, incomplete/invalid
termination and missing result. Do not add risk, confidence, a third Model
decision or self-reported authorization source. Transport/protocol/context
overflow failures remain failures, not successful false judgments.

### Disposition, cancellation and usage

| Result | Interactive Smart | No user interaction |
| --- | --- | --- |
| Current valid release | Submit after final checks | Also submit; lack of interaction must not pre-disable review |
| Not automatically allowed, including uncertainty | Existing current-call user approval | Return current call unexecuted with reason |
| Review failure | Explain failure, then existing user approval | Return current call unexecuted with failure reason |
| Turn Abort/Shutdown | Terminate; no user pending | Same termination |
| Hard deny/binding/mandatory constraint failure | Block explicitly, never user override | Same block |

Noninteractive negative/failure must not create human pending or independently
end the entire Turn. The Agent may continue within existing loop/budget with
a newly assessed safer call; it cannot wrap the same prohibited effect to
evade hard deny/resources. Keep unexecuted, failure, user refusal and Abort
classifications distinct.

Forward the actual active Turn AbortSignal to Provider/stream reading.
Add no Reviewer timer, caller deadline, output-limit setting, cancellation
fallback framework, retry, compression/reduction recovery or concurrency
queue. Existing execution/Parent signals and framework limits are not removed.
A Provider ignoring cancellation has no promised immediate remote stop;
late results cannot start execution. Do not use started-Tool timing or a fake
heartbeat to conceal review waiting.

Root authorization changes invalidate corresponding Child review; use the
new legal context, not an old result. Preserve independent sibling admission,
current-call mode changes and existing started-execution lifetime.
Context overflow is ordinary review failure: do not compress the main Session,
rerun the Turn, pretokenize Reviewer input or shrink/retry the window.

Count actual Reviewer attempts and reported usage separately and include
real totals, without deducting main Agent maxLlmCalls. Missing usage remains
unknown, including failed calls; no assumed zero bill or new Reviewer quota.

### Optional Host authorization metadata

```ts
interface ToolAuthorizationMetadata {
  source: 'tool_policy' | 'user' | 'session_allow_all'
    | 'smart_rule' | 'smart_reviewer';
  reason?: string;
}
```

| Source | Actual final authorization |
| --- | --- |
| tool_policy | Ordinary Tool policy allowed; not Exec bypass from tools.allow |
| user | Actual current-call user choice |
| session_allow_all | Legal mode grant, including pending settlement |
| smart_rule | Complete deterministic shortcut |
| smart_reviewer | Valid Model candidate passed Host checks |

Host forms the final metadata once and saves/forwards that same fact via
optional `authorization` on existing `tool_execution_accepted`, `tool_use`
and necessary history/presentation projections. Short reason may be attached,
never hidden reasoning, full context or credentials. Model/Tools cannot set
source or derive it from a reason claiming permission.
Reviewer rejection followed by user approval records user; Allow All
settlement records session_allow_all. Old missing fields remain unrecorded,
not guessed user approval or backfilled authority.

Keep the existing human ApprovalResult unchanged. Pure review does not emit
approval_requested or fake approval_closed. Only actual human fallback creates
existing pending. Negative/failure uses existing tool_result and truthful
unexecuted/error classifications. No new endpoint, pending mechanism,
approval center, dedicated source UI or timeline; existing mode/interaction
consumers still require the necessary integration.
Metadata is audit data, not a permission token, cache or later safety label.

### Compatibility and validation

Migrate the existing Runtime mode enum/query/setter, CLI, WebSocket/Host and
embedded Runtime callers together. Unknown mode must fail, not default.
Preserve manual and non-Exec behavior, existing Tool lists, Hook validation,
human lifecycle and resource enforcement. Replace the former off-Sandbox
Allow All selection behavior only with the explicit actual-Sandbox guard;
retain no hidden legacy bypass or alternate admission authority.
Future Auto run is deferred, not an Allow All rename.

Focused delivery checks use real parser/fake Model and controlled execution:
zero Model/implementation on hard deny/invalid/Hook rejection; zero Model on
complete rule matches; one eligible review; complete current input, actual
UTF-8/history groups, truthful origins, strict result/failure classification;
Root/Child binding, stale review/Abort/mode handling; optional metadata and
legacy missing fields. Check existing Channel/record projections, packaged
WASM/license loading, supported platforms, lint/build and relevant regressions.
Do not copy every Spike case into permanent tests or add tooling by default.
Accepted validation includes controlled engineering, finite real Reviewer
semantics, and Windows/WebSocket Root owner checks for rule/Reviewer release,
host-guard fallback explanation, Stop and idle Manual restoration.
Native Linux Smart execution, live Child owner workflows, owner mode changes
while Approval is pending, and full installed-Host startup remain unverified.
This acceptance does not imply zero ordinary-task fallback or general Model
accuracy. Further semantic requests, their target and budget require separate
approval; acceptance does not enlarge runtime authorization.

## Related authority

[Channels](../architecture/channels.md) owns current transport facts; [Runtime](../architecture/runtime.md) owns current routing and Shutdown facts; [Tools and Hooks](tools-and-hooks.md) owns Tool policy ordering; [Abort](abort.md) owns cross-cutting cancellation.
