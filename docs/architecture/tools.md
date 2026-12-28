# Tool Contract and Policy

> Status: Current Authority
> Authority: Current implemented Tool behavior
> Verified: 2026-09-18
> Ownership: Canonical Tool contract, portable validation, Registry projection, policy, approval, and execution boundary
> Ownership key: canonical-tool-contract

## 1. Boundary

`src/core/tools/` owns the Provider-neutral Tool contract, portable input-schema validation, and static Tool Policy configuration contract/default/validation. `src/core/registry/` owns Contribution and immutable projection contracts. Runtime composition stages Units and publishes complete Registry generations.

Concrete filesystem, search, web, and Exec behavior belongs to [Builtin Tools](builtin-tools.md). Runtime routing and interaction settlement belong to [Runtime](runtime.md) and [Channels](channels.md).

Core contracts do not expose Anthropic `input_schema` or OpenAI-compatible `function.parameters`. Provider adapters map canonical definitions and calls to their own wire protocols.

## 2. Canonical contracts

`types.ts` defines immutable Tool identity/schema, execution context, implementation output, and canonical call/result shapes. An admitted implementation receives `executionId` and its execution `signal` and reports final success/failure. Framework and Runner own cancellation, deadline, closure, quarantine, and recovery outcomes. Public Tool presentation uses required `success | error | denied | aborted` status. [Tools and Hooks](../specifications/tools-and-hooks.md) owns the stable contract.

## 3. Portable input schemas

`compilePortableToolSchema()` validates the bounded portable profile, clones
and freezes the canonical Schema, and returns normalized immutable validation
errors. Registry staging compiles the business schema before publication and
projects the Model-facing `{ input, control? }` envelope. Runner validates the
envelope before interceptors and the effective business input afterward.
Hook replacement inputs must themselves be plain JSON objects.

## 4. Contributions and immutable projections

`registry-builder.ts` stages each Unit's Tool/Hook contributions, validates conflicts atomically, orders accepted contributions, and builds immutable definitions, resolution, visibility, and Hook projections. Runtime publishes those projections only as part of a complete generation; root/Child request trees keep the captured Snapshot.

## 5. Provider portability and production conversion

Provider adapters independently map canonical definitions, calls, and results to wire formats. The unified Built-in Provider's Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions Clients own their respective definition, call, result, and stream conversion behind one model-aware routing Port.

## 6. Policy, approval, and execution order

`AgentRunner` separates Model-visible definitions from executable resolution. Complete before-hook chains serialize in Provider order; each call then independently applies validation, final deny, cancellation checks and Framework submission. There is no blanket entry Approval. After accepted ownership is persisted, Framework injects execution-bound `context.authorize()`; Tools submit complete operation groups before protected work. Runtime reads the live root Session mode for each request and rechecks it before final release. The Framework owns concurrent implementation Promises and terminal persistence; Runner owns Provider-order accepted/immediate pairing and trusted Host completion delivery. A request result does not itself decide the Tool terminal. The immutable Tool/Hook projection remains generation-bound. [Tools and Hooks](../specifications/tools-and-hooks.md) owns ordering and closure semantics; [Approval Lifecycle](../specifications/approval-lifecycle.md) owns interaction terminalization.

Runtime composition registers `tool_ctl` as a reserved Host Tool. Runner
validates its operation fields before submission. It uses the same Framework
but bypasses ordinary execution capacity and operates only on records in the
calling Session.

## 7. Evidence

| Kind | Evidence |
|---|---|
| Source | [Tool contracts](../../src/core/tools/types.ts), [portable schema](../../src/core/tools/portable-schema.ts), [AgentRunner](../../src/core/runner/AgentRunner.ts) |
| Tests | [portable schema tests](../../src/core/tools/portable-schema.test.ts), [Tool pipeline tests](../../src/core/runner/AgentRunner.tool-pipeline.test.ts) |
| Controlling authority | [Tools and Hooks](../specifications/tools-and-hooks.md), [Approval Lifecycle](../specifications/approval-lifecycle.md) |
