# Sandbox Filesystem Plan and Bridge Validation

> - **Status:** Recorded
> - **Date:** 2026-12-05
> - **Plan:** [Plan](plan.md)
> - **Specification:** [Specification](specification.md)

## Environment

- Host: Windows (`win32`)
- Node: `24.21.0` (fnm installation)
- Test command used the fnm Node directory on `PATH`; without it, Exec tests
  that invoke `node` fail for environment reasons.

## Automated checks

| Check | Result |
| --- | --- |
| `vitest run --config vitest.unit.config.ts --exclude src/platform/config/agent-config-bootstrap.test.ts` | 2158 passed, 7 skipped, 151 files |
| `vitest run --config vitest.unit.config.ts` (unfiltered) | Same tests plus one unrelated `EPERM` symlink failure |
| `vitest run --config vitest.integration.config.ts` | 51 passed, 3 skipped; native Windows MXC subset 8 passed, 3 skipped |
| `npm run lint` (root `tsc --noEmit` and workspace checks) | Passed |
| `npm run build` (client, host, asset audit) | Passed; host audit 430 files |

The single unit-suite failure was
`src/platform/config/agent-config-bootstrap.test.ts` creating a file symlink
(`EPERM: operation not permitted`). It is unrelated to this Change and fails
because this Windows session lacks symlink privilege.

Focused sufficiency:

- `filesystem-plan.test.ts`: construction, source merge, Windows/Linux keying,
  deny overlay.
- `filesystem-policy.test.ts`: prior precedence, alias, parent-creation, and
  link-entry contracts are unchanged after deriving policy from the plan.
- `sandbox-fs-bridge.test.ts`: admitted reads, unplanned path rejection, deny,
  read-only write rejection, missing stat, alias escape, hard-link rejection,
  cross-grant rename.
- `read-file-tool.test.ts`: a real tool executes through the bridge and honors
  deny.
- `write-file-tool.test.ts`: bridged creation and outside-grant rejection.
- `apply-patch-tool.test.ts`: a bridged move across grant roots is rejected.
- `mxc-runner.test.ts`: plan projection, same-root read/write emitted once as
  read-only, deny propagation, and preserved ProcessContainer enumeration
  roots.
- Native Windows MXC integration: private TEMP, deny/alias enforcement, caller
  environment isolation, background/Process handoff, timeout, yield cleanup,
  and all three host-loopback modes. Three network/manual cases remain skipped.

## Independent review

An independent read-only review checked plan construction, policy precedence,
bridge admission, alias/link handling, the Exec projection, and the migrated
tools. It found three substantiated issues:

- `write_file` and patch parent creation required write authority on an existing
  parent. Fixed: `mkdir` is a no-op for an existing directory, and only missing
  ancestors are checked.
- Patch preflight used only the policy and could miss bridge-level rejection,
  allowing an earlier hunk to commit before a later hard-link rejection. Fixed:
  preflight now resolves each target through the bridge before mutation.
- Multiply-linked files were rejected for every content operation. Retained
  deliberately: portable APIs cannot enumerate every hard-link name, so the
  bridge cannot prove the other names stay inside the plan. The conservative
  behavior is now recorded in the stable contract instead of being described
  only as an escape check.

After the fixes, the focused bridge/write/patch suite passed 17 cases, the full
Unit suite passed 2158 cases (7 skipped), the Integration suite passed 51 cases
(3 skipped), and lint/build passed again.

## Not run

- No native Linux MXC/Bubblewrap revalidation was performed. Linux behavior is
  covered by request-shape and unit checks only, within the existing recorded
  scope.

## Findings

- Narrowing Windows `enumeratePaths` to grant paths broke bootstrap visibility
  (`MODULE_NOT_FOUND: bootstrap.ts`) in native MXC integration. The request keeps
  volume-level enumeration roots; this is backend enumeration scope, not a
  grant, and the explicit readonly/readwrite lists remain authoritative.

## Residual limitations

- The bridge canonicalizes and then operates on the canonical host path; like
  the prior policy it is software validation, not OS containment or a complete
  TOCTOU solution.
- Exec can still see its native OS baseline. The Change aligns the authored
  authority source and host-tool ceiling; it does not claim the Exec-visible
  set equals the host-tool set.
