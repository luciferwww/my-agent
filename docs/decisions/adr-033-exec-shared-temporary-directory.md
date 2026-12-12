# ADR-033: Host-visible shared temporary directory for sandboxed Exec

> Status: Accepted; implemented and validated for the recorded Windows/Linux checks
> Decision date: 2026-12-12
> Owner: Project owner
> Acceptance: The owner accepted this decision on 2026-12-13 after the recorded automated checks and an interactive Agent verification of the handoff; [Sandbox Execution](../specifications/sandbox-execution.md) carries the accepted contract.
> Related Plan: [Exec Shared Temporary Directory](../changes/archive/exec-shared-temp/plan.md)
> Specifications: [Sandbox Execution](../specifications/sandbox-execution.md)
> Supersedes: none; amends the "prepares private TEMP" statement in [ADR-028](adr-028-mxc-windows-exec.md) and the Exec projection in [ADR-031](adr-031-shared-sandbox-filesystem-plan.md) once accepted

## Context

Sandboxed `exec` prepares a private root per command and points the command's
temporary directory at a directory inside it. The root is removed when the
command ends, and it is deliberately absent from the `FilesystemPlan`, so host
file tools can never read it.

Consequences observed in real use:

- A file a command generates in its temporary directory cannot be delivered. It
  is unreadable by host tools while the command runs and it is deleted when the
  command exits.
- Script-generated deliverables therefore have no supported path. Session files
  are writable only by host file tools, and native Session file grants are not
  supplied in production.

Three properties of the current boundary were also confirmed by the recorded MXC
observations ([spike results](../changes/archive/exec-shared-temp/spike-results.md)):

- On Windows the container request cannot choose the command's temporary
  directory: MXC rewrites it, anchored on the inherited `LOCALAPPDATA`.
- On both platforms, granted paths outside the owned root are enforced normally,
  so a shared directory works if it is authorized.
- On Linux a granted subdirectory of host `/tmp` is bound into the
  namespace-private `/tmp` and written through to the host, so the same
  `<host temp>/my-agent-tmp` location works on both platforms.

The alternative — granting `exec` write access to the owning Session's files
directory — is the deferred gate recorded in Session Work Files. It depends on a
native per-run directory lease and protected Agent Home provisioning, which are
not available.

## Decision drivers

- A generated file must be able to become a deliverable without merging `exec`
  output into the Session directory grant.
- The boundary must remain one authored authorization model (ADR-031), so the
  host tools and the Exec projection must agree.
- The framework must not depend on MXC rewriting behavior that the public request
  cannot express.
- The change must be small and reversible, and must not add a second runtime
  mode.

## Options considered

1. **Grant host temp itself to `exec`.** Simple and closest to other agents, but
   the writable set would include every other program's temporary files and the
   per-Exec roots that hold virtualized `HOME`, `LOCALAPPDATA` and credentials.
2. **Grant one fixed subdirectory of host temp.** Narrower writable set, and it
   keeps the private root outside the granted tree. Requires one documented
   path in the prompt. Chosen.
3. **Grant `exec` write access to the owning Session files directory.** Removes
   the handoff entirely but requires the deferred native lease and protected
   Agent Home provisioning, so it cannot be delivered now.
4. **Keep private temp and fix only prompt wording.** Cheapest, but it forbids
   script-generated deliverables instead of enabling them.

## Decision

Adopt option 2 on both supported platforms.

- The child `TEMP` and `TMP` on Windows, and `TMPDIR` on Linux, are one fixed
  directory, `my-agent-tmp`, directly under the resolved host temporary
  directory. On Linux that is a granted subdirectory of the otherwise
  namespace-private `/tmp`.
- The directory is resolved and created owner-only by the host while the plan is
  composed, before any command launches: a pre-existing path that is not a plain
  directory, is a symbolic link or reparse point, or is owned by another user
  fails the command, and on POSIX the mode is restricted to the owner. It is
  authorized as a write grant in the
  `FilesystemPlan` with source `exec-temp`, so it is one authored grant for host
  file tools and the Exec projection.
- The value is delivered by the trusted bootstrap, which already owns the final
  child environment. The bootstrap rejects a value that is relative, equal to,
  inside, or an ancestor of the owned root, or that overlaps the owned root after
  realpath. On Windows the container request environment is not the delivery
  mechanism because MXC rewrites it there.
- The per-Exec private root is unchanged and keeps `HOME`, `USERPROFILE`,
  `LOCALAPPDATA` and the npm cache; it remains removed when the command ends.
  `LOCALAPPDATA` must continue to point at the private root on Windows, because
  MXC anchors its package redirect on the inherited value.
- On Linux the existing guard that rejects any policy overlapping host `/tmp`
  keeps rejecting `/tmp` itself and its ancestors, while a configured path
  strictly below `/tmp` is permitted; the recorded evidence supports that.
- The shared directory is not removed by the framework and is not cleaned up
  automatically.
- A configured deny rule or read-only grant covering the shared directory is
  respected: the command fails explicitly rather than falling back to a private
  directory or an unauthorized write.
- There is no configuration switch. A private-temporary-directory mode would
  reintroduce the defect.

## Consequences

### Positive

- A command can produce a file and hand it to a host file tool in a later call.
- Host tools and `exec` still consume one plan; no second authorization model is
  introduced.
- No new lifecycle, lease, or teardown surface is added; the private root keeps
  its existing cleanup.
- One implementation and one contract cover both supported platforms.

### Negative

- Every sandboxed command of the user can read and write the shared directory,
  including files another command created. This is data visibility, not OS
  isolation.
- Temporary files accumulate until the user or a command removes them.
- The prompt must explain a directory that is neither Session files nor the
  system temp path, and a model may still treat it as a delivery directory.
- On Linux the framework now grants a path inside `/tmp`, which weakens the
  previous blanket assumption that `/tmp` is untouchable. The existing guard
  already distinguishes the `/tmp` root from its subdirectories, so it is
  unchanged and gains a focused test.
- The directory is required, so a deny rule or a read-only grant covering it
  makes `exec` unavailable instead of falling back. A configuration that reads
  all of the host temporary directory must be narrowed before `exec` works again.
- Failure diagnostics differ per platform: an ungranted path is `EPERM` on
  Windows and does not exist on Linux.
- The fixed name can be squatted: another user on a multi-user Linux host can
  pre-create `my-agent-tmp`, which now fails the command instead of leaking
  output to that user.

## Validation

- Focused unit tests for envelope validation, the plan grant, prompt output with
  and without the shared directory, owner-only directory creation, and the
  Linux `/tmp` guard.
- A native Windows MXC check showing a real command writing into its temporary
  directory, a host file read finding the file after exit, and an unauthorized
  temporary path staying unavailable.
- A native Linux MXC check for the same sequence through `$TMPDIR`, plus
  confirmation that the rest of `/tmp` remains namespace-private.
- Regression checks that the private root, its cleanup, deny precedence, and
  read-only grants are unchanged.

## Migration and rollback

There is no persisted state and no compatibility window. Rollback removes the
plan grant, the bootstrap value, and the prompt paragraph; files already written
in the shared directory remain on disk and are the user's to delete. No caller
depends on the directory path until a model writes there, so a rollback does not
have to migrate data.

## Follow-up

- A later decision may cover `exec` write access to Session files, which would
  make this handoff optional rather than necessary.

Process authority: [Development Workflow](../governance/development-workflow.md).
