# Turn Input Budget and Built-in Output Defaults

> Status: Draft; not approved for implementation
> Date: 2026-12-31
> Scope: Root Turn request options and the Built-in model-level output default

## 1. Agreed direction

- Add an optional input token budget for a new Root Turn. It limits input, not
  input plus output, and does not change the generation cap. The request can
  tighten the Runner's existing model-derived input budget, not enlarge it.
- Group the caller's Turn choices under `run_turn.options`. Keep `type`,
  `sessionId`, and `message` at the top level. Do not redesign other events or
  put Runtime execution policy into this object.
- Each Client owns its selections and sends them with the message. Multiple
  Clients of one Session can choose independently. The Server validates the
  request and uses the initiating message's options for that Turn; it does not
  store Client preferences on the Session.
- Preserve steering behavior. Model, Reasoning (Effort and Thinking), and input
  budget options apply only when the message starts a new Turn. If it is claimed
  as steering, keep the active Turn's choices: do not compare or override them
  or block steering based on an option mismatch. Any future change to that rule
  should address these options together.
- Remove the Built-in model registration's `outputTokenLimit` default, not the
  model capability `maximumOutputTokens` or the explicit cap on an individual
  model invocation. Keep the existing Effort and Thinking controls; do not add
  an Output Limit control.

The VS Code Copilot [model picker](https://github.com/microsoft/vscode/blob/2b340e82846db589c2575b1aee8aa9edb49c1479/extensions/copilot/src/extension/conversation/vscode-node/languageModelAccess.ts#L55)
offers input tiers and its [request path](https://github.com/microsoft/vscode/blob/2b340e82846db589c2575b1aee8aa9edb49c1479/extensions/copilot/src/platform/endpoint/node/chatEndpoint.ts#L618)
changes `max_prompt_tokens`, not the output limit. This is a reference for the
budget semantics, not for tier values or Session preference storage.

## 2. Draft request and execution shape

```json
{
  "type": "run_turn",
  "sessionId": "s1",
  "message": "Review this change",
  "options": {
    "modelReference": { "providerId": "builtin", "modelId": "example" },
    "reasoning": { "effort": "high" },
    "inputTokenLimit": 64000
  }
}
```

`inputTokenLimit` is the proposed wire name; `64000` is an example, not a
default or a required UI tier. The proposed decoder accepts a positive safe
integer when present. Omission does not add a caller cap. The budget describes
the prepared model input, not just the latest user text: it includes applicable
system instructions, history, tool definitions and results, and current content
including attachments. Tool rounds in the same Root Turn use the same selected
budget; this is not a cumulative allowance across model calls.

Decode at the Channel boundary, carry the accepted options through Runtime
intake and queueing, and apply the input budget in Runner when the initiating
message starts a Turn. Do not forward the input budget as a Provider generation
parameter. This does not change Session subscription, message identity, or
outbound event shapes. See [Channels](../../../architecture/channels.md),
[Runner Turn Flow](../../../specifications/runner-turn-flow.md), and
[Runner context management](../../../architecture/runner.md).

## 3. Output behavior to preserve

The [Deferred entry](../../../deferred/README.md) distinguishes model
capabilities from the Built-in default for actual invocations. Removing the
default must not turn `maximumOutputTokens` into an implicit cap on every
request or remove explicit caps from the invocation contract.

- Keep Model Test's short explicit cap (at most 64 tokens and subject to the
  model's known output ceiling).
- Keep a protocol default for Anthropic Messages, which requires `max_tokens`.
  The current adapter uses `4096` when no cap reaches it. OpenAI adapters omit
  the output cap when none is set.
- Check installations and Settings saves that previously populated the
  Built-in default. Removing it can change the Anthropic cap and the Runner's
  output reserve and compaction timing when only total context is known. Do not
  treat this as a form-only change.

## 4. Open decisions before implementation

| Decision | What needs agreement |
| --- | --- |
| WebSocket compatibility | Whether the new Server temporarily accepts the existing flat `modelReference` and `reasoning` fields and when to retire them. If both representations are supported, reject duplicate definitions rather than silently choose one. An old Server ignores an unknown `options` field, so a supported new-Client/old-Server pairing needs a way to confirm support before sending an input limit. |
| Budget enforcement | Define how the Runner handles estimates, reasoning replay it cannot reliably count, compaction disabled, and input that still exceeds the cap after compaction. Be explicit about errors and do not promise exact token enforcement from an estimate. Decide separately whether the compaction summary call itself is covered. |
| Other Turns and Client UI | Define whether Child Turns or idle Host continuations have any budget inheritance. Confirm whether the first delivery adds a WebSocket composer control or only the request API. Do not change the existing Reasoning UI or add Server-side preference storage. |
| Legacy Built-in configuration | Decide whether to reject the old field or provide a time-limited migration path, and verify the resulting protocol and compaction behavior before delivery. Reconcile [ADR-016](../../../decisions/adr-016-unified-builtin-llm-provider.md) and the [stable configuration contract](../../../specifications/configuration.md) only after approval. |

## 5. Focused acceptance checks for delivery

- A decoded budget is carried to the Root Turn that its message starts and
  governs the prepared input across tool rounds, without changing output caps.
  An omitted budget retains the existing no-caller-cap behavior.
- A steering message with different model, Reasoning, or budget options does
  not change the active Turn's settings or its eligibility to accept steering.
- Invalid budgets and unsupported or conflicting request shapes fail
  explicitly under the accepted compatibility policy.
- Built-in configuration follows the accepted legacy policy; explicit
  invocation caps, Model Test's short cap, and Anthropic's required
  `max_tokens` remain supported.

This draft does not change active Specifications or authorize implementation
or validation of the proposed behavior.
