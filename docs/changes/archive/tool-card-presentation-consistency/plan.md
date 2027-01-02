# Tool Card Presentation Consistency

> Status: Archived; implemented, locally validated, merged to `dev` through PR #25, and owner accepted on 2027-01-03.
> Date: 2027-01-02
> Branch: `fix/tool-card-presentation-consistency` from `dev` at `976bc8b`.
> Owner confirmation: preserve the original Model call in one merged Tool Card Input view, keep semantic headers, and fix the bundled WebSocket client without changing server contracts.
> Classification: Defect. [Channel](../../../specifications/channel.md) already requires consistent realtime and History tool readability and retains original Tool input.

## Requirement

The bundled WebSocket client must present the same Tool Card in realtime and after loading History:

- A Tool call with original arguments `{ "input": { "path": "C:\\" } }` shows `List directory C:\` while running, after completion, and after reload. The title must not fall back to `list_dir`.
- An `exec` call with original arguments containing `input.command` and `control.yieldAfterMs` shows the same complete JSON input in all three states. Accepted or Hook-transformed effective input must not replace the displayed original call.
- `task` shows its `description` title and separate Agent-type label using the same presentation input.

These are observed regressions against the existing bundled-client readability rules. The owner supplied screenshots for the `list_dir` title and live-versus-terminal JSON examples.

## Cause

The live `tool_use` event carries admitted effective business input. On 2026-12-01 (`a476a9a`), the client began overwriting `toolCall.input` with that event value. History continued to use the original Model arguments from the Transcript. After the `{ input, control? }` envelope arrived on 2026-12-28 (`4f75364`), live accepted cards displayed inner business fields while History displayed the full envelope. Separate title helpers also continued reading top-level fields directly, so historical titles lost their semantic parameters and fell back to the raw Tool name.

## Scope

- The bundled WebSocket client keeps `segment.input` as the original Model arguments for card rendering and stops applying `tool_use.input` over that display value. Lifecycle, authorization, and execution identity updates remain unchanged.
- One `toolHeaderPresentation` entry point derives both the main title and optional Task Agent label. It unwraps only a canonical `{ input, control? }` envelope for semantic field selection; legacy flat calls remain readable. The rendered JSON remains the original input, including `control` when present.
- `MessageItem.vue` consumes that single presentation result for the title and Agent label.
- Stable Channel readability documentation records original-input display and envelope-aware semantic titles.

## Non-goals

- No change to Agent Events, Runner, Runtime, Session, Transcript, persistence, or any server projection.
- Do not display effective or Hook-transformed input; approval operations continue to own effective-operation display.
- Do not split Tool Card Input into separate business and Host-control sections, flatten `control` into business fields, or add a second raw-call panel.
- Do not change running-to-terminal status labels, Tool icons, Tool-group titles, Tool execution behavior, or history merge/takeover lifecycle.

## Validation

- Focused presentation tests cover canonical envelopes, legacy flat inputs, non-canonical objects, `list_dir` drive-root titles, and Task title plus Agent label from one result.
- Client state tests prove `tool_use` updates execution status and authorization without replacing original input, including `control.yieldAfterMs`, in live and terminal History views.
- Rendered component tests verify historical envelope input keeps raw JSON and the semantic title, and enveloped `task` input renders its separate label and description.
- Run focused client suites, the full unit suite, and `npm run lint`. Record results here before delivery.

## Recorded checks

| Check | Result |
|---|---|
| `tool-presentation.test.ts`, `execution.test.ts`, `MessageItem.test.ts` | 3 files, 138 tests passed; includes canonical envelope, legacy flat input, original input preserved across running/terminal History, semantic historical title and Task Agent label |
| Full `npm test` | 165 files, 2535 passed, 14 skipped (2549 total) |
| `npm run lint` | Passed, including workspace TypeScript and Vue client checks |
| Read-only in-memory client probe | `exec` with `control.yieldAfterMs: 0` kept the same original envelope and `Run ...` header in requested, accepted/running, completed live and History/reload states; historical `list_dir` envelope produced `List directory C:\` |

No server, Agent Event, Tool, Hook, Runtime, Session, Transcript or persistence implementation changed. The card intentionally continues to show original Model arguments rather than effective/Hook-transformed input.

## Acceptance and delivery

- Owner acceptance: passed on 2027-01-03 after review of the delivered Tool Card behavior.
- Delivery: implementation commit `ace2090` merged into `dev` as `5b0c8c7` through PR #25; the remote feature branch was deleted.
- Post-merge validation on `dev` including this change: `npm test` passed with 167 files, 2557 passed and 14 skipped; `npm run lint` passed; `npm run prepare:websocket-client` verified 62 Client assets.
- Archived on 2027-01-03 after owner acceptance and delivery.
