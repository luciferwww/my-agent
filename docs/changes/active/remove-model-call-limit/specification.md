# Remove Model-Call Limit Specification

> Status: Draft
> Date: 2026-12-27
> Owner: Project owner
> Related Plan/Decision: [Remove Model-Call Limit Plan](plan.md), [ADR-041](../../../decisions/adr-041-remove-model-call-count-limit.md)

Change-local proposed contract; no implementation authority until accepted.
Tool Yield is governed independently by ADR-040 and does not change this
contract.

## 1. Outcome and scope

Remove the complete active feature `agents.maxLlmCallsPerTurn`: no user or
internal Model-call count limit, no per-run completion reserve, no newly
produced `max_llm_calls` stop result, task notice, or tag. Existing
configuration files using the key fail with a field-specific removed error
without rewriting. Historical persisted records remain readable and inert.

Applies to configuration/editor/Settings/client, Runner configuration and
params, Runtime/agent policy/bootstrap, Subagent and `task` delegation,
AgentRunner counting/reserve/steering/retry/orphan repair, Channel read-only
presentation where historical records appear, and owning documentation.
Provider token/output limits, Compaction/token budgets, depth limits, total
Tool deadlines, Abort, normal error handling and usage accounting are not
changed.

## 2. Contracts

### 2.1 Configuration and settings

- `AgentConfigDocument.agents` has no `maxLlmCallsPerTurn` property.
  `RUNNER_CONFIG` schema accepts only `steeringEnabled`; defaults contain only
  `steeringEnabled: true`. Reading/validators do not accept any value under
  `agents.maxLlmCallsPerTurn` as a valid configuration.
- Presence of own property `maxLlmCallsPerTurn` under top-level `agents`
  (regardless of value, including `undefined` if representable in JSON editor
  input or `null`) is rejected during `loadAgentConfig`, Settings section
  save/apply validation and config editor save for that path. Error identifies
  `agents.maxLlmCallsPerTurn`, says it has been removed and must be deleted.
  Use existing classified configuration error mechanism/field path; do not
  throw an uncategorized error the UI cannot surface. A missing property is
  valid. No loader/editor/default writes, adds, defaults, rewrites or
  automatically deletes the key.
- Other fields under `agents` keep existing known/unknown handling. This is a
  targeted retired-field rejection, not a new strict-unknown policy.
- Settings server views/resolved settings and applied agent policy no longer
  include or map the field; saving an unrelated setting from a valid document
  preserves unrelated fields as today. A client attempting to submit the old
  key through the Settings section is rejected as an invalid/unsupported field
  at save, not silently stripped.
- WebSocket shared client `ExecutionPolicySettings`/form model removes
  `maxLlmCallsPerTurn`; `SettingsPanel.vue` removes enable checkbox, number
  input, default/reset control and explanatory text. No read-only replacement
  field or migration banner in every Session is added beyond the config error.
- README/config examples omit it. Runtime environment does not provide a
  hidden replacement variable.

### 2.2 Removed internal inputs

Remove these active members and all call-site forwarding; names are evidence of
ownership, not a request to preserve aliases:

- `RunParams.maxLlmCalls`, `RunResult` quota commentary, any runtime
  `RunTurnParams.maxLlmCalls`/override, `RunnerConfig.maxLlmCallsPerTurn`,
  configuration `ApplicationConfig.agents`/Runtime runner config projection and
  `agentState.agents.maxLlmCallsPerTurn`.
- `SubagentExecutionRequest.maxLlmCallsPerTurn` and prepared
  `maxLlmCalls`; parent execution policy `maxLlmCallsPerTurn`; RuntimeApp
  effective max calculation, SubagentExecutor forwarding and
  `subagent-orchestration` policy forwarding.
- Any task tool dependency accepting a call limit solely for the removed
  outcome. Ordinary depth, policy, model, prompt and authorization inputs stay.

Extension/API consumers compile against removed fields as breaking source
changes at the approved gate; no runtime compatibility shim, deprecated alias
or fallback value is provided.

### 2.3 Runner behavior without a count limit

- No numeric Model-call counter cutoff exists. The loop continues while the
  Model requests Tools and normal Turn rules require another call, until a
  normal final/no-Tool response, Provider stop/error, Abort, Turn cancellation
  or another existing bound. Removal adds no retry, timeout, iteration cap or
  hidden default.
- Quota-only state/branches are absent: no completion-reserve held/counter
  flag, no reserved final call Tool denial, no synthetic "maximum LLM calls
  reached" Tool result, no `stopReason:'max_llm_calls'` return, no Assistant
  `turnStopReason:'max_llm_calls'` write and no quota-conditioned steering
  choice. Tool batches are admitted for Hook/policy/approval/framework under
  normal rules and may settle over subsequent serialized Model calls.
- Steering eligibility depends only on existing steering state/boundaries and
  pending Tool work, not on a remaining call budget. Normal steering tests
  with an explicitly unlimited Runner must remain equivalent.
