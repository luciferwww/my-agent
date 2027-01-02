# Subagent Specification

> Status: Stable Authority
> Contract status: Implemented; tool-owned authorization and deny-only amendment locally verified; retained Child Session lookup facts synchronized 2027-01-02
> Accepted: 2026-12-03
> Validation status: Local Root/Child binding and regression verified; new-action real Reviewer quality and live Child owner workflow remain unverified
> Authority: Stable base Subagent contract
> Decision amendment: [ADR-030](../decisions/adr-030-tool-owned-authorization.md)
> Related contract: [Agent Management](agent-management.md) owns profile
> discovery, startup Context snapshots and subsequent-Turn Tool-policy updates.

## Scope

The `task` Tool delegates one same-process, blocking Child subtask. This specification owns base profile/context behavior, depth capability, isolated Session/prompt assembly, blocking execution, Parent-facing Tool output, and best-effort terminal cleanup.

Model selection, Parent validation, independent Child resolution, identity, route/generation inheritance, and terminal failure categories belong to [Subagent Model Resolution](subagent-model-resolution.md). Sibling Tool-call concurrency belongs to [Tools and Hooks](tools-and-hooks.md). Batch, background, detached, handoff, and team behavior are excluded and remain deferred.

## Profile and capability

```ts
interface SubagentProfile {
  id: string;
  description: string;
  agentDir: string;
  model: 'inherit' | ModelReference;
  tools?: { deny?: string[] };
}
```

Named Child profiles come from valid Home definitions plus sparse `agents.list[]`
overrides, not from configuration-only registration. Description defaults to MD
metadata. Model selection uses concrete config, explicit config `"inherit"`,
MD recommendation, then Parent canonical Model. The permanent built-in
`general-purpose` has no definition or named override and always inherits Model.
Configured Agent Context belongs under `<agentHome>/agents/<agentId>/`. Runtime
seeds that Home directory once when absent, then discovers immediate definitions
and snapshots their validated metadata and supported MD files at startup.
`IDENTITY.md` requires YAML frontmatter containing a nonblank description and
an optional native model recommendation. Machine metadata is excluded from
Child instructions; Context budgets apply to the body after parsing.
Child preparation uses the immutable startup bodies, never per-task disk reads.
Each Child context file replaces the corresponding Parent file; missing Child
files fall back to Parent. Missing/invalid definitions have startup diagnostics
and no Child-specific Context. Root Context reload does not refresh named files;
manual named-file changes require restart.

Parent discovery and task lookup consume one current applied registry. Unknown,
missing or invalid specialist definitions fall back to `general-purpose` with a
warning. Explicitly disabled IDs fail even without a valid definition; unavailable
Models fail resolution rather than falling back. Recognized invalid override
values fail startup validation; unknown Agent fields are ignored.

Each task selects current shared Tool defaults plus only its own Agent override:
shared/local deny combine and tools.allow is explicitly rejected under
[Configuration](configuration.md). Recursive delegation does not inherit the named
Parent's extra denies or its earlier Tool-policy snapshot. Root admission captures
its own current policy; already admitted Root/Child Turns retain their selections.
Settings persistence precedes synchronous publication, and unrelated startup-only
fields are never applied by a Tool-policy save.

Depth and capability derive from explicit Parent/Child execution context rather than Session identity. `agents.maxSubagentDepth` is global, while effective `task` Tool policy controls whether an individual Agent can delegate. Every Child Turn independently applies global `agents.maxLlmCallsPerTurn`; profiles cannot override Runner policy and do not inherit Parent remaining capacity. Each accepted Child receives a fresh canonical `sessionId` and its own transient Child Transcript with caller provenance. A Child has a `kind: 'subagent'` Session Store entry and, while retained, is resolvable through read-only Session observation and History APIs with `SubagentSessionEntry`; it is excluded from ordinary Chat discovery and `list_sessions`. Completed or recovered Child transcripts follow the bounded Subagent retention and expiry cleanup lifecycle rather than becoming ordinary Chat Sessions. Runtime removes `task` beyond the allowed depth.

## Execution contract

```text
Parent task Tool
  -> profile lookup/fallback
  -> depth check
  -> Runtime delegation
  -> isolated transient Child Transcript and prompt setup
  -> blocking Child execution
  -> normalized Tool Result
  -> terminal cleanup
```

The Child does not inherit Parent conversation history. Each `task` execution blocks only its own Tool Call. Independent sibling `task` calls in one Runner response execute concurrently under the process-wide Async Tool Execution Framework; the Parent's next Model call still waits for every accepted sibling to terminalize or be isolated. Each sibling has an independent execution signal, Child identity, route, tree membership, terminal events, and cleanup.

