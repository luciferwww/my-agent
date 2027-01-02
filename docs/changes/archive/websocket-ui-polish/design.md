# Bundled WebSocket UI Polish

> Status: Archived; UI-001, UI-002, UI-003, and UI-004 implemented, owner accepted on 2027-01-02, and merged to `dev` via PR #27 on 2027-01-03
> Date: 2027-01-02
> Owner: luciferwww
> Scope: Candidate presentation improvements in the bundled WebSocket client, inspected item by item with the owner.
> Authority: None. This document records discussion candidates and decisions only. Current Architecture and Channel contracts remain authoritative.

## Purpose

Collect small, concrete UI clarity and consistency improvements without turning them into an open-ended redesign. Items start outside the accepted scope, are discussed with the owner, and enter this draft only after agreement on whether they are worth pursuing. Implementation and delivery are separate decisions.

## Working Rules

1. The owner inspects the UI and raises observations one item at a time.
2. Verify current behavior, data source, existing contract, and relevant history before proposing a change.
3. Present options and trade-offs; do not edit implementation or stable authority documents during exploratory discussion.
4. Add an item below only after the owner agrees it belongs in the draft. Keep undecided observations outside the accepted candidate list.
5. Each accepted draft item records the observed problem, intended outcome, non-goals, likely ownership, and validation. Whether it ships alone or with other items is decided later.
6. No item authorizes implementation, commit, push, or PR until the owner confirms its scope.
7. Any change involving Runtime, server-side behavior, WebSocket protocol, persistent state, or authority contracts requires the concrete modification details to be presented and confirmed by the owner before implementation or contract edits. The proposal must identify affected behavior, message shapes and state transitions, boundary changes, and validation; draft acceptance alone does not authorize it.

## Accepted Candidate List

### UI-001 — Remove the duplicate permission-mode status line

- **Status:** Implemented locally on `feat/websocket-chat-navigation`; owner accepted on 2027-01-02.
- **Owner decision:** Remove the repeated visible status line while preserving accessible announcements. Do not add a visible pending or transient confirmation.
- **Observation:** The Session sidebar shows the selected Permission mode in the dropdown and immediately repeats it as `Active: Manual permissions` (or the corresponding Smart / Allow-all label). Both labels derive from the same `permissionMode` value in `SidebarPanel.vue`; the lower line does not indicate a separate declared, pending, or effective state.
- **Proposed behavior:**
  - Remove the visible repeated status line in all modes. The dropdown remains the visible source of the current selection.
  - Keep the existing Smart and Allow-all warning paragraphs unchanged.
  - Preserve asynchronous announcements for assistive technology through a visually hidden polite status region that reports the same authoritative permission-mode updates. Do not add an `Applying…` state or a visible transient confirmation.
- **Non-goals:** No change to permission selection, confirmation, validation, Runtime behavior, Session state, or warnings. Do not hide mode-update information from assistive technology along with the visible duplicate.
- **Likely ownership and validation:** Bundled client `SidebarPanel.vue`, related styles, and component tests. Cover all three modes, preserved warnings, a visually removed duplicate that remains in the accessibility tree as a live status, and asynchronous permission-mode updates.

### UI-002 — Floating jump-to-latest indicator when auto-follow is paused

- **Status:** Implemented locally on `feat/websocket-chat-navigation`; owner accepted on 2027-01-02.
- **Owner request:** When the conversation is not near the bottom and automatic scrolling can no longer follow new content, show a floating downward-arrow indicator similar to the supplied reference image.
- **Current foundation:** `ConversationPanel.vue` already tracks `isFollowingBottom` using an 80 px near-bottom threshold. User scrolling outside that threshold pauses auto-follow; scrolling back inside restores it; switching Sessions forces the bottom. The indicator should reuse this state and threshold rather than introduce a second definition.
- **Proposed behavior:**
  - Show one compact circular button with the Lucide `ArrowDown` icon near the lower-right corner of the visible chat area, above the Composer and clear of the scrollbar, when `isFollowingBottom` is false.
  - Clicking it scrolls to the latest message and restores bottom-following, so later content keeps following.
  - Scrolling back within the existing threshold hides it. Short content and a newly selected Session do not show it.
  - Provide an accessible name and hover title such as `Scroll to latest message`, keyboard focus behavior, and sufficient contrast in both appearances.
