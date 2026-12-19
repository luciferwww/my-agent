# Builtin Tools

> Status: Current Authority
> Authority: Current implemented builtin Tool behavior
> Verified: 2026-12-15
> Ownership: Builtin inventory and concrete filesystem, search, web, Exec, and Process behavior
> Ownership key: builtin-tool-capabilities

## 1. Publication and ownership

`src/builtins/tools/` contains the concrete implementations and package-local Runtime Contribution entries. `src/core/tools/` retains only the canonical Tool contract and portable validation surface.

| Capability | Tools | Publication condition |
|---|---|---|
| Filesystem | `list_dir`, `read_file`, `apply_patch`, `write_file`, `edit_file` | Agent Home-anchored Environment factories |
| Search | `file_search`, `grep_search` | Agent Home-anchored Environment factories with optional call-level roots |
| Web | `web_fetch` | Enabled by the Environment contribution option |
| Exec/Process | `exec`, `process` | Independently enabled by Environment contribution options |
| Memory | `memory_search`, `memory_get`, `memory_write` | Memory manager and Unit are created; behavior belongs to [Memory](memory.md) |
| Subagent | `task` | Subagent Tool Unit is created; orchestration belongs to [Runtime](runtime.md) |
| Skills | `skill` | Runtime registers one Home-bound loading Tool; normal visibility, deny and Turn authority apply |

The default Runtime builder enables web, Exec, and Process, while explicit Unit options remain the publication control. All Builtins enter the same portable Tool Registry path described by [Tool Contract and Policy](tools.md); this page does not redefine generic validation, policy, approval, or Hook semantics.

`skill` accepts only `{ name }`. It checks the active session/Turn and bound Turn
authority plus that Turn's captured selection, discovers the name afresh and
requires a unique valid package. It returns the resource base directory and
complete current `SKILL.md`, including frontmatter, as ordinary Tool text.
Loading executes no scripts and grants no permissions. Core Skills owns nested
discovery and parsing; no background scanner, catalog cache or environment manager
is introduced. Resources are accessed later through ordinary Tools.

## 2. Environment path and Approval policy

Filesystem and Search factories receive `agentHome`. Relative structured paths resolve from Agent Home rather than `process.cwd()`. File Search and Grep Search accept an optional call-level `path`; omission selects Agent Home.

`resolveEnvironmentPath()` returns the resolved Agent Home, absolute target, and display path. Display paths use forward slashes: paths inside Agent Home are relative (`.` for the root), while external targets are absolute. The helper resolves paths but does not authorize them or reject external targets.

After Hook transformation and schema validation, Tool Policy applies final Tool-name deny. Tools then request concrete operations through their execution context; there is no automatic call-entry Approval or `tools.allow` bypass. Manual mode sends each request to a human; Smart evaluates complete exec/read/write/webfetch groups, while opaque `tool_call` requests go to a human. In `allow_all`, requests are automatically approved; resource checks still run at execution.

Approval is request-scoped and origin-bound; one Tool execution may submit multiple independent requests. `allow_all` is broader but remains process-local to the live root Session. Neither creates a persistent resource grant. Agent Home remains a path anchor, not a permission tier. With Sandbox mode `off`, approved file operations use host permissions even outside Home.

Read/search requests use file or directory scopes; a file remains the minimum
unit regardless of returned line ranges. Write/edit submit whole-file changes.
Patch prepares an ordered read-only plan, requests its complete write group
once, then commits the prepared bytes without adding rollback. WebFetch requests
each new GET URL before access, including redirect targets; authorization waits
do not consume its network budget. No formal request is added merely to wrap
`skill`, `task`, Memory or Process.

