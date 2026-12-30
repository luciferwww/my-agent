# Tool Output Streaming Specification

> Status: Implemented and validated for the recorded scope; archived on 2026-12-30
> Date: 2026-12-29
> Accepted by project owner: 2026-12-29
> Owner: Project owner
> Related Plan: [Tool Output Streaming Plan](plan.md)

## Purpose and scope

An executing Tool can optionally produce a live text preview for the user. The
bundled WebSocket client shows it in the original Tool Card's existing result
area. `exec` is the first producer and supplies its existing combined
stdout/stderr. Tools that do not report output behave as before.

The preview is independent of Yield. A Tool can report output while its Turn
is waiting, and the same execution can keep reporting after Yield. Yield
changes who waits for the execution, not how it reports output.

Non-goals: model-facing streaming, structured progress, a separate log or
terminal UI, interactive stdin, preview replay on reconnect, and changes to
Subagent messaging, continuation model selection, or process ownership.

## Ownership and routing

| Owner | Responsibility |
| --- | --- |
| Tool | Optionally report newly produced text through a Host-bound execution callback. It does not supply routing IDs or know the transport. |
| Host | Bind the source `sessionId` and `executionId`, preserve the original call and Turn identity for presentation, and publish bounded updates through existing Channel routing. |
| Channel / client | Apply existing Session audience rules and present text on the original card. Do not create a card, move it to the current Turn, or force history pagination to show a preview. |

The association is established by the accepted execution, not by the active
Turn when a delta arrives. Descendant display uses existing ancestry routing;
output belongs to the Tool in its source Session, not to the parent `task`.
The stream must not pin an old Turn or retain approval or origin-route
authority. Reporting adds no Tool input or model-visible schema.

## Presentation contract

The optional Tool context callback `reportOutput(text)` reports only text;
the Host supplies identity. The first valid non-empty report from a running
execution makes it a participant, even if it ends before the first batch
flushes. A Tool that never reports does not emit either presentation event.

| Event | Fields in addition to original `sessionId`, `executionId`, `turnId`, `callId` |
| --- | --- |
| `tool_output_delta` | `seq`, `text`, optional `truncated: true` for text removed from this batch by the Host |
| `tool_output_terminal` | `outcome`, `content`, optional `reason`, as in the persisted terminal fact |

Follow the Subagent presentation pattern: send a source-scoped event through
existing Runtime-to-Channel routing, preserving the real source and deriving
ancestor metadata and current audiences at delivery. Use the captured Channel
bindings while the original Root Turn is still active and current bindings
after it ends. Do not create a new subscription, retain a Turn or recipient
list, forward to the application `onAgentEvent` observer, or publish through
the Runner's execution event queue. Unlike Subagent text deltas, these events
never bind the client's active Turn.

## Live preview

- An accepted, running execution may report plain-text deltas in observed
  order. Pending approval does not authorize executing a command or publishing
  its output. `exec` reports only output from the authorized process.
- Reporting is nonblocking and does not wait for Channel delivery. The Host
  keeps at most 8 KiB of pending UTF-8 text per execution and sends at most
  one preview batch per execution every 100 ms. Start the flush timer on the
  first pending chunk; later chunks neither reset it nor trigger an early
  send. On overflow keep recent text and mark the preview incomplete.
- The bundled WebSocket client retains at most 32 KiB of recent UTF-8
  preview text per execution. The WebSocket server skips a preview frame for
  a connection if the queued bytes plus that serialized frame would exceed
  256 KiB. Do not retry skipped frames or put them in a separate queue.
  Runtime allows at most one unresolved preview send per asynchronous
  Channel binding and skips subsequent previews for that binding while
  it is busy. These limits apply only to previews; they do not gate the
  terminal event or affect other Channels or WebSocket viewers.
- Preview send failures use bounded, coalesced diagnostics rather than
  adding a shutdown failure entry per batch. Immediate, repeated rejection
  by a binding must not bypass the bound or affect sibling delivery.
- The Host numbers flushed batches per execution from `1` before fanout.
  A first received `seq` greater than `1`, a later gap, or `truncated: true`
  starts a new visible suffix at the received text and marks it incomplete
  rather than joining text across a gap. Ignore duplicate or older batches.
  Client-side trimming also marks the preview incomplete. Keep valid
  Unicode boundaries when trimming. No gap notification is sent if there
  is no later preview; the authoritative result replaces the preview.
