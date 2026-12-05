# Sandbox Filesystem Plan and Bridge Specification

> - **Status:** Validated
> - **Date:** 2026-12-05
> - **Owner:** Project owner
> - **Archived:** 2026-12-05
> - **Related Plan:** [Accepted Plan](plan.md)
> - **Related Decision:** [Accepted ADR-031](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md)
> - **Process authority:** [Development Workflow](../../../governance/development-workflow.md)

## Purpose and observable outcome

Sandboxed Exec and the seven host file/search tools use one authored
filesystem authorization model. A configured dependency, read, write, or deny
list is interpreted once into a `FilesystemPlan`; the software policy and the
MXC request are projections of that plan.

Observable outcomes:

- A path outside every plan grant is rejected by host tools.
- A read-only plan grant cannot be written by host tools.
- A migrated host tool performs the operation through the same object that
  admitted the path.
- Exec receives the plan grants plus its per-command private root; the OS
  baseline remains explicit backend runtime access.
- Sandbox-off behavior and Tool/Exec approval remain unchanged.

## Scope

The contract covers:

- Builtin Environment's seven file/search tools: `list_dir`, `read_file`,
  `file_search`, `grep_search`, `write_file`, `edit_file`, `apply_patch`.
- The MXC Exec request built by `createMxcCommandRunner`.
- Windows ProcessContainer and Linux Bubblewrap.
- Explicit dependency reads selected by the existing startup path logic.

It does not cover Tool policy matching, Exec approval, network policy,
configuration editing, or a new sandbox backend.

## Non-goals

- Making Exec and host tools see the same set of paths.
- Removing or reproducing the Windows AppContainer/DACL baseline or the Linux
  Bubblewrap baseline.
- Adding a macOS backend. Sandboxed Exec remains unsupported on macOS.
- Treating the software policy as OS isolation or as a complete TOCTOU
  solution.
- Adding new configuration fields or a second configuration source.

## Boundaries and dependency direction

- Builtin Environment owns `FilesystemPlan`, `FilesystemPolicy`, and
  `SandboxFsBridge`.
- Builtin Environment's tools depend on the policy/bridge, not on MXC SDK
  types.
- The Exec sandbox adapter depends on the plan and maps it to MXC request
  fields.
- Runtime composes resolved startup configuration and dependency reads; Core
  gains no filesystem or SDK dependency.
- The plan does not import tool implementations, approval, or settings code.

## Public and structural contracts

### FilesystemPlan

```ts
export type FilesystemGrantSource =
  | 'dependency'
  | 'configured-read'
  | 'configured-write';

export interface FilesystemGrant {
  readonly root: string;
  readonly access: 'read' | 'write';
  readonly sources: readonly FilesystemGrantSource[];
}

export interface FilesystemPlan {
  readonly platform: 'win32' | 'linux';
  readonly grants: readonly FilesystemGrant[];
  readonly denied: readonly string[];
}
```

`FilesystemPlan` contains only authored grants. It never includes the OS
baseline, Agent Home, cwd, or the per-Exec private temporary root.

Construction:

- Dependency reads become `read` grants with source `dependency`.
- `config.read` becomes `read` grants with source `configured-read`.
- `config.write` becomes `write` grants with source `configured-write`;
  `write` implies read.
- `config.deny` becomes the deny overlay.
- Identical roots with the same access are deduplicated; all contributing
  sources are retained for diagnostics.
- Equal canonical roots with different access are retained in the plan so
  policy precedence can apply. The Exec projection emits the root only as
  read-only; it must not send the same root as both read-only and read-write.
- Confirmed required paths that fall under deny fail startup. The per-Exec
  private root is checked separately for each command.

The plan stores configured roots as supplied. Each operation re-resolves the
canonical root and target, so a changed alias cannot reuse an earlier
decision. Failure to resolve a target or a root fails closed.

### FilesystemPolicy

`createFilesystemPolicy(plan)` returns the existing admission interface:

```ts
export interface FilesystemPolicy {
  assert(path: string, access: 'read' | 'write', target?: 'follow' | 'entry'): Promise<void>;
  canRead(path: string): Promise<boolean>;
  assertWrite(path: string, target?: 'follow' | 'entry'): Promise<void>;
}
```

Behavior:

- Unmatched target: deny.
- Read requires a `read` or `write` grant and no matching deny.
- Write requires a `write` grant and no matching deny.
- `assertWrite` validates the nearest existing parent for creation.
- Same canonical path: `deny > read > write`.
- Ancestor/descendant overlap: the most-specific canonical rule wins.
- A specific grant can be an exception to a denied or read-only parent.
- Error text remains `Sandbox filesystem policy rejects read|write: <path>`.
- Sandbox disabled or omitted: no policy object and no bridge; existing
  host-direct behavior applies.

No proactive startup rejection is added merely because read and write grants
overlap. Accepted precedence resolves the overlap. This preserves the
contract in the archived Sandbox Filesystem Policy specification.

### SandboxFsBridge

```ts
export interface ResolvedSandboxPath {
  readonly hostPath: string;
  readonly relativePath: string;
  readonly grant: FilesystemGrant;
}

export interface SandboxFsBridge {
  resolve(
    path: string,
    intent: 'read' | 'write',
    target?: 'follow' | 'entry',
  ): Promise<ResolvedSandboxPath>;

  canRead(path: string): Promise<boolean>;
  readFile(path: string, options?: { maxBytes?: number }): Promise<Buffer>;
  readDirectory(path: string): Promise<DirectoryEntry[]>;
  stat(path: string): Promise<SandboxFsStat | null>;
  writeFile(path: string, data: string | Buffer): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string, options: { recursive: boolean }): Promise<void>;
}
```

Resolution:

- Canonicalize the target and grant roots using platform identity: Windows is
  case-insensitive; Linux is case-sensitive.
- Select the longest canonical grant root that contains the target.
- Apply the deny overlay before returning any target.
- Read is admitted by `read` or `write`.
- Write is admitted only by `write`.
- No match returns a policy error. There is no fallback to the host root,
  Agent Home, cwd, or a volume root.
- Rename source and destination must resolve to the same grant root.
- Entry removal uses the link-entry rule; content reads and writes follow the
  target.

I/O:

- The bridge performs the operation relative to the selected grant root. It
  does not authorize one pathname and reopen a different pathname.
- Symlink, junction, and reparse-point escapes are rejected. Multiply-linked
  files are conservatively rejected for content operations because the portable
  host API cannot prove every other link name stays inside the plan. The exact
  safe-root primitive is fixed in implementation and covered by alias tests; a
  `realpath` check followed by an unrelated open is insufficient.
- A missing final component is allowed only when the parent chain is writable.
- Directory listing does not grant read access to entries; each read is
  admitted independently.
- Policy denial is not reported as "not found".

### Exec projection

For each command:

```ts
readonlyRoots = uniqueCanonicalRoots(
  plan.grants.filter(grant => grant.access === 'read'),
);

readwriteRoots = uniqueCanonicalRoots([
  privateExecRoot,
  ...plan.grants
    .filter(grant => grant.access === 'write')
    .filter(grant => !readonlyRoots.has(canonicalKey(grant.root))),
]);

readonlyPaths = [...readonlyRoots];
readwritePaths = readwriteRoots;
deniedPaths = plan.denied;
```

- Dependency reads appear once and only as read grants.
- The private Exec root is added only to that command's read-write list.
- `enumeratePaths` keeps the Windows ProcessContainer volume roots derived
  from the plan's grant roots and the private Exec root. Native startup requires
  these broad enumeration roots for the bootstrap and read-only dependencies to
  be visible; they are container soft-rendering scope, not grants. Grant
  visibility and admission remain the explicit readonly/readwrite lists.
- Deny is sent only when the selected backend reports support. A non-empty
  deny with an unsupported backend fails startup; it is never silently
  downgraded.
- The baseline remains outside the plan and outside the configured-grant
  claim.

## Behavior and invariants

1. One authored rule set: no production path builds a second allowlist from
   `SandboxConfig`.
2. Host tools cannot exceed the plan: every tool operation resolves through
   the policy or bridge and fails when unmatched.
3. Write implies read for the same grant.
4. Deny is an exclusion overlay, not a grant.
5. Most-specific canonical root wins, with equal-path
   `deny > read > write`.
6. No implicit Agent Home, cwd, Exec TEMP, or OS baseline grant for host
   tools.
7. Sandbox-off behavior is unchanged.
8. The plan and diagnostics contain no file contents or credentials.