- **Layout boundary:** Anchor the button to the chat viewport rather than fixed screen coordinates. The chat header/log region may need a positioned wrapper inside `ConversationPanel.vue` without changing the outer conversation Grid or overlapping Background Tools, Approval controls, or Composer.
- **First scope:** Arrow-only button. No unread count or new-message dot is required in the first version; any activity hint can be discussed separately.
- **Non-goals:** Do not change when automatic scrolling pauses or resumes, the 80 px threshold, history anchoring, Session switching, or any server behavior.
- **Likely ownership and validation:** Bundled client `ConversationPanel.vue`, styles and component tests. Cover leaving the bottom, returning inside the threshold, click-to-bottom and resumed following, short content, and Session switch reset.

### UI-003 — Floating return-to-previous-User-message capsule at the top of chat

- **Status:** Implemented locally on `feat/websocket-chat-navigation`; owner accepted on 2027-01-02.
- **Owner request:** Add a floating button near the top of the chat area that returns to the nearest preceding User message that the viewport has left behind. The button includes that message's text rather than being an icon-only control. The same proposal also supplied the visual examples for the distance rule and text treatment.
- **Target selection:** The target is the nearest preceding root-Session item with `kind === 'user'` that is sufficiently above the chat viewport. Assistant messages, Child Session messages, and Approval records are not targets. This is a one-step return to the nearest message already passed, not a control that skips it to earlier prompts or a general previous-prompt stepper.
- **Text treatment:**
  - Read the target message's original text; do not generate a model summary or render Markdown in the button.
  - Collapse whitespace and newlines to ordinary spaces for a single-line label beside the `ArrowUp` icon.
  - Let the responsive button width and single-line ellipsis show as much of the message as fits. A short message such as `加入草稿。` appears in full; a long message shows the longest fitting prefix followed by an ellipsis. Do not impose a fixed character-count prefix when layout can decide.
  - A message with only attachments has no text to show; use a non-empty attachment fallback label or an icon-only accessible fallback rather than a blank capsule. Exact fallback wording remains open for visual review.
- **Distance rule:** Hide the button while the nearest preceding User message is still visible, partially visible, or only slightly above the viewport. It appears only after the viewport has moved away from that message by a dedicated threshold. Do not skip a too-close message to show an older one.
  - For a target fully above the viewport, define `gap = chatViewportTop - targetMessage.bottom`.
  - `gap <= 0` keeps the button hidden. `0 < gap < threshold` is the too-close dead zone and also stays hidden. At `gap >= threshold` the capsule appears with that message's text.
  - Start with a dedicated constant near `48px`, separate from the existing `80px` bottom-follow threshold, and tune it through visual review rather than coupling the two behaviors.
  - Activating the capsule scrolls the target back into full view; it is then visible, so the capsule hides. It does not restore bottom-following and does not immediately advance to an older prompt.
- **Relationship to UI-002:** Both controls may coexist if the user is between earlier prompts and the latest content. The top capsule returns to the nearest passed User message and exposes its text; the lower-right `UI-002` control returns to the latest content and resumes automatic following.
- **Layout and accessibility:** Use a compact pill anchored inside the chat viewport near its top edge, consistent with `UI-002` styling but sized to its text. Keep it clear of the header, scrollbar, message content where practical, mobile widths, and both appearances. Give it keyboard focus behavior and an accessible name/tooltip identifying the action and message; the visible ellipsis must not hide its purpose from assistive technology.
- **Loaded-history boundary:** The first version navigates only visible/loaded root User messages. It does not automatically fetch earlier History pages to manufacture a target; existing History loading remains responsible for older messages. The control updates after scrolling, content/render changes, viewport resize, and Session switch, and never changes the transcript.
- **Non-goals:** No server, Agent Event, History API, Transcript, follow-threshold, unread-count, or conversation-summary change. Do not show a target that is still inside the dead zone and do not turn the control into a full-history search.
- **Likely ownership and validation:** Bundled client `ConversationPanel.vue`, styles and component tests. Cover full and ellipsized text, attachment-only fallback, hidden while visible or inside the distance threshold, shown beyond it for the same nearest User message, click-to-return and hide, no skip to older messages, coexistence with `UI-002`, resize/content changes, and Session switch reset.

