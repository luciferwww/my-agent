# Host PATH Parity

> Status: Accepted; HPP-1 completed on 2026-12-13 and the Change archived the same day
> Type: Architecture Slice
> Origin: the owner's principle of 2026-12-13 that Sandbox is a Tool-level boundary and the environment inside a Tool call must stay consistent with the environment outside it, at least for `PATH`. The item was carried by [Sandbox Image Delivery](../../active/sandbox-image-delivery/plan.md) item SID-4 and is split out here because it changes the Exec environment and grant derivation rather than image publication.
> Owner: Project owner
> Acceptance: The owner accepted this Change, [ADR-035](../../../decisions/adr-035-host-path-parity.md) and the specification revision on 2026-12-13 and authorized HPP-1.

## Problem

A Sandboxed Exec child receives a Runtime-selected environment, and `PATH` is
built differently per Host: Windows inherits the Host `PATH` and derives
read-only grants for its eligible directories, while Linux replaces it with the
fixed `/usr/local/bin:/usr/bin:/bin` list and derives nothing. `PATH` is a
reserved caller name on both Hosts, so an Agent cannot compensate.

The user-visible result is that a command reachable by name outside the Sandbox
is not reachable by name inside it on Linux — `/usr/local/sbin`, `/opt/*/bin`
and locally installed toolchains, for example — even when a rule already grants
read access to the directory, because a read grant never enters `PATH`. That
also makes a realistic Linux acceptance command for
[Sandbox Image Delivery](../../active/sandbox-image-delivery/plan.md) unrepresentative of
the host environment.

## Non-goals

- Changing the Windows child value, candidate set, exclusion behavior or
  fallback. Only the code path is consolidated; Windows behavior is unchanged.
- Changing any other child environment value: `HOME`, `TMPDIR`/`TEMP`, the
  private cache, npm offline behavior, reserved names or their matching rules.
- Allowing a caller `environment.PATH` override.
- A second authorization source beside the `FilesystemPlan`, or letting a `PATH`
  entry override a configured `deny`.
- Adding a launch-time validation step or a new error classification.
- Granting `exec` write access to Session files; that stays Gate B in
  [Sandbox Image Delivery](../../active/sandbox-image-delivery/plan.md).
- Covering macOS or any Host beyond the accepted Windows/Linux scope.

## Acceptance criteria

- The Linux child `PATH` is the Runtime Node directory followed by the Host
  `PATH`, joined with `:`, read when the Exec environment is built and falling
  back to the fixed list only when `PATH` is absent; the Windows value is
  unchanged. The plan supplies read grants and never this value.
- Eligible Host `PATH` directories become read-only plan grants under one
  derivation with a per-Host candidate predicate and the existing shared
  exclusion set. Linux adds exactly one term, that host `/tmp` is not a
  candidate: `/` and the temporary-directory ancestors already contain the
  shared host temp target, and the term matters when `TMPDIR` relocates the
  temporary directory. A directory inside the user home remains a candidate.
  Today's error classification is unchanged.
- On Linux, none of the following is mounted: an entry equal to or above the
  user home, an entry under or containing Agent Home, an entry under or
  containing a configured `deny` target, an entry under the host temporary
  directory, `/`, host `/tmp`, the host temporary directory itself or an
  ancestor of either, or an entry overlapping a configured `write` target.
- A configured `deny` still wins over a `PATH`-derived grant, and host file
  tools see nothing beyond the plan.
- Focused Sandbox suites pass on Windows and Linux, and `npm run lint`,
  `npm run build` and `git diff --check` are clean.

## Readiness before Delivery

| Readiness check | State |
| --- | --- |
| Plan Item with explicit acceptance criteria | Yes; HPP-1 below |
| Non-goals and boundaries | Yes |
| Module ownership and dependency direction | `dependencies.ts` owns the derivation; `mxc-runner.ts` owns the child value; Runtime composition connects them, and the `host-path` grant source in `filesystem-plan.ts` stays the only insertion point |
| Compatibility and removal conditions | No configuration, persisted state or caller change; rollback restores the fixed Linux list and the Windows-only call site |
| Accepted ADR | Yes; [ADR-035](../../../decisions/adr-035-host-path-parity.md) accepted 2026-12-13 |
| Accepted Specification revision | Yes; [revision](specification.md) accepted 2026-12-13 |
| Spikes for remaining unknowns | Covered; [spike results](../exec-shared-temp/spike-results.md) R11 shows an ungranted executable directory failing name resolution inside `bubblewrap`, and R12b/R13 cover a granted temporary directory. Only the shared derivation's Linux behavior remains, and HPP-1 validation lists it |
| Named deployment layout for the first release | Not applicable |

