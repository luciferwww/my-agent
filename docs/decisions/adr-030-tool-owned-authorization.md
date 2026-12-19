# ADR-030: Tool-Owned Operation Requests and Runtime Authorization

> Status: Accepted
> Decision date: 2026-12-03
> Accepted: 2026-12-03
> Owner: Project owner
> Implementation status: Implemented; bounded delivery accepted on 2026-12-04
> Validation status: Local engineering, controlled CLI/browser checks, eight synthetic real-Reviewer cases and owner UI trial feedback accepted; not all-scenario certification
> Partially supersedes: [ADR-029](adr-029-layered-exec-smart-approval.md) invocation entry, Exec-only scope, call-level noninteractive disposition and authorization metadata; [ADR-012](adr-012-agent-home-path-unification.md) Tool-name/external-path approval triggers; [ADR-023](adr-023-agent-definition-discovery-and-settings.md) Tool allow and its Settings controls
> Specifications: [Tools and Hooks](../specifications/tools-and-hooks.md), [Approval Lifecycle](../specifications/approval-lifecycle.md), [Channel](../specifications/channel.md#approval-protocol), [Configuration](../specifications/configuration.md), [Agent Management](../specifications/agent-management.md), [Subagent](../specifications/subagent.md)

## Context

At decision time Runner authorizes a complete invocation before Tool start,
and Smart applies only to Exec. Arbitrary Tool names/parameters need not reveal
actual resources. Central Tool-specific inference would continually grow,
while Tools or controlled adapters know their planned operations.

Dynamic authorization can occur at entry, after preparation or during execution;
that does not require a fixed extra invocation-level confirmation.

## Options

| Option | Trade-off |
| --- | --- |
| Keep central entry approval and add parameter inference | Central protection point, but accumulating Tool-specific logic and incomplete facts |
| Let Tools write the entire human prompt | Flexible, but no common structured rule/Reviewer contract or consistent localization |
| Tools submit typed operation facts; Runtime decides | Selected; shared decisions and presentation, with explicit cooperative request points |

## Decision

1. Remove Runtime's automatically generated entry Approval, not Hook transformation,
   Schema validation, Tool deny, implementation binding or cancellation checks.
   Framework starts the accepted Tool with an execution-bound authorization
   capability. Tools/adapters await required operation requests before effects;
   Tools without a new authorization need are not forced to request.
2. Keep only deny for Tool availability. Remove allow and its bypass/inheritance
   controls; reject old fields explicitly on startup and Settings save, without
   compatibility or automatic user-file modification. Preserve latest shared
   plus named deny selection and existing Root/Child policy capture.
3. Use one shared typed operation contract for exec, read, write, webfetch and
   tool_call. Decide the entire request, not locally permitted subsets.
   A file is the minimum resource unit; patch is a grouped write, not an action.
   Runtime generates localized human presentation from the same facts reviewed
   by Smart. Tools supply no summary/note or self-assigned authority.
4. Smart covers exec/read/write/webfetch with finite built-in rules and one
   shared Reviewer for unresolved requests. In Smart, tool_call and mixed
   requests containing it go to human decision. Retain ADR-029's actual Model
   binding, Root authority, separate Child context, bounded own history,
   strict response, accepted risk and Allow All actual-Sandbox prerequisite.
   Tree-sitter is an Exec syntax aid, not a parser for already structured
   file/URL facts or proof of safety.
5. Requests have independent Runtime IDs, native Promise<void> and shared native
   Error/code semantics; one execution can issue serial/concurrent requests.
   Reuse canonical pending, journal and Channel lifecycle. Candidate approval
   becomes final only after binding/constraint checks and required recording.
   Waiting retains existing execution deadlines; cancellation/end invalidates
   active requests. One refusal does not automatically cancel other requests
   or dictate the Tool's existing terminal result.

Detailed types, seven rejection codes and behavior are owned by the linked
Specifications, not repeated here. This decision replaces conflicting approval
triggers in the earlier ADRs; unrelated path ownership, definition discovery,
Model/context/risk and resource contracts remain in force. Their historical
implementation/validation records are not validation of this amendment.

## Consequences

Operation facts are reusable across Tools without central guesses. The cost is
that cooperative request points must be migrated together with removal of entry
protection; this API cannot intercept arbitrary same-process or remote I/O.

At decision time CLI rejects a new request while a prompt is active; it must
instead retain concurrent requests and prompt in arrival order. The browser has
an ID-keyed pending map but single-approval Tool-card associations; those must
support multiple requests without replacing Tool input or treating executionId
as completion. These are distinct limitations, not existing multi-request support.

Whole-request approval does not promise atomic effects, rollback, immutable file
identity or stopped noncooperative work. Actual resource/signal checks remain.
Use existing mechanisms; add no second executor/pending registry, authorization
mode switch, rule language, persistent grants or general HTTP/rollback framework.

## Delivery boundary

The initial acceptance authorized the stable-contract handoff only. Subsequent
continuation advanced the accepted implementation and local engineering checks;
owner acceptance, real Model/environment operations and commit/push remain
separate gates. Delivery adapts public API, real Tool request
points, result/error/record consumers, configuration and bundled Channels
together, with focused existing tests and owner acceptance. Earlier finite
Exec Reviewer results cannot establish quality for new actions.