### UI-004 — Disable Allow All until Sandbox is enabled

- **Status:** Implemented locally on `feat/websocket-chat-navigation`; owner accepted on 2027-01-02 after reviewing the available and unavailable subtitles. Owner confirmed the concrete Runtime capability, WebSocket protocol, client, test, and documentation scope on 2027-01-02.
- **Owner request:** The Permission mode menu shows `Allow all for this Session` as an ordinary selectable option even while Sandbox is off. Allow All should be selectable only when Sandbox is enabled; otherwise the option stays visible but disabled. The owner first asked for one shared subtitle in both states, then found that without a reason users cannot tell why the option is unavailable. The subtitle now states the behavior while available and the requirement in danger color while unavailable.
- **Existing contract:** Runtime already refuses an Allow All declaration unless the governing published generation has `agents.sandbox.mode` set to `strict` or `permissive`, never `off`. This is an existing prerequisite, not a new authorization restriction. Manual and Smart remain available regardless of Sandbox.
- **Capability boundary:** Sandbox capability comes from the Runtime's current published generation. It is global rather than a separate setting per client, Session, or Turn. An admitted Turn keeps the containment and capability it captured; Session commands and emitted client state use the published generation. The UI gate follows that published capability and does not inspect an active Turn's captured Sandbox state.
- **Proposed option behavior:**
  - Keep `Allow all for this Session` visible in the menu. Enable it only when the applied Sandbox mode is not `off`.
  - Show one subtitle: `Runs tools without asking` while Sandbox is available, and the danger-colored `Sandbox required` while Sandbox is off or unknown so users understand why the option is unavailable. Activating it while unavailable does nothing: no confirmation, no `set_session_permission_mode` or validation request, and no automatic Sandbox enablement or Host-direct fallback.
  - Leave Manual and Smart selectable and unchanged. Existing Allow All confirmations for an available option remain.
  - Until the client has received the initial global capability, treat Allow All as unavailable rather than assuming it is enabled.
  - Keep Runtime validation as final authority. If Sandbox turns off between the client's last update and a request, the existing refusal stands and the client refreshes its availability from the authoritative state.
- **Global capability delivery:**
  - Sandbox state must reach a connection without subscribing to any Session, selecting a Session, or creating one. A global broadcast limited to subscribed Session audiences is insufficient.
  - After a successful `hello`, send the current applied generation's Sandbox state to that connection, including on reconnect and when no Session exists. Thereafter broadcast each successful publication to all hello-bound connections.
  - Project applied state, not the saved Settings draft or an unapplied checkbox. A failed publication, a save that is not applied, or an unchanged published mode does not announce a new applied state.
  - Use a dedicated global event with a working name such as `sandbox_mode_changed` and the applied mode (`off`, `strict`, or `permissive`); the UI enables Allow All when the mode is not `off`. Initial delivery is a state snapshot even though the event name describes changes. Use this one passive path for both the initial snapshot and later broadcasts; no separate query path or revision handshake is needed in this version.
  - Do not extend or repurpose `session_permission_mode_changed` for this capability. It carries only Session mode changes to Session subscribers, and toggling Sandbox produces no event for Manual or Smart Sessions. A session's effective mode can continue to fold to Manual while Sandbox is off under the existing Runtime behavior.
- **First-version simplification and non-goals:**
  - Only gate the option from one global boolean derived from the applied mode. Do not add per-client, per-Session, or per-Turn copies of Sandbox state, and do not gate Manual or Smart.
  - Do not add declared-versus-effective mode presentation, a paused/resume banner, a Settings shortcut, or automatic reapplication. Declarations retained across a Sandbox withdrawal and their existing resumption behavior remain Runtime-owned and unchanged.
  - No change to Allow All authorization, Turn-captured containment, permission folding, Settings application, or Session mode persistence.
- **Likely ownership and validation:**
  - Runtime capability projection and WebSocket protocol/channel support for the global snapshot and broadcast; bundled client global state, Sidebar permission option, and tests.
  - Cover a connection with no Session subscriptions receiving the initial state and later changes, reconnect snapshots, applied-only publication, off versus strict/permissive, multi-client consistency, and the no-request behavior while disabled.
  - Client tests should cover unavailable before the first snapshot, the danger-colored Sandbox requirement while off, the behavior copy after publication, Manual/Smart unaffected, an update while the menu is open, and a final server refusal after a race.

