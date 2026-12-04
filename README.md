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
- Load additional Providers and Channels through Extensions.

## Requirements

- Node.js 24 LTS, version 24.21.0 or later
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
      "modelId": "<model-id>"
    },
    "builtin": {
      "baseURL": "https://api.siliconflow.cn/v1",
      "apiKey": "${SILICONFLOW_API_KEY}",
      "models": [
        {
          "modelId": "<model-id>",
          "protocol": "openai-chat-completions",
          "displayName": "My model",
          "maximumContextTokens": 131072
        }
      ]
    }
  },
  "agents": {
    "defaults": {
      "memory": {
        "enabled": false
      }
    }
  }
}
```

Replace `<model-id>` with a model exposed by your endpoint. A model registration
may declare `maximumContextTokens`, `maximumPromptTokens`, and
`maximumOutputTokens` when the deployment publishes those facts. Every limit
is optional; omitting Prompt and Context limits uses the conservative Built-in
Provider fallback of `32768`. An optional `outputTokenLimit` separately caps
each generated response and is clamped to a known `maximumOutputTokens`;
omitting it keeps the Protocol Client's existing default behavior. For SiliconFlow,
the model catalog can be queried with:

```bash
curl -H "Authorization: Bearer $SILICONFLOW_API_KEY" \
  https://api.siliconflow.cn/v1/models
```

Set the credential without writing it into `config.json`:

```bash
# macOS / Linux
export SILICONFLOW_API_KEY="your-api-key"
```

```powershell
# Windows PowerShell
$env:SILICONFLOW_API_KEY = "your-api-key"
```

The Built-in Provider also supports:

- `openai-responses`
- `openai-chat-completions`
- `anthropic-messages`

`baseURL` is the complete API prefix before `/responses`,
`/chat/completions`, or `/messages`.

### 3. Start the agent

Standalone starts no Host-local Channel by default. To use the WebSocket
Extension from a source checkout, add this entry to Agent Home
`config.json` alongside the LLM configuration:

```json
{
  "extensions": {
    "entries": {
      "websocket-channel": {}
    }
  }
}
```

Then run:

```bash
npm run agent -- --agent-home ./agent-home
```

The Extension serves its chat client and WebSocket endpoint at:

```text
http://127.0.0.1:8787/
ws://127.0.0.1:8787/ws
```

Open the HTTP URL in a browser. This bundled single-page client is a minimal
reference and debugging UI, not the required production website. An external
website can connect directly to the configured WebSocket endpoint. One
connected client may keep work active in multiple Sessions and switch between
their independent page-local views. Refresh/reconnect does not restore that
ephemeral UI state or replay earlier events.

The Channel intentionally does not implement authentication, TLS, Origin/Host
policy, or public-network hardening. Production deployment must provide those
controls at the operational boundary, such as an authenticated reverse proxy
or gateway.

Set
`extensions.entries.websocket-channel.config.openBrowser` to `true` to open
it automatically after listener readiness.

If `--agent-home` is omitted, Agent Home defaults to `<user-home>/.my-agent`.
On first startup, a missing `config.json` is created as `{}`, but an empty
configuration does not select a Provider or Model.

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

Standalone Host-local Channel selection:

```bash
npm run agent -- --agent-home ./agent-home       # No Host-local Channel
npm run agent -- --agent-home ./agent-home --cli # CLI only
```

Ordinary startup creates a missing Agent Home and `config.json` containing `{}`.
Configure Providers and models through the WebSocket client's Settings.
The old `--initialize` wizard has been removed.

Installed Extensions are discovered and loaded by default, independently of
`--cli`; set an entry's `enabled` to `false` to disable it. Failed Extensions
are diagnosed without preventing healthy neighbors from loading. The bundled
WebSocket client defaults to `http://127.0.0.1:8787/`.

## Configuration

The only accepted top-level namespaces are:

```text
llm
runner
agents
logger
extensions
```

Common global settings:

```json
{
  "runner": {
    "steeringEnabled": true,
    "maxLlmCalls": 12
  },
  "agents": {
    "defaults": {
      "tools": {
        "deny": ["exec"]
      },
      "memory": {
        "enabled": false
      }
    }
  }
}
```

`MY_AGENT_PROVIDER` and `MY_AGENT_MODEL` may be supplied together to override
the default Model Reference for a run. Supplying only one is an error.

See the [Configuration Guide](docs/guides/configuration.md) for setup examples,
the user-facing field reference, Thinking/Effort capabilities, Extension
configuration, defaults, credentials, and troubleshooting.
Implementation ownership and merge behavior remain documented in
[Configuration Architecture](docs/architecture/configuration.md).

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

Allow All is process-local. It is reset by Runtime restart, Session
archive/delete, fork, or unarchive. It is not written to configuration,
transcript, Memory, Agent Context, or browser storage.

**Agent Home is a path context, not a sandbox.** Allow All can grant arbitrary
Shell and external filesystem effects. The Runtime does not verify executable
or dependency integrity and does not provide filesystem, process, network,
container, VM, or OS isolation.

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
- [Configuration Guide](docs/guides/configuration.md) — user setup, fields, examples, and troubleshooting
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
