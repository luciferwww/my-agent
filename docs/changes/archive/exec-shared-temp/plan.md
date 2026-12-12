# Exec Shared Temporary Directory

> Status: Accepted; delivered and validated
> Type: Architecture Slice
> Acceptance: The owner accepted [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md) and the contract revision on 2026-12-13 after the recorded automated checks and an interactive Agent verification of the handoff. All Plan items are Completed.

## Problem

A sandboxed `exec` writes into a private temporary root that is created for one
command and removed when the command ends. When a model writes a file into
`%TEMP%` and then tries to deliver it, the file is already gone, and no host tool
could have read it even before removal: the private root is not part of the
`FilesystemPlan` that the host file tools consume.

The same gap blocks legitimate flows such as "generate a PNG or CSV with a
script, then deliver it", which [Session Work Files](../../active/session-work-files/plan.md)
records as the remaining `Generating a persistent file with exec` gate.

## Evidence

Retro-recorded MXC observations under [spike-results.md](spike-results.md) show:

- On Windows, MXC rewrites the container's inherited `TEMP`/`TMP` into
  `<inherited LOCALAPPDATA>\Packages\sandbox.{GUID}\AC\Temp` and does not create
  that directory. Passing a different `TEMP` value in the initial environment
  therefore cannot move the command's temporary directory.
- On Windows, a process launched by the trusted bootstrap keeps any `TEMP` value
  the bootstrap sets for it, and MXC does not rewrite it again.
- MXC enforces granted paths outside the owned root on both platforms: writable
  roots accept writes, and ungranted paths do not.
- On Linux, `/tmp` stays namespace-private, but a granted subdirectory of `/tmp`
  is bound into that private view and written through to the host, so the same
  `<host temp>/my-agent-tmp` path works on both platforms.

## Scope

- On Windows and Linux, use one fixed host-visible directory
  `<host temp>/my-agent-tmp` as the command's temporary directory: the child
  `TEMP`/`TMP` on Windows and `TMPDIR` on Linux.
- Create it on the host before launch and add it to the `FilesystemPlan` as a
  write grant with a new `exec-temp` source, so host file tools and the Exec
  projection consume the same authorization.
- On Linux, the existing "policy must not overlap host `/tmp`" guard already
  rejects the host `/tmp` root and its ancestors while permitting a strict
  subdirectory, so no guard behavior changes. Keep that boundary and cover it
  with a focused test: granting `/tmp` itself stays rejected.
- Leave everything else about the private root unchanged: `HOME`,
  `USERPROFILE`, `LOCALAPPDATA` and the npm cache stay inside the per-Exec root
  and are still removed when the command ends.
- Do not add a configuration switch. A "private temp" mode would only reproduce
  the defect this Change exists to remove.

## Non-goals

- Granting `exec` write access to the Session files directory, or supplying the
  native Session files lease in production. The shared temporary directory is
  not a delivery directory.
- Closing `Publishing an existing file` or any other image-delivery gate.
- Fork inheritance, delegated exchange directories, or any cross-Session read
  grant for Session files.
- Retaining or cleaning up files in the shared temporary directory. Cleanup
  stays the command's and the user's responsibility, as recorded in the prompt
  contract.
- Changing `cwd`, approval behavior, or network policy.

## Boundaries that need an owner decision

1. **Visibility trade-off.** Granting `<host temp>/my-agent-tmp` makes that
   directory readable and writable by every sandboxed command of this user and
   removes automatic cleanup. That is why nothing secret may be written there.
2. **Relationship to Session Work Files.** That Change lists `system TEMP` as
   out of scope and defers `exec` persistent output. This Change proposes to
   replace that deferral with a narrower delivery path: temporary handoff, then
   a host file-tool write. The existing Plan text is amended only after this
   Plan is accepted.
3. **Deny precedence.** If a configured deny rule covers the shared temporary
   directory, `exec` must fail explicitly instead of silently falling back to a
   private directory.

## Plan items

| Item | State | Outcome and gate |
| --- | --- | --- |
| EST-0: Record MXC temporary-directory evidence | Done | Observations recorded in [spike-results.md](spike-results.md). Recorded retroactively: no accepted Spike Specification preceded execution, and the owner chose to record the existing observations rather than re-run them. |
| EST-1: Accept the decision | Completed | [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md) is `Accepted`; the owner accepted it on 2026-12-13. |
| EST-2: Accept the contract revision | Completed | The revision from [specification.md](specification.md) is present and accepted in [Sandbox Execution](../../../specifications/sandbox-execution.md) and [Builtin Tools](../../../architecture/builtin-tools.md). |
| EST-3: Deliver the implementation | Completed | Code is delivered and recorded below. The Session Work Files deferral is still **not** amended, because that Change keeps its own boundary. |
| EST-4: Validate and synchronize | Completed | Focused, native Windows/Linux and interactive Agent validation are recorded below; ADR, Specification, Current Architecture and indexes are synchronized. |

## Validation approach

- Focused unit tests: envelope validation for the shared directory (absolute,
  outside the owned root, realpath containment), plan grant source and
  projection, prompt wording with and without the shared directory, and the
  existing Linux `/tmp` guard rejecting the `/tmp` root while accepting a
  subdirectory (behavior unchanged; a focused test records it).
- Native Windows MXC check: a real `exec` writes `%TEMP%\probe.txt`, the command
  completes, and a host file tool reads the same file afterwards.
- Native Linux MXC check: the same sequence through `$TMPDIR`, plus confirmation
  that the rest of `/tmp` stays namespace-private.
