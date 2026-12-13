# Symlink Fixture Capability

> Status: Accepted; scope confirmed by the owner on 2026-12-13. Small Change; delivered and validated on the same date, archived the same day.

## Requirement

`agent-config-bootstrap.test.ts` failed on Windows with
`EPERM: operation not permitted, symlink` before reaching the behavior under
test. The case proves that `ensureAgentConfigDocument` leaves a `config.json`
that is a file symlink untouched; creating that symlink needs
`SeCreateSymbolicLinkPrivilege`, which a host without Developer Mode or
elevation does not have. A junction is not a substitute, because it links
directories only.

The product behavior is correct and covered on hosts that can create the
symlink. The defect is in the test fixture, not in `ensureAgentConfigDocument`.

## Scope

- Split the symlink case out of `preserves malformed, wrong-type, and symlinked
  existing paths` into its own test.
- Add a capability probe that writes and links a probe file inside the test's
  temporary root, and skip the case when the link cannot be created.

## Non-goals

- No change to `agent-config-bootstrap.ts` or any product path.
- No `skipIf(win32)`, which would drop the coverage on hosts that can run it.
- No change to the other two cases in the original test.

## Validation

- On Windows without the privilege the file reports 8 passed and 1 skipped.
- On Linux, where file symlinks are unprivileged, the same file reports 9 passed
  and 0 skipped, so the case still runs.

## Recorded checks

| Host | Result |
| --- | --- |
| Windows 2026-12-13 | 8 passed, 1 skipped |
| Linux (WSL Ubuntu 24.04) 2026-12-13 | 9 passed, 0 skipped |
| `npx tsc --noEmit` | Passed |
| `npm test` (Windows) | 2298 passed, 14 skipped, 0 failed; the previous run had 1 failed |
