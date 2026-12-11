# Session files and Sandbox handoff

## Resume on another machine

From a clone with `origin` pointing at this repository:

```powershell
git fetch origin
git switch --track origin/research/session-files-exec
npm ci
```

If the branch already exists locally, switch to it and pull with `--ff-only`
instead. Use Node `>=24.21.0 <25` (verified with `24.22.3`). Windows MXC tests
need a Windows host that supports ProcessContainer; skips on another host do
not validate Windows behavior. Use a disposable Agent Home for experiments;
no local Agent settings, credentials, or fixture files are needed from the
previous machine.

## What this branch contains

- Root Session `files` remain the default for deliverables. Runtime owns
  the effective filesystem plan used by host file tools and filesystem
  preflight for Dynamic Approval. A Fork uses its own directory; delegated
  calls retain the base plan.
- Host tools use system temp for short-lived files when it is writable under
  existing policy. One-command `exec` scratch uses that command's own temp.
  Neither hint grants access.
- Windows startup discovers eligible host `PATH` directories as read-only
  grants. Per-call `env.PATH` is not an authority, and Linux behavior is
  unchanged. See [Sandbox Execution](../../../specifications/sandbox-execution.md).
- The Windows native runner can hold a per-run Session directory lease
  through confirmed teardown; Runtime does not provide production leases.
  `publish_image` remains disabled with Sandbox enabled.

## Verification

```powershell
npx vitest run src/runtime src/builtins/tools/environment src/core/prompt SessionManager.lifecycle
npx tsc --noEmit
git diff --check
```

The Windows sweep returned 657 passed and 8 skipped; the type-check and
whitespace check passed. In real Windows MXC, Miniconda started and loaded
`sqlite3` from the default host `PATH` rules without an installation write
grant. A PowerShell PNG saved and decoded in private TEMP was removed after
the command. With Sandbox off, an isolated Runtime used real `exec` and
`publish_image` to generate and read back a byte-identical Session artifact.
That check used a scripted model, not a live model or browser.

An exploratory Sandbox-on fixture temporarily registered `publish_image`
only for the test run. The allowed synthetic source produced one artifact
with matching bytes; explicit deny produced a policy error and no artifact.
The fixture and registration change were removed. This is not proof of
source identity across approval and open, nor of sibling/Fork isolation for
Sandbox-on publication.

## Continue here

1. Qualify publication of an existing allowed Session image under Sandbox
   before exposing the tool. Keep the existing confined Windows read; bind
   the opened source to the current Turn policy, and cover denied sources,
   sibling/Fork isolation and no artifact on rejection.
2. Separately establish the protected Agent Home provisioning contract and
   connect Runtime to the native per-run directory lease. Do not replace
   that lease with a blanket `work` grant or a pathname-only fallback.
3. After both gates pass, run one real prompt through Sandbox-on generation,
   Session storage, publication, and browser preview/download. Pillow and
   Linux PATH parity were not verified.

See the [active Session Work Files record](plan.md) for the rationale and
earlier comparisons.