## Lifecycle and resource ownership

- The plan is built once from resolved startup configuration and dependency
  reads. Sandbox configuration remains startup-only.
- The per-Exec private root is created and owned by the Exec adapter for one
  command; it is not added to the plan or host-tool access.
- The bridge is created with the plan and has no independent lifecycle.
- `apply_patch` remains non-transactional. Preflight covers all affected
  targets before mutation, but partial failure does not roll back completed
  operations.
- The Exec adapter retains its existing process-tree, TEMP, and cancellation
  ownership. This Change does not alter those contracts.

## Failure, abort, deadline, and concurrency semantics

- Policy or bridge denial throws; tools convert it to their existing failure
  output unless the operation is an authorization error.
- Abort signals remain checked between operations; bridge I/O honors the
  caller's signal where the tool already does.
- A grant root or target that cannot be canonicalized fails closed. Dangling
  links do not become success-shaped grants.
- Alias changes between admission and use are covered by repeated resolution
  and root-relative operations; the design does not claim elimination of
  every host filesystem race.
- `deny` that cannot be enforced by the backend is a startup failure, not a
  warning.
- The bridge does not introduce a background worker, cache, or retained
  authorization decision across asynchronous work.

## Security and capabilities

| Concern | Windows ProcessContainer | Linux Bubblewrap |
| --- | --- | --- |
| Path identity | Case-insensitive; drive roots; junctions/reparse points | Case-sensitive; symlinks |
| Exec backend | `processcontainer` | `bubblewrap` |
| Deny support | Only when probe reports support; otherwise fail startup | Per backend probe; MXC may mask rather than hide |
| Private temp | Owned TEMP per command | Namespace-private `/tmp`; config cannot replace it |
| Nested read-only under writable parent | Not enforceable by ProcessContainer; recorded limitation | Check backend capability |
| Enumeration | Explicit plan roots; verify host preparation | Explicit plan roots |
| Baseline | AppContainer/DACL/system paths | Bubblewrap runtime mounts |

The Windows nested read-only limitation is explicit: if a read grant is
beneath a write grant, Exec may be broader than the host-tool policy. The
bridge still enforces the read-only rule for tools. Adding startup rejection
for that overlap would change the accepted contract and requires a separate
decision.

macOS is not a supported sandbox platform in this Change.

## Compatibility and migration

- No configuration schema change; `enabled`, `network`, `read`, `write`, and
  `deny` retain their meanings.
- Sandbox-off behavior is unchanged.
- Existing error prefixes and tool result shapes are preserved.
- The change is delivered in slices: plan/policy, read-side bridge, write-side
  bridge, Exec projection, then contract synchronization.
- During migration a tool may use the policy while another uses the bridge;
  no tool may use one for admission and the other for I/O.
- Temporary compatibility paths must be removed by FSB-5; no second rule
  source survives closeout.

## Acceptance and validation

Focused Unit tests:

- Plan construction, dedupe, source retention, dependency inclusion, and
  private-root exclusion.
- Policy parity for every existing `filesystem-policy` case.
- Bridge admission: unmatched, deny overlay, read-only write, cross-grant
  rename, missing parent, and entry-vs-target removal.
- Alias changes: symlink/junction inside and outside grants, changed alias
  between operations, and hard-link escape where the platform permits it.

Integration and regression:

- One read, list, write, edit, patch, and search operation through the bridge.
- Exec projection: read/write sets, no duplicate roots, private TEMP only for
  Exec, and backend enumeration roots preserved.
- Sandbox disabled: no plan, policy, or bridge; host-direct behavior unchanged.
- Approval behavior unchanged for both Tool and Exec.

Commands:

- Focused Vitest cases first.
- `npm test`.
- `npm run lint`.
- `npm run build`.
- Windows native Exec checks for the Exec projection.
- Linux Bubblewrap checks within the existing recorded scope.

No native Linux MXC revalidation is claimed unless it is run. No macOS
validation is claimed.

## Deferred decisions

- Windows startup rejection when a read grant is nested under a write grant is
  a separate contract decision; it is not part of this Specification.
- The exact safe-root primitive for each platform remains an implementation
  choice constrained by the alias and escape tests above.

Follow [Development Workflow](../../../governance/development-workflow.md).
