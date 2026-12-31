# my-agent

A self-hosted TypeScript AI agent with Web and CLI clients, configurable LLM
providers, tools, memory, persistent sessions, and subagents.

`my-agent` is an experimental project for learning and architecture exploration.
It is useful as a personal agent runtime and as a reference implementation for
building Provider, Tool, Channel, Session, and lifecycle boundaries.

## What it can do

- Connect to OpenAI-compatible Responses and Chat Completions APIs, or Anthropic
  Messages APIs.
- Run through the included browser client, CLI, or an external Channel.
- Use filesystem, search, web, shell execution, and managed-process tools.
- Keep persistent conversations with rename, archive, fork, and resume support.
- Load Agent Context files and optional local semantic Memory.
- Delegate bounded work to configured subagents.
- Accept steering messages while a Turn is running.
- Apply Tool deny policy and per-Session `manual`, `smart`, or `allow_all`
  permission modes.
- Opt into native Windows/Linux Exec sandboxing and software file-tool checks.
- Load additional Providers and Channels through Extensions.

## Requirements

- Node.js 24 LTS, version 24.21.0 or later within 24.x
- npm
- An LLM endpoint and, when required, an API key

## Quick start

### 1. Install dependencies

```bash
npm install
```

### 2. Create an Agent Home

Agent Home contains configuration, sessions, memory, context, logs, and other
mutable state. Create `agent-home/config.json`:

```json
{
  "llm": {
    "defaultModel": {
      "providerId": "builtin",
      "modelId": "relay:<model-id>"
    },
    "builtin": {
      "sources": [
        {
          "id": "relay",
          "baseURL": "https://llm.example.com/v1",
          "apiKey": "${MY_AGENT_LLM_API_KEY}",
          "models": [
            {
              "modelId": "<model-id>",
              "protocol": "openai-chat-completions"
            }
          ]
        }
      ]
    }
  },
  "agents": {
    "memory": {
      "enabled": false
    }
  }
}
```

Replace the example URL and `<model-id>` with your endpoint's API prefix and
exact upstream model ID. Each source owns its URL, optional credential, and
models; add another source for a different URL or credential. The default uses
`<source-id>:<model-id>` (escape `%` as `%25` and `:` as `%3A` in the upstream
model ID). Match `protocol` to `openai-chat-completions`, `openai-responses`,
or `anthropic-messages`; the default operation is appended to the source's
`baseURL`.
Memory defaults to enabled; this example explicitly disables it to avoid local
embedding downloads during startup.

Set the credential in the same shell used to start the Host:

```bash
# macOS / Linux
export MY_AGENT_LLM_API_KEY="your-api-key"
```

```powershell
# Windows PowerShell
$env:MY_AGENT_LLM_API_KEY = "your-api-key"
```

Remove `apiKey` if your endpoint needs no credential. References must occupy the
whole value, such as `${MY_AGENT_LLM_API_KEY}`; arbitrary interpolation is unsupported.

### 3. Start the agent

```bash
npm run agent -- --agent-home ./agent-home
```

Installed Extensions load by default unless their entry explicitly sets
`enabled: false`; no WebSocket entry is required. The bundled Channel serves:

```text
http://127.0.0.1:8787/
ws://127.0.0.1:8787/ws
```

Open the HTTP URL and use **Settings** to view LLM, Agents, and Extensions.
Session History can be reloaded, but reconnect does not replay every live event
or restore all page-local UI state. Source checkouts also include the experimental
[Copilot Provider](extensions/copilot-provider/README.md), which can request
sign-in on catalog access; disable its entry if you do not want to use it.

The Channel intentionally does not implement authentication, TLS, Origin/Host
policy, or public-network hardening. Production deployment must provide those
controls at the operational boundary, such as an authenticated reverse proxy
or gateway.

Automatic browser opening is off; set
`extensions.entries.websocket-channel.config.openBrowser` to `true` to opt in.

If `--agent-home` is omitted, Agent Home defaults to `<user-home>/.my-agent`.
The Host creates a missing Home and `config.json` containing `{}` without
overwriting existing files. An empty document starts without a selected model;
configure one through Settings. Malformed or zero-byte files fail validation.

## Run with the CLI

