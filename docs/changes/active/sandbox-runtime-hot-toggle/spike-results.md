# Sandbox Runtime Hot Toggle Spike Results

> Status: Completed
> Date: 2026-12-14
> Owner: Project owner
> Execution authorization: owner authorized the Spike experiment on 2026-12-14
> Decision unlocked: [Spike Specification](spike-specification.md) — whether the applied Sandbox can be toggled without a Host restart, and whether the `FilesystemPlan` switches immediately or at a Turn boundary

Verdict: **the hypothesis holds for the Exec and policy layer.** One process can
build a sandboxed runtime, run under it, switch to host-direct execution, build a
second independent sandboxed runtime, and keep the first one usable — with no
registry generation and no restart. The `FilesystemPlan` should switch at a Root
Turn boundary; the P5 probe shows the alternative contradicts the system prompt
already sent for the current Turn.

## Method

A temporary integration probe (not committed) ran on Windows and under WSL
Ubuntu 24.04 through the real `createMxcCommandRunner`, `createFilesystemPlan`
and `createExecTool` entry points, in a throwaway workspace with a synthetic
Agent Home. It built each runtime twice in the same process and interleaved a
host-direct instance, then read the plan-time facts that the system prompt
consumes.

Producing commands were plain `node -e` one-liners running under the native
backend, so the observed denial is the containment's, not a parser's.

## Recorded evidence

| Probe | Windows (MXC BaseContainer) | WSL Ubuntu 24.04 (bubblewrap) |
| --- | --- | --- |
| First runner creation | 92–120 ms | 854–872 ms |
| Second runner creation, same process | 3–4 ms | 17–19 ms |
| Write into a configured deny path, sandboxed | Failed (`EPERM` in the child) | Failed |
| Write into a configured grant, sandboxed | Success | Success |
| Same deny path, host-direct instance in the same process | Success | Success |
| Read the deny path under the second sandboxed runtime | Failed | Failed |
| First sandboxed runtime still usable after the second exists | Success | Success |
| `FilesystemPlan` identical across the two builds | Yes | Yes |
| Enable the Host cannot satisfy (Linux `outbound-and-loopback`) | n/a — mode is Windows-only | Rejected at runner creation, no host-direct fallback |
| `createFilesystemPlan(enabled)` vs `(disabled)` | Defined vs `undefined` | Same |
| Host temp writable under the enabled plan | `false` | `false` |

## Findings

1. **The runtime is fully parameterized, not global.** Two independent runtimes
   coexist in one process; the older one keeps working after the newer is
   created. Nothing in the Exec layer requires a registry generation change or a
   restart, which answers the hypothesis' first half in favour of the reference
   swap over re-publishing `builtin-environment`.
2. **Repeatability is real but the first enable is not free.** The native SDK
   and host probe cost 92–120 ms on Windows and 854–872 ms on Linux, then drop
   to single-digit milliseconds. A Settings save can therefore prepare the
   runtime synchronously enough to report a truthful result, but Linux needs a
   visible pending state rather than an instant toggle.
3. **Failure is explicit.** An unsupported configuration fails at creation. There
   is no path that silently degrades to host-direct execution, which keeps the
   existing contract.
4. **`FilesystemPlan` should switch at a Turn boundary.** The plan decides
   `hostTempDirectory` and the shared Exec temporary grant, and both are baked
   into the system prompt at Turn admission. Applying a new plan mid-Turn would
   have the prompt describe host-direct execution while the next tool call runs
   contained — a divergence no client can display coherently. The plan is
   therefore part of the same Turn-captured runtime as the rest of the policy.
5. **Already issued decisions stay valid.** Because nothing global changes when a
   runtime is published, an admitted Turn or a delivered approval keeps the
   runtime object it captured, which is exactly the owner's decision that issued
   evaluations and pending approvals stay unchanged.

## Limits

- The probe exercised the Exec/policy layer directly, not a live Runtime with
  Sessions, Settings and channels. Wiring the reference into `RuntimeApp`, the
  approval filesystem check and the Settings application path remains delivery
  work, with its own tests.
- No probe covered a Settings save rollback, channel-visible status wording, the
  Session-mode revert, or the native backend under long-lived concurrency.
- Timing numbers are single-host observations, not a latency budget.

## Recommendation

Proceed with an Architecture Slice using the reference-swap design:

- one frozen `SandboxRuntime` value published by a reference switch, captured per
  Root Turn like `AgentPolicyState`;
- enable prepares dependency reads, the shared Exec temporary directory, the
  plan and the runner before publishing, and reports failure without changing
  the applied runtime;
- disable publishes an empty runtime and reverts live `smart`/`allow_all`
  Sessions to `manual` before the switch;
- contract revisions in [sandbox-execution.md](../../../specifications/sandbox-execution.md)
  (startup-only wording, mode/prerequisite rules),
  [runtime-composition.md](../../../specifications/runtime-composition.md) (an
  internal sandbox reconfiguration entry next to `applyLlmConfiguration`) and
  [approval-lifecycle.md](../../../specifications/approval-lifecycle.md) (mode
  revert and pending-entry behaviour), plus review of ADR-031, ADR-033, ADR-035
  and ADR-036.
