# ADR-039: Tri-State Sandbox Modes and Opt-In Permissive Filesystem Baseline

> Status: Accepted; implemented and validated for recorded Windows native MXC and automated unit checks
> Decision date: 2026-12-20
> Owner: Project owner
> Related Plan/Specification: [Plan](../changes/archive/sandbox-enabled-defaults/plan.md), [Sandbox Execution](../specifications/sandbox-execution.md)
> Supersedes: none (amends [ADR-031](adr-031-shared-sandbox-filesystem-plan.md) and [ADR-037](adr-037-sandbox-runtime-hot-reconfiguration.md) only where their opt-in binary enablement and explicit-only filesystem derivation are stated)

## Context

`agents.sandbox.enabled` is a binary opt-in. When enabled, my-agent builds a
default-deny `FilesystemPlan` from explicit configuration, dependency reads,
eligible host `PATH` directories, the shared Exec temporary directory and the
per-run Session files grant. Agent Home and ordinary local directories are not
implicitly readable. That is useful as a strict maintenance mode, but not a
usable everyday default.

The owner chose a tri-state control on 2026-12-19:

- `off`: existing host behavior, no Sandbox preparation;
- `strict`: preserve today's explicit-authorization behavior;
- `permissive`: a new explicit opt-in broad-read/narrow-write baseline modeled
  after Codex, with minimal hard protections.

Existing Runtime hot-apply and Root Turn capture already provide the right
publication and isolation boundary. Windows MXC BaseContainer does not cascade
volume-root grants, so a broad fixed-drive read baseline and explicit
volume-root rules need immediate-child expansion. Spike S11 verified that
expanding current root entries into ordinary grants works, and that this can
be snapshotted per Root Turn so new top-level directories appear without a
Host restart. The design must keep host file tools and MXC on one plan and must
fail closed.

## Decision drivers

- An opt-in broad mode must not silently broaden existing configurations.
- `strict` must remain a faithful migration target for existing `enabled: true`
  users, with no implicit broad roots or new hard protections.
- A broad baseline must pair with narrow writes and non-overridable protections
  for system state, Agent Home control/state and `~/.ssh`.
- Host file tools, approval checks and Exec must consume one effective plan.
- Existing Settings hot-apply, Root/Child Turn capture and no-fallback rules
  must remain intact.
- Policy shape should reuse existing `FilesystemPlan` grants and denies rather
  than introduce new rule kinds or a plugin model.

## Options considered

1. **Keep boolean `enabled` and add permissive behavior under it.** Rejected:
   it changes existing users' security boundary without consent and leaves no
   strict path.
2. **Default the existing boolean to broad mode.** Rejected: silently weakens
   configurations that enabled Sandbox to obtain explicit containment.
3. **Tri-state `off | permissive | strict` with strict migration.** Chosen.
   Existing enabled configs map to `strict`; broad read is explicit opt-in;
   `off` retains host behavior.
4. **Grant `/` or a Windows volume root and carve out exceptions.** Rejected
   for Windows because MXC does not cascade volume-root grants, and rejected on
   Linux because recursive root grants and exception lists enlarge the
   enforcement surface. Immediate-child expansion is used for Windows volume
   roots; Linux grants an explicit platform list plus the current user's home.
5. **Rescan roots at every Exec launch or tool call.** Rejected: repeat cost,
   different tools could observe different policies within one Turn, and a
   running Turn already has a captured plan and System prompt facts. The
   snapshot is taken once per Root Turn and shared by its Child Turns.

## Decision

1. Replace `agents.sandbox.enabled` with
   `agents.sandbox.mode: 'off' | 'permissive' | 'strict'`, defaulting to `off`
   when omitted. `network`, `read`, `write` and `deny` keep their shape and
   independent meaning. Canonical configuration stores `mode` only. Read-side
   migration maps legacy `enabled: true` to `strict` and false/omission to
   `off`; `mode` and legacy `enabled` together are rejected; no existing
   configuration becomes `permissive`.
2. `off` creates no filesystem plan, native runner, capability probe or
   root scan. `strict` retains the explicit-authorization derivation and
   existing conflict rules with no implicit broad read baseline, hard denies
   or protected metadata.
3. `permissive` is an opt-in broad-read/narrow-write mode:
   - Windows implicitly reads only accessible `DRIVE_FIXED` local volumes,
     excluding removable, optical, mapped-network and UNC roots.
   - Linux implicitly reads the defined platform system roots and the current
     user's home from the OS account database, excluding pseudo-filesystems,
     `/var` and `/root`; `/run/current-system/sw` is the sole NixOS exception.
   - Built-in system paths, the named Agent Home state paths and current-user
     `~/.ssh` are hard denies that configured `read`/`write` and other grant
     origins cannot reopen. The fixed platform and resolved Agent Home/`~/.ssh`
     names stay in the effective plan even when absent, without creating or
     scanning them. `~/.ssh` is the only built-in home credential-directory
     deny; Agent Home's exact state list adds no glob, backup/temporary pattern
     or whole-root rule.
   - A direct `.git` entry whose parent is an explicitly configured `write`
     root and that exists when the Root Turn snapshot is taken is readable but
     hard write-blocked. Absent `.git`, later-created entries until a later
     snapshot, nested repositories, expanded child grants, Session files and
     `exec-temp` receive no carve-out. Other dot-directory names are not
     implicit protections.
   - Runtime-authored Session files and shared Exec temporary grants remain
     exceptions; configured writes stay narrow and most-specific ordinary
     rules retain `deny > read > write` for equal canonical paths.
   - The escape from a hard protection is the global `mode: off`, not a
     per-path configured grant within `permissive`.
