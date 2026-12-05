# ADR-031: Shared Sandbox Filesystem Plan and Bridge

> - **Status:** Accepted
> - **Decision date:** 2026-12-05
> - **Accepted:** 2026-12-05
> - **Owner:** Project owner
> - **Implementation status:** Implemented on 2026-12-05
> - **Validation status:** Validated for recorded automated Windows checks; no new native Linux MXC revalidation claimed
> - **Specifications:** [Sandbox Execution](../specifications/sandbox-execution.md)
> - **Related:** [ADR-028](adr-028-mxc-windows-exec.md)
> - **Supersedes:** none

## Context

my-agent currently interprets the same `SandboxConfig` twice:

- Sandboxed Exec maps `read` / `write` / `deny` to MXC request fields and
  relies on the MXC/OS baseline for everything else.
- The seven host file/search tools build an in-process allowlist from explicit
  dependency reads plus the same configured lists and deny everything
  unmatched.

The split is intentional in the accepted contract, but the two
implementations can drift in path precedence, alias handling, and grant
selection. A change to one side is not automatically reflected in the other.

Two other MXC consumers provide relevant evidence:

- OpenClaw's `@openclaw/mxc-sandbox` routes file tools through `MxcFsBridge`.
  The bridge resolves every operation against one mount table, rejects
  unmatched paths, rejects writes to read-only mounts, and rejects cross-mount
  renames. Exec still receives the ProcessContainer baseline, documented as
  runtime access rather than as a configured grant.
- Cherry Studio's `@cherrystudio/sandbox` uses default-deny plus explicit
  grants and rejects Windows `denyRead` / `denyWrite` overrides when the
  backend cannot enforce them.

Neither project makes the Exec-visible set identical to the tool-visible set.
They share one authorization source and keep host tools from exceeding it.
That is the durable problem this decision addresses.

## Decision drivers

- Remove duplicate interpretation of the same configuration.
- Make the invariant "host tools cannot exceed the declared plan" testable.
- Preserve the accepted Exec OS-baseline contract.
- Avoid depending on unreliable Windows deny semantics for parity.
- Keep Windows and Linux differences explicit and testable.
- Avoid changing approval, configuration, or network behavior.

## Options considered

1. **Keep the two rule lists and align them through documentation and tests.**
   Lowest implementation cost, but leaves two sources of truth and does not
   bind an admitted path to the operation that follows.

2. **Make Exec and host tools see exactly the same set on Windows.**
   Requires deny-based whitelisting or a stricter backend. MXC's contract makes
   deny backend-specific; both reviewed consumers avoid this approach. It also
   risks breaking the accepted OS-baseline behavior and startup compatibility.

3. **Adopt one `FilesystemPlan` and route host tools through a bridge.**
   Exec and tools derive from one authored source; the bridge admits paths and
   owns migrated I/O; Exec keeps its native baseline. The cost is a staged
   tool migration and a new internal module.

4. **Add a new strict backend (WSLc, VM, or equivalent).**
   Could provide stronger containment, but changes the platform dependency and
   is independent of the duplicate-rule problem. Not required to fix the
   current contract drift.

## Decision

Adopt option 3.

Durable boundaries:

- `FilesystemPlan` is the only authored filesystem authorization model for
  sandboxed Exec and the seven host file/search tools.
- `FilesystemPolicy` and the MXC Exec request are projections of the plan.
- `SandboxFsBridge` is the authoritative path resolver and, for migrated
  tools, the I/O owner. It has no fallback to the host root, Agent Home, cwd,
  or a volume root.
- Host tools cannot exceed the plan. Exec may retain backend runtime access
  outside the plan; that baseline is reported as a platform fact, not as an
  authored grant.
- The accepted `read` / `write` / `deny` semantics are preserved:
  unmatched denies, write implies read, most-specific rule wins, and equal-path
  precedence is `deny > read > write`.
- Windows ProcessContainer and Linux Bubblewrap differences are represented
  as capabilities. macOS remains unsupported.
- This decision does not introduce a new backend, configuration field,
  approval rule, or network policy.

## Consequences

### Positive

- One authorization source for Exec and host tools.
- Path admission and file I/O can be bound to the same resolved grant.
- Duplicate rule construction and future drift are removed.
- Platform limitations become explicit instead of being inferred from
  scattered conditionals.
- The accepted OS-baseline contract remains intact.

### Negative

- Adds a bridge module and a staged migration across seven tools.
- Requires careful alias, junction, hard-link, and partial-failure tests.
- Windows ProcessContainer cannot enforce a read-only child beneath a writable
  parent; Exec may remain broader than host tools in that case. The bridge
  still enforces the tool-side rule.
- A full strict-parity guarantee is still not provided on Windows.

## Validation

The decision is supported by:

- Existing Sandbox Execution and Sandbox Filesystem Policy contracts.
- Focused policy-parity tests after deriving policy from the plan.
- Bridge admission and alias tests.
- Exec request projection tests on Windows and Linux.
- Tool-level integration checks.
- Independent review of the bridge and alias handling; its parent-creation
  and patch-preflight findings were corrected, and the conservative rejection
  of multiply-linked files is recorded as an explicit limitation.

Passing tests support the decision but do not make this Change record
authoritative; durable contracts belong in stable Specifications.

## Migration and rollback

Migration is sliced: plan and policy, read-side bridge, write-side bridge,
Exec projection, then contract synchronization. Until a tool is migrated, its
existing policy check remains. No tool may use the bridge for admission and a
different pathname for I/O.

Rollback is local to the Change: keep the existing policy and Exec mapping
until the corresponding slice is accepted. No configuration migration is
required, so rollback does not rewrite user settings.

## Follow-up

- The Plan and Module Specification were accepted before delivery; this
  decision and the stable Sandbox Execution contract own the durable outcome.
- Do not add Windows startup rejection for nested read-only grants without a
  separate contract decision.

Process authority: [Development Workflow](../governance/development-workflow.md).
