# Specification Revisions: Applied Sandbox Runtime

> Status: Applied 2026-12-14. Non-authoritative, Change-scoped provenance record.
> [ADR-037](../../../decisions/adr-037-sandbox-runtime-hot-reconfiguration.md) was accepted by the owner and these revisions are now in the four Authority documents named here. Keep this file only to show what was changed and why.
> Basis: [Plan](plan.md) revision 2, the review and re-review findings recorded there, and [Spike P1 to P6](spike-results.md).

Each revision names the exact current text and the replacement. Relative links
inside a proposed block are written for the destination document, not for this
one. Nothing below introduces a new public protocol, a new persisted field or a
second containment path.

## 1. `docs/specifications/sandbox-execution.md`

### R1-1: Header amendment line

After the `Session-files amendment:` line, add:

```text
> Applied-runtime amendment: Approved by the owner on <date> per [ADR-037](../decisions/adr-037-sandbox-runtime-hot-reconfiguration.md); `agents.sandbox` becomes an applied setting published by one reference switch, with the `FilesystemPlan` captured per Root Turn. Network modes, path lists and native enforcement are unchanged.
```

The existing `Network amendment:` line is replaced explicitly, keeping its
acceptance date and its Linux host-loopback fact:

```text
> Network amendment: Three network modes (`none`, `outbound`, `outbound-and-loopback`) accepted by owner on 2026-11-24 and applied by publication per ADR-037; Linux host loopback remains unsupported
```

The `Applied-runtime amendment` line above it records the new contract; the
network line records that the three modes are unchanged in meaning.

### R1-2: Scope and configuration, first paragraph

Current:

```text
`agents.sandbox` is global, file-backed and startup-only. Builtins Environment
owns the leaf validator/defaults; Platform composes it; Runtime passes immutable
startup facts and awaits preparation before publishing Tools.
```

Proposed:

```text
`agents.sandbox` is global, file-backed and applied. Builtins Environment owns
the leaf validator/defaults; Platform composes it; Runtime publishes one
`SandboxRuntime` value: the normalized configuration, the filesystem plan, the
native command runner, the dependency reads and the shared Exec temporary
directory. Bootstrap publishes generation 0 from the startup configuration, and
a Settings save publishes a later generation without a Host restart.

Publication is one reference switch with capture, like Agent policy. A Root Turn
captures the generation at admission; its Child Turns inherit that capture; an
issued Smart evaluation and a delivered approval keep it. The filesystem plan
therefore changes at a Root Turn boundary and never inside an admitted Turn,
because the system prompt already reported the host temporary directory and the
shared Exec temporary grant computed from that plan.
```

### R1-3: Settings section paragraph

Current (elided middle marked with `...`):

```text
Runtime Settings exposes the independent `agents:sandbox` section with enabled,
network and all three path lists. It includes resolved saved values, immutable
startup `appliedSettings`, Host platform, revision and restart/application status.
...
reload Runtime units or modify admitted/running policies. Native support is still
checked during startup/launch. Differences from the actual resolved startup
snapshot require restart; saving equivalent startup values clears the marker.
```

Proposed: replace the entire paragraph with:

```text
Runtime Settings exposes the independent `agents:sandbox` section with enabled,
network and all three path lists. It reports the resolved saved values, the last
applied generation's values, Host platform, revision and application status, and
carries no restart marker of its own: a saved difference is either applied or
explicitly failed. Its editor lives under Agents global settings, not per-Agent
configuration. The save pipeline validates through the Builtins-owned leaf and
changes only `agents.sandbox`, preserving unrelated current file data; credentials
are not accepted.

A save then prepares a candidate generation off the current publication:
dependency reads, eligible host `PATH` reads recomputed for the candidate
configuration, the shared Exec temporary directory, the filesystem plan, and the
native runner with its Host capability probe. Publication happens only when every
preparation step succeeds, and the result reports realized warnings, including the
host-loopback risk. A known failure before publication restores the previous saved
value and reports the file state and rollback outcome, exactly as the LLM section
does; an uncertain thrown publication error reports unknown state and does not
attempt rollback. Neither case degrades to host-direct execution, and neither
publishes a weaker network mode. Saving values equal to the applied generation
clears any pending difference without another publication. Native capability is
checked during preparation and revalidated by the backend at launch.
```

