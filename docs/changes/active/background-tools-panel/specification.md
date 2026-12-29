# Background Tools Panel Specification

> Status: Draft for review; implementation not approved
> Date: 2026-12-29
> Related: [Tool Yield and Cancellation](../../archive/tool-yield-and-cancellation/plan.md), [Tool Output Streaming](../tool-output-streaming/specification.md)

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
- Read and send the current snapshot in order on each connection; a delayed
  earlier snapshot must not overwrite a later one. The client replaces the
  list by Session ID and clears it on disconnect or unsubscribe. No polling,
  History loading, or replay is required.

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

Focused acceptance: a subscriber sees a silent yielded execution after
reconnect; an unsubscribed connection receives no list but can stop by ID;
stopping one of two rows leaves the other and the current Turn intact; an
empty snapshot removes the button; preview stays within five lines and does
not depend on the original Tool Card being loaded.