With Sandbox mode `permissive` or `strict`, seven file/search tools use one
Runtime-owned `FilesystemPlan`: explicit System32/Node/Bootstrap/manifest/Linux
npm reads plus user read/write/deny. `strict` adds only these configured rules;
`permissive` adds platform baseline reads with protected hard denies while
configured writes remain narrow. A `FilesystemPolicy` and `SandboxFsBridge`
derive from the plan, and the Exec adapter projects its MXC request from the same
plan rather than reading `SandboxConfig` path lists again. No copied OS access or
implicit Home/cwd grant; the only native temporary path in the plan is one
`exec-temp` write grant for the shared Exec temporary directory.
Rules are canonicalized
per operation; equal paths use deny > read > write and deeper rules override parents.
Directories cover descendants, including new files. Checks and admitted I/O go
through the bridge; checks distinguish link targets
from removed link entries, validate needed parent creation, and conservatively
reject multiply-linked files for content operations because the portable API
cannot prove every other link name stays inside the plan. Listings/searches skip
denied subtrees; allowed descendants remain directly addressable. Realpath/check
failures, including dangling listed links, fail explicitly rather than silently
filtering errors. This is software validation, not race-free or OS containment.
Input/path/policy/I/O failures report `outcome: 'failed'`.

## 3. Filesystem Tools

| Tool | Inputs | Current behavior |
|---|---|---|
| `list_dir` | `path` | Lists direct children only, sorts by name, and marks directories with `/` |
| `read_file` | `path`, `startLine?`, `endLine?` | Reads inclusive 1-based line ranges; defaults to the first 200 lines when no range is supplied |
| `write_file` | `path`, `content` | Creates parent directories and creates or overwrites UTF-8 content; reports creation and byte count |
| `edit_file` | `path`, `oldText`, `newText` | Replaces exactly one literal occurrence; zero or multiple matches fail |
| `apply_patch` | `input` | Applies a multi-file `*** Begin Patch` / `*** End Patch` patch |

`read_file` normalizes CRLF for line selection, rejects non-positive/non-integral ranges and `startLine > endLine`, and fails when the start exceeds file length. Empty files have an explicit successful result.

`apply_patch` supports add, delete, update, and move-to hunks. Update matching proceeds in order, supports optional change-context and end-of-file markers, and tries exact, trailing-whitespace-normalized, then trimmed line matching. Updated files and non-empty added files end with a newline. With Sandbox mode `permissive` or `strict`, every hunk's resource operations are preflighted before mutation; actual operations recheck paths. Moves copy content then remove the source, not pure rename. Hunks are still processed sequentially; later I/O/content failures can leave partial changes, without cross-file transaction or rollback.

## 4. Search Tools

| Tool | Inputs | Current behavior |
|---|---|---|
| `file_search` | `query`, `path?`, `maxResults?` | Case-insensitive path substring search or anchored glob-like `*`, `**`, and `?` matching below the selected root |
| `grep_search` | `query`, `isRegexp`, `path?`, `includePattern?`, `maxResults?` | Case-insensitive literal or regular-expression line search below the selected root with optional glob-like path filtering |

Both Tools walk regular files recursively in deterministic directory-entry order, skip `.git` and `node_modules` directories, ignore non-file/non-directory entries, and return forward-slash paths relative to the selected search root. `grep_search` skips files that cannot be read as UTF-8 and reports 1-based line numbers. Positive integral result limits stop or slice output; omission returns all matches.

## 5. Web fetch

`web_fetch` accepts `url`, optional `extractMode` (`markdown` or `text`), and optional positive integral `maxChars`. It accepts only HTTP(S), follows redirects, uses a fixed 30-second implementation timeout, and defaults to 50,000 output characters.

For HTML, it removes script, style, and noscript content, maps common structural tags to readable whitespace/list text, strips remaining tags, and decodes a small set of HTML entities. Non-HTML responses are trimmed as text. Both extraction modes currently use this same lightweight readable-text extraction; the selected mode is reported in output. Non-success HTTP status, timeout, protocol, and fetch errors are failed Tool executions.

The singleton binds no filesystem path. Its timeout is not a Tool input and it uses its own timeout controller rather than `ToolExecutionContext.signal`.

