# Specification Revision: Exec Shared Temporary Directory

> Status: Accepted 2026-12-13; implementation and validation recorded in [plan.md](plan.md)
> Type: Contract revision for a Stable Specification
> Applies to: `docs/specifications/sandbox-execution.md`, the prompt contract, and `docs/architecture/builtin-tools.md`
> Related Plan: [plan.md](plan.md)
> Related decision: [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md)

The wording that this revision replaces is quoted so each edit is reviewable.
It has already been replaced in the owning documents by the proposed text, which
is present only as a pending, unaccepted revision.

## 1. `sandbox-execution.md` — Host file-tool policy

### Previous

> With Sandbox enabled, Runtime builds one immutable `FilesystemPlan` from
> dependency reads plus configured read/write/deny and eligible Windows host
> `PATH` directories.
>
> Native OS access and per-Exec TEMP remain backend runtime facts and are never
> added to the host-tool plan.

### Proposed

> With Sandbox enabled, Runtime builds one immutable `FilesystemPlan` from
> dependency reads plus configured read/write/deny, eligible Windows host `PATH`
> directories, and one `exec-temp` write grant for the shared temporary
> directory on Windows and Linux.
>
> Native OS access remains a backend runtime fact and is never added to the
> host-tool plan. The per-Exec private root also stays outside the plan. The
> shared temporary directory is the single exception: it is authored in the plan
> so host file tools and the Exec projection consume one grant.

## 2. `sandbox-execution.md` — Scratch and temporary-file contract

### Previous

> For scratch files needed only within one `exec` call, the prompt recommends the
> command's own temporary directory instead. When tools are visible, the prompt
> reports the host system temp path if Sandbox is disabled or the existing
> filesystem policy allows writing there. [...] The prompt asks the model to
> clean up its own temporary files. This adds neither a sandbox grant nor
> automatic cleanup to Session files.

### Proposed

> Scratch files belong in the command's temporary directory, not in Session
> files. With Sandbox enabled, that directory is the shared `exec-temp` grant
> rather than a directory inside the private root: it survives the command, and
> host file tools can read what a command wrote there. The prompt reports its
> absolute path and states that deliverables still belong in Session files. The
> framework does not clean it up, and the prompt asks the model to remove what it
> created.
>
> On Linux the shared directory is a granted subdirectory of host `/tmp`; the
> rest of `/tmp` remains namespace-private and is discarded with the command.
> With Sandbox disabled, the previously documented behavior is unchanged: the
> prompt reports the host system temp path when policy allows writing there.

## 3. `sandbox-execution.md` — Trusted bootstrap and environment

### Previous

> One private stdin JSON envelope contains unchanged command, owned root and
> validated caller environment.
>
> Prepare Windows-rewritten directories and stable private home/appdata/tmp/cache
> within the owned root before user code. Set child TEMP/TMP/LOCALAPPDATA
> accordingly.

### Proposed

> One private stdin JSON envelope contains unchanged command, owned root, the
> shared temporary directory, and validated caller environment.
>
> Prepare Windows-rewritten `LOCALAPPDATA` and stable private home/appdata/cache
> within the owned root before user code. On both platforms set the child
> temporary directory to the shared directory instead of a path inside the owned
> root: require an absolute value, reject one equal to, inside, or an ancestor of
> the owned root, create it owner-only (a symbolic link, reparse point,
> non-directory or another owner fails instead of being trusted; POSIX mode is
> restricted to the owner), and reject a realpath that overlaps the owned root.
> The owned-root containment check continues to apply to every other prepared
> directory. Windows sets `TEMP`/`TMP`; Linux sets `TMPDIR`, which no longer
> defaults to `/tmp`.
>
> On Linux, reject configured paths that resolve to host `/tmp` or to an ancestor
> of it, because the namespace-private view depends on that root staying
> unshadowed. Paths strictly below host `/tmp` are permitted and are bound into
> the private view.

## 4. `sandbox-execution.md` — Exec projection and cleanup

### Previous

> The Exec projection emits plan read grants as read-only, plan write grants as
> read-write except where the same canonical root is also read-only, and the deny
> overlay unchanged; the private Exec root is always read-write.
>
> Native wait, stream closure and owned TEMP cleanup precede confirmed release.

### Proposed

Add one sentence to the projection paragraph:

> The shared temporary directory is required in addition to the private Exec
> root: a deny rule or a read-only grant covering it fails the command before
> launch instead of falling back to a private directory.

Amend the cleanup paragraph:

> Native wait, stream closure and owned root cleanup precede confirmed release.
> The shared temporary directory is not removed.

Record the platform difference for diagnostics:

> An ungranted path is rejected with an access-denied error on Windows and is
> simply absent under the private `/tmp` view on Linux; do not describe one
> behavior as the other.

## 5. `sandbox-execution.md` — Required focused checks

### Previous

> Real Windows tests verify allowed/denied content, metadata, aliases, network
> denial, private TEMP and process-tree termination.

### Proposed

> Real Windows tests verify allowed/denied content, metadata, aliases, network
> denial, the private root and its cleanup, the shared temporary directory
> surviving a command, being readable by a later host tool and being owner-only,
> deny precedence for that directory, and process-tree termination. Real Linux tests
> verify the same shared-directory behavior through `TMPDIR` and confirm that the
> remainder of `/tmp` stays namespace-private. An ungranted path is refused with
> an access-denied error on Windows and is simply absent under the private `/tmp`
> view on Linux; diagnostics must not describe one behavior as the other.

## 6. Prompt contract

The `# Environment` section currently states, for `exec`:

> For scratch files needed only within one exec call, use that command's
> temporary directory, not session files. [...] Do not substitute the host temp
> path. Clean up scratch files you create, and do not rely on them being
> available in later calls.

Proposed replacement when the shared directory is available:

- Report `Exec temporary directory (host-visible): <path>`.
- State that `%TEMP%` and `%TMP%` (PowerShell `$env:TEMP`) or `$TMPDIR` resolve
  there and its contents survive the command.
- State that other tools can read those files, that deliverables still belong in
  Session files, and that the framework does not remove them.

When the shared directory is unavailable, keep the current paragraph unchanged.

Remove the sentence `Do not substitute the host temp path` only in the shared
case, where it would contradict the reported path.

## 7. `architecture/builtin-tools.md`

### Previous

> A fixed Node entry inside the boundary prepares private HOME/appdata/TEMP and
> applies the plan before user code.

### Proposed

> A fixed Node entry inside the boundary prepares private HOME/appdata and
> private npm data, points the command's temporary directory at the shared
> `exec-temp` grant instead of the private root, then applies the plan before
> user code.

## 8. ADR-028 amendment

The current statement `A fixed trusted Node entry inside the sandbox prepares
private TEMP` becomes:

> A fixed trusted Node entry inside the sandbox prepares private HOME/appdata and
> points the command's temporary directory at the shared `exec-temp` grant
> instead of the private root.

This is already recorded on ADR-028 as an amendment note marked proposed; it takes
effect when the decision is accepted. ADR-028's status and its other decisions do
not change.

## Validation for this revision

- Link checks and `git diff --check` pass for the pending revision.
- Implementation validation is recorded in [plan.md](plan.md) under the
  implementation and validation record: focused unit tests, the native Windows check, and the native Linux
  check.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