## Local Implementation Validation

### UI-002 and UI-003 — 2027-01-02

- Scope: bundled client only. `ConversationPanel.vue` adds the chat viewport overlay controls and scroll/geometry handling, `style.css` adds theme-variable presentation, and `ConversationPanel.test.ts` covers behavior. No Runtime, server, protocol, History, persistence, or permission change.
- Implementation: the bottom circular `ArrowDown` control reuses `isFollowingBottom` and the existing 80 px threshold; clicking calls the existing forced scroll-to-bottom path and resumes following. The top capsule uses a separate 48 px gap, selects the nearest eligible root User message, shows whitespace-normalized original text with CSS ellipsis, uses `Attachments` only when text is empty and attachments exist, and otherwise `Previous message`. Clicking aligns that message with the viewport top, hides the capsule, and leaves bottom-following paused.
- Focused validation: `ConversationPanel.test.ts` passed, 7 tests. Cases cover paused/resumed follow, the 48 px boundary, no fallback to older messages inside the dead zone, normalized text updates, resize/content changes, click-to-return, attachment and long-text presentation, and Session reset.
- Full validation: `npm test` passed, 165 files with 2533 passed and 14 skipped; `npm run lint` passed; `npm run build:client` passed with the existing large-chunk advisory.
- Owner acceptance: passed on 2027-01-02.

### UI-001 — 2027-01-02

- Scope: bundled client only. `SidebarPanel.vue`, `style.css`, and new `SidebarPanel.test.ts`. No Runtime, server, protocol, selection, confirmation, or validation change.
- Implementation: one computed label supplies both the dropdown trigger and the existing status wording, avoiding divergent copies. The visible `.permission-indicator` block and its active light/dark styles are removed. The same `Active: …` wording remains in a persistent visually hidden `role="status"` region with `aria-live="polite"` and `aria-atomic="true"`. Smart and Allow-all warning paragraphs are unchanged. No pending or transient visible state was added.
- Focused validation: `SidebarPanel.test.ts` passed, 4 tests. Initial rendering covers Manual, Smart, and Allow all, checking the dropdown label, no visible duplicate, the hidden live-region semantics, and preserved warning paragraphs. A reactive prop sequence Manual → Smart → Allow all → Manual verifies asynchronous updates reuse the same persistent status element and keep warnings synchronized.
- Combined validation: `npm test` passed, 166 files with 2537 passed and 14 skipped; `npm run lint` passed; `npm run build:client` passed with the existing large-chunk advisory; `git diff --check` passed.
- Owner review adjustment (2027-01-02): removed the secondary visible `Permission mode` field label below the `Session permissions` heading. The heading and selected mode value now supply the trigger's accessible name through `aria-labelledby`; the mode label, hidden live status, and warnings are unchanged.
- Owner acceptance: passed on 2027-01-02 after visual review of the sidebar and permission menu. Automated tests verify DOM semantics, not actual screen-reader speech or computed visual rendering.

### UI-004 — 2027-01-02