4. The captured `SandboxRuntime` generation owns static mode inputs. When a
   Root Turn captures its effective plan, Windows volume-root inputs are
   expanded once into their current immediate entries as ordinary grants with
   the same access, and the volume root itself is not retained as a grant.
   This applies to default fixed drives in `permissive` and to explicitly
   configured volume-root rules in both enabled modes. Inaccessible volumes
   are skipped; Child Turns inherit the parent snapshot. The Exec runner
   receives this captured plan with each invocation. A new root-level entry is
   covered by the next Root Turn, not the running Turn tree.
5. Use one shared validation over every grant origin so only the two
   Runtime-authored exceptions can sit beneath permitted implicit baseline or
   Agent Home hard-deny ancestors; configured, optional `PATH` and required
   dependency conflicts are rejected or skipped consistently across host policy
   and MXC. Execution stays on the supported pinned SDK/platform set with
   existing static Host capability checks for fixed inputs and native launch
   validation; `probe()` is not treated as proof of every derived per-Turn plan
   shape, and no per-Turn plan probe is added.
   Unsupported backend, version or path shapes fail closed; there is no
   host-direct or weaker-policy fallback and no rollback of an already
   published Settings generation when a later Root Turn or command fails.
6. `allow_all` continues to require an applied Sandbox, defined as
   `mode !== 'off'`. Approval, network and Mode hot-apply contracts otherwise
   remain separate and unchanged. Changes apply to later Root Turns; admitted
   Turns and Child Turns keep their captured mode and plan.

The normative mode, baseline, path-resolution and validation details live in
[Sandbox Execution](../specifications/sandbox-execution.md), with the
corresponding Configuration and Approval Lifecycle revisions applied to their
owning Specifications.

## Consequences

### Positive

- Existing Sandbox users keep strict containment with no silent broadening.
- Operators gain an opt-in usable broad-read default without changing the
  explicit strict mode or approval semantics.
- Host file tools and Exec share one policy and one per-Root-Turn snapshot.
- Hard protections are enforced in the policy itself, independent of Smart
  Reviewer or approval modes.

### Negative

- The configuration contract changes from boolean to enum and requires
  migration guidance.
- `permissive` deliberately makes local user data readable by default; other
  credential directories are not implicitly denied. Operators needing tighter
  coverage must configure denies or use `strict`.
- Sandboxed SSH and git-over-SSH fail in `permissive` because `~/.ssh` is hard
  denied; there is no per-path override.
- Windows volume-root expansion is a snapshot: top-level entries created
  during a Turn are unavailable until the next Root Turn, and the root itself
  is not a plan grant. `.git` protection is likewise existing-only at snapshot:
  an absent or later-created `.git` is not protected until a later Root Turn
  sees it.
- Capability validation stays with the pinned, conformance-tested SDK/platform
  set and native launch rejection; the runtime does not prove every derived
  plan shape, and a later Root Turn failure does not roll back published
  Settings.
- Unlisted Agent Home content, including configuration publication temporary
  names and backup-name patterns, is not pattern-protected because no glob or
  prefix rule is introduced.

## Validation

The decision is supported by completed Spike evidence S1 and S3–S11
in [Spike Results](../changes/archive/sandbox-enabled-defaults/spike-results.md):
MXC volume-root non-cascading, explicit child grants, deny carve-outs, writable
child overrides, existing-directory `.git` write-blocking and immediate-child
directory grants were exercised on Windows MXC BaseContainer. S11 did not
separately exercise file entries from a volume root; dependency file grants use
the same ordinary grant path and remain covered by implementation checks.
Implementation validation covers tri-state configuration/migration, Settings
round-trip and hot apply, permissive platform policy and hard-deny tests,
Windows volume-root expansion, `.git` protection, Session files exact-path
checks, focused runtime tests, the full unit suite, build/lint, and recorded
Windows native MXC integration checks including a permissive baseline case,
and native Linux bubblewrap integration checks in one WSL2 Ubuntu 24.04
distribution including a permissive baseline case. Evidence supports
feasibility, not a general escape-proof guarantee.

## Migration and rollback

- Documents written with `enabled` continue to resolve on read to `strict`
  (`true`) or `off` (`false`), and the next Settings save writes `mode`.
- Update documentation and user guidance to `mode`; `permissive` is explicit
  opt-in and never a migration target.
- Rollback restores the prior binary contract and removes permissive baseline
  and expansion behavior. Configurations saved only with `mode` must be
  converted back explicitly; no silent downgrade or broadening is allowed.

## Follow-up

- Accepted Plan: [Sandbox Enabled Defaults — Implementation Plan](../changes/archive/sandbox-enabled-defaults/plan.md).
- Authority revision record: [Sandbox Execution Specification Revisions](../changes/archive/sandbox-enabled-defaults/spec-revisions.md).
- Synchronize Current Architecture and Settings/release guidance during
  delivery; retain the same plan one policy precedence and no-fallback rules.
- Implementation and recorded validation are complete for the recorded scope;
  see the [Validation Record](../changes/archive/sandbox-enabled-defaults/validation.md)
  and the Change Plan status.

Process authority: [Development Workflow](../governance/development-workflow.md).