All Agent kinds share Runner's initial-input identity contract: preserve an
incoming `originMessageId`, or assign one before `run_start` when absent, and
persist that ID as the input's `messageId` across compaction retries. Child
execution does not require a separate identity generator. Internal retry may
append a new source entry, but identical input copies in each ancestor are
retained once per source Session, Turn and messageId. Abort or source-tail
cleanup does not retract the submitted input from ancestor display history.

Terminal outcomes are `ok`, `error`, `aborted`, and `max_llm_calls`. Parent-facing Tool content carries Child text or a normalized failure, not internal IDs or raw Usage. `max_llm_calls` may include partial text. Parent Abort reaches every Child through its Framework-derived execution signal, while execution-local cancellation affects only the corresponding Child.

Cleanup after terminalization is best-effort and does not change the selected terminal outcome. Child events use the common Agent-event/Fanout plane with explicit correlation.

Each descendant's committed presentation facts are also retained in every
ancestor Transcript, without entering ancestor model Context or extending
Child lifetime. Runtime captures the delegating Assistant anchor, awaits start
retention before the visible start event, and registers the resolved Child as
an active Parent for recursive delegation. Recursive Parents preserve the
captured registry/approval authority and effective Child model, use their
merged context files, and register descendants with the existing root-tree
supervisor.

End retention completes before the terminal event and tree release.
Presentation persistence is not best-effort Fanout or cleanup: start/end
write failures reject delegation explicitly, with acquired resources and tree
membership still released. Safe message/Tool facts already written in
ancestors remain readable after Child cleanup.

The existing presentation route also captures immutable ancestor Session IDs
and the owning Root Turn ID before start becomes visible. Runtime uses that
Root's pinned Channel generation for lifecycle and native Child events,
including recursive descendants. The route and tree membership remain until
terminal persistence and terminal Fanout delivery settle; transport failures
remain isolated from execution. The bundled client renders these events and
retained History recursively in fixed Parent Tool Call slots, including text,
Thinking, nested Tools and existing Approval actions. It no longer opens an
independently subscribed Child viewer. Root subscription and ancestor History
are sufficient; read-only Child APIs, lifecycle and TTL ownership are unchanged.
LLM-call Tool groups are independent per source Session, including nested
Children. Actual realtime call boundaries and marked Assistant History entries
define groups, not round equality; groups default to expanded and completion
does not collapse them.

## Tool policy

Shared/named policy capture is owned by [Agent Management](agent-management.md)
and the profile contract above. Depth capability can remove `task` regardless
of profile policy. All Tool execution follows [Tools and Hooks](tools-and-hooks.md).

## Acceptance scenarios

Cover general-purpose and named profiles; partial Child context with Parent fallback; missing Child directory; unknown profile fallback; invalid profile; depth limit; blocking return; concurrent sibling execution; isolated Sessions; independent cancellation and cleanup; Parent Abort; normalized Child failures; distinct event correlation; and no detached work.

## Smart authorization context

The
[Approval Lifecycle contract](approval-lifecycle.md#smart-operation-authorization)
owns the common authorization behavior and budget.

For Child operation review, keep two separate current facts:

- The Child current input is its direct task context, originating in the
  Parent Agent's delegation. Its initial Turn message is normally this same
  input; a user-role wire encoding does not make it new end-user authority.
- Actual Root current user request and effective steering supply the user
  authorization boundary through the existing Root/Parent relation, including
  recursive Parents. Parent-authored permission claims cannot replace it.

Both current facts are provided separately and cannot be displaced by the
20-item/16KiB attached-history budget. Attached history belongs only to the
Child's own Session; do not retrieve Root/other Session history or inherit
Parent conversation/compaction/system/developer prompts.
This authorization-only fact bridge does not change the Child main Agent's
isolated prompt/history, profile context files, Transcript or model selection.
It adds no cross-Session search, summary or independent source registry.

Each Child Reviewer uses its own actual execution Turn ResolvedModel/
InvocationPort, never the Root Model merely because user facts are shared.
Root live mode remains shared as before. Root user/steering changes invalidate
corresponding in-flight review; stale results do not release operations.
Missing necessary trusted authorization means no automatic release, not
promotion of delegation text into a user request.

Pass the Child's active execution signal and retain Parent/Framework-derived
cancellation and existing lifetime limits. Do not add a Reviewer timeout,
fake Tool activity or a separate pending mechanism. Human fallback uses the
existing correlated route; records/events retain the actual Child identity
and final authorization source. Already-started operations are not replayed or
stopped retroactively because mode changed; later requests within the same
Tool still use current authorization.

Focused validation must distinguish direct Child task context from Root user
authority even when both arrived in user-role messages; retain the current
input with a full history window, keep own-Session-only history, and cover
recursive binding, Root-context changes, cancellation and actual user/Allow
All/Smart source projections without changing existing isolation.

## Related authority

Current implementation boundaries are described by [Runtime](../architecture/runtime.md) and [Runner](../architecture/runner.md). [Subagent Model Resolution](subagent-model-resolution.md) owns Child resolution and terminalization.