Recorded context already available for this decision:

- Windows derivation and its exclusions:
  `src/builtins/tools/environment/process/sandbox/dependencies.test.ts`.
- Real `bubblewrap` behavior for private `/tmp` and the shared temporary
  directory: [exec-shared-temp spike results](../exec-shared-temp/spike-results.md).

## Plan items

| Item | State | Outcome and gate |
| --- | --- | --- |
| HPP-1: Implement Linux `PATH` parity | Completed | Linux inherits the Host `PATH` and gains the shared grant derivation, with the focused checks above recorded [below](#recorded-checks-hpp-1-delivery). |

## Recorded checks (HPP-1 delivery)

Run on 2026-12-13. Linux rows ran in WSL Ubuntu 24.04 with `bubblewrap` and
Node 24.21.0; Windows rows ran with Node 24.21.0 from the local version manager.
The counts are each run's output.

| Check | Result |
| --- | --- |
| `npm run lint` (all workspaces) on Linux | Passed: `tsc --noEmit`, then the `copilot-provider` and `websocket-channel` workspace checks including `vue-tsc` |
| `npm run lint` (all workspaces) on Windows | Passed |
| `npm run build` on Windows | Passed: 62 WebSocket Client assets verified and `Host build audit passed (452 files)` |
| `npm run build` on Linux | Passed with the same two audit results after adding the two platform packages that a Windows-created `node_modules` lacks (`@rolldown/binding-linux-x64-gnu`, `lightningcss-linux-x64-gnu`). The failure without them is a local dependency-install gap, not a build defect |
| `npx tsc -p tsconfig.host.json --noEmit` on Linux | Passed |
| The two sandbox unit files on Windows | 16 passed, 8 skipped (24): the Windows derivation case passes unchanged, and the Linux-only cases skip |
| The two sandbox unit files on Linux | 19 passed, 5 skipped (24): the new Linux derivation, relocated-`TMPDIR` and Linux child-`PATH` cases pass. Removing the Linux `/tmp` term makes the relocated-`TMPDIR` case fail, so it covers that term |
| `npx vitest run --config vitest.integration.config.ts src/builtins/tools/environment/process/sandbox/mxc.integration.test.ts` on Linux | 13 passed, 1 skipped (14), including a command installed in an eligible host `PATH` directory resolving by name inside a real `bubblewrap` sandbox |
| The same integration file on Windows | 9 passed, 5 skipped (14) in the Windows base container; the skipped cases are Linux-only |
| `npx vitest run --config vitest.unit.config.ts src/runtime src/builtins/tools/environment src/core/session` on Linux | 61 files, 732 passed, 6 skipped, no failures. The two Linux cases that failed before this work are fixed by the next two rows |
| `npx vitest run --config vitest.unit.config.ts src/builtins/tools/environment/common/filesystem-plan.test.ts` on both Hosts | 4 passed on Windows and 4 passed on Linux: the identity case compared `root` with itself on non-Windows, so it now always compares the upper-case variant and still expects one grant on Windows, two on Linux |
| `npx vitest run --config vitest.unit.config.ts src/runtime/RuntimeApp.intake.test.ts -t "keeps scratch files out of Session files"` on both Hosts | 1 passed on Windows and 1 passed on Linux: Linux rejects the host temp root itself as a configured path (`config.test.ts`), so the case grants a subdirectory there and asserts the prompt does not advertise a Host temp directory that the policy cannot write as a whole |
| The same three directories on Windows | 61 files, 727 passed, 11 skipped, no failures |
| `git diff --check` | Clean |

Both Hosts were executed: Linux for the new behavior, and Windows for the
unchanged derivation, the full build and the Windows base container. The three
directories have no failing cases on either Host.

## Implementation note

Grants merge only for an identical normalized root and access
(`filesystem-plan.ts:83-92`). A same-root read/write pair would otherwise be
dropped from the write set downstream (`mxc-runner.ts:184-191`), silently making
that path read-only; the shared exclusion set, which already drops every
configured `write` and `deny` target in both directions on Windows, prevents a
`PATH` candidate from overlapping a `write` target, so no additional handling is
planned.

## Related contracts

- [Sandbox Execution](../../../specifications/sandbox-execution.md)
- [ADR-031 Shared Sandbox Filesystem Plan](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md)
- [ADR-035 Host PATH Parity](../../../decisions/adr-035-host-path-parity.md)
- [Sandbox Image Delivery](../../active/sandbox-image-delivery/plan.md)

Process authority: [Development Workflow](../../../governance/development-workflow.md).