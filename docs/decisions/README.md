# Decisions

> Status: Decision Authority
> Authority: Accepted durable architectural decisions

This directory contains durable architectural decisions. It does not own current implementation facts, stable contracts, active Change scope, or execution evidence.

## ADRs

| Decision | Status | Scope |
|---|---|---|
| [ADR-001](adr-001-tool-result-closure-and-recovery.md) | Accepted | Tool Result closure and unknown recovery |
| [ADR-002](adr-002-context-budgeting-and-compaction-recovery.md) | Accepted | Context budgeting and Compaction recovery |
| [ADR-003](adr-003-progressive-architecture-migration.md) | Accepted | Progressive migration and authority convergence |
| [ADR-004](adr-004-provider-model-identity-and-facts-ownership.md) | Accepted; per-fact provenance superseded by ADR-016 | Provider/Model identity and Model Facts ownership |
| [ADR-006](adr-006-legacy-and-compatibility-exit.md) | Accepted | Legacy classification and Compatibility exit |
| [ADR-007](adr-007-builtin-capability-source-ownership.md) | Accepted; package identity partially superseded by ADR-012 | Builtin capability source ownership and layout |
| [ADR-008](adr-008-workspace-configuration-authority.md) | Superseded by ADR-010 | Former Workspace-root configuration/state authority and startup snapshot ownership |
| [ADR-009](adr-009-host-boundaries-and-standalone-npm-distribution.md) | Accepted | Environment Host source boundaries and standalone npm distribution |
| [ADR-010](adr-010-install-and-agent-home-ownership.md) | Accepted; separate working context and fixed selection superseded by ADR-012 | Immutable `installDir` and writable `agentHome` ownership |
| [ADR-011](adr-011-standalone-agent-home-configuration-bootstrap.md) | Accepted; selected-path semantics refined by ADR-012 | Standalone materialization of the missing selected Agent Home configuration document before Runtime state initialization |
| [ADR-012](adr-012-agent-home-path-unification.md) | Accepted; approval triggers superseded by ADR-030 | Two-path Agent Home model and Environment Tool relative-path defaults |
| [ADR-013](adr-013-standalone-host-arguments-and-channels.md) | Accepted | Standalone Host arguments, argument-selected Builtin Channels, and Host-neutral global configuration |
| [ADR-014](adr-014-extension-packages-and-runtime-composition.md) | Accepted | Extension packages, unified Jiti loading, public API, and Runtime composition lifecycle |
| [ADR-015](adr-015-session-identity-and-materialization.md) | Accepted | Canonical Session identity, Pending first-message materialization, and clean-format cutover |
| [ADR-016](adr-016-unified-builtin-llm-provider.md) | Accepted; multi-source amendment implemented, validated, and owner-accepted; Built-in output-token default removal implemented and locally validated | One optional Built-in Provider with source-scoped endpoints/credentials, private model routing and Source-owned Thinking replay; no per-model `outputTokenLimit` registration policy |
| [ADR-017](adr-017-session-message-queue-and-steering-claim.md) | Accepted | One per-Session user-message FIFO with active-Turn safe-point claim |
| [ADR-018](adr-018-unified-async-tool-execution-and-completion-delivery.md) | Accepted | Unified Async Tool Execution Framework replacing Runner direct-await invocation |
| [ADR-020](adr-020-session-addressed-presentation-subscription-and-ephemeral-child-observation.md) | Accepted; descendant delivery and bundled independent viewer partially superseded by ADR-042 | Explicit Session membership, read-only transient Child observation, and bounded terminal retention |
| [ADR-021](adr-021-shared-configured-agent-registry.md) | Accepted; configuration-only registration superseded by ADR-023 | Shared Agent identity, `agents/<agentId>/` Context, and removal of public `subagents` profile configuration |
| [ADR-023](adr-023-agent-definition-discovery-and-settings.md) | Accepted; Tool allow controls superseded by ADR-030 | Directory-discovered definitions, startup MD snapshots, sparse config overrides and subsequent-Turn shared/named Tool-policy updates |
| [ADR-024](adr-024-settings-contract-and-model-test-ownership.md) | Accepted | Transport-neutral Settings contract ownership and Runtime-owned model Test lifecycle extraction |
| [ADR-025](adr-025-private-session-message-scheduler.md) | Accepted | One private Runtime owner for existing Session FIFO, Root busy state, and steering waiters; bounded amendment to ADR-017 |
| [ADR-026](adr-026-held-agent-home-pid-file-lock.md) | Accepted; implemented and Windows-validated | Held OS lock on an inspectable PID file, with fail-closed incomplete cleanup; Linux/macOS pre-release validation remains open |
| [ADR-027](adr-027-provider-owned-model-catalog.md) | Accepted | Provider-owned async model discovery/catalogs, no Core cache, stable Turn-bound invocation |
| [ADR-028](adr-028-mxc-windows-exec.md) | Accepted; recorded Windows/Linux scope validated | Opt-in native MXC Exec, platform-specific environment/PID handling and retained process ownership; Linux delivery accepted |
| [ADR-029](adr-029-layered-exec-smart-approval.md) | Accepted; entry/scope/authorization expression superseded by ADR-030; prior bounded delivery retained | Finite Exec forms, actual Reviewer binding, truthful Root/Child context, accepted risk and Allow All actual-Sandbox prerequisite |
| [ADR-030](adr-030-tool-owned-authorization.md) | Accepted; implemented, bounded delivery accepted | Tool-submitted typed operations, Runtime decisions, deny-only availability, execution-bound requests/results and 1:N Channel protocol |
| [ADR-031](adr-031-shared-sandbox-filesystem-plan.md) | Accepted; implemented and validated for recorded Windows checks; mode baseline/volume-root snapshot amended by ADR-039 | One `FilesystemPlan` for host file tools and sandboxed Exec, with a bridge and Exec projection |
| [ADR-032](adr-032-immutable-image-attachments.md) | Superseded by ADR-038 at cutover | Historical decision for immutable attachment snapshots, separate from Session work files |
| [ADR-033](adr-033-exec-shared-temporary-directory.md) | Accepted; implemented and validated for recorded Windows/Linux checks plus an interactive Agent check | Host-visible shared `exec-temp` directory replacing the per-Exec private temporary directory |
| [ADR-034](adr-034-sandboxed-image-publication.md) | Superseded by ADR-038 at cutover | Historical decision for `publish_image` and its Sandbox-mediated image publication flow |
| [ADR-035](adr-035-host-path-parity.md) | Accepted | Linux `PATH` parity with Windows: the Runtime Node directory plus the host `PATH`, with eligible host `PATH` directories derived as read-only plan grants under the existing exclusion set. Implemented and validated in HPP-1 on 2026-12-13 on both Hosts; the Windows derivation is unchanged |
| [ADR-036](adr-036-exec-session-files-write.md) | Accepted | Per-run Session `files` write for Sandboxed `exec` on both Hosts as one additive native policy root, validated at grant time and withheld when validation fails; no handle or lease, and configured deny keeps its precedence |
| [ADR-037](adr-037-sandbox-runtime-hot-reconfiguration.md) | Accepted; implementation not started; binary enablement and explicit-only derivation amended by ADR-039 | Applied Sandbox runtime published by one reference switch with a Turn-boundary `FilesystemPlan` capture: `agents:sandbox` saves apply without a Host restart, known pre-publication failures restore the saved file with no host-direct fallback, and permission modes are declared with an effective value folded against the generation in effect for the reader |
| [ADR-038](adr-038-session-owned-image-files.md) | Accepted; implementation delivered and validated on the recorded scope | Session-owned image uploads, retained model image budgets and replay, and Channel-owned local image preview; replaces ADR-032 and ADR-034 at cutover |
| [ADR-039](adr-039-sandbox-modes-and-permissive-filesystem-baseline.md) | Accepted; implemented and validated for recorded automated, Windows and native Linux MXC scope | Tri-state `off`/`permissive`/`strict` Sandbox mode, opt-in permissive filesystem baseline, hard protections, per-Root-Turn volume-root snapshot, and legacy `enabled` migration; amends ADR-031 and ADR-037 |
| [ADR-040](adr-040-tool-yield-and-cancellation.md) | Accepted at G0 on 2026-12-27; implementation delivered, release validation pending | Session-owned supervision, common Tool input envelope with opt-in Yield, Session-scoped `tool_ctl`, FIFO Host completions, and `exec` convergence; amends listed ADR-018 decisions |
| [ADR-041](adr-041-remove-model-call-count-limit.md) | Proposed; no implementation authority | Remove the optional Model-call count limit and completion reserve, explicitly reject its old configuration, retain historical read tolerance; amends ADR-018 decisions 36 and 44 |
| [ADR-042](adr-042-ancestor-execution-presentation.md) | Accepted; implemented and owner-accepted | Ancestor-retained execution presentation, whole-Turn History, inline recursive Child presentation and replacement of the bundled separate Child viewer; partially supersedes ADR-020 |

## Authority rules

- Accepted ADRs own durable decisions and their consequences.
- Current Architecture owns verified implemented facts.
- Stable Specifications own long-lived contracts.
- Changes own authorized unfinished work and reviewed delivery history.
- Evidence records observations and cannot override a decision.
