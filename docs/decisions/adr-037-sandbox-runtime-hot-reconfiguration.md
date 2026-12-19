# ADR-037: Applied Sandbox Runtime with a Turn-Boundary Switch

> - **Status:** Accepted
> - **Decision date:** 2026-12-14 (revision 2)
> - **Owner:** Project owner
> - **Acceptance:** Accepted by the owner on 2026-12-14. The four contract
>   revisions it names are applied in
>   [Sandbox Execution](../specifications/sandbox-execution.md),
>   [Runtime Composition](../specifications/runtime-composition.md),
>   [Approval Lifecycle](../specifications/approval-lifecycle.md) and
>   [Configuration](../specifications/configuration.md). Implementation and
>   validation remain with the Change; Delivery is not authorized by this
>   acceptance.
> - **Related Plan:** [Sandbox Runtime Hot Toggle](../changes/archive/sandbox-runtime-hot-toggle/plan.md)
> - **Specifications:** [Sandbox Execution](../specifications/sandbox-execution.md),
>   [Runtime Composition](../specifications/runtime-composition.md),
>   [Approval Lifecycle](../specifications/approval-lifecycle.md)
> - **Evidence:** [Spike Results](../changes/archive/sandbox-runtime-hot-toggle/spike-results.md)
> - **Supersedes:** none; amends the startup-only Sandbox opt-in and the
>   startup-only `network` amendment in [ADR-028](adr-028-mxc-windows-exec.md).
>   It does not change the plan projection
>   ([ADR-031](adr-031-shared-sandbox-filesystem-plan.md)), the temporary
>   directory ([ADR-033](adr-033-exec-shared-temporary-directory.md)), the
>   PATH derivation ([ADR-035](adr-035-host-path-parity.md)) or the Session
>   grant rule ([ADR-036](adr-036-exec-session-files-write.md))
> - **Revision 2:** independent review addressed. The "preparing" state is
>   withdrawn, failure now rolls the saved file back, Child Turn inheritance is
>   defined, and two claims that overstated the surrounding system are corrected.

## Context

`agents.sandbox` is startup-only: one of several restart-bound settings, beside
Memory persistence `[docs/architecture/runtime.md:273-274]` and Extension
enablement `[docs/architecture/runtime.md:239-240]`. Unlike those, its
restart requirement is what makes containment impractical to try and impossible
to withdraw after a bad mount rule is discovered.

Most operator switches already publish to later Turns through one reference
switch: Agent enablement, shared Tool deny, Skills and the global execution
policy.

Sandbox facts are different in shape only: one normalized config, one immutable
`FilesystemPlan`, one native `CommandRunner`, the dependency reads and the shared
Exec temporary directory. Today they are created at bootstrap and spread by
value into the `builtin-environment` unit, the host file-tool policy, the
approval filesystem check, the Session files grant, the Smart Reviewer inputs and
the permission-mode prerequisite.

Two constraints frame the decision:

- The system prompt reports `hostTempDirectory` and the shared Exec temporary
  grant, both computed from the plan at Turn admission. A plan switch inside an
  admitted Turn would make the prompt and the next tool call disagree.
- An issued Smart evaluation and a delivered approval must not silently change
  containment while the user is deciding.

## Decision

1. One frozen `SandboxRuntime` value owns the config, the plan, the native
   runner, the dependency reads and the shared Exec temporary directory. A holder
   publishes it with a generation, with the capture discipline of
   `AgentPolicyState`.
2. Each Root Turn captures the generation once at admission. Admitted Turns,
   issued evaluations and delivered approvals keep the generation they captured.
   The plan changes at a Turn boundary, never mid-Turn. A Child Turn inherits the
   generation of the parent Turn that spawned it, because it is constructed during
   that Turn and must not be approved against one plan and executed against
   another.
3. A Settings save for `agents:sandbox` applies inline, in the shape the LLM
   section already specifies: validate, prepare the candidate runtime off the
   current publication, publish only when every step succeeds, and on failure
   before publication restore the previous file and report the failure. There is
   no intermediate "preparing" state, no new status vocabulary and no fallback to
   host-direct execution.