## 6. Exec modes

`exec` accepts:

```text
command: string
cwd?: string
                        # relative to Agent Home; omission uses Agent Home
env?: Record<string, string>
timeout?: number        # seconds; must be positive when supplied
yieldMs?: number        # positive milliseconds
background?: boolean
```

Only `string:string` environment entries are accepted. Host-direct execution merges them over string-valued `process.env` entries and uses `cmd.exe /d /s /c` on Windows or `/bin/sh -c` on Unix; `shell` is false. Unix managed commands use detached process groups. Enabled sandbox execution uses a minimal trusted bootstrap environment and applies validated nonreserved caller entries only to the actual command.

Exec is always blocked by an effective Tool-name deny. Before spawn it submits the normalized command, absolute `cwd`, environment overrides and foreground/background/yield facts as one `exec` operation. Manual requires human Approval and fails closed when unavailable; Smart uses finite complete-match rules or the shared Reviewer with human fallback; `allow_all` approves the request. `cwd` is execution context, not confinement. An approved request does not verify the executable selected by the Shell or provide process, filesystem, or network isolation.

| Mode | Selection | Behavior |
|---|---|---|
| Foreground | Neither `background` nor valid `yieldMs` | Waits for completion; default timeout is 30 seconds |
| Yield | Positive `yieldMs`, without `background` | Races completion against the deadline; completed commands return normally, still-running commands become background-visible |
| Background | `background: true` | Waits only for successful spawn and returns a `runId` immediately |

An explicit timeout applies to every mode. Background and yield modes have no implicit 30-second timeout. Host-direct foreground commands bypass the registry; sandbox foreground execution has a private resource entry that is not Process-visible. Managed yield/background commands create records. Output combines stdout and stderr chunks in observed timestamp order and reports real Framework activity. Non-zero exit, timeout, and Abort are failed Tool executions; `ToolExecutionContext.signal` is passed to process execution until ownership is handed to ProcessRegistry.

### Opt-in native sandbox

Global `agents.sandbox.mode` selects public MXC SDK 1.1.0 on supported Windows
BaseContainer or Linux bubblewrap with Node 24.21+ in the Node 24 line. `off`
leaves host-direct execution unchanged; `strict` preserves explicit-only
behavior and `permissive` adds the broad-read/narrow-write baseline with
non-overridable hard denies. Startup and each enabled Settings update prepare
and validate the native runner before publication; unsupported enabled
hosts/requests fail without falling back to host-direct execution.

A fixed Node entry inside the boundary prepares private HOME/appdata and
private npm data before unchanged cmd execution, and points the command's
temporary directory at the shared `exec-temp` grant instead of the private root,
which is created owner-only before the command launches.
npm is offline only in network
mode `none`. Its initial frame confirms
actual Shell spawn; later output remains user data. Host/caller Node startup hooks
cannot run in the bootstrap. Necessary installed package metadata is read-only,
not a whole-project read grant.

Linux reuses the control/framing/supervision path but launches `/bin/sh -c`,
with a ready private HOME/cache and `TMPDIR` in the shared `exec-temp` directory;
no Windows profile variables or enumeration are applied. Runtime requires bubblewrap availability,
and unsupported actual mount/setup requests fail before successful handoff.
Linux path/environment identity is case-sensitive. Broad host-temp mounts,
including aliases, are rejected rather than replacing private `/tmp`.

The trusted first frame confirms the namespace Shell; the Linux management PID
is the SDK's positive host root (`bwrap`), not the namespace PID. Explicit Node
runtime/npm-library reads cover necessary installed tool paths without exposing
all user data. Windows Shell PID presentation and bootstrap behavior are unchanged.

