# Settings Optimization

> Status: Implemented, validated, owner-accepted, and archived on 2026-12-31
> Date: 2026-12-30
> Design scope: Phase 1 single-Section save and separate dialog improvements

The Change covers Settings read and save consistency and extensibility.
Changes to the read source and extension mechanisms remain open for separate
design review.

## Problem and outcome

The Runtime currently recognizes Section IDs separately when registering them,
building views, and dispatching saves. Load and save both fall back to LLM
after checking the other kinds. The existing registration set prevents unknown
IDs from reaching that fallback, but a newly registered Section can be missed
by either dispatcher.

Phase 1 gives each Section one explicit identity in Runtime Settings and
records its existing write boundary. It does not redesign the configuration
file or the client.

## Section and write boundaries

A Section is the smallest group of settings that can be validated and saved
independently. It is not a page or necessarily a whole object in `config.json`.
Fields that must be validated together belong in the same Section; a writable
field belongs to only one Section. Browser-only preferences are outside this
contract.

| Existing Section ID | Editable scope | How the saved change takes effect |
| --- | --- | --- |
| `llm` | Default model and Built-in sources, validated together | Runtime reload |
| `agents:execution` | Steering, Subagent depth, and model-call limit overrides | Subsequent Turns |
| `agents:sandbox` | Sandbox mode, network, and path lists | Subsequent Root Turns after successful application |
| `agents:memory` | `agents.memory.enabled` only | Service restart |
| `agents:defaults` | Shared Tool policy, not the entire defaults object | Subsequent Turns |
| `agents:skills` | Shared default Skills selection | Subsequent Turns |
| `agent:<id>` | One Agent's enabled override, Tool policy, and Skills selection | Subsequent Turns |
| `extension:<id>` | One Extension's enablement and fields supported for editing by its Schema | Service restart |

Keep the existing Section IDs, groupings, save boundaries, and `config.json`
paths. The dialog improvements below change navigation and editing controls,
not how settings are assigned to Sections.

## Load and save contract

- Keep WebSocket `settings_action` and `settings_action_result`. `load`
  returns safe Section views from Runtime's last confirmed editing document,
  with the current Section revisions and existing application status. Opening
  Settings does not reread the file, and the editable saved value is not
  necessarily the running value.
- `update` continues to accept one `sectionId`, its `expectedRevision`, and its
  `settings`, with the existing credential and LLM rename inputs where
  applicable. `settings` is the Section's edit payload, not a patch over the
  entire document. Unknown Section IDs, stale revisions, and fields outside
  the editable scope are rejected; unrelated values on disk are preserved.
- Missing inputs follow the Section rules. For example, Memory requires
  `enabled`; omitting a Skills override means inheritance while `[]` means
  selecting none; Sandbox stores a normalized configuration. The Built-in
  model form opts into the replacement rule below. Do not introduce a global
  omission or default-materialization rule.
- Credentials keep their existing keep/replace/clear operations and are not
  returned as editable values. File persistence and Runtime application remain
  distinct outcomes. Preserve restart notices, application failure and
  rollback behavior, and the existing handling of an unconfirmed save.

## Implementation boundary

[Runtime Settings](../../../../src/runtime/settings/settings-manager.ts) builds
one internal Section lookup. Fixed IDs are declared explicitly; named Agents
and Extensions use the existing discovery and policy inputs. Listing, view
construction, and save routing reuse the resolved Section kind and target.
`llm` is an explicit kind, not a fallback. Revisions and the save queue remain
Runtime-owned.