The host `PATH` read is named in the preparation list on purpose: it depends on
the configuration being prepared, so a candidate cannot reuse the bootstrap
result `[V: src/runtime/composition/runtime-builder.ts:376-381,
src/builtins/tools/environment/process/sandbox/dependencies.ts:23]`.

### R1-4: The restart paragraph

Current:

```text
Edits require a Host restart. Running commands retain their original policy;
Settings section saves preserve the value without applying it live. Sandbox-off
still means host-direct execution, regardless of the saved network mode.
Approval remains separate: `manual` still requires Exec approval, `allow_all`
does not remove confinement, and Tool-name deny stays final.
```

Proposed:

```text
Edits apply to later Root Turns without a Host restart. An admitted Turn, its
Child Turns, an issued Smart evaluation and a delivered approval keep the
generation they captured, so a running command never loses containment and no
command is aborted to publish. A new Turn uses the published generation.
Sandbox-off still means host-direct execution, regardless of the saved network
mode. Approval remains separate: `manual` still requires Exec approval,
`allow_all` does not remove confinement, and Tool-name deny stays final.
```

### R1-5: Consequential wording inside "Ownership and startup"

- Rename the heading to `## Ownership and publication`.
- `Host file-tool policy`: replace "Runtime builds one immutable `FilesystemPlan`"
  with "Runtime publishes one immutable `FilesystemPlan` per generation". The
  remaining rules, including the shared `exec-temp` grant and the per-run Session
  files root, are unchanged.
- `PATH` derivation: replace "any other error still fails startup" with "any other
  error fails publication, whether at bootstrap or during an apply".
- Host-loopback paragraph: replace the span from `startup warns` through
  `localhost.` with `publication reports the warning through the Settings result
  and logs that commands and their dependencies can reach local services which
  may trust localhost.` Replacing only the two words leaves `logs it that` with no
  object.

### R1-6: Network capability sentences

Current:

```text
Availability is checked at startup and revalidated
by MXC at launch; no automatic installation or host-network namespace sharing.
SDK 1.1.0 bubblewrap cannot honor host-loopback allow, so the third mode fails
startup on Linux.
```

Proposed:

```text
Availability is checked during preparation, at bootstrap or during an apply, and
revalidated by MXC at launch; no automatic installation or host-network namespace
sharing. SDK 1.1.0 bubblewrap cannot honor host-loopback allow, so that mode fails
publication on Linux.
```

Without this, an implementer following the Authority keeps a bootstrap-only
capability check and treats a save as unable to fail for `outbound-and-loopback`,
which contradicts the Plan's Risk entry and the `warnings` channel.

## 2. `docs/specifications/runtime-composition.md`

### R2-1: Internal reconfiguration entries

After the paragraph that introduces `applyLlmConfiguration`, add:

```text
`applySandboxConfiguration` is the second narrow internal entry. It prepares the
candidate `SandboxRuntime` off the current publication, then publishes one
generation that carries the configuration, the filesystem plan, the native runner,
the dependency reads and the shared Exec temporary directory. It can therefore
change execution containment, host file-tool access and the approval filesystem
check together. Failed candidates never replace the applied generation and never
fall back to host-direct execution. It is internal in the same sense as
`applyLlmConfiguration`: not a public Extension hot-load or code-replacement API.
```

### R2-2: Settings application path

At the end of the paragraph beginning "This is not a public Extension hot-load",
add:

```text
`agents:sandbox` saves use the same serialized path as `llm`: the save is
acknowledged by its application result or by the documented pre-publication
rollback, an uncertain thrown failure reports unknown state without rollback, and
a reverted value clears the pending state. Settings exposes the last applied
generation, not a startup comparison, for this section only.
```

### R2-3: Unchanged statements to keep explicit

The `agents:memory` paragraph and the Extension restart-flag sentence stay as
written. They are the evidence that this Change does not generalize to every
setting.