Content access follows the configured/native effective policy; cwd is not a
grant. With Sandbox mode `permissive` or `strict`, `exec` for a root Chat Turn also receives the owning
Session's `work/<sessionId>/files` as one additive write root for that launch:
Runtime resolves it from Agent Home, rejects a link or reparse point on any
component, and withholds it when it is absent or restricted, leaving the command
on baseline policy. The directory is not recorded on disk and no handle is held.
Delegated Turns do not receive it. Global `network` is `none` (default),
`outbound`, or `outbound-and-loopback`. General ingress stays denied; the third
mode enables bidirectional host loopback with a Settings risk warning on supported Windows
hosts. Linux rejects that mode and requires MXC's additional private-network
helpers for outbound mode; missing capability fails instead of using host
networking. Outbound can reach private-network destinations on Linux.
The original directory remains in use; no copy/rollback or resource-quota service
is provided. Host file/web tools and arbitrary Extensions remain outside this
OS boundary. File/search tools additionally enforce the shared explicit reads
and user rules in software, as described above.
[Sandbox Execution](../specifications/sandbox-execution.md) owns details.

## 7. Process management

`process` manages background-visible records created by `exec`:

```text
{ action: 'list' }
{ action: 'status', runId }
{ action: 'log', runId, tailLines? }
{ action: 'kill', runId }
```

`ProcessRegistry` is a module-level in-memory singleton shared by both Tools. Records are owned and queried by Session. It admits at most eight managed resource reservations, including terminal records whose cleanup remains unconfirmed, retains only the newest 1 MiB of managed output with an explicit truncation marker, and retains at most 32 released terminal managed records. Private foreground sandbox resources do not consume those quotas or appear in Process queries. Records track command, working directory, lifecycle status, visibility, timing, PID, bounded output, exit data, control ownership and whether a yield promoted the process.

Pure host-direct foreground processes are not registered. Managed startup records are internal; immediate background becomes visible after successful startup/handoff, and yield promotes only a still-running record. Successful handoff removes Parent Abort ownership. `list` returns only visible managed records owned by the calling Session in creation order; status, log, and kill reject internal, foreground, unknown, or cross-Session IDs. Logs may return a positive `tailLines` suffix. Forks inherit no records. Session deletion and bounded Host shutdown visit unreleased controls even after command termination, including private foreground entries; unconfirmed cleanup remains owned and is reported as failure.

`kill` is idempotent for released terminal or concurrently disappeared processes and records manual termination as `aborted`. Host-direct Windows termination tries `taskkill /T /PID` and escalates to `/F /T /PID`; Unix uses process groups/signals as before. Sandbox termination uses its retained SDK handle, not the displayed Shell PID. Timeout and Abort reuse the corresponding control. Cleanup failure is not reported as successful kill. The registry's normal completion does not overwrite an existing terminal state; manual kill has a force-complete path to settle active-process platform races.

## 8. Evidence

| Kind | Evidence |
|---|---|
| Source | [Environment contribution](../../src/builtins/tools/environment/contribution.ts), [process registry](../../src/builtins/tools/environment/process/process-registry.ts) |
| Tests | [Environment contribution tests](../../src/builtins/tools/environment/contribution.test.ts), [process registry tests](../../src/builtins/tools/environment/process/process-registry.test.ts), [Process Tool unit tests](../../src/builtins/tools/environment/process/process-tool.test.ts), [command lifecycle unit tests](../../src/builtins/tools/environment/process/run-command.test.ts), [managed-process OS integration](../../src/builtins/tools/environment/process/managed-process.integration.test.ts), [parent/descendant termination integration](../../src/builtins/tools/environment/process/kill-process-tree.integration.test.ts) |
| Controlling authority | [Tools and Hooks Specification](../specifications/tools-and-hooks.md) |

Process Tool and command-lifecycle unit tests use controlled registry records,
child-process events and termination results to verify state mapping without
depending on operating-system termination latency. Integration tests exercise
real background kill, Abort, deadline termination and parent/descendant cleanup.
The managed-process integration cases use the existing process-tree integration
layer's explicit 10-second test budget; the default unit timeout and production
termination policy are unchanged.