- Regression: existing private-root behavior (`HOME`, `LOCALAPPDATA`, npm cache
  removal), deny precedence, and the private `/tmp` view are unchanged.
- Documentation: link checks and `git diff --check`.

## Implementation and validation record (2026-12-12)

Implementation:

- `common/exec-temp.ts` owns the fixed directory name, the resolved-path helper, and owner-only creation: on POSIX the directory is mode `700`, and a path that is a symbolic link, reparse point, non-directory or another owner fails the command instead of being trusted.
- `createFilesystemPlan` accepts the resolved directory and authors one `exec-temp`
  write grant; `execTempGrantRoot` reads it back.
- Runtime resolves and creates the directory at plan composition and passes it to
  the plan.
- `mxc-runner` requires the grant, rejects a denying or read-only ancestor, adds
  the directory to the projection, and delivers it in the bootstrap envelope.
- `bootstrap` validates the shared value (absolute, not overlapping the owned root
  after realpath) and sets `TEMP`/`TMP` on Windows or `TMPDIR` on Linux.
- The prompt reports the host-visible directory when the plan authorizes it and
  keeps the previous paragraph otherwise.

Validation results:

- Focused unit suites (`vitest run --config vitest.unit.config.ts
  src/builtins/tools/environment src/core/prompt src/runtime`) — 618 passed,
  6 skipped. This includes the shared-directory helper, the plan grant, the
  bootstrap envelope, the prompt branches and the runner guards.
- Native Windows `mxc.integration.test.ts` — 9 passed, 4 skipped (three
  Linux-only checks and the network opt-in): the command wrote its temporary
  file, a host process read it after exit, the plan-derived policy authorized a
  host read and a later host write there, and a temporary path outside the grant
  stayed unavailable.
- Native Linux (bubblewrap 0.9.0, Node 24.21, copy of this working tree):
  `mxc.integration.test.ts` — 12 passed, 1 skipped (network opt-in). The same
  shared-directory checks passed through `TMPDIR`, writes to the rest of `/tmp`
  stayed invisible to the host, and the shared directory ended at mode `700`.
- Linux focused unit checks: the shared-directory helper (5) and the runner
  suites (19 passed, 4 skipped) passed; `filesystem-plan` still shows the
  pre-existing deduplication failure listed below.
- Guard behavior: adding a path below host `/tmp` to the policy is accepted
  because the guard rejects `/tmp` and its ancestors only. Only a comment and a
  focused test were added; no guard logic changed.
- `tsc --noEmit` passes for `tsconfig.json` and `tsconfig.host.json`.
- Documentation: relative links resolve and `git diff --check` passes.
Known failures outside this Change:

- `src/architecture-fitness/ft-13-source-layout-convergence.test.ts` fails on
  pre-existing deep imports from the earlier merge.
- `src/platform/config/agent-config-bootstrap.test.ts` fails on a Windows
  `symlink(..., 'file')` call that needs privileges.
- `filesystem-plan.test.ts > uses platform identity for grant deduplication`
  asserts two grants for one repeated Linux path; it fails only on Linux and is
  unchanged by this delivery.
- `extensions/websocket-channel/client` suites need `@vitejs/plugin-vue`, which
  the root test run does not load.

## Risks

- A model may treat the shared temporary directory as a delivery directory.
  Mitigated by prompt wording only; the contract keeps Session files as the
  deliverable destination.
- Files accumulate. Proposed for owner acceptance and recorded in the contract
  rather than hidden.
- The shared directory becomes a cross-command channel. Proposed for a
  single-user host; the owner must accept that trade-off, and it must not be
  described as isolation.
- Failure modes differ per platform: an ungranted path is `EPERM` on Windows and
  does not exist on Linux. Diagnostics must not claim one behavior for both.
- The directory is required, so a configured deny rule **or** a read-only grant
  covering it fails `exec` before launch. A configuration that reads all of the
  host temporary directory therefore disables `exec` until the configuration stops covering it.
- The fixed name can be squatted on a multi-user host: another local user who
  pre-creates `my-agent-tmp` or replaces it with a link now makes `exec` fail
  rather than receive that user's directory.

## Review findings (2026-12-12, before acceptance)

An independent document review found these defects; all are corrected above or
recorded here for the owner:

| Finding | Resolution |
| --- | --- |
| Plan and Spike Results claimed the Linux `/tmp` guard had to be narrowed | Corrected: the guard already allowed a strict subdirectory; only a comment and a test were added |
| Statuses read Accepted/Done before any owner review | Reset to `Proposed` / `Blocked` |
| Session Work Files was amended before its own boundary allowed it | Reverted; the amendment waits for acceptance |
| Validation claimed a second `exec` read the shared file | Corrected to a host file read |
| The revision draft differed from the migrated contract in four places | Revision draft aligned with the migrated text |
| BOM markers on two Change documents | Removed |
| Stale Spike follow-up that asked to re-verify before proposing Linux scope | Replaced |
| Spike Method described only the Windows fixtures | Linux method added |
| Directory-enumeration visibility outside grants was missing from the contract | Added to the Limits paragraph |
| Shared directory was created with the default mode and an existing path was trusted without checking its owner or link type | Hardened: owner-only `700` creation, symbolic-link/reparse/non-owner rejection; spec, ADR and this Plan updated |
| Validation lacked the read-only-grant branch, host-policy readability and Linux `/tmp` remainder evidence | Added the focused unit and integration checks recorded above |

## Out of scope

`exec` delivery into Session files, native Session files leases, fork
inheritance, and any change to approval or network policy.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
