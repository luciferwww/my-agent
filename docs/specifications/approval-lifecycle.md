# Approval Lifecycle Specification

> Status: Stable Authority
> Contract status: Implemented; tool-owned authorization locally verified
> Accepted: 2026-12-03
> Validation status: New-operation lifecycle and protocol locally verified; real Reviewer and owner validation remain bounded to prior evidence
> Authority: Stable approval lifecycle contract
> Decision: [ADR-030](../decisions/adr-030-tool-owned-authorization.md)

This document owns the authorization behavior. The amendment is implemented and
locally verified, without claiming new-action real Reviewer quality or owner
acceptance. Accepted validation never establishes universal Model safety.

## Scope

This contract defines Tool-submitted operation authorization and current-request user
approval scoped to an existing Origin
Channel, or delivered to all candidate Channels when no Origin Channel exists.
It covers manual/Smart/Allow All modes, user decision, execution lifetime, Abort,
Shutdown, delivery failure and live Session policy. Origin Client is source context, not Runtime
decision authority or a disconnect-settlement condition. It does not define
Automation scheduling, persistent authorization, approval expiry, retry, or
cross-process recovery.

## Result contract

The shared `AuthorizationResult`, `AuthorizationSource`,
`ToolAuthorizationErrorCode` and native `ToolAuthorizationError` are defined
once in [Tools and Hooks](tools-and-hooks.md#tool-authorization-evaluation).
Automatic and human decisions use that same result. `code` is the sole
discriminator; add no parallel outcome/category/reason hierarchy.

Only finalized `approved` resolves `authorize(): Promise<void>`. Every other
code rejects the shared Error with the same Runtime-assigned requestId.

| Code | Required meaning |
| --- | --- |
| approved | Permission for this complete request only; retain actual user, session_allow_all, smart_rule or smart_reviewer source |
| policy_denied | A hard constraint prohibits the request; no user/Model override |
| user_denied | Actual user refusal or cancellation of this grant |
| approval_unavailable | The execution cannot start a new authorization after Yield, or a required human decision cannot be delivered to an eligible client/Channel |
| invalid_request | Invalid authorization request, distinct from Tool-input validation before execution |
| execution_timeout | Execution total deadline; preserve the producing cause rather than flatten to Turn Abort |
| aborted | Root/Turn Abort, Shutdown, other execution cancellation or execution end |
| failed | Authorization processing or required Host capability failed, not user refusal |

Tool-name deny and invalid Tool input rejected before execution do not invent
an authorization request. Ordinary I/O errors remain Tool execution errors.
Old denied user/user_cancelled map to user_denied; origin_missing/delivery_failed
map to approval_unavailable. Retired origin_disconnected does not restore
disconnect settlement. CLI busy with another request is not unavailability.
`requires_approval`, `not_allowed` and `review_failed` are intermediate Host
dispositions, not extra final codes. message/cause explain failures; cause is
not directly sent to clients.

Runtime retains Origin routing internally. Human requests, query snapshots and
closure use the [Channel protocol](channel.md#approval-protocol), with request
ID as the settlement key. Only a request exposed for human decision receives
one closure notification; automatic decisions do not invent human lifecycle.

## Delivery and pending query

Human approval requires Channel interaction. Missing support produces
approval_unavailable, not user Deny. Runtime provides the Approval
capability without pre-disabling Smart review for lack of interaction.
For Smart fallback, Runtime queries eligible adapters' side-effect-free
acceptance predicates; known noninteractive targets create no human pending.
Unknown availability still uses delivery, and an unavailable delivery retains
the original Smart explanation with approval_unavailable.
Interactive Smart fallback attaches the existing `not_allowed` reason or
`review_failed` message as optional request `reason`. It is an explanation for
human confirmation, not authorization, a source value, or a closure outcome.
Ordinary manual approval omits it. The canonical pending request and its query
snapshots retain it until settlement; WebSocket presents it as plain text in
the approval presentation. This adds no free-text log or Transcript field and
does not provide retrospective reason recovery after pending settlement.
At least one candidate
must accept delivery; per-adapter failures are logged without defeating a
sibling's accepted delivery. Only finalized approved allows the requested operation.

`TurnInteractionManager.getPending(sessionId?)` returns detached current
public views, globally or filtered by exact audience Session ID, through shared Channel
capabilities. The manager is the only canonical registry. Runtime enforces
Origin eligibility before projecting requests to a Channel; each Channel reuses
its side-effect-free presentation acceptance logic. Querying does not create prompts or
deliver requests. Runtime validates responding Channel provenance against
canonical pending state; neither querying nor audience membership grants
additional decision authority.
The audience does not replace actual execution ownership or Child identity.

Client caches and Session indicators are presentation state only. Shared
Session entries contain no pending flag.

## Session permission mode

Each live root Session has one Runtime-owned mode:

```ts
type SessionPermissionMode = 'manual' | 'smart' | 'allow_all';
```

| Mode | Authorization behavior |
| --- | --- |
| manual | After hard checks, send each submitted operation request to human decision |
| smart | Finite built-in rules and, when unresolved, one shared Reviewer for exec/read/write/webfetch; tool_call or a mixed request containing it goes to human decision |
| allow_all | Automatically allow a valid submitted request after hard checks; never skip deny, validation, Hook rejection, cancellation or resources |

Modes do not add an automatic invocation-level request. Rules must allow the
whole request or review it once as a whole; do not execute a permitted subset.

Allow All requires a published generation whose `agents.sandbox.mode` is
`strict` or `permissive` for the generation the reader is acting under. Manual
and Smart do not. Use the generation's captured mode, not saved Settings, a
startup snapshot or a UI checkbox. An Allow All declaration is refused while
the prerequisite is unmet, so a declared mode is always one the user could
select at the time.

A Session declares its mode and the effective mode is derived:
effective = declared === 'allow_all' && !sandboxEnabled ? manual : declared.
`sandboxEnabled` means the captured or published generation's
`agents.sandbox.mode !== 'off'`; a declared `allow_all` remains effective only
when that prerequisite holds, and changing between `strict` and `permissive`
does not change approval semantics. `sandboxEnabled` is the generation in
effect for the reader: an admitted Turn and its Child Turns use the generation
they captured at admission, while Session-level commands and emitted client
state use the published generation. Withdrawing the
capability therefore does not rewrite a declaration: new Turns and clients read and
receive manual for an Allow All declaration, an admitted Turn keeps authorizing
against the mode and containment it captured, and a later enable makes the declared
mode effective again for new Turns. Manual and Smart declarations are unaffected by
Sandbox state. The declaration is still read live per authorization within a Turn;
only the capability it is folded with is fixed for that Turn.

Every effective change visible to clients is emitted. A capability-driven
change has no originating client and is delivered to every subscribed client,
including the client that last selected the declared mode. A transition into
allow_all supplies `session_allow_all` candidates only for that Session's pending
requests whose active Root or Child Turn captured mode strict or permissive. Changing from off to an enabled mode
leaves requests from Turns captured under mode off awaiting human approval. Each candidate still
finalizes after its required checks. Invalid/unknown mode fails explicitly and
preserves the previous declaration. Do not enable Sandbox, modify configuration or use Host-direct
execution as a fallback. Sandbox-on is not extension/MCP isolation.

Mode is process-local Runtime memory, not configuration, Transcript, Memory,
Agent Context or client storage. The declaration is process-local too: a restart
loses it together with the effective mode, and neither a disable nor an enable
persists either. Retain default manual, mode across disconnect and Turns,
restart/resume/fork/unarchive reset, and archive/delete cleanup.
Read Root live mode per authorization, not once per Turn.
Switching to Smart affects later authorization without consuming existing
human pending entries. Finalize eligible Allow All candidates after their
required checks with `{ code: 'approved', source: 'session_allow_all' }`.
Revocation does not retroactively stop operations already started.

## Final settlement

Rule, Reviewer, Allow All and user Allow are candidates, not immediate
settlement. Recheck execution/current authorization binding and hard constraints,
complete necessary authorization recording, then recheck cancellation/binding
before forming one final result. Only then resolve/reject and, if human-exposed,
send one closure. Reuse the canonical pending manager and execution journal,
not a second transaction/replay framework.

Timeout during processing is execution_timeout, not approved followed by a
same-ID rejection. Abort or recording failure cannot release an operation.
Cancellation after final approval does not rewrite the permission fact; actual
work must still observe signal and resources. Tool acceptance precedes these
requests and cannot be recorded as authorization of future operations.

## Lifecycle invariants

- Each Tool execution may create multiple serial/concurrent requests with independent Runtime IDs. callId/executionId identify ownership, not a 1:1 approval key.
- No single-pending restriction or authorization serial queue is introduced.
- Requests have no separate approval timer or inactivity timeout. Execution
  slots and the 60-minute total deadline remain active during rule evaluation,
  Reviewer calls and human waiting. An execution cannot Yield with a request
  in flight and cannot obtain new authorization after Yield.
- Execution timeout, Abort, Shutdown or execution end revokes all its active requests, closes human pending and invalidates late Allow/Reviewer results.
- One pending entry retains source context and one Abort listener. Final settlement cleans the entry/listeners before Promise completion and closure.
- Each request finalizes exactly once after checks and necessary recording, not on receipt of a candidate.
- One rejection neither cancels sibling requests nor automatically aborts the Tool. Tool handling/return/uncaught exception determines its real existing terminal result.
- Late responses are ignored and may be logged.
- Origin Channel scope is enforced for requests, responses, and closure;
  no-Origin requests permit decisions from candidate Channels.
- A Host completion and a Child's Agent-authored initial task are not user
  requests. A Host-origin Turn does not inherit an earlier authorization or
  Origin route. Actual user steering updates current authorization context
  under the ordinary rules; it grants neither approval nor an Origin route.
  If Smart lacks required trusted user facts, apply the existing human
  fallback and routing rules, not a Host-origin bypass or blanket denial.
- Use the actual execution signal, retaining Parent/Turn cancellation and producing timeout causes; do not reconstruct cancellation by ID lookup.
- Shutdown settles pending requests as aborted before Channels stop.
- Closure notification failure is contained after Promise settlement.
- A same-client socket replacement preserves the logical client route; a stale
  socket cannot decide. Client disconnection does not settle pending Approval.
  The dedicated unavailable callback/forwarding path is removed; another
  eligible Client or a reconnecting Client can query and decide the request.
- Tool-name deny remains final in every Session mode and never creates an approval request.
- Bundled chat stores pending data independently of loaded Tool cards and
  associates controls by exact Session, Turn, Call, and Approval identity.
- Existing grace/quarantine/outcome_unknown boundaries remain for noncooperative execution. Do not promise stopped effects, rollback or new Tool terminal states.

## Failure mapping

| Condition | Result |
|---|---|
| Turn Abort or Runtime Shutdown | aborted |
| Execution total deadline | execution_timeout |
| Missing handler or no accepting candidate, including zero Channels/all adapter failures | approval_unavailable |
| Individual Client disconnects | No settlement; request stays pending |
| Unhandled manager delivery-handler exception | `failed` |

Approval adds no expiry or Tool/Hook observer deadline. Execution deadlines do
still apply; disconnection does not suspend them.

## Acceptance scenarios

Validation must cover request waiting under execution deadlines, all-code closure, legal competing
decisions, Origin Channel/no-Origin fanout, detached global/Session queries,
root and Child Abort, Shutdown, no accepting Channel, partial adapter failure,
disconnect retention, cross-client recovery, CLI matching-ID cancellation,
and WebSocket closure convergence, independent same-Tool requests and
candidate-vs-final settlement. Chat validation remains small.

<a id="smart-exec-authorization"></a>

## Smart operation authorization

[ADR-030](../decisions/adr-030-tool-owned-authorization.md) amends the scope
and application point of [ADR-029](../decisions/adr-029-layered-exec-smart-approval.md).
The latter's Model binding, truthful context, finite Exec forms and accepted
risk remain unless explicitly superseded.

### Ownership and call binding

Runtime composes policy, operation facts, Exec parser and Reviewer, using the
execution Turn's existing Model binding and user-interaction route. Core
Framework injects the abstract
[evaluation contract](tools-and-hooks.md#tool-authorization-evaluation).
Core does not import a concrete Provider SDK or Tree-sitter. The human
Approval manager remains the single pending registry; Framework owns execution
and its lifetime, not risk judgment. It starts Tools before their later
operation requests; it no longer requires blanket invocation authorization.

Evaluate the complete Hook-transformed, schema-valid input with its actual
Session/Turn/call identity, contribution and captured implementation.
Capture the complete normalized operations with that input/implementation;
human and Smart decisions use the same snapshot. Execute that plan, not an
unreviewed replacement. Recheck effective Tool deny, call binding,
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

1. The complete normalized operation request and effective Tool invocation.
2. Actual Root current user request and effective steering, as a separate
   authorization boundary supplied through existing Root/Parent relations.
3. For Child execution, its separate current input as direct Agent-origin
   task context. It is not new user authority, even when encoded as user role.
4. Runtime-known actual implementation/environment/resource/trust facts, including actual Shell/cwd for Exec.
5. Recent history from the execution Session only, with Host-assigned origins.

Current user request, Child current input, complete operations and separate environment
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
send a Reviewer request. Do not truncate/redact required current facts and then
approve a different operation, or claim detection of arbitrary secrets.

### Finite Exec rules and Shell support

Rules are finite built-in cases, not a new configuration language. Tree-sitter
is only an Exec syntax aid; read/write/webfetch already have structured facts.
A rule must allow the complete request; unmatched requests go to one shared
Reviewer, not an implicit prohibition or safe-prefix release.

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
proof of no thinking. Pass any existing invocation-default `outputTokenLimit`
published for the resolved model, or use the Provider default;
`maximumOutputTokens` is not a per-invocation limit.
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
| Current valid release | Finalize authorization after checks/recording | Same; lack of interaction must not pre-disable review |
| Not automatically allowed, including uncertainty | Human decision for the same complete request | Reject approval_unavailable with explanation |
| Review failure | Explain failure, then human decision | Reject approval_unavailable retaining failure explanation |
| Execution timeout/Abort/Shutdown | Terminate request; no user fallback | Same termination |
| Hard deny/binding/mandatory constraint failure | Block explicitly, never user override | Same block |

Noninteractive negative/failure creates no human pending. Rejection prevents
the requested operation, not a claim that the Tool never started or a forced
new Tool terminal state. Tool error handling and the existing Agent loop/budget
remain; neither may wrap a prohibited effect to evade hard deny/resources.
Keep failure, user refusal, unavailability, timeout and Abort distinct.

Forward the actual execution signal to Provider/stream reading.
Add no Reviewer timer, caller deadline, output-limit setting, cancellation
fallback framework, retry, compression/reduction recovery or concurrency
queue. Existing execution/Parent signals and framework limits are not removed.
A Provider ignoring cancellation has no promised immediate remote stop;
late results cannot release operations. Do not use a fake heartbeat or hide
started-Tool execution time to conceal review waiting.

Root authorization changes invalidate corresponding Child review; use the
new legal context, not an old result. Preserve independent sibling admission,
current-call mode changes and existing started-execution lifetime.
Context overflow is ordinary review failure: do not compress the main Session,
rerun the Turn, pretokenize Reviewer input or shrink/retry the window.

Count actual Reviewer attempts and reported usage separately and include
real totals, without deducting main Agent maxLlmCalls. Missing usage remains
unknown, including failed calls; no assumed zero bill or new Reviewer quota.

### Host authorization facts

| Source | Actual final authorization |
| --- | --- |
| user | Actual current-request user choice |
| session_allow_all | Legal mode grant, including pending settlement |
| smart_rule | Complete deterministic shortcut |
| smart_reviewer | Valid Model candidate passed Host checks |

Host forms and records one result per request, retaining request and execution
correlation through existing record ownership. An execution may contain
multiple sources/results; do not turn one source into blanket invocation
permission or predeclare it on Tool acceptance. No tool_policy bypass source
remains. Project only necessary facts, not hidden reasoning, full context or
credentials. Model/Tools cannot set source or derive it from permission claims.
Reviewer rejection followed by user approval records user; Allow All
settlement records session_allow_all. Old missing fields remain unrecorded,
not guessed user approval or backfilled authority.

Replace the old human-only ApprovalResult with the shared request result.
Pure review does not emit
approval_requested or fake approval_closed. Only actual human fallback creates
existing pending. Tool returns/errors still determine existing execution
classification. No new endpoint, pending mechanism,
approval center, dedicated source UI or timeline; existing mode/interaction
consumers still require the necessary integration.
Metadata is audit data, not a permission token, cache or later safety label.

### Compatibility and validation

Migrate the existing Runtime mode enum/query/setter, CLI, WebSocket/Host and
embedded Runtime callers together. Unknown mode must fail, not default.
Remove old allow fields with explicit errors, including named/shared Settings
and startup projection; no compatibility or automatic user-file modification.
Replace blanket entry Approval while migrating every necessary operation
request point, not just removing protection. Preserve Tool availability except
deny, Hook validation, resource enforcement, applied-Sandbox guard and unique
execution terminalization. Adapt API, errors, records and bundled Channel wire
consumers together; do not reinterpret old reason strings as new codes.
Future Auto run is deferred, not an Allow All rename.

Focused delivery checks use real parser/fake Model and controlled execution:
zero Model/implementation on pre-admission deny/invalid Tool input/Hook rejection;
no Reviewer or prohibited operation on invalid/hard-denied execution requests;
zero Model on complete rule matches; one eligible review; complete current input, actual
UTF-8/history groups, truthful origins, strict result/failure classification;
Root/Child binding, stale review/Abort/mode handling; request-level records and
legacy missing fields. Check existing Channel/record projections, packaged
WASM/license loading, supported platforms, lint/build and relevant regressions.
Do not copy every Spike case into permanent tests or add tooling by default.
Prior Exec-only validation includes controlled engineering, finite real Reviewer
semantics, and Windows/WebSocket Root owner checks for rule/Reviewer release,
host-guard fallback explanation, Stop and idle Manual restoration.
Native Linux Smart execution, live Child owner workflows, owner mode changes
while Approval is pending, and full installed-Host startup remain unverified.
Local regression now covers new-operation lifecycle and protocol; the prior real
Reviewer results do not establish semantic quality for the new actions.
This acceptance does not imply zero ordinary-task fallback or general Model
accuracy. Further semantic requests, their target and budget require separate
approval; acceptance does not enlarge runtime authorization.

## Related authority

[Channels](../architecture/channels.md) owns current transport facts; [Runtime](../architecture/runtime.md) owns current routing and Shutdown facts; [Tools and Hooks](tools-and-hooks.md) owns Tool policy ordering; [Abort](abort.md) owns cross-cutting cancellation.
