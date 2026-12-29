# Background Tools Panel Specification

> Status: Archived on 2026-12-29 with owner approval
> Date: 2026-12-29
> Stable contract: [WebSocket Background Tools](../../../specifications/channel.md#websocket-background-tools)
> Related: [Tool Yield and Cancellation](../tool-yield-and-cancellation/plan.md), [Tool Output Streaming](../../active/tool-output-streaming/specification.md)

## Scope

The bundled WebSocket client shows a collapsed **Background tools · N** button
above the composer. It opens a list for the selected Session without opening
old Tool Cards. Each row shows the command and state, a square Stop button,
and an optional live preview. Hide the button when the list is empty.

The first panel lists only `exec` executions that have yielded and are still
live in that exact Session, including executions with no output. The existing
execution registry is the source of truth. Do not create another registry,
change Yield, include descendant Sessions, or change the existing
`background_executions` count event.

## Runtime and Channel boundary

Runtime exposes one narrow Channel capability: read the current list for a
Session, listen for Session IDs whose list changed, and request cancellation
by execution ID. The change notification carries only the Session ID, not a
snapshot, and is not a general Agent event. Runtime reads the existing
execution registry and does not track WebSocket connections.

The WebSocket Channel manages subscription membership. On notification it
reads and sends the latest snapshot only if the Session has subscribers.
Read and enqueue the snapshot in the same synchronous step after subscription
acknowledgement or on notification, so an older snapshot cannot arrive after a
newer one. No separate queue or wire revision is needed.

## List synchronization

One Server-to-Client message carries a full snapshot:

```json
{
  "type": "background_tools",
  "sessionId": "...",
  "tools": [{ "executionId": "...", "command": "npm test", "status": "running" }]
}
```

`status` is `running` or `stopping`. `command` is the display text for the
command, not a copy of the Tool input envelope or its environment.

- After successful Session subscription, send the snapshot only to the new
  subscriber, after the subscription acknowledgement. Reconnect uses the
  same flow; no separate list request is needed. Session creation that
  auto-subscribes follows the same rule after `session_created`.
- When a row is added by Yield, moves to `stopping`, or leaves the live list,
  send the updated snapshot only to current subscribers of that exact
  Session. Send `tools: []` for an empty list. Output alone is not a list
  change. Remove a row as soon as the execution registry no longer considers
  it live; do not wait for output, terminal persistence, or Host continuation.
  This also covers silent Tools and terminal persistence failures.
- The client replaces the list by Session ID and clears it on disconnect or
  unsubscribe. No polling, History loading, or replay is required.

## Targeted stop

```json
{ "type": "abort_tool", "executionId": "..." }
```

Any initialized connection can request cancellation of an addressable
execution by ID, without subscribing to its Session. The panel's `exec` and
Yield filters do not restrict this request. The Host reuses the existing
execution cancellation path; it does not open or abort a Turn, clear queued
work, or invoke the Model-facing `tool_ctl` Tool.

The list, not a separate success acknowledgement, drives the displayed
state. A cancellation request changes a visible row to `stopping` and
disables its Stop button; it does not mean the Tool has stopped. An already
cancelling or known terminal execution is a no-op. For an unavailable ID or
a dispatch failure, return `channel_error` with the attempted `executionId`
to the requester. Handle that error as a Stop error before generic Channel
error handling; it must not clear unrelated pending requests, affect an
active Turn, or change any list row. `outcome_unknown` is not confirmed
termination.

## Output and acceptance

For listed rows only, consume the same received `tool_output_delta` messages
matched by `sessionId + executionId`, independently of the original Tool
Card lookup. Do not change the original card's handling. Keep at most the
latest five lines of the available suffix within the existing preview byte
limit; do not join text across a sequence gap or truncation. No output is a
valid state. Discard a row's preview when it leaves the list or its
subscription closes. Do not replay output or open Tool Cards automatically.
The final result still belongs to the original Tool Card and follows
existing delivery rules.

Focused acceptance:

- A subscriber sees a silent yielded execution after reconnect. A connection
  subscribed to a different Session receives no list for this one. Finishing
  the last execution sends an empty snapshot and hides the button.
- A connection without a Session subscription can stop by ID. Stopping one
  of two executions leaves the other, the current Turn, and queued work
  intact. A Stop error does not clear an unrelated pending request.
- Preview stays within five lines even when the original Tool Card is not
  loaded. Removing the row discards its preview, including when terminal
  persistence fails.

## Delivery

**BTP-1** delivered the composer panel, exact-Session list snapshots, and
single-execution cancellation through the existing execution registry.

### Validation and closeout

- Initial focused validation: 182 tests passed, covering exact-Session
  snapshots on reconnect, ID-only cancellation, Stop error isolation,
  removal before a failed terminal append, and previews without a Tool Card.
  `npm run lint` and `npm run prepare:websocket-client` passed.
- A Chromium smoke check with simulated WebSocket messages confirmed the
  collapsed control appears above the composer, opens with five preview lines,
  and disables Stop when the row is `stopping`.
- Owner-approved full regression on the delivery branch, before the
  boundary fix: release build passed; unit tests reported 2,396 passed,
  12 skipped and one failed; integration tests reported 51 passed and
  five skipped. The unit failure was the unchanged Windows volume-root
  fixture requiring `D:\`, which was not present on the validation host.
  The owner accepted this environment exception on 2026-12-29. The fixture
  was neither modified nor skipped.
- FT-01 and FT-03 found a direct Runner dependency on the infrastructure
  logger. The fix moved Channel listener error isolation and logging to
  the existing Runtime capability binding. This did not change the wire
  contract or subscription boundary. After the fix, the release build,
  133 related tests, and all 16 architecture checks passed. The full
  unit and integration suites were not rerun after this narrow fix.
- The owner separately approved BTP-1 closeout on 2026-12-29. Tool Output
  Streaming remains a separate active Change. Commit and push were not
  part of this closeout.