The Host automatically suppresses ordinary Console logs in CLI mode. File
logging stays enabled under `<agentHome>/logs`; no per-mode configuration edit
is needed. Service mode writes both File and Console logs.

Keep the LLM configuration from the Quick Start and run:

```bash
npm run agent -- --agent-home ./agent-home --cli
```

The standalone Host immediately prints `Starting my-agent...`. After Runtime
startup completes, it prints a `Ready` line with elapsed time and then opens
the CLI prompt.

Useful CLI commands include:

```text
/help

/models
/model
/model default
/model <providerId> <JSON-string-modelId>

/sessions
/session
/session new
/session use <sessionId>
/session rename <JSON-string|null>
/session delete

/permission
/permission manual|smart|allow_all

/reasoning
/thinking
/thinking default|on|off
/effort
/effort default|none|minimal|low|medium|high|xhigh|max
```

Selection commands (`/model`, `/session`, `/permission`, `/thinking`, and
`/effort`) open a numbered selector when used without arguments and retain
their direct forms for repeatable input. Selecting an existing Session shows a
bounded preview of its recent persisted history before returning to the
prompt.

The readline CLI is turn-at-a-time. While any visible Turn is running, ordinary
messages, slash commands, and selectors are paused; Runtime output remains
live, Ctrl+C remains available for Abort, and a requested Approval can still
accept y/n input. A fresh prompt returns after all visible Turns end. CLI input
is not submitted as Steering during an active Turn.

`--cli` selects the Host-local CLI; it does not disable installed Extensions.
Set `extensions.entries.<id>.enabled` to `false` to disable an unwanted Channel
or Provider. Failed Extensions are diagnosed without suppressing healthy ones.

## Configuration

Use one `<agentHome>/config.json`, with only `llm`, `agents`, `logger` and
`extensions` at the top level. JSON comments and trailing commas are invalid;
there is no `runner` namespace. Merge optional policy settings into the same
document rather than replacing it with this fragment:

```json
{
  "agents": {
    "steeringEnabled": true,
    "maxLlmCallsPerTurn": 12,
    "maxSubagentDepth": 1,
    "defaults": {
      "tools": {
        "deny": ["exec"]
      }
    }
  }
}
```

Steering defaults to `true`; the example's Tool deny explicitly disables Exec.
Each Root/Child Turn has its own `maxLlmCallsPerTurn` main-loop counter.
Smart Reviewer requests are additional, not covered by one combined call cap.
`MY_AGENT_PROVIDER` and `MY_AGENT_MODEL` can override the default reference only
when supplied together.

Declare optional model limits and `reasoning` controls only when verified for
the deployment. Without Prompt/Context facts, Built-in budgeting falls back to
`131072`, not a guarantee of endpoint capacity. `maximumOutputTokens` declares a
model capability, not a per-request cap, and Built-in has no per-model
`outputTokenLimit` default; a configuration carrying that old field is rejected
with its field path. An optional relative model `endpoint` overrides the default
operation path, not the shared host or credential. Full fields and precedence
belong to [Configuration Specification](docs/specifications/configuration.md).

In browser Settings, save LLM, Agent and Extension sections independently.
Built-in/default-model saves affect new execution trees; Memory, Sandbox and
Extension settings report restart requirements. Direct file edits always require
restart. Saved credential masks are keep markers, not revealed secret values.

Named Agents use startup definitions under `<agentHome>/agents/<id>/`; config
entries are sparse overrides, not new registrations. See
[Agent Management](docs/specifications/agent-management.md). Skills live under
`<agentHome>/skills/<name>/SKILL.md` with YAML `name` and `description`; select
them under **Agents -> Global settings -> Default Skills**. Selection focuses
the catalog, not a security deny-list; loading grants no Tool permissions.

## Troubleshooting

- **Home already in use:** inspect the reported owner and stop only the intended
  instance normally, or use another Home. A PID file may remain after exit;
  never delete a live lock file to force entry.
- **No model / missing Thinking control:** check the loaded Provider, exact model
  ID and declared capabilities. Do not invent capabilities to expose a control;
  an empty catalog does not select a fallback model.
- **Unexpected embedding download:** disable `agents.memory.enabled` and restart;
  placing Memory under `agents.defaults` does not configure global Memory.