## 3. `docs/specifications/approval-lifecycle.md`

### R3-1: Mode prerequisite and derived effective mode

Current:

```text
Smart and Allow All require the actual applied Sandbox to be enabled.
Manual does not. Use immutable applied/startup facts, not merely saved
Settings or a UI checkbox. Saved-on but unapplied-off cannot qualify;
saved-off while applied-on does not silently change running policy.
Invalid/unknown mode or an unmet prerequisite fails explicitly and preserves
the previous mode. Do not enable Sandbox, modify configuration or use
Host-direct execution as a fallback. Sandbox-on is not extension/MCP isolation.
```

Proposed:

```text
Smart and Allow All require containment to be published for the generation the
reader is acting under. Manual does not. Use the published generation, not saved
Settings, a startup snapshot or a UI checkbox. A declaration is refused while the
prerequisite is unmet, so a declared mode is always one the user could select at
the time.

A Session declares its mode and the effective mode is derived:
effective = sandboxEnabled ? declared : manual. `sandboxEnabled` is the generation
in effect for the reader: an admitted Turn and its Child Turns use the generation
they captured at admission, while Session-level commands and emitted client state
use the published generation. Withdrawing the capability therefore does not rewrite
a declaration: new Turns and clients read and receive manual, an admitted Turn keeps
authorizing against the mode and containment it captured, and a later enable makes
the declared mode effective again for new Turns. The declaration is still read live
per authorization within a Turn; only the capability it is folded with is fixed for
that Turn.

Every effective change visible to clients is emitted, including a change caused by
capability rather than by user action. A transition into allow_all supplies
`session_allow_all` candidates for that Session's pending requests through the same
path a user selection uses; each still finalizes after its required checks, so this
is not immediate settlement. Invalid/unknown mode fails explicitly and preserves the
previous declaration. Do not enable Sandbox, modify configuration or use Host-direct
execution as a fallback. Sandbox-on is not extension/MCP isolation.
```

Two sentences of the current text change meaning on purpose and must not be lost:

- `preserves the previous mode` becomes `preserves the previous declaration`, because
  a capability loss no longer rewrites the mode.
- `saved-off while applied-on does not silently change running policy` becomes the
  explicit capture rule, because an admitted Turn now intentionally keeps the
  generation and the effective mode it started with.

The evaluator's own prerequisite check
`[V: src/runtime/policy/smart-approval.ts:78]` becomes consistent by construction:
the mode it receives is folded with the same captured capability it tests.

### R3-2: Process-local statement

The paragraph beginning "Mode is process-local Runtime memory" stays; append one
clause to its first sentence:

```text
The declaration is process-local too: a restart loses it together with the
effective mode, and a disable or enable never persists either.
```

## 4. `docs/specifications/configuration.md`

### R4-1: The Sandbox leaf bullet

Current tail of the bullet (elided middle marked with `...`):

```text
- Builtins Environment owns the separate global startup-only `agents.sandbox`
  leaf. ... It does not apply policies live or probe
  native capabilities while saving; other section saves preserve it.
  [Sandbox Execution](sandbox-execution.md) owns OS enforcement and lifecycle.
```

Proposed:

```text
- Builtins Environment owns the separate global applied `agents.sandbox` leaf.
  Omission is disabled; `read`/`write`/`deny` absolute local path lists and
  enabled state and the `none`/`outbound`/`outbound-and-loopback` network mode
  (default `none`) are validated with exact composed field paths. Per-Agent
  placement is rejected. The independent `agents:sandbox` Settings section saves
  all five fields through the same owner validator, prepares and publishes a
  `SandboxRuntime` generation, and exposes the applied values, Host platform and
  application status. Other section saves preserve it.
  [Sandbox Execution](sandbox-execution.md) owns OS enforcement and lifecycle.
```

## 5. Not part of these revisions

- `docs/architecture/configuration.md`, `docs/architecture/builtin-tools.md` and
  `docs/architecture/runtime.md` are Current Architecture, not contracts. They are
  updated after implementation is verified, as SHT-7 states.
- No change to `agents:memory`, Extension enablement, the LLM path, or the
  approval request protocol.
