# Sandbox Filesystem Plan and Bridge Plan

> - **Status:** Accepted
> - **Date:** 2026-12-05
> - **Owner:** Project owner
> - **Archived:** 2026-12-05
> - **Classification:** Architecture Slice
> - **Scope:** One filesystem authorization model shared by sandboxed Exec and the seven host file/search tools; Windows ProcessContainer and Linux Bubblewrap adapters; macOS remains unsupported
> - **Process authority:** [Development Workflow](../../../governance/development-workflow.md)
> - **Related authority:** [ADR-028](../../../decisions/adr-028-mxc-windows-exec.md), [ADR-031](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md), [Sandbox Execution](../../../specifications/sandbox-execution.md), [Builtin Tools](../../../architecture/builtin-tools.md)
> - **Design:** [Validated Module Specification](specification.md)
> - **Decision:** [Accepted ADR-031](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md)

## 1. Objective and design basis

Replace the two independent filesystem interpretations used by sandboxed Exec
and the seven host file/search tools with one `FilesystemPlan`. The plan
becomes the only authored authorization source; the software policy and the
MXC request are projections of it.

The design does not attempt to make the Exec-visible set identical to the
tool-visible set. It guarantees that host tools cannot exceed the declared
plan and keeps the Exec OS baseline explicit as backend runtime access.

This preserves the accepted boundary in
[Sandbox Execution](../../../specifications/sandbox-execution.md): explicit
dependency reads plus configured `read` / `write` / `deny` for host tools; the
backend keeps its native baseline for Exec. It changes the implementation
model, not the baseline contract.

Evidence and alternatives are recorded in [ADR-031](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md).
The executable contract is [Module Specification](specification.md).

## 2. Scope

In scope:

- A single `FilesystemPlan` built from resolved startup `SandboxConfig`,
  explicit dependency reads, and platform identity.
- `FilesystemPolicy` derived from the plan.
- A `SandboxFsBridge` that owns path admission and, for migrated tools, the
  actual file operation.
- Exec request projection from the plan, including the per-command private
  root and `enumeratePaths`.
- Windows and Linux platform capabilities.
- Focused tests, integration checks, and contract synchronization.

Out of scope:

- Exact Exec/tool set equality or hiding the OS baseline from Exec.
- New backends, VM/WSLc/Sandbox, macOS Seatbelt, or network-policy changes.
- Tool approval, Exec approval, settings lifecycle, or configuration schema.
- Copying OS ACLs or backend mount baselines into the software policy.
- Broad filesystem hardening unrelated to the plan/bridge boundary.

## 3. Decision record

| Decision | Artifact | State |
| --- | --- | --- |
| Use one plan plus a bridge instead of two rule lists | [ADR-031](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md) | Accepted |
| Plan, policy, bridge, and Exec projection contracts | [Specification](specification.md) | Validated |
| Delivery sequence and gates | This Plan | Accepted |

The owner accepted the Plan, the ADR, and the Module Specification before
delivery. Implementation and recorded validation are complete.

## 4. Plan items and gates

| ID | Item | Status | Prerequisite / exit |
| --- | --- | --- | --- |
| FSB-0 | Accept Plan, ADR-031, and Module Specification | Completed | Owner approval of scope, contracts, and overlap behavior |
| FSB-1 | Add `FilesystemPlan` and derive policy from it | Completed | Existing policy behavior is unchanged except documented fixes |
| FSB-2 | Add read-side bridge and migrate read/list/stat | Completed | Outside-plan, deny, alias, and read-only cases pass |
| FSB-3 | Migrate write/edit and multi-file patch | Completed | Preflight, parent creation, and partial-failure cases pass |
| FSB-4 | Derive Exec request and enumeration from the plan | Completed | Windows and Linux request checks pass; no duplicate rule source |
| FSB-5 | Synchronize contracts and validate | Completed | Focused, integration, lint, build, and recorded platform checks pass |

Each item is `Not Started`, `In Progress`, `In Review`, `Completed`,
`Blocked`, `Deferred`, or `Cancelled`; status changes stay in this Plan until
closeout.

## 5. Risks

| Risk | Mitigation |
| --- | --- |
| Bridge I/O introduces TOCTOU or alias escapes | Root-relative operations; reject symlink/reparse/hardlink escapes; test aliases |
| `apply_patch` spans grants or fails partially | Preflight all targets; reject cross-grant moves; keep partial failure explicit |
| Equal-path `read` over `write` is surprising | Preserve accepted precedence and document it |
| Windows cannot enforce a read-only child beneath a writable parent | Record as a backend limitation; do not claim Exec parity; do not add startup rejection without contract approval |
| Narrowing `enumeratePaths` breaks bootstrap visibility | Confirmed by native Windows integration; volume roots are required backend enumeration scope, not grants |
| Error text changes break tools or tests | Reuse the existing policy error prefix |
| The plan grows beyond current needs | Keep only dependency/read/write grants, deny overlay, and per-Exec private root |

## 6. Validation and exit criteria

Validation follows `package.json` and the risk of each slice:

- Focused Unit tests for plan construction, policy parity, bridge admission,
  alias handling, and tool boundaries.
- Integration checks for the seven tools and the Exec request projection.
- `npm test`, `npm run lint`, and `npm run build` at the delivery Gate.
- Windows native Exec checks for the Windows projection.
- Linux Bubblewrap checks within the existing recorded scope; no native Linux
  MXC revalidation is claimed unless actually run.
- Independent review of the bridge, alias handling, and Exec projection.

Exit criteria:

- One plan drives both policy and Exec projection.
- No production path builds a second allowlist from `SandboxConfig`.
- Migrated tools operate through the bridge; no check-then-reopen path remains.
- Unmatched paths, read-only writes, cross-grant renames, and alias escapes
  fail closed with stable errors.
- Exec receives plan grants plus its private root; unsupported deny fails
  startup rather than silently downgrading.
- Sandbox-off behavior and Tool/Exec approval are unchanged.
- Stable Specifications are updated only after validation and owner acceptance.

## 7. Working agreement

This Change follows the repository workflow:

1. Classification is Architecture Slice; a Plan, ADR, and Module Specification
   are required.
2. Drafts live in `docs/changes/active/<slug>/` and are listed in
   [Changes](../../README.md).
3. The owner accepted the Plan, ADR, and Specification before FSB-1 started.
4. Implementation updated Plan Item states and focused evidence; it did not
   silently amend the accepted contract.
5. At closeout, the ADR moved to `docs/decisions/`, durable contracts moved to
   stable Specifications, validation evidence stays with the Change, and the
   Change directory is archived.

This Change was archived on 2026-12-05.