[Platform Configuration](../../../specifications/configuration.md#section-editing-primitives)
continues to own field validation, section edits, and file replacement. The
lookup does not duplicate editable-field schemas or introduce a general-purpose
registry for plugins. The Phase 1 lookup refactor does not change the
[Channel contract](../../../specifications/channel.md) or client drafts.

## Phase 1 non-goals and validation

No REST endpoint, multi-Section save, configuration migration, UI redesign, or
change to when Model Catalog is queried. Disk refresh and conflict detection
for external file edits are separate work; the current revision is not a
version of the file on disk.

During implementation, run the existing focused Settings tests. In particular,
verify Memory save preserves other Memory fields and reports restart status,
LLM validation still rejects an invalid default-model reference, and named
Agent and Extension IDs resolve to their own targets. Verify that an unknown
ID or stale revision never reaches the file editor. No full suite is part of
this draft.

## Dialog navigation on reopen

This improvement is independent of the Phase 1 save refactor. Each time
Settings opens, start on the same default page as the first open (currently
LLM), at the top. Do not restore the previous detail selection, nested tab,
or scroll position. The reset does not run while navigating within an open
dialog.

Reset navigation only. Keep unsaved non-secret drafts and server-confirmed
state, including restart-required notices. Keep the existing secret cleanup
on close. Reopening does not trigger an additional Settings load; the
existing initial load and explicit reload behavior remain unchanged.

Verify by navigating to a nested page, making an unsaved non-secret edit,
then closing and reopening. The default page starts at the top, and
returning to the edited section still shows the draft.

## Dialog close button

Replace the Settings header's text Close button with the shared `icon-button`
style and Lucide `X` icon. Keep the existing header placement and the accessible
name `Close`. Mark the icon as decorative, and preserve the existing click
and Escape behavior. This change is independent of the save refactor and the
navigation reset.

## Forward navigation buttons

Use a trailing flat `icon-button` with a Lucide `ChevronRight` for every
forward navigation entry within Settings. This includes Provider and Built-in
Source details, Agent groups and detail pages, Extension configuration, and
cross-links to another Settings editor. The button has no visible border or
fill at rest and retains the shared hover and keyboard-focus styles.

Keep the destination visible in the row or adjacent text. If the old button
label is the only visible destination, retain that text next to the chevron.
Give each icon button a destination-specific accessible name and mark the
icon as decorative. The icon replacement does not itself change destinations
or navigation behavior. Do not make the entire row clickable.

This pattern is for entering another Settings view. It does not replace root
navigation, tabs, Back, Close, inline expand/collapse, or actions such as
Save, Reload, Add, Delete, and Test.

## Back navigation buttons

Add a leading Lucide `ChevronLeft` to every Settings `Back to ...` button,
for example `< Back to Providers`. Keep the visible destination label,
existing button style, and navigation target. Mark the icon as decorative
so the label remains the accessible name.

## Agent detail tabs

Use flat tabs for Configuration and Context. Underline the selected tab
instead of filling the button. In Context, use compact file tabs with a
subtle background only on the selected file. Both levels share the Settings
theme colors and keyboard focus style. Clicks and Left/Right, Home, and End
switch tabs. Configuration remains editable; Context remains a read-only
startup snapshot. Tab changes do not save or reload settings.

## Built-in model detail page

Replace inline model editing on the Built-in Source page with a dedicated
Model detail page inside the same Settings dialog. Keep the Source fields
and a compact model list on the Source page. Place Source ID and Display name
side by side, stacking them when space is narrow. Base URL and API key each
keep their own full-width row.

Each model row has two flat icon buttons: an overflow menu for actions and a
trailing chevron that only opens the detail page. The menu offers Test model,
Set as default (only if the model is not already the draft default), and
Delete model, separated from the other actions. Delete source and Delete
model both use the theme's danger text color without a filled background.
The menu actions retain their existing behavior: Test never saves, and
setting the default or deleting changes only the LLM draft. Add model opens
the same detail page with a new model draft.

Keep the existing basic fields, labels, controls, and required-field rules.
On the Model page, keep Model ID and Display name on the first row, and
Protocol and Relative endpoint on the second. Place Advanced below them.

Back to Source returns without saving and keeps edits in the current LLM
draft. Returning from a blank Add model form does not leave an empty model
in the list. Save LLM remains the only save action for these settings;
there is no separate model save or Section.

Verify that editing and adding use the same page, returning preserves a
non-secret edit without saving, and returning from a blank form creates no
list entry.

## Built-in model advanced fields

Keep the Advanced group collapsed by default, but replace its JSON textarea
with labeled controls. Tell users to enter only values they can confirm from
the provider's documentation; leave unknown values unconfigured.

### Token limits

Show three independent optional inputs in one row, stacking them on narrow
screens. Keep the labels visible and put the short explanations in the
placeholders. No limit-type selector or additional disclosure is needed.

| Label | Placeholder | Configuration field |
| --- | --- | --- |
| Max input | Input only | `maximumPromptTokens` |
| Max context window | Input + output | `maximumContextTokens` |
| Max output | Also sets request default | `maximumOutputTokens` |

All values are positive safe integers in tokens when provided. Do not derive
any of these three values from one another or save examples or fallback
values as overrides.
Show a field-level error for an invalid number or for an input or output
limit above a declared total window; keep the existing server validation.

Keep Runner budgeting unchanged: use an explicit input limit as-is, use the
existing output headroom policy when only the total window is known, or use
the existing Built-in fallback when neither is configured. A conversation-level
context-size selector is outside this proposal.

### Model-level output default

Do not expose a separate `outputTokenLimit` control. When a new model has
Max output set, or an existing model's Max output changes, write the same
value to `maximumOutputTokens` and `outputTokenLimit`. Clearing a previously
configured Max output omits both fields. If Max output is unchanged, retain
both loaded values as-is, even if they differ or only one is present. Editing
another field, including Model ID, must not synchronize the values. The same
draft projection applies to Save LLM and Built-in Model Test.

Keep the distinction in `config.json`: `maximumOutputTokens` is a model
capability and `outputTokenLimit` is its request default. An explicit request
limit still takes precedence subject to the model's capability. Do not change
protocol defaults when no limit is set. Removing the model-level default
remains a separate [deferred candidate](../../../deferred/README.md).

### Reasoning capabilities

Keep a separate Reasoning capabilities subsection with checkboxes for Thinking
switches and reasoning effort levels already accepted by the model
configuration. These declare model support, not request defaults. Do not
infer support from the model name or protocol.

Thinking allows `on` alone, `off` alone, or both. If neither is checked, do
not write `reasoning.thinking`. Apply the same rule independently to the
effort group: no selections means no `reasoning.efforts`, not a default of
`none`. Omit `reasoning` when both groups are unconfigured. Do not offer a
No supported values option. Keep `none` as a selectable effort, and preserve
existing explicitly empty lists when untouched.

### Save behavior

Use the same rule for adding and editing: write the form's current values
for its editable Advanced fields and omit unconfigured ones. Initialize
the draft from existing values even if the Model page is never opened, so
leaving a field untouched keeps its value. Clearing a populated field leaves
it absent from the saved configuration. Do not add a separate delete action
or per-field removal signal.

Carry the loaded `outputTokenLimit` in the draft when Max output is unchanged,
and preserve untouched explicitly empty reasoning lists. Keep the persisted
configuration shape and the existing `llm` save boundary.

### Compatibility with existing requests

The bundled page ships with the Host, but an open page can reconnect without
a version check. Embedded callers also use the same Settings capability.
Do not silently reinterpret their existing payloads.

Use one optional submission marker, `builtinModelFields: "replace"`. The
new form sends it in the `update` input alongside `settings` when submitting
Built-in settings, and inside the `builtin` candidate for `test_llm_model`.
Reject other marker values or use outside these Built-in submissions. Keep
the WebSocket envelope unchanged.

- Without the marker, retain existing merge behavior: omitted Advanced
  values on a retained model are preserved.
- With the marker, take the three token limits, `reasoning`, and
  `outputTokenLimit` from each submitted model. Do not fill missing values
  from the previous model. The form sends untouched values in its draft
  and omits cleared values. There are no per-field deletion signals.

Apply the marker in the shared Platform edit path so Runtime save and
candidate Model Test use the same interpretation. If an older Host rejects
a marked request, show the error; do not retry without the marker.

### Validation

Verify that a new model can be saved without Advanced settings, an unrelated
edit preserves existing values without opening the Model page, an invalid
limit identifies its field, and a cleared value stays absent after reloading.
Verify that setting or changing Max output writes both fields, clearing it
removes both, and an unrelated edit or Model ID change preserves different
loaded values. Verify that Built-in Model Test interprets the same draft as
Save LLM and that untouched empty reasoning lists survive saving.
Verify that an unmarked request omitting an existing Advanced value
preserves it, while the same marked submission clears it.

## Validation and closeout

- The final Settings-focused run passed 222 tests across seven files. Runtime
  and Vue client type checks passed, and the WebSocket client build verified
  its bundled assets. Browser checks with fixture data covered the responsive
  Source editor, model menu, danger colors, and Agent tabs.
- On Windows, `npm test -- --maxWorkers=2` passed all 159 test files: 2,403
  tests passed and 13 were skipped. One skip is conditional on Windows not
  having `D:\`; other volume-path tests still ran. The earlier default-worker
  run timed out on one environment test that passed when rerun separately.
- The owner accepted delivery and authorized this archive on 2026-12-31.
  Settings implementation is in `ab8b6c4`; test portability is in `74f6250`.
  This closeout does not authorize a commit, push, or merge.
