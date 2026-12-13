# Module Entry Conformance

> Status: Accepted; scope confirmed by the owner on 2026-12-13. Small Change; delivered and validated on the same date, archived the same day.

## Requirement

`FT-13 public module entry boundaries` fails on `research/session-files-exec`
with seven violations, all in `src/runtime/`: those files import
`src/builtins/tools/environment` internals (`common/filesystem-plan.ts`,
`common/filesystem-policy.ts`, `process/sandbox/dependencies.ts`) instead of the
declared public entry `src/builtins/tools/environment/index.ts`.

The failure is pre-existing: it reproduces on the tree before the SID-2 delivery
commit. No behavior is wrong; the declared entry boundary is not respected.

## Why this is a Small Change

Module ownership and dependency direction stay as they are. `environment`
already declares `index.ts` as its public entry, and the symbols involved are
already exported from their own files; the change adds the missing re-exports and
routes seven import specifiers through the entry. No public behavior, contract,
lifecycle, or authoritative document changes, so no ADR or Module Spec applies.

## Scope

- Add the missing re-exports to `src/builtins/tools/environment/index.ts`:
  `canGrantSessionFiles`, `execTempGrantRoot`, `withSessionFilesGrant`,
  `ResolveFilesystemPlan`, `FilesystemPolicyDeniedError`, `pathIdentity`,
  `getHostPathReads`.
- Point the seven offending imports at the entry: `composition/runtime-builder.ts`,
  `policy/tool-authorization.ts`, `RuntimeApp.ts`, `subagent-orchestration.ts`,
  `types.ts`.

## Non-goals

- No test-file imports, no rename, and no restructuring of the module.
- No change to `FilesystemPlan`, `FilesystemPolicy`, or Sandbox behavior.
- No new export surface beyond what `FT-13` requires.

## Validation

- `npx vitest run --config vitest.fitness.config.ts` reports no violations.
- `npm run lint` passes, because a wrong re-export or an unsatisfied type would
  fail the type check.
- `npm test` keeps its previous result, so a cycle introduced by the entry-level
  import would surface as a runtime failure.

## Recorded checks

Run on 2026-12-13 after the change.

| Check | Result |
| --- | --- |
| `npm run test:fitness` | 16 passed (10 files); `FT-13` reports no violations, previously seven |
| `npm run lint` | Passed, including the two workspace type checks |
| `npm test` | 2297 passed, 1 failed, 13 skipped; the failure is the pre-existing `agent-config-bootstrap` file-symlink fixture, unchanged by this work |

`FT-13` is the only authority for this cleanup, so no ADR, Spec, or Current
Architecture edit applies: the delivered behavior and the declared module
boundaries are the same before and after.
