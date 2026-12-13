# Approval Mode Switch Keeps the Human Decision

> Status: Accepted; scope confirmed by the owner on 2026-12-13. Defect fix; delivered, validated and archived on the same date.

## Requirement

[approval-lifecycle.md](../../../specifications/approval-lifecycle.md) already
states, under **Session permission mode**:

> Switching to Smart affects later authorization without consuming existing
> human pending entries.

The Runtime did not honor that. Switching manual → Smart while an approval
request was on screen made the request impossible to answer: the click arrived,
nothing settled, and the panel stayed exactly as it was.

Reproduction (temporary probe, not retained): a real `TurnInteractionManager`
plus `createToolAuthorizationPort` with a `requires_approval` assessment whose
currency follows the permission mode. One `allow` click after the mode switch
produced `interaction proposal ignored`, a second `approval_requested` under the
same ID, `closed: 0` and `results: []`. The Tool stayed blocked until a third
click.

Cause: `createToolAuthorizationEvaluator` bound every assessment to the frozen
`SessionPermissionState` object, and `SessionPermissionRegistry.set()` freezes a
new object per mode change. A pending `requires_approval` therefore became stale
by the switch, so `tool-authorization.ts` treated the human's answer as a
context change, re-evaluated and re-delivered instead of settling. Because the
re-delivery reuses the ID and the projected payload is byte-identical, the
client card does not change, and any click issued while the re-evaluation runs
is dropped by `TurnInteractionManager.propose()`.

## Scope

- A `requires_approval` assessment stays current across a permission-mode
  change; it remains bound to the trusted user authorization, so appended
  steering still invalidates it.
- Every automatic conclusion (`allow`, `blocked`, `not_allowed`,
  `review_failed`) keeps the mode in its currency, per the same document's
  "A stale review cannot authorize a call in a newer context".

## Non-goals

- No change to the Allow All transition; `authorizeSession()` still supplies
  `session_allow_all` candidates for pending entries.
- No re-evaluation of pending entries when the mode changes, and no new
  revision field on `approval_requested`. Smart still does not auto-exempt an
  already delivered request; the user answers it.
- No change to steering currency, and no client change.
- No Runtime or channel protocol change.

## Validation

- `smart-approval.test.ts`: a pending human decision survives manual → Smart and
  is still invalidated by appended user authorization; an automatic `allow`
  becomes stale when the mode changes.
- `tool-authorization.test.ts`: with the real evaluator and the real pending
  manager, one `allow` after the switch records `{code:'approved',source:'user'}`,
  delivers once and closes once. Reverting the fix makes this case time out.

## Recorded checks

| Check | Result |
| --- | --- |
| `npx vitest run src/runtime/policy/smart-approval.test.ts` | 9 passed |
| `npx vitest run src/runtime/policy/tool-authorization.test.ts` | 12 passed |
| The new settlement case with the fix reverted | Timed out, as expected |
| `npx tsc --noEmit` | Passed |
| `npm test` (Windows) | 2301 passed, 14 skipped, 0 failed |