- Optional-history-image overflow retry is not refused for "no retry call
  remains"; the existing single suppress-optional-images retry proceeds under
  its ordinary overflow conditions. Do not reset/loop retries or add a count.
- Token usage accounting and `toolRounds` remain measured as before; no limit
  uses them. Reviewer attempts remain separate.
- Normal Provider stop reasons other than `max_llm_calls` and normal usage
  remain unchanged. Channel/CLI may keep dormant read-only rendering for old
  persisted `max_llm_calls` if those records can be displayed, but no new Turn
  event/result can produce it.

### 2.4 Child and `task`

- Children have the same no-count behavior as Root; no remaining-capacity
  inheritance is introduced because no capacity exists.
- New Child terminal outcomes are limited to existing ordinary outcomes (`ok`,
  `error`, `aborted`; runtime-interrupted cleanup handling unchanged). No
  `max_llm_calls` branch is produced or rendered for new work, including no
  partial-text quota notice.
- `task` success/error/abort formatting remains otherwise unchanged. Old
  archived Transcript `subagent_end` records with outcome `max_llm_calls`
  remain readable as history; they do not affect new delegation and no live
  Child is resumed from them.

### 2.5 Historical read tolerance

- Existing persisted Assistant messages with `turnStopReason:'max_llm_calls'`
  are accepted by Transcript validation (Assistant role only) and session
  store loading exactly as before. Unknown future tags are still rejected. The
  field is inert metadata: it never sets or restores a quota for subsequent
  runs and is never added by new writes.
- Historical subagent terminal records with outcome `max_llm_calls` remain
  accepted where validation already accepts them and are rendered/ignored as
  history under existing read-only handling. No rewrite, schema version bump
  or data migration.
- Orphan repair for a historical tagged assistant with missing Tool Results
  still pairs each orphan once using error status and neutral/legacy
  interrupted explanation; it must not execute orphaned calls or strand a
  Provider request. Prefer existing neutral recovery text; if a legacy
  specific message is retained it is recovery-only and does not claim a
  current quota stopped today's run. The old tag on the stored Assistant stays.
- No compatibility alias for current input/config. Historical records are read
  only, never revalidated into a current limit.

## 3. Ownership and boundaries

| Owner | Responsibility |
|---|---|
| Platform Configuration / Editor | Own schema/projections, retired-field rejection with path, never rewrite. |
| Runtime Settings / WebSocket shared settings + server | Remove field from view/edit/save/policy; surface field error. No client-side quota logic. |
| Runtime composition/policy | Stop capturing/forwarding field; no applied default. |
| Runner | Remove count arguments, reserve and quota predicates; keep normal loop/steering/overflow/Abort/recovery. |
| Subagent/delegation/`task` | Remove request/prepare/policy forwarding and produced/rendered quota outcome. |
| Session Transcript | Retain historical read validation only; active producers do not write quota tags. |
| Documentation | After approved delivery update owning stable docs; history not rewritten. |

Dependency direction unchanged; modules do not gain dependencies for removal.
No new module or abstraction is introduced.

## 4. Failure, compatibility and validation invariants

- Rejecting old config is fail-closed and explicit. Startup/Settings error
  includes field path; no partial applied state publishes after rejection.
- Removing the cap can increase Model/Tool iterations; this is accepted and
  documented. Abort, Provider failure, Compaction/token limits and Tool total
  deadline remain the bounds; no new surrogate bound is added in this Change.
- Rollback before release restores prior inputs/branches; no persisted format
  changed. After new runs no longer produce `max_llm_calls`, restoring the cap
  would be a new decision, not automatic backward compatibility.

Required focused evidence on approved implementation:

1. Config loader/editor: absent valid; present with positive number, zero,
   negative, fractional, string, null and `Infinity` (editor input) each rejects
   naming `agents.maxLlmCallsPerTurn`, file unchanged; unrelated save preserves
   other data; Runtime published/applied agent policy excludes field.
2. Client/server Settings tests: field absent from view/model/DOM; old key
   submitted is rejected; other execution fields still edit/reset/save.
3. Runtime/Subagent/task: no forwarding field, no quota outcome/prose produced;
   Child ok/error/aborted formatting still works; no remaining capacity
   semantics.
4. Runner: normal many-round loop reaches final response without cutoff; Tool
   batch completes and next Model call runs; final/no-Tool stop unchanged;
   Abort during wait/stream still returns aborted without a later call;
   optional-image overflow suppresses images and retries once; steering
   behavior unchanged with no reserve state; usage/toolRounds unchanged.
5. Transcript/store: old Assistant tag and subagent outcome load; invalid role
   placement still rejected; new Runs never write tag; historical orphan
   repair adds exactly one error Tool Result per orphan without starting Tools.
6. Search/typecheck after approved changes: only legacy readers, tests,
   explicit retired-key rejection messages, archived docs or historical ADR
   amendment text mention the removed active names.

No test, lint, build or code edit is performed under this Draft.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
