# Tool Output Streaming Plan

> Status: Accepted
> Date: 2026-12-29
> Design accepted by project owner: 2026-12-29
> Owner: Project owner
> Type: Architecture Slice
> Specification: [Tool Output Streaming Specification](specification.md) (Implemented in `1b6056c`)
> Related delivery: [Tool Yield and Cancellation](../../archive/tool-yield-and-cancellation/plan.md)
> Authorization: The project owner approved TOS-1 implementation and focused validation on 2026-12-29. On 2026-12-30, the owner accepted the shared regression evidence and environment exception and chose to keep the Change active. No further regression run, commit, or closeout was authorized at this gate.

## Outcome and scope

The bundled WebSocket client can show live `exec` output in the original Tool
Card, with or without Yield. The final result replaces that preview exactly
once, even when continuation does not run. This is a separate Change on the
cross-Turn tool execution feature branch. The previous Change's accepted
scope, validation and closeout status remain unchanged.

## TOS-1 — Live tool output and terminal presentation

1. **Design accepted.** Follow existing Subagent presentation routing for
   `tool_output_delta` and `tool_output_terminal`, scoped to the original
   execution. The owner accepted the post-append publication point and
   numbered, lossy preview batches. The accepted behavior is recorded in
   [Tools and Hooks](../../../specifications/tools-and-hooks.md#live-tool-output)
   and [Channel](../../../specifications/channel.md#tool-output-presentation).
   No new ADR is needed because the events do not replace an existing decision
   or move a boundary or source of truth.
2. **Delivery.** Reuse the current execution lifecycle and Channel fanout.
   Connect `exec`'s existing output callbacks to the optional reporting
   contract while retaining `ProcessRegistry` ownership. Deltas update only
   the original, running card's Result text before a terminal result is known.
   The terminal result replaces the preview. Do not add History caching or
   change Model delivery, approval, persistence, or continuation scheduling.
3. **Focused validation.** Verify bounded batching and gap detection for a
   stalled Channel binding and a slow WebSocket viewer. Verify a repeatedly
   rejecting binding does not accumulate per-batch failures or interrupt
   previews or the final result for a healthy viewer. Check Session audience,
   that only the running original card's Result text changes, and that both
   terminal events reconcile in either order without a late delta replacing
   the result. Check disconnect clears preview state but retains known final
   results. Use a real two-stage `exec` over WebSocket to see the first line
   before exit and the final result once, including when a yielded completion
   cannot be handed off. Check rendering in the expanded original card and
   confirm that no preview delta is stored or inserted into Model context.
   Use the relevant Host and WebSocket type checks.

## Focused evidence (2026-12-29)

- 84 selected tests passed across the execution framework, `exec`, Runtime
  fanout, WebSocket transport, client reducer and rendered Tool Card. Real
  two-stage `exec` output reached a WebSocket before exit, with and without
  Yield. A slow socket skipped preview frames but received the final result;
  an injected continuation handoff failure did not block the final frame.
- `npm run lint` passed, including Host, extension, and Vue type checks.
- These checks do not release the broader validation or closeout gates.

## Browser acceptance evidence (2026-12-30)

- On Windows at `5038719`, Chromium connected to the built Standalone Host
  and bundled WebSocket client using an isolated Agent Home and a loopback
  model fixture. Two manually approved `exec` calls ran the same gated,
  two-line command. Each original Tool Card started collapsed. Once opened,
  it showed both lines while the process was still running. In the Yield
  case, the second line arrived after the originating Turn ended. On exit,
  each original card showed one successful Result containing both lines.
- Neither Transcript contained preview events or partial preview records.
  The model request issued after Yield, while the process was still live,
  contained no preview text. Normal final-result delivery remained intact.
- The [BTP-1 regression record](../../archive/background-tools-panel/specification.md#validation-and-closeout)
  covers the same delivery branch with TOS-1 included: release build
  passed, unit tests reported 2,396 passed, 12 skipped and one failed
  because the host lacked `D:\`, and integration tests reported 51 passed
  and five skipped. After the BTP-1 boundary fix, the release build,
  133 related tests and all 16 architecture checks passed. These are
  shared branch results, not a new TOS-1 full-suite run. On 2026-12-30,
  the owner accepted these results and the existing `D:\` fixture failure
  as an environment exception for TOS-1. No test was modified or skipped
  to accommodate the failure. TOS-1 remains active pending separate
  closeout approval.

### Yield preview continuity retest

- On Windows at `65416cf`, Chromium used the rebuilt Standalone Host and
  bundled WebSocket client with an isolated Agent Home and a loopback
  model fixture. A manually approved `exec` used `yieldAfterMs: 5000`.
  Preview frames 1 and 2 contained `STREAM_START` and `tick 1`. After the
  originating Turn's `run_end` and the subsequent `session_history`
  response, both lines remained visible on the original running Tool Card.
  Frame 3 then appended `tick 2` without showing `Preview incomplete`.
- On exit, one terminal frame updated that same card to Succeeded with
  `STREAM_START`, `tick 1`, `tick 2`, and `STREAM_DONE` in order, each once.
  The background list cleared. The preview was absent from the Transcript
  and pre-exit model input; the final result reached the model after exit.

## Gates and handoff

- Under the [Development Workflow](../../../governance/development-workflow.md),
  design acceptance and focused Delivery authorization are recorded separately.
  If the accepted seam cannot deliver the original execution's terminal fact
  without coupling UI to continuation, stop for a design decision; do not add
  a second completion path.
- Record observed acceptance evidence before proposing closeout. Broader
  regression validation, commits, and closeout require separate authorization.
- After validation, update contract and delivery status with observed evidence
  at the appropriate approved gate.

## Design evidence

- The [execution framework](../../../../src/core/runner/async-tools/framework.ts)
  appends the terminal fact before routing it to the observing Runner or
  handing it off for continuation. The [Runner's `tool_result` path](../../../../src/core/runner/AgentRunner.ts)
  alone does not ensure a live final update for the original card after Yield.
- [Channel routing](../../../specifications/channel.md) preserves the
  source Session and derives descendant display audiences from live ancestry.
  Reuse that routing rather than broadcasting stdout or tracking recipients
  in the execution framework.
- [Session terminal writes](../../../../src/core/session/SessionManager.ts)
  can report failure after the source append, for example if an ancestor
  presentation copy fails. Keep the existing failure path; do not use the
  live projection to change the meaning of an append error.
- [WebSocket sending](../../../../extensions/websocket-channel/WebSocketChannel.ts)
  checks socket readiness but has no preview backlog limit. Apply the proposed
  limit only to preview frames, retaining existing ordinary event delivery.
