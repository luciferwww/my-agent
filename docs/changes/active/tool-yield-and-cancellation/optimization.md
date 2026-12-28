# Tool Yield and Cancellation Optimization Assessment

> Status: Active supporting record — assessment completed; subset approved and implemented (see §9)
> Date: 2026-12-28
> Change: [Plan](plan.md) (Accepted) · [Specification](specification.md) (Accepted) · [ADR-040](../../../decisions/adr-040-tool-yield-and-cancellation.md) (Accepted)
> Reviewed commit: `4f75364` (`feat: add session-owned tool yield and cancellation`)
> Scope: Host implementation of this Change under `src/` (Runner, async-tools framework, Runtime, Session, builtin `exec`/process runner)
> Excluded: WebSocket client presentation (`background_executions`), native sandbox validation, runtime performance measurement
> Authority: none — see [Purpose and authority](#1-purpose-and-authority)

## 1. Purpose and authority

This is a disposable supporting record under the active Change. It records an
optimization assessment of the delivered implementation against the project
goal of high cohesion, low coupling, and avoiding over-engineering. It is not
Current Architecture, a stable Specification, an ADR, or a Plan Item, and it
must not be linked from authority documents.

At the time of this assessment nothing in this record was approved,
authorized, or scheduled. The owner subsequently approved a subset on
2026-12-28; §9 records the implementation result and what remained deferred.
The accepted [Plan](plan.md), [Specification](specification.md), and
[ADR-040](../../../decisions/adr-040-tool-yield-and-cancellation.md) remain the
only delivery authority and are unchanged. Any further candidate below still
requires owner scope confirmation under
[Development Workflow](../../../governance/development-workflow.md) §7; the
suggested classification in §5 is advisory.

The assessment uses these existing rules as its lens:

- AP-06 — one authoritative owner and one source of truth per concept.
- AP-10 — one lifecycle owner per long-lived resource.
- AP-12 — abstractions must be justified by current evidence.
- Development Workflow §2.10 — no abstraction, configuration, or runtime path
  that current evidence does not justify.

## 2. Evidence base and limits

- Static review of commit `4f75364` and the delivered source at that commit.
- Diff volume from `git show --numstat 4f75364`: production `47` files,
  `+1,793 / -1,418`; tests `33` files, `+3,308 / -419`; documentation `14`
  files, `+621 / -132`. The test volume is proportionate for lifecycle and
  interleaving behavior and is treated as the refactoring safety net.
- Test counts quoted below are the current `it(...)` counts in the touched test
  files, not the number of tests added by this commit.
- No tests, lint, or build were run for this assessment. No runtime profiling
  was performed; findings are structural. Line numbers refer to `4f75364`.
- Findings cover only complexity introduced by this Change, or residual
  generality left by paths this Change removed (`process` Tool, old `exec`
  modes). Pre-existing design outside those areas is not in scope.

## 3. Overall assessment

The Change is functionally well shaped. Session-owned supervision, Host-owned
`control`, bounded snapshots, cross-Turn completion delivery, and the `exec`
convergence have clear owners and dense deterministic tests. The `exec`
convergence shrank that Tool substantially:
[exec-tool.ts](../../../../src/builtins/tools/environment/process/exec-tool.ts)
went from 447 to 122 lines (`+90 / -415`), `process-tool.ts` was deleted, and
shared result projection removed duplicated truncation logic.

The remaining debt is not missing features but **where the new state lives**:

| Theme | Assessment |
|---|---|
| Behavior and contract fit | Good — matches Specification ownership and vocabulary. |
| Module boundaries | Mixed — `async-tools` is split sensibly, but Runtime reads the internal record and drives raw operations. |
| Internal cohesion | Weakest area — one anemic mutable record, implicit state machine, scattered retirement. |
| Coupling to one concrete tool | `tool_ctl` is special-cased in four modules. |
| Over-design | Mostly avoided; residual generality remains in the process-runner types and a write-only field. |
| Test protection | Strong for behavior; some tests reach internal records directly, so structural refactors will update tests. |

None of the findings require a behavior change, an ADR, or a Specification
amendment. They are behavior-preserving consolidations. If implementation of a
candidate would change observable behavior, that is evidence to stop and return
to the owner rather than widen scope.

## 4. Retained strengths

- **One execution lifecycle for `exec`**: one spawn path with exit or Host
  cancellation, one completion, no `mode`/`timeout`/`yieldMs`/background
  promotion branches. Flat `exec` authorization facts match the flattened
  business input.
- **Shared projection helpers**: `projectToolResultContent` is the single
  trimming rule for persisted tool results, Host completion rendering, and the
  Smart Reviewer context; `hostCompletionMatchesTerminal` owns legacy
  transcript tolerance in one place.
- **Focused modules**: `contracts.ts`, `runtime-state.ts`,
  `session-executions.ts`, `tool-control.ts`, and `model-tool-input.ts` each
  have a recognizable responsibility, and `tool-control.ts` reads the registry
  through its public methods rather than touching runner internals.
- **Defensive snapshot copy**: bounded UTF-16 truncation in `tool-control.ts`
  avoids retaining a provider's larger backing string; this is implementation
  correctness, not over-design.
- **Existing authority respected**: `suppressCompletion` markers retained
  until Host exit are required by Specification §7 and must not be "cleaned
  up" as a leak.

## 5. Findings

Suggested classifications are advisory: *Small Change* for behavior-preserving
internal consolidation, with *Architecture Slice* noted where the owner may
judge that an internal module boundary or dependency direction changes enough
to need the stronger gate.

| ID | Priority | Finding | Primary evidence | Suggested classification |
|---|---|---|---|---|
| OPT-1 | High | `SessionExecution` is an anemic mutable record with an implicit state machine | [`session-executions.ts`](../../../../src/core/runner/async-tools/session-executions.ts), [`framework.ts`](../../../../src/core/runner/async-tools/framework.ts) | Small Change |
| OPT-2 | High | Runtime reads execution-record internals and drives raw operations through deep imports | [`RuntimeApp.ts`](../../../../src/runtime/RuntimeApp.ts), [`runtime-builder.ts`](../../../../src/runtime/composition/runtime-builder.ts) | Small Change / possibly Architecture Slice |
| OPT-3 | High | Retirement ownership is spread across 10 call sites in 3 modules | [`AgentRunner.ts`](../../../../src/core/runner/AgentRunner.ts), [`RuntimeApp.ts`](../../../../src/runtime/RuntimeApp.ts), [`framework.ts`](../../../../src/core/runner/async-tools/framework.ts) | Small Change |
| OPT-4 | Medium-High | `tool_ctl` is special-cased in four modules and plumbed through three composition layers | [`registry-builder.ts`](../../../../src/runtime/composition/registry-builder.ts), [`framework.ts`](../../../../src/core/runner/async-tools/framework.ts), [`AgentRunner.ts`](../../../../src/core/runner/AgentRunner.ts), [`tool-control.ts`](../../../../src/core/runner/async-tools/tool-control.ts) | Small Change / possibly Architecture Slice |
| OPT-5 | Medium | Two framework membership sets shadow the Session registry; one write-only field | [`framework.ts`](../../../../src/core/runner/async-tools/framework.ts), [`session-executions.ts`](../../../../src/core/runner/async-tools/session-executions.ts) | Small Change |
| OPT-6 | Medium | `AgentRunner` grows further; Host completion consumption has three similar paths | [`AgentRunner.ts`](../../../../src/core/runner/AgentRunner.ts) | Small Change |
| OPT-7 | Low-Medium | Queue union discrimination and pending-item drop handling are duplicated | [`queue-types.ts`](../../../../src/runtime/scheduling/queue-types.ts), [`RuntimeApp.ts`](../../../../src/runtime/RuntimeApp.ts), [`AgentRunner.ts`](../../../../src/core/runner/AgentRunner.ts) | Small Change |
| OPT-8 | Low-Medium | Residual unused surface in command-runner types after `process`/mode removal | [`exec-types.ts`](../../../../src/builtins/tools/environment/process/exec-types.ts), [`exec-tool.ts`](../../../../src/builtins/tools/environment/process/exec-tool.ts) | Small Change |
| OPT-9 | Low | Request gate is tracked in two forms with a channel-only registry | [`RuntimeApp.ts`](../../../../src/runtime/RuntimeApp.ts) | Small Change |
| OPT-10 | Low | Inconsistent state ownership model: injected session registry vs process-global runtime state; late-bound handoff | [`bootstrap.ts`](../../../../src/runtime/composition/bootstrap.ts), [`runtime-state.ts`](../../../../src/core/runner/async-tools/runtime-state.ts), [`RuntimeApp.ts`](../../../../src/runtime/RuntimeApp.ts) | Small Change |

### OPT-1 — `SessionExecution` is an anemic mutable record with an implicit state machine

**Evidence.** `SessionExecution` in
[session-executions.ts](../../../../src/core/runner/async-tools/session-executions.ts)
carries eight booleans (`admissionPending`, `retired`, `handedOff`,
`implementationStarted`, `promiseSettled`, `yielded`, `yieldWaitElapsed`,
`sealing`), a four-value `location`, three timers, several optional payload
fields, and a `cancel` closure. Both `framework.ts` and `SessionExecutions`
mutate its fields directly. Guards read as long negation chains, for example
`tryYield` (`framework.ts` L353-L356) and `countNonterminal`
(`session-executions.ts` L84-L90). Legal and illegal combinations are not
visible from types or from any single function; only tests pin them down.

**Why it matters.** Every new execution path must know all flags and update them
in the right order. One missing flag produces state that type-checks but
deadlocks convergence, shutdown, or snapshot lookup. This is the highest
cohesion risk in the Change.

**Recommended change.** Keep the plain class; do not add a state-machine
library. Move transitions into `SessionExecutions` intent methods (for example
admission start/finish, implementation started, yield decided, terminal
candidate recorded, settled, handed off, retired) and move predicates there too
(addressable, cancellable, yieldable, nonterminal for presentation). The
framework calls intent methods instead of assigning fields. Derive
`hasUnsettledWork` from the registry, or keep only the minimum local state.

**Risk and validation.** Mechanical but broad; existing
`src/core/runner/async-tools/framework.test.ts` (23 tests) and
`src/core/runner/AgentRunner.tool-pipeline.test.ts` (27 tests) are the primary
safety net. Tests that construct `entry` literals will need to go through a
factory or `SessionExecutions.add`.

### OPT-2 — Runtime reads execution-record internals and drives raw operations through deep imports

**Evidence.** [RuntimeApp.ts](../../../../src/runtime/RuntimeApp.ts) imports
the type `SessionExecution` from `core/runner/async-tools/session-executions.js`
(L5), a path not exported by the `core/runner` barrel. It iterates raw records
from `sessionExecutions.entries()` at L304, L537, L552, L1414, L1458, and L1499,
reads `entry.generationLease?.generation`, `entry.turnId`, and
`entry.executionId`, and invokes `entry.cancel(reason)` through
`requestExecutionCancellation` (L560-L568). It also calls
`sessionExecutions.retire` directly at L1073.
[runtime-builder.ts](../../../../src/runtime/composition/runtime-builder.ts)
deep-imports `createToolControl` (L89, L457) instead of receiving it through the
runner entry.

**Why it matters.** Runtime knows the internal shape of the execution record and
the lease object. Changing how generations are retained or how cancellation is
requested requires editing Runtime, the framework, and their tests together.
The Specification gives Runtime Root Abort and shutdown scope, not knowledge of
record fields.

**Recommended change.** Export a narrow supervisor view from the runner barrel
built on the existing `SessionExecutions` instance (not a second registry). It
expresses Runtime intents and narrow projections instead of raw records:
blocking Turn IDs for a generation, cancelling executions for a generation or
all live executions, suppressing a queued-but-dropped completion, retiring a
consumed continuation completion, and read-only status/generation projections
for background counts and shutdown residuals. Runtime stops reading
`generationLease`, `turnId`, `location`, or other `entry.*` fields;
`createToolControl` is exported through the runner barrel.

**Risk and validation.** Behavior-preserving if the facade methods wrap current
logic. `src/runtime/RuntimeApp.test.ts` (68 tests) and composition tests are
the main coverage; generation-retirement and shutdown tests in that file must
be unchanged in expectation.

### OPT-3 — Retirement ownership is spread across 10 call sites in 3 modules

**Evidence.** `sessionExecutions.retire` is called from
[AgentRunner.ts](../../../../src/core/runner/AgentRunner.ts) L573, L1086,
L2090, L2336, L2379; from `RuntimeApp.ts` L1073 (the queued Host item `finally`);
and from `framework.ts` L147, L213, L493, L525. The three consumption routes
each spell out their own cleanup:

- Host-origin Turn entry (`AgentRunner.ts` L571-L574) retires after
  `persistHostCompletion`; cleanup after a failed append is supplied externally
  by `RuntimeApp.ts` L1071-L1074 (`finally`).
- In-Turn terminal handoff (`framework.ts` L505 behind `AgentRunner.ts`
  L2070-L2091) retires in `finally` at L2090.
- Claimed steering/injected Host items (`AgentRunner.ts` L2378-L2379) retire
  after append, and `prepareAndAppendInjectedMessages` has a second retirement
  loop in its `catch` (L2333-L2338); an abort while claiming retires them at
  L1084-L1087.
- Queue drops use `retire`/`suppressCompletion` from Runtime and from the
  aborted-claim loop.

**Why it matters.** `retire` is not a delivery receipt: the comments at
`AgentRunner.ts` L2334 and `RuntimeApp.ts` L1072 correctly state that an
unpersisted completion must be retired so transcript recovery can reconstruct
it (`recoverPersistedToolLifecycle` skips executions still present in the
registry, L1933-L1934). Retirement therefore has to happen on both success and
failure, but no component owns that rule: AgentRunner's entry path depends on
Runtime's `finally`, the handoff path uses its own `finally`, and the injected
path uses a `catch` in a different method. That is correct today and
idempotent, but it is an ownership gap. A future consumption path that forgets
one call leaves a record in the map; `waitForConvergence()` then waits until
the shutdown deadline, and transcript recovery also skips the entry. A reader
cannot answer "who guarantees retirement" without tracing three files.

**Recommended change.** Name the rule and give retirement two explicit owners:
(1) Host completion consumption — one AgentRunner helper wraps "persist and
retire", with retirement guaranteed in `finally` for both success and append
failure; the entry path, framework-event path, and injected path all go
through it, and Runtime's defensive `finally` for the queued continuation can
then be reduced to (or documented as) a backstop. (2) Queue drop — one Runtime
helper suppresses/retires dropped Host items. Keep the distinction between
"retired so recovery can heal it" and "suppressed so recovery must skip it".
Add one invariant test per owner: a retired consumption is absent from live
entries and eligible for transcript recovery; a suppressed drop is absent and
ineligible.

**Risk and validation.** Sequential with OPT-1 and OPT-2 because helpers should
call the new methods. Existing "abort while yielded", "continuation persistence
fails", and "recovery skips suppressed completion" tests protect behavior.

### OPT-4 — `tool_ctl` is special-cased in four modules and plumbed through three composition layers

**Evidence.**

- [registry-builder.ts](../../../../src/runtime/composition/registry-builder.ts)
  reserves the name (L293-L295) and hand-builds the Host tool definition
  (L154-L166).
- `framework.ts` L13 and L88 import `TOOL_CTL_NAME` only to skip the execution
  slot (`noSlot`).
- `AgentRunner.ts` L44 and L1767 import `TOOL_CTL_NAME` and
  `parseToolControlOperation` only to pre-validate the Host tool at admission.
- `tool-control.ts` L67 filters the tool out of its own `list`.
- `toolControl?: Tool['execute']` is added to `RuntimeCompositionManagerOptions`
  and forwarded through its constructor into `finalizeRegistrySnapshot`.

**Why it matters.** A generic framework and admission path know one concrete
Host tool by name, and adding a second Host tool means touching all four
places plus the composition option shape. The Specification reserves the name
and exempts the tool from slots, but does not require name checks in the
framework.

**Recommended change.** Inject Host tools as ordinary `Tool` values through one
list (`hostTools?: readonly Tool[]`) into `finalizeRegistrySnapshot` and through
`RuntimeCompositionManagerOptions`. Express the slot exemption as a structural
marker on the resolved tool or registry definition (for example a Host-tool
flag or a `slot: false` declaration) that `framework.ts` reads instead of a
name compare. Keep the one name reservation in the registry and keep admission
validation of `op` fields if it must occur before submission; derive it from the
injected Host tool's definition rather than a hard-coded name check. If the
tool's own `execute` already rejects malformed operations, evaluate whether the
AgentRunner pre-check is still needed for paired `invalid_input`; keep it if the
contract requires admission-time rejection.

**Risk and validation.** Focused coverage already exists in
`src/runtime/composition/registry-builder.test.ts` (18 tests) and the tool
control tests inside `framework.test.ts`. No model-facing schema or description
changes are intended.

### OPT-5 — Two framework membership sets shadow the Session registry; one write-only field

**Evidence.** `DefaultAsyncToolExecutionFramework` keeps
`executions: Set<string>` and `waiting: Set<string>` (`framework.ts` L56-L57)
while `SessionExecutions` owns the `Map<string, SessionExecution>`. Both sets
are maintained in parallel at five add/delete points (L135-L136, L145-L146,
L454-L455, L462-L463, L523-L524). `executions` is read only by the membership
check at the start of `cancel()` (L227); the registry's `location` already
answers that. `waiting` is read by `hasUnsettledWork` (L177) to report yielded
or in-flight work. Separately, `SessionExecution.pendingEvent`
(`session-executions.ts` L40) is written once at `framework.ts` L487 and never
read anywhere in `src/` or tests.

**Why it matters.** Redundant indexes are synchronization points that drift when
a new path is added, and `pendingEvent` suggests a replay mechanism that does
not exist. Both raise the cost of reasoning about OPT-1.

**Recommended change.** Delete `pendingEvent`. Replace the `executions` membership
check with registry state (`location === 'turn'`). Keep `waiting` only if
`hasUnsettledWork` still needs an O(1) turn-local count after OPT-1; otherwise
derive it too.

**Risk and validation.** Small and mechanical. `framework.test.ts` (23 tests)
covers cancel before/after admission, yield, and seal paths. Run the runner
unit tests and `npm run lint`.

### OPT-6 — `AgentRunner` grows further and Host completion consumption has three similar paths

**Evidence.** `AgentRunner.ts` is 2,423 lines after `+328 / -127` in this commit.
Host completions are written or rendered in several nearby forms:

- Host-origin Turn entry (`AgentRunner.ts` L571-L574) calls
  `persistHostCompletion` (L1976-L1987), which resolves the original `turnId`
  from the accepted transcript record and appends the completion.
- In-Turn terminal handoff (`handleFrameworkEvent`, L2070-L2091) appends
  through `sessionManager.appendHostTaskCompletion` using `params.turnId`,
  renders the model text with
  `renderHostTaskCompletion(completion, params.compaction ?? DEFAULT_COMPACTION_CONFIG)`
  at L2081, and retires in `finally`.
- Steering-injected Host completions (`appendInjectedMessages`, L2352-L2381)
  render the same way at L2358, append via `persistHostCompletion`, and retire
  after success; failure cleanup lives one method up in
  `prepareAndAppendInjectedMessages` (L2333-L2338).
- History reload (`appendPersistedHostCompletions`, L1401-L1419) renders again
  with the already-resolved `compaction` from L448.

The `params.compaction ?? DEFAULT_COMPACTION_CONFIG` fallback is repeated at
L448, L2081, and L2358, and the three delivery sites use two different append
methods plus two different retirement timings. The abort/error `catch` plus
`finally { releaseTurn() }` combination also adds `attemptFailure` bookkeeping
to an already large class.

**Why it matters.** These are the paths where exactly-once delivery and
recoverability are enforced; duplicating the sequence in a 2,400-line class
makes the invariant implicit and makes the retirement differences above easy
to get wrong. This is also why OPT-3 spreads.

**Recommended change.** Extract one small collaborator (for example
`HostCompletionDelivery`) inside `core/runner` that owns rendering a bounded
completion and appending it with the one correct `turnId` rule, and exposes a
single consumption method whose cleanup is `try/finally` (retiring whether the
append succeeded or failed, per OPT-3). The three consumption sites call it and
stop repeating the compaction fallback and append variants. Leave `runAttempt`'s
error composition as is unless a concrete defect appears; do not build a
generic delivery framework.

**Risk and validation.** Doing this after OPT-1 and OPT-3 gives one place to
enforce the delivery invariant. The `AgentRunner.tool-pipeline.test.ts`
delivery, steering, compaction, and abort tests already cover these scenarios;
add one explicit failure-path test asserting that an append failure still
retires the live entry and leaves it for transcript recovery.

### OPT-7 — Queue union discrimination and pending-item drop handling are duplicated

**Evidence.** Only the Host item has `kind` in
[queue-types.ts](../../../../src/runtime/scheduling/queue-types.ts) L32-L36
(`QueuedUserMessage` has no discriminant, `SessionInput` in `runner/types.ts`
reuses the same shape). Code distinguishes items with `'kind' in …`: eight
sites in `RuntimeApp.ts` and six in `AgentRunner.ts`. Dropping pending items
repeats the same branch and bookkeeping in `abortTurn` (`RuntimeApp.ts` L659),
`enqueueHostCompletion` (L1042), and shutdown (L1383): for each item distinguish
Host (suppress completion) from user (settle request).

**Why it matters.** Structural discrimination depends on property absence; a
third queued/input variant or a user message gaining a `kind` property changes
narrowing silently everywhere. Three drop loops must stay in sync for
`messages_dropped`, request settlement, and suppression semantics.

**Recommended change.** Give every member an explicit discriminant
(`kind: 'user'` for queued user messages and steering input, `kind: 'host'` /
`kind: 'hostCompletion'` as appropriate) and switch with exhaustiveness checks.
Extract one Runtime helper that drops a Session's pending items for a given
reason (`abort` or `shutdown`) and performs Host suppression vs user settlement
in one place. Do not introduce a queue-item class hierarchy.

**Risk and validation.** Type changes are compile-time checked; runtime behavior
must be identical. `RuntimeApp.test.ts` covers abort queue drops and shutdown
cancellation; `AgentRunner.tool-pipeline.test.ts` covers steering and Host
input mixing.

### OPT-8 — Residual unused surface in command-runner types after `process`/mode removal

**Evidence.** In [exec-types.ts](../../../../src/builtins/tools/environment/process/exec-types.ts):

- `RunCommandOptions.turnId` (L39-L40) is passed from `exec-tool.ts` L89 but
  neither `run-command.ts` nor `sandbox/mxc-runner.ts` reads it.
- `RunCommandOptions.detached` (L41) is never set by the caller;
  `resolveCommandInvocation` defaults to detached when it is not `false`.
- `RunCommandOptions.onExit` (L50) is never supplied by any production caller.
- `RunningCommand.started` (L55) is never awaited by production code.

These survived the removal of the background/foreground modes and the `process`
Tool. `CommandControl.terminate` is still used by Runtime cleanup
(`managedProcessLifecycle.shutdown/cleanupSession`), so that surface is live.

**Why it matters.** Options that no caller uses invite future code to rely on
behavior that is no longer exercised, and they obscure the single `exec`
lifecycle this Change establishes. It is residual over-design from removed
paths, not new functionality.

**Recommended change.** Confirm callers in tests, then delete `turnId`,
`detached`, and `onExit` from `RunCommandOptions`, remove the corresponding
pass-through in `exec-tool.ts`/runners, and stop returning `started` from
`RunningCommand` if no test needs it (keep `resolveCommandInvocation`'s own
option if tests use it directly). Optionally use `context.executionId` as the
process-registry key instead of minting a second `runId`, if registry records
are not intentionally decoupled from execution identity. Update
`exec-types.ts` comments accordingly.

**Risk and validation.** Focused tests in
`src/builtins/tools/environment/process/` (`exec-tool.test.ts`,
`process-registry.test.ts`, `run-command.test.ts`, `mxc-runner.test.ts`) plus
the integration tests that use real process behavior. Run the relevant unit
and integration selections after deletion.

### OPT-9 — Request gate is tracked in two forms with a channel-only registry

**Evidence.** `RuntimeApp` keeps `requestGates: Map<requestId, gate>` and also
stores `gate` on `ActiveRootTree`. `shouldDeliverAgentEvent` reads the map
first and falls back to `activeRootGenerations.get(turnId)?.gate` (L581-L582).
Host-origin Turns deliberately have no request gate in the map, so map
insertion/removal is wrapped in `if (channelRequest)` / `params.message !==
undefined` conditions at four lifecycle sites (L1114, L1117, L1137, L1296), on
top of the lookup fallback.

**Why it matters.** Two retrieval paths for the same gate and conditionals
repeated at lifecycle boundaries make it easy to leak or drop a gate when a
new Turn kind is added. The fallback already acknowledges that one gate source
is incomplete.

**Recommended change.** Keep the gate only on `ActiveRootTree` (or only in the
map, but then with an explicit channel-request subtype) and derive public
completion publication from one accessor. If the map remains for external
request lookup, centralize register/unregister in a helper that takes the tree
and decides once whether the request is public.

**Risk and validation.** Behavior-sensitive around `run_end`, `error`, and
shutdown non-convergence events; `RuntimeApp.test.ts` and
`RuntimeApp.intake.test.ts` are the coverage. Low priority; only worth doing
with the owner's agreement.

### OPT-10 — Inconsistent state ownership model and late-bound handoff

**Evidence.** `SessionExecutions` is created in
[bootstrap.ts](../../../../src/runtime/composition/bootstrap.ts) and injected
into `AgentRunner`; `ToolExecutionRuntimeState` (slots, quarantine, disabled
units) remains the module-global `processToolExecutionRuntimeState` default in
`AgentRunnerConfig`. Separately, `RuntimeApp` installs the completion handoff
after construction with `setCompletionHandoff` (`RuntimeApp.ts` L280), which
throws if called twice; tests therefore must assemble the same order.

**Why it matters.** Two related pieces of execution state follow different
lifetime and injection rules. The module-global default hides real runtime state
from composition and in tests can silently create a second, isolated slot
accounting world if not overridden. A setter that can be called once after
construction is temporal coupling.

**Recommended change.** Have composition create one runtime-state bundle (or
pass both instances explicitly into `AgentRunner` and the framework) so
production never uses the module-global default; keep the default only if a
standalone Runner consumer without Runtime must still work, and state that
contract. Pass `completionHandoff` as a constructor option or expose an explicit
`bindCompletionHandoff` step at the composition root instead of an order-dependent
setter. Do not introduce a DI container.

**Risk and validation.** Constructor signature change touches composition and
tests. Existing bootstrap/runtime composition tests cover wiring.

## 6. Rejected or deferred approaches (over-engineering guard)

- **State-machine library or generic event bus.** The state set is small and
  local; intent methods plus derived predicates remove the ambiguity without a
  new runtime dependency or DSL.
- **Splitting `SessionExecutions` into several classes.** The registry is
  intentionally shared by the framework, `tool_ctl`, recovery, and Runtime; the
  fix is a narrow external interface, not more types.
- **Removing suppression markers or convergence waiters.** Required by the
  Specification; keep them and annotate their Host-lifetime reason.
- **Rewriting `waitForFrameworkOrSteering` or `waitForToolProgress`.** The
  Promise race handling is subtle but covered and not shown defective; only
  touch it if OPT-3/OPT-6 change its event contract.
- **Making `tool_ctl` an ordinary extension-contributed Tool.** The Host owns
  its execution registry; reserving the name and injecting it from composition
  is sufficient. No extension capability is needed.
- **Client-side `execution.ts` restructuring.** The WebSocket client
  presentation was not part of this assessment.
- **Renaming public events/records or changing model-facing schemas.** Out of
  scope; no finding requires it.

## 7. Proposed sequencing and validation

Ordering reflects dependency and payoff. Each phase is a separately explainable
scope; none is authorized until the owner confirms it. No commits are made
without explicit approval (Development Workflow §12).

| Phase | Candidates | Character | Minimum focused validation |
|---|---|---|---|
| 1 | Delete `pendingEvent` (OPT-5 part); trim unused command-runner surface (OPT-8); explicit discriminants and one drop helper (OPT-7) | Small, low-risk deletions and type tightening | Focused unit tests for async-tools, Runner, Runtime scheduler drops, and process runner; `npm run lint` |
| 2 | Intent methods and derived predicates (OPT-1); single completion-consumption path (OPT-3); drop duplicate index (OPT-5) | Core cohesion refactor; behavior-preserving | `framework.test.ts`, `AgentRunner.tool-pipeline.test.ts`, relevant `AgentRunner.test.ts`, `exec-tool.test.ts`; `npm run lint` |
| 3 | Supervisor facade for Runtime (OPT-2); Host-tool injection and structural slot exemption (OPT-4) | Boundary cleanup across Runner/Runtime/Composition | `RuntimeApp.test.ts`, `registry-builder.test.ts`, `runtime-builder.test.ts`, `runtime-composition-manager`/coordinator tests, `framework.test.ts`; type check and `npm run lint` |
| 4 | Extract Host completion delivery helper (OPT-6); optional gate consolidation (OPT-9) and state-ownership alignment (OPT-10) | Structure/readability; do only if owner wants them | Same as phases 2–3 plus bootstrap/composition tests |

Per [Development Workflow](../../../governance/development-workflow.md) §8:

- Unit layer uses `npx vitest run --config vitest.unit.config.ts <focused paths>`
  during iteration; `npm test` for the routine unit layer when the phase is
  complete.
- `npm run test:fitness` and `npm run build` are used at the owner's chosen
  gate, after focused checks pass. `git diff --check` before any commit.
- No new test infrastructure is planned. If an existing test reaches
  `SessionExecution` fields directly, adapt it through the factory or registry
  rather than weakening the assertion.
- Documentation-only work (this record) needs only link verification and
  `git diff --check`; no production tests are required.

Exit criteria for any accepted phase: observable Agent, Runtime, and
model-facing behavior unchanged; all existing focused expectations still hold;
lint and the phase's focused tests pass; no new public type or configuration
option introduced beyond the accepted candidate.

## 8. Open owner decisions

1. Whether to pursue any candidate at all, and whether to record accepted ones
   as follow-up entries in the Plan or only track them in this record (editing
   the Accepted Plan requires owner approval).
2. Classification of OPT-2 and OPT-4: Small Change under direct owner scope
   confirmation, or Architecture Slice with its own gate.
3. Which optional low-priority items (OPT-9, OPT-10) are worth doing now versus
   leaving as known debt.

At assessment time no decision had been recorded, so no Plan Item, code
change, test change, or status transition was implied. The subsequent owner
decision and its limited scope are recorded in §9.

## 9. Owner decision and implementation result

On 2026-12-28 the owner approved implementation of the candidates recommended
from this assessment. The work is a behavior-preserving Small Change under
direct owner scope; the accepted Plan, Specification, and ADR-040 were not
edited. No commit was created by this implementation pass.

| Candidate | Result | Delivered scope |
|---|---|---|
| OPT-1 | Adopted (narrowed) | `SessionExecution` is a class with private mutable lifecycle state, guarded intent methods, derived predicates, and read-only compatibility getters. `SessionExecutions` exposes supervision projections/intents (`hasExecutionForSession`, `turnIdsForGeneration`, `protectedGenerations`, `hasLiveExecutions`, `nonconvergedSnapshots`, `cancelGeneration`, `cancelAll`). |
| OPT-2 | Adopted | `RuntimeApp` uses only the supervision projections/intents above and logs cancellation failures through `ExecutionCancellationFailure`. `runtime-builder` imports `createToolControl` from the Runner module entry instead of a deep path. |
| OPT-3 | Adopted | New `src/core/runner/host-completion.ts` (`HostCompletionDelivery`) owns Host completion rendering, strict/transcript-resolved Turn selection, and consumption. `AgentRunner` uses it for Host-origin Turns, claimed steering items, framework terminal events, and history projection. |
| OPT-4 | Deferred | No generic `hostTools` injection, generic admission validator, or slot-exemption schema was added. |
| OPT-5 | Adopted | Removed `pendingEvent` and the framework's shadow `executions` set. Kept the Turn-local `waiting` set because it is not derivable from the shared registry. |
| OPT-6 | Adopted as part of OPT-3 | The small `HostCompletionDelivery` helper was merged with OPT-3; no new framework or abstract base class was introduced. `consume` retires in `finally`, so a failed append leaves the completion eligible for transcript recovery. |
| OPT-7 | Partially adopted | `RuntimeApp.dropPendingMessages` unifies abort, non-accepting enqueue, and shutdown queue drops, preserving suppression versus request settlement. Queue `kind: 'user'` discriminants and broader queue typing were not changed. |
| OPT-8 | Not adopted; finding corrected | `RunCommandOptions.turnId` is live: `runtime-builder.commandRunnerForTurn` routes a Turn's command runner by `runOptions.turnId` to the captured sandbox runner, with existing test coverage. `started`, `onExit`, and `detached` are also consumed and tested, so no command-runner surface was deleted. |
| OPT-9 | Deferred | Request completion gates remain separate; no dual-gate consolidation. |
| OPT-10 | Partially adopted | `bootstrapRuntime` creates one `ToolExecutionRuntimeState` per Runtime and injects it into `AgentRunner`, isolating slots/quarantine/disabled units from the process-global fallback. Moving `setCompletionHandoff` to constructor injection was deferred. |

Regression coverage added to `src/core/runner/AgentRunner.tool-pipeline.test.ts`:
when a Host-origin completion append fails, the live execution entry is still
retired and a later Runner attempt reconstructs the `host_task_completion`
record from the transcript.

Validation actually run for this implementation:

- Focused unit runs during iteration: `framework.test.ts` (27), `AgentRunner.tool-pipeline.test.ts` (44), `AgentRunner.test.ts` (82), `RuntimeApp.test.ts` (107), `RuntimeApp.intake.test.ts` (32), `registry-builder.test.ts` (27), `runtime-builder.test.ts` (24); process-runner files have no diff and were included in the full run below.
- `npm test`: 159 test files passed; 2,380 tests passed, 14 skipped.
- `npm run lint`: root `tsc --noEmit` and workspace lint/type checks passed.
- `npm run test:fitness`: 10 files, 16 tests passed.
- `npm run build`: client build, host build, WebSocket client asset verification, and host build audit passed (462 files).
- `git diff --check`: clean. OPT-8 attempt was fully reverted; `exec-types.ts`, `exec-tool.ts`, and `exec-tool.test.ts` have no diff.