- Authorization: owner confirmed the concrete proposal covering Runtime capability projection, global WebSocket delivery, bundled-client gating, contracts, and focused validation.
- Runtime and contracts: `ChannelRuntimeCapabilities.sandbox` exposes `getMode()` and `onModeChanged(handler)` for the global applied mode (`off`, `strict`, `permissive`). `SandboxRuntimeState` owns the listener set and isolates/logs listener failures. After a successful configuration publication, Runtime Builder updates the existing permission folding first and then notifies listeners only when the applied mode changed. Failed, unapplied, already-equal, and same-mode publications do not emit a mode change. Turn-captured Sandbox state, permission authority, and Settings persistence are unchanged.
- WebSocket: after the existing `hello_ack`, every bound connection receives `{ type: 'sandbox_mode_changed', mode }` with the current applied mode, without any Session subscription. Later applied changes broadcast the same event to all current `hello`-bound sockets. The Channel subscribes once in `start()` and unsubscribes in `stop()`; it adds no client query, acknowledgement, replay cache, or change to `session_permission_mode_changed`. `hello_ack` is unchanged.
- Bundled client: `App.vue` keeps one global applied mode, treats unknown as unavailable, ignores invalid values, and resets the state with transient connection state. `SidebarPanel.vue` keeps Allow All visible but disabled unless the applied mode is `strict` or `permissive`; its subtitle is `Runs tools without asking` while available and the danger-colored `Sandbox required` while unavailable. Its selection guard emits nothing while unavailable, including when availability changes while the menu is open. Manual and Smart remain available. `changePermissionMode` also guards Allow All before confirmation or any request. Runtime's existing `SANDBOX_REQUIRED` refusal remains authoritative.
- Focused validation: `sandbox-runtime.test.ts` passed, 4 tests covering applied-mode reads, generation publication, notification/unsubscribe, same-mode silence, and listener-failure isolation. The existing real-Runtime Sandbox publication integration test in `RuntimeApp.test.ts` was extended to observe the capability across `strict` → `off` → `strict`; it passed. `WebSocketChannel.test.ts` passed all 103 tests, including 3 new protocol cases for unsubscribed snapshot delivery and multi-client broadcasts, binding/replacement/close/stop cleanup, and an unbound capability. `SidebarPanel.test.ts` passed all 7 tests, including 3 UI-004 cases for disabled presentation and no emission, enabled confirmation emission, and reactive updates while open. `App.catalog.test.ts` passed all 19 tests, including 3 UI-004 cases for snapshot/ignore/update plus draft requests, disconnect/reconnect reset, and the persisted-mode Sandbox-withdrawal race. `history-observation.test.ts` passed all 5 tests with its real-socket fixture updated for the handshake snapshot.
- Full validation: `npm test` passed, 167 files with 2550 passed and 14 skipped; `npm run lint` passed; `npm run build` passed, including Client asset verification (62 assets), Host compilation, and Host build audit (468 files), with only the existing large-chunk advisory.
- Owner review refinement (2027-01-02): renamed `Smart Exec approvals` to `Smart approvals` and replaced implementation-oriented subtitles with concise user-facing behavior: Manual `Asks before each protected call`, Smart `Evaluates risk before running tools`, Allow all `Runs tools without asking`. Allow all uses that behavior subtitle in both enabled and disabled states. The sidebar width is `320px` (previously `286px`) so the descriptions fit naturally without truncation. The redundant `Permission mode` field label was removed and the trigger is labelled by the section heading plus its selected value. Warning paragraphs are unchanged. These refinements were accepted and initially committed locally while keeping the disabled option without an explanation.
- Disabled-reason follow-up (2027-01-02): owner found that hiding the prerequisite leaves users unable to tell why Allow All cannot be selected. The owner then chose the simpler presentation: one subtitle, `Runs tools without asking` while available, replaced by danger-colored `Sandbox required` while unavailable. No Runtime, protocol, client state, disabled attribute, or selection guard change.
- Focused validation after disabled-reason follow-up: `SidebarPanel.test.ts` and `App.catalog.test.ts` passed, 26 tests. They cover the danger-colored `Sandbox required` subtitle while unavailable, `Runs tools without asking` after Sandbox becomes available, and in-place updates while the menu is open. Full validation: `npm test` passed, 167 files with 2550 passed and 14 skipped; `npm run lint` passed; `npm run prepare:websocket-client` passed and verified 62 Client assets, with only the existing large-chunk advisory.
- Owner acceptance: passed on 2027-01-02 after visual review of the single subtitle changing between `Runs tools without asking` while available and red `Sandbox required` while unavailable. Automated tests verify component DOM/class/emission and protocol behavior, not actual rendered color styling.
- Delivery (2027-01-03): merged into `dev` as `b5acb27` through PR #27. The only merge conflicts were entries in this change index and status headers in Channel; both sides were retained. Post-merge validation passed: `npm test` with 167 files, 2557 passed and 14 skipped; `npm run lint`; `npm run prepare:websocket-client`, verifying 62 Client assets.

## Items Under Discussion

None currently.

## Non-Goals Unless a Later Item Says Otherwise

- No Runtime, Tool authorization, Session mode, or protocol changes.
- No general theme, layout, or component-library redesign.
- No implementation mixed into the Tool Card consistency defect branch or PR.