- Deltas are display-only: no Transcript entry, history replay, automatic
  Model context update, or wakeup. For intermediate content, the Model can
  still call `tool_ctl snapshot` when it needs to read an available bounded
  snapshot. Reporting does not change snapshot behavior or resource deadlines.
- Look up the original loaded card by source `sessionId + executionId`.
  Update only the text in its existing Result area, and only while the
  execution is running and the card has no terminal result. Do not create
  a card, bind the active Turn, or change card status or disclosure state.
  If the card is not loaded, discard the delta. When History refreshes the
  same loaded card for the same running execution, preserve its preview
  text, sequence and incomplete state, including when the originating
  Turn ends after Yield. Disconnect clears preview state, not known final
  results. Do not cache or replay previews for unloaded cards.

## Settlement and failure

The persisted Host execution terminal fact is the only source of the final
result. After the existing terminal append returns successfully, the execution
framework publishes `tool_output_terminal` for a participating execution
before it routes completion to the Runner or continuation. It does not wait
for Channel sends. This is a projection of the same fact, not a second
model-facing Tool Result or a new execution or completion record.

- Yield and a cancellation request are not terminal. After the Host seals the
  execution, late output cannot reopen or update the preview. A pending,
  unsent batch may be discarded when the authoritative result is available.
- On settlement the client replaces the preview with the canonical
  `Result / Error` in that same card. The existing `tool_result` contract is
  unchanged. If both events reach the card, applying the same terminal
  result by execution ID is idempotent in either arrival order. The full
  terminal outcome and reason from `tool_output_terminal` are not downgraded
  by the ordinary result. In particular, `outcome_unknown` does not mean
  confirmed cancellation. A card with a known terminal result ignores
  subsequent deltas even if a History update still says it is running.
  Do not add a separate terminal cache or change the History projection
  or wire contract.
  Neither terminal presentation nor a late preview binds the active Turn or
  creates another card. The result may differ from the preview because of
  truncation, failure details or cancellation.
- Existing final result and Host continuation delivery to the Model remain
  unchanged. A Channel delivery error does not change the terminal fact or
  cause another completion. `ProcessRegistry` continues to own process output
  and final capture; preview buffers are temporary delivery state, not a log.
- A terminal append failure, including an error from existing metadata or
  ancestor-copy work after the source commit, follows existing failure and
  recovery handling without publishing a live terminal projection. Do not
  infer that the source fact is absent or retry the append for presentation.
  If the append succeeded but continuation startup later fails, the terminal
  presentation has already been dispatched.

## Acceptance

1. A real command prints one line, waits, then prints a second line. With no
   Yield, the first line appears in the expanded original card before the
   command exits. The preview does not open a collapsed card.
2. When the command Yields between lines, the later delta updates that same
   card and appends to the existing preview if the sequence is contiguous,
   even after the Turn-end History refresh. It does not affect another
   execution, Session or active Turn. If the original card is not loaded,
   there is no misplaced or newly created card.
3. The same card shows the final result once, including if continuation
   startup fails. Either order of the two result events yields a single
   result with the authoritative outcome. A late preview cannot overwrite
   it. Disconnect clears preview state without clearing the known result.
4. A burst does not exceed the per-execution time or size bounds. A slow
   connection or asynchronous Channel skips only preview frames and does not
   affect a healthy viewer. The next delivered batch makes any gap visible.
   A Channel that keeps rejecting previews does not grow per-batch failure
   state or prevent a healthy viewer from seeing output and the final result.
   Deltas do not appear in Transcript or Model input; existing snapshot and
   final-result behavior remain available.

## Contract acceptance

The project owner accepted the Tool callback and Channel event contracts on
2026-12-29. No new ADR is needed: these events reuse presentation routing
without changing dependency direction, execution ownership, or the source of
terminal facts. There are no public tuning settings.

Related authority: [Tools and Hooks](../../../specifications/tools-and-hooks.md),
[Channel](../../../specifications/channel.md), and
[ADR-040](../../../decisions/adr-040-tool-yield-and-cancellation.md).
The [Plan](plan.md) records the separate owner approval of TOS-1 Delivery.