- **Saved but not effective:** follow the section's restart indicator; file edits
  are startup-only. Reload the saved Settings view if a save was unconfirmed.
- **Invalid configuration:** use the exact diagnostic field path. Logger accepts
  `minLevel` and optional output-level thresholds, not `enabled` switches;
  CLI Console suppression is Host-selected.

## Tool permissions and security

`tools.deny` is final. A denied Tool remains denied even when the Session uses
Allow All.

| Session mode | Behavior |
|---|---|
| `manual` | Tools run after validation and deny checks, and explicitly request authorization before protected operations. Every submitted request requires human Approval. |
| `smart` | Whole operation groups use finite rules or one independent Reviewer for exec/read/write/webfetch; non-release falls back to human Approval when available. Opaque tool_call requests require human Approval. |
| `allow_all` | Submitted requests are authorized without per-request review; Tool deny, cancellation and resource checks still apply. |

`tools.allow` has been removed. Legacy configuration fails explicitly and must
be edited manually; Tool availability is not operation authorization.

Allow All requires the **actually applied Sandbox** to be enabled (`permissive`
or `strict`); saving an enabled setting without restarting is insufficient.
Modes are process-local, survive disconnect, and reset on
restart/resume/fork/unarchive. They are not persisted configuration or blanket
permission to bypass Tool deny.

**Agent Home is a path context, not a sandbox.** Sandbox mode defaults to `off`.
`strict` uses only explicit path grants; opt-in `permissive` adds the platform
read baseline with protected hard denies while keeping configured writes narrow.
On supported Windows/Linux hosts, enabled modes constrain Exec/descendants and
add software checks to built-in file/search Tools. They do not isolate arbitrary
Extensions or host web tools, provide rollback, or make writable data safe from
deletion. Configure absolute resource paths; changes apply to later Root Turns
without a Host restart. See
[Sandbox Execution](docs/specifications/sandbox-execution.md).

See [Approval Lifecycle](docs/specifications/approval-lifecycle.md) and
[Built-in Tools](docs/architecture/builtin-tools.md) for the complete contract.

## Agent Home and deployment

The standalone Host uses two path authorities:

- `installDir`: immutable installed program content and executable Extensions;
- `agentHome`: writable configuration and Agent state.

Relative filesystem Tool paths, Search defaults, prompt path rendering, and
the default Exec `cwd` use Agent Home. Select it with `-ah <path>`,
`--agent-home <path>`, or `--agent-home=<path>`.

Stop the Host before replacing installed Extensions. Partial overwrite,
symlink-based installation, mutation while running, and running `npm install`
inside the live installation are unsupported.

The source checkout includes the experimental [Copilot Provider](extensions/copilot-provider/README.md)
and [WebSocket Channel](extensions/websocket-channel/) workspace packages.
The npm package ships the WebSocket Channel; the Copilot Provider remains
source-workspace-only. The standalone Host acquires Extensions generically
and does not hard-code their identities.

## Development

```bash
npm install
npm run lint
npm test
npm run test:integration
npm run test:fitness
npm run build
npm run verify:websocket-host
```

The canonical executable bootstrap is
[src/hosts/standalone/entry.ts](src/hosts/standalone/entry.ts). Scripts support
builds, audits, packaging, and verification; they do not own production Host
behavior.

A stable package-root library import is not currently a public consumer
contract. The supported executable is the `my-agent` bin or `npm run agent`
from a source checkout.

## Documentation

- [Current Architecture](docs/architecture/overview.md) — verified boundaries and flows
- [Configuration Specification](docs/specifications/configuration.md) — supported fields and durable behavior
- [Configuration Architecture](docs/architecture/configuration.md) — ownership, defaults, and precedence
- [Channels](docs/architecture/channels.md) — WebSocket, CLI, routing, and interactions
- [Tools](docs/architecture/tools.md) — Tool pipeline and policy
- [Session](docs/architecture/session.md) — persistence and lifecycle
- [Documentation Index](docs/README.md) — current authority and historical sources
- [Development Workflow](docs/governance/development-workflow.md) — contribution and delivery process
- [Contributing](CONTRIBUTING.md) — contributor entry point

Current implementation facts belong to source, tests, and Current Architecture.
Research, Evidence, Deferred, and archived Change documents are historical or
opt-in sources rather than alternative current authority.