4. Permission modes are declared, and the effective value is folded with the
   generation in effect for the reader: `effective = sandboxEnabled ? declared :
   manual`, where an admitted Turn and its Child Turns use the generation they
   captured while Session-level commands and emitted client state use the published
   generation. Every reader and every emitted state carries the folded value, so
   `SessionPermissionState` does not change and no consumer needs the capability. A
   disable therefore writes no Session state, which removes the revert ordering and
   the revert-to-publish gap, and it does not change the mode an admitted Turn
   authorizes against; an enable makes a previously declared mode effective again
   for new Turns. Decided on 2026-12-14: a disable does not forget the declared
   mode, and while the capability is missing the panel shows the effective
   `manual`, because the protocol carries only the effective value. The registry
   caches the folded value per (session, declared, capability) so object identity
   does not churn under the approval fingerprints, and emits published-fold changes.
   `allow_all` handling moves to the registry change stream so a capability-driven
   transition supplies the same `session_allow_all` candidates a user selection
   supplies, only for pending requests whose active Root or Child Turn captured
   Sandbox enabled. Requests from Sandbox-off Turns still require human approval.
   Each candidate still finalizes after its required checks.
5. Enabling from a Sandbox-off start is in scope: the Environment unit resolves
   its policy and bridge per call, so a registration made while Sandbox was off
   can execute contained later without re-registration. The existing per-call
   seam is reused; only its "nothing to override" defaulting must learn to express
   "the current generation has no policy", which is about three lines per Tool and
   no factory signature change. The apply reports `warnings`, the field the LLM
   section already returns, and adds no separate client notice.
6. The permission-mode prerequisite reads the published generation, not the
   bootstrap configuration, so a hot enable makes `allow_all` selectable and a hot
   disable cannot leave a selectable mode the runtime cannot satisfy.
7. Publication is internal. It is not a public Extension hot-load or
   code-replacement API, and it does not add a second production path for
   containment.

## Alternatives considered

- **Re-publish the `builtin-environment` registry unit.** The composition
  machinery supports it and `applyLlmConfiguration` is a working precedent, but
  the unit captures its plan, policy and bridge at registration, and
  `enableUnit` can only re-run a unit that bootstrap already loaded. It was
  rejected as the primary mechanism because the Spike showed the Exec layer is
  already parameterized: a generation swap adds candidate staging, retirement and
  pin churn for a change no Tool definition depends on. The registry path stays
  available if a future change needs the Tool set itself to differ by Sandbox
  state.
- **Apply the plan immediately, mid-Turn.** Rejected on evidence: the plan
  decides facts the system prompt already reported at admission, so the Turn
  would describe host-direct execution and then run contained.
- **Facade objects over the frozen policy and bridge.** Rejected: nine Tool
  factories branch on `bridge`/`policy` presence inside their execution path, so
  a facade cannot represent the "no bridge" state that a Sandbox-off start needs.
  The accessor form is the honest one.
- **Keep restart-only and improve the messaging.** Rejected by the owner's
  request: containment should be a normal setting, and "discovered a bad mount
  rule, must restart to withdraw it" is the concrete cost.

## Consequences

- The `agents:sandbox` Settings section reports the apply outcome instead of a
  startup difference; the restart marker disappears for this section only. The
  existing `applicationState` vocabulary and the existing `fileState`/`rollback`
  failure reporting are reused, so no client type is widened.
- Enabling costs one Host capability probe plus runner construction, about 0.12 s
  on Windows and about 0.85 s on Linux at first activation, inside the existing
  60 s client request budget.
- Two runtimes can be alive at once while an admitted Turn finishes. Containment
  is never weakened for a running command, and no command is aborted to publish.
- `docs/specifications/sandbox-execution.md` stops calling the configuration
  startup-only; `runtime-composition.md` gains one internal reconfiguration
  entry; `approval-lifecycle.md` records the declared-mode fold and the untouched
  pending entries; `docs/architecture/configuration.md`,
  `docs/architecture/builtin-tools.md`, `docs/architecture/runtime.md` and
  `docs/specifications/configuration.md` lose their startup-only statements for
  this section.
- No client change is required: the panel already renders `restartRequired` and
  any non-`current` application status generically, and already handles a
  `rollback_failed` result.
- `agents:memory` and Extension enablement keep their restart semantics. This
  ADR does not generalize to them.

## Open questions

- **Runner accumulation.** `CommandRunner` is a bare function with no disposal
  contract, so no publication releases anything explicitly. Twenty successive
  publications kept creation time flat on both hosts with a zero per-cycle RSS
  delta, and the first runner was still usable at cycle twenty. Node exposes no
  handle count, so released container handles are unproven rather than assumed;
  the Plan's SHT-7 repeats the measurement inside a live Runtime, and a runner
  lifecycle seam becomes a follow-up item only if that shows growth.
- **Probe cost under load.** The activation numbers were measured in a dedicated
  probe process. SHT-7 measures the same switch inside a running Runtime; if the
  probe blocks the Turn loop, preparation moves off the event loop.
- **Composition of the 0.85 s first activation.** Steady state is about 29 ms per
  publication, so the one-off cost was not isolated between SDK load and first
  container or image setup. Recorded as measured-but-unexplained; it does not
  change the decision.
