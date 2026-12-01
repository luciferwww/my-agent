# Stable Specifications

> Status: Stable Specification Authority
> Authority: Long-lived behavioral and structural contracts

These documents define durable contracts that must remain true across implementation changes. They complement [Current Architecture](../architecture/README.md), which records verified implementation facts, and [Decisions](../decisions/README.md), which records accepted architectural choices.

## Interaction and transport

- [Approval Lifecycle](approval-lifecycle.md) — implemented contract; finite Reviewer and bounded Windows/WebSocket Root owner validation accepted within the [Smart Exec authorization](approval-lifecycle.md#smart-exec-authorization) limits
- [Attachments Support](attachments-support.md)
- [Channel](channel.md), including [bundled WebSocket tool readability](channel.md#bundled-websocket-tool-readability)
- [Multi-client User Messages](multi-client-user-messages.md)

## Execution and delegation

- [Abort](abort.md)
- [Runner Turn Flow](runner-turn-flow.md)
- [Subagent](subagent.md) — implemented contract; [Smart authorization context](subagent.md#smart-authorization-context) controlled/synthetic validation accepted, live Child owner workflow unverified
- [Subagent Model Resolution](subagent-model-resolution.md)
- [Agent Management](agent-management.md) — implemented, validated and owner-accepted discovery, sparse overrides, dynamic Tool policy and Settings
- [Tools and Hooks](tools-and-hooks.md) — implemented [asynchronous authorization evaluation](tools-and-hooks.md#tool-authorization-evaluation) and source projections
- [Sandbox Execution](sandbox-execution.md) — implemented native Windows/Linux MXC contract; recorded automated/manual scope validated

## Host, configuration, and composition

- [Configuration](configuration.md)
- [Extension Acquisition](extension-acquisition.md)
- [Runtime Composition](runtime-composition.md)
- [Standalone Service Host](standalone-service-host.md)

## Model boundaries

- [Model Invocation Errors](model-invocation-errors.md)
- [Model Resolution](model-resolution.md)

Active Changes may propose amendments but do not silently override these contracts. Current code and tests remain validation evidence rather than a second specification authority.
