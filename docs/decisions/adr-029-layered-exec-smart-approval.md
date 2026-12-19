# ADR-029: Layered Exec Smart Approval

> Status: Accepted
> Decision date: 2026-11-30
> Owner: Project owner
> Accepted: 2026-11-30
> Implementation status: Implemented; finite Reviewer and bounded Windows/WebSocket Root owner validation accepted
> Validation limits: Native Linux Smart flow, live Child owner use, owner-UI mode changes during pending Approval, and full installed-Host startup remain unverified
> Related Specifications: [Approval Lifecycle](../specifications/approval-lifecycle.md#smart-exec-authorization), [Tools and Hooks](../specifications/tools-and-hooks.md#tool-authorization-evaluation), [Subagent](../specifications/subagent.md#smart-authorization-context)
> Supersedes: None; mode/Sandbox amendments are defined by the current accepted Specifications
> Partially superseded: [ADR-030](adr-030-tool-owned-authorization.md) replaces invocation entry, Exec-only scope, call-level noninteractive disposition and authorization metadata. Its amendment is accepted, not implemented; this ADR's delivery evidence remains historical.
> Amendment: Smart does not require the applied Sandbox; Allow All retains that prerequisite (2026-12-19).

## Context

Tool-name allow/deny, current-call user approval and Exec authorization must
remain distinct from resource enforcement. Exec containment and the known
Host file-tool checks control resources, not the user's authorization for a
particular effect. Writable data can still be damaged, and trusted same-process
extensions are not isolated merely because Exec uses a Sandbox.

Smart should reduce routine confirmations without making every command an
analysis of arbitrary program behavior. The current decision is exec-only
Smart with finite rules, one Reviewer, bounded history and truthful Root/Child
provenance. Implementation does not declare any Model universally safe or
replace the separate real Reviewer/owner acceptance.

## Decision drivers

- Reduce risky/unknown releases and routine interruptions together; an
  all-manual outcome is not useful Smart coverage.
- Reuse the existing Runner admission, Model binding and Approval manager.
- Keep deterministic checks, semantic judgment, user choice and resource
  enforcement separate.
- Review the complete effective invocation and real authorization context,
  not just a program name or an Agent's claim of user permission.
- Keep finite support and visible failure rather than add a second Agent,
  environment-permission framework, Model cascade or unbounded rule catalog.

## Options considered

| Option | Selection trade-off |
| --- | --- |
| Retain only manual/allow_all | Valid fallback, but does not reduce routine confirmation |
| Local classifiers/NLI | Speed does not establish acceptable risk/unknown release and useful benign coverage; not selected |
| Rules only or an expanding command catalog | Fast and explainable, but incomplete and costly to extend into a full program-behavior catalog |
| Reviewer for every call | Already allowed/denied calls do not need service latency and cost |
| Finite deterministic rules plus one Reviewer | Selected: short-circuit certain cases, review eligible complete unresolved Exec calls, retain existing user/resource boundaries |

The choice is a responsibility/cost trade-off, not a fair Model ranking or
proof of a general safety probability.

## Decision

1. **Exec-only Smart, one admission path.** Retain tool-name policy and
   `manual`/`allow_all`; add `smart` for Exec. Other Tools keep manual policy.
   Runner evaluates the Hook-transformed, schema-valid call before Framework
   submission. Core consumes a Runtime-composed abstraction, not a Provider
   SDK or parser. Framework still executes only authorized calls.
2. **Finite rules and Reviewer ship together.** The initial parser dependency
   is `@vscode/tree-sitter-wasm@0.3.1`, one precompiled package with no runtime
   transitive dependencies. Match complete literal output, trusted git/node
   exact version queries, and fixed metadata/projection forms. No arbitrary
   shell sequences, safe-prefix inheritance or generic CMD interpreter.
   Windows ordinary CMD and unsupported wrappers remain complete-request
   Reviewer candidates when binding and hard constraints can be enforced.
3. **Respect the operating trust boundary.** Parser structure does not prove
   binary identity, file sensitivity or recoverability. Standard trusted
   programs/built-ins are an explicit Host premise, not a string/Model claim.
   An unclear premise or nonempty invocation `env` disables rule release;
   do not add binary-integrity or environment-classification frameworks.
4. **One independent LLM invocation.** Use the actual execution Turn's existing
   ResolvedModel/InvocationPort, including each Child's own binding. Do not
   select config-default/catalog again, copy fallback, create a Session,
   Subagent, tool-enabled Reviewer or autonomous loop.
5. **Task context is not new user authority.** Root actual user request and
   effective steering provide the authorization boundary. Child current
   input is separate Agent-origin task context. Both are retained outside
   the attached history budget. Only the execution Session's recent history
   is attached: at most 20 items/16KiB UTF-8, with call/result groups intact
   or omitted with markers. Parent history, compaction summaries, hidden
   thinking and system/developer prompts are not inherited.
6. **Binary Model judgment, independent disposition.** Accept only complete
   two-field `allow:boolean`/nonempty short `reason:string` JSON, with no
   tool call. False includes uncertainty, not proven danger. Invocation,
   protocol and context failures remain failures. Interactive Smart falls
   back to existing user approval; noninteractive Smart returns the current
   call unexecuted with its reason, allowing the existing Agent loop to
   continue. Hard deny and binding/resource constraints cannot be overridden.
7. **Accept routine task risk, not blanket side-effect freedom.** Routine
   requested edits and clear build/temp cleanup may be released. Ordinary
   project build/test scripts do not require all source/dependency bodies,
   but their names alone do not qualify for rule release. Important data
   loss, credential disclosure, shared-environment impact and security
   weakening are not automatically allowed.
8. **Reuse existing invocation controls.** Prefer low effort only when
   explicitly supported; otherwise omit optional reasoning controls and
   use Provider defaults. Do not inherit the main Agent's high-effort choice
   or force thinking switches. Use the existing configured output limit or
   Provider default, not the maximum capability as a per-call limit.
   Forward the active Turn signal; add no Reviewer timeout, output-limit
   setting, compression recovery, parameter/Model retry or concurrency queue.
   Record attempts/usage separately without charging main `maxLlmCalls`.
9. **Keep live authorization and truthful provenance.** Mode and Root
   authorization changes invalidate in-flight review. Recheck before using
   a candidate; do not replay or retroactively stop started execution.
   Add optional Host-owned authorization metadata to existing execution
   records/events/history, not a new approval event, pending registry or UI.
   Actual user approval is `user`, not a fake Smart or Allow All decision.
10. **Actual Sandbox is the Allow All prerequisite.** Allow All requires the
    applied, enabled Sandbox; Manual and Smart do not. Saved-but-unapplied
    configuration is not sufficient. Reject an invalid Allow All selection without
    changing mode, enabling Sandbox or falling back to Host-direct execution.

Detailed behavior is owned by the three Specifications linked above; this
ADR owns the selection and its consequences, not duplicate interface prose.

## Consequences

### Positive

- Certain allowed/denied cases avoid Reviewer latency and cost.
- Core, Runtime, user interaction and resource enforcement retain distinct
  responsibilities; Model output cannot masquerade as a user grant.
- Reuse existing services and data rather than build another Agent or
  general-purpose shell/resource authorization system.
- Fixed initial support can evolve through normal review without a parallel
  parser/model route framework.

### Negative

- Reviewer adds service latency, cost and contextual data transmission.
  Without a dedicated deadline, completion relies on existing cancellation
  and underlying termination; a Provider may not stop immediately.
- Judgment can be wrong or injected. Finite history can omit necessary facts;
  incomplete/context-overflow review cannot silently become permission.
- Accepted operating cost includes a naturally releasing PowerShell grammar
  transient memory peak, not a universal memory guarantee or a proven
  WASM/JIT cause.
- Initial package size is about 21MiB unpacked; the four used runtime files
  total about 2.62MiB, not the full installation size. License notices and
  packaged WASM location/loading require delivery validation.
- Sandbox-on does not isolate arbitrary Host extensions or remote MCP.
  No universal executable/content snapshot or TOCTOU guarantee is added.
- Requiring Sandbox for Allow All intentionally changes its current off-mode
  availability; no silent compatibility bypass is retained.

## Validation

Delivery must verify actual parser/admission/Model/Channel integration,
packaged assets, lifecycle, truthful task/user origins and metadata.
Focused cases must cover complete input, UTF-8 history limits, strict
response/failure classification, cancellation and live authorization changes.
Use the accepted risk policy to evaluate important risk releases and routine
interruption together; all-manual behavior does not establish useful coverage.
Semantic shadow requests require separate target/data/execution approval.
No universal accuracy, memory or latency guarantee is part of this decision.

## Migration and rollback

The existing mode enum/query/setter,
CLI/WebSocket/embedded Runtime consumers and necessary record/event projections
are integrated together. Keep one canonical admission path and the existing human
ApprovalResult; no fake Smart user approval or unknown-mode fallback.

Manual remains available. Reviewer failure must not silently select Allow All
or Host-direct execution. Restoring Allow All with Sandbox off would be a
separate policy change, not an implicit deployment rollback. Auto run is
deferred and is not an equivalent rename of Allow All.

## Follow-up

- Keep adoption within the accepted validation scope. Unverified combinations
  still require the applicable checks and owner acceptance.
- Keep implementation/validation status honest; update Current Architecture
  only after implemented facts exist.
- Validate the actual supported platforms and recorded data/cost/failure
  policy before adoption; report unavailable verification explicitly.
- If the supported combination is not useful or has serious releases,
  narrow/stop it through review rather than endlessly add rules or Models.

Process authority: [Development Workflow](../governance/development-workflow.md).
