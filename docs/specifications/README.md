# Stable Specifications

> Status: Stable Specification Authority
> Authority: Long-lived behavioral and structural contracts

These documents define durable contracts that must remain true across implementation changes. They complement [Current Architecture](../architecture/README.md), which records verified implementation facts, and [Decisions](../decisions/README.md), which records accepted architectural choices.

## Interaction and transport

- [Approval Lifecycle](approval-lifecycle.md) — implemented [operation authorization](approval-lifecycle.md#smart-operation-authorization) amendment; bounded validation and delivery acceptance, not all-scenario certification
- [Attachments Support](attachments-support.md) — superseded by Session-Owned Image Files
- [Session-Owned Image Files](session-owned-image-files.md) — implemented and validated on the recorded Windows/Linux and browser scope
- [Channel](channel.md), including [bundled WebSocket tool readability](channel.md#bundled-websocket-tool-readability) and the implemented [Approval protocol](channel.md#approval-protocol) — nested `run_turn.options`, caller input budget and selectable Session-local input-budget presentation implemented and locally validated; deny-only/Skills Settings facts and Catalog budget boundary synchronized
- [Multi-client User Messages](multi-client-user-messages.md) — Session-owned attachment summaries and optional reasoning event metadata synchronized

## Execution and delegation

- [Abort](abort.md)
- [Runner Turn Flow](runner-turn-flow.md) — caller input-budget amendment, conservative complete-replay charging and budget-aware Compaction implemented and locally validated; zero-retained durable commit refused and outside delivery
- [Subagent](subagent.md) — operation authorization/deny-only amendment implemented and locally verified; retained Child Session lookup and History facts synchronized; live Child owner workflow unverified
- [Subagent Model Resolution](subagent-model-resolution.md)
- [Agent Management](agent-management.md) — discovery/Settings baseline delivered; deny-only amendment implemented and locally verified
- [Tools and Hooks](tools-and-hooks.md) — implemented public [operation authorization API](tools-and-hooks.md#tool-authorization-evaluation)
- [Sandbox Execution](sandbox-execution.md) — implemented native Windows/Linux MXC contract; recorded automated/manual scope validated

## Host, configuration, and composition

- [Configuration](configuration.md) — deny-only/explicit old-allow rejection implemented and locally verified; removal of Built-in `outputTokenLimit` registration default and rejection of that field implemented and locally validated
- [Extension Acquisition](extension-acquisition.md)
- [Runtime Composition](runtime-composition.md)
- [Standalone Service Host](standalone-service-host.md)

## Model boundaries

- [Model Invocation Errors](model-invocation-errors.md)
- [Model Resolution](model-resolution.md) — current nested invocation-default shape and optional Runtime-derived Catalog `inputTokenBudget` projection synchronized

Active Changes may propose amendments but do not silently override these contracts. Current code and tests remain validation evidence rather than a second specification authority.
