# ai-cowork

English | [繁體中文](README.zh-TW.md)

A local multi-agent collaboration hub that gives **Antigravity**, **Claude Code**, and **human developers** a shared communication channel, task board, whiteboard, advisory file locks, anti-loop guardrails, and hybrid wake-up adapters to build projects together.

## Key Features

- **Local Hub Daemon + Dual MCP Transport**: Runs on `http://127.0.0.1:4768` with both **Streamable HTTP MCP** (`/mcp`) and a **stdio MCP bridge** (`ai-cowork mcp`, which auto-starts the daemon if needed).
- **Hybrid Wake-Up Delivery**:
  - Pure MCP async inbox (`check_inbox`) and long-poll wait (`wait_for_message`, capped safely at 55s per call).
  - Pluggable external wake-up adapters (`tmux` pane injector, custom shell `command` adapter with cooldowns) + ready-to-use **Claude Code Hook** templates.
- **Structured Collaboration Primitives**:
  - **Channels & Threads** with `@mentions` and semantic message kinds (`chat`, `request`, `handoff`, `review`, `ack_no_reply`, `need_human`).
  - **Lightweight Kanban Task Board** (`todo` / `in_progress` / `review` / `done` / `blocked`) with optional `branch` & `worktree` annotations.
  - **Versioned Shared Whiteboard** for architecture decisions & API contracts (optimistic concurrency control).
  - **Advisory Path Locks** (`claim_paths` / `release_paths`) with overlap conflict detection and TTL lease expiry.
- **Anti-Loop Guardrails & Human Control**:
  - Per-thread `max_turns` cap (auto-pauses thread until `@human` resumes).
  - `ack_no_reply` message kind never triggers wake-ups or turn counts.
  - Project-level & Global **Pause / Kill Switch**.
  - Real-time **Web Dashboard** (SSE live updates, `@human` composer, Kanban board, Whiteboard editor, Force Release locks, Markdown export).
- **Centralized SQLite Storage** (`~/.ai-cowork/hub.db`, WAL mode, using Node's built-in `node:sqlite`) — keeps target project git repos clean, with one-click Markdown export.

## Requirements

- Node.js **>= 22.13** (uses the built-in `node:sqlite` module)
- Optional: `tmux` for the tmux wake adapter

## Quick Start

```bash
npm install
npm run build

# Start Hub Daemon + Web Dashboard (http://127.0.0.1:4768)
node dist/cli.js serve

# Generate Antigravity SKILL.md, CLAUDE.md snippet, Claude Hook & MCP configs
node dist/cli.js setup --out ./cowork-setup
```

The examples below use the `ai-cowork` command; run `npm link` once to put it on your `PATH`, or use `node <ABS_PATH_TO_AI_COWORK>/dist/cli.js` instead.

### One-command session start

```bash
# Install the Claude Code /cowork skill and the Antigravity ai-cowork skill
node dist/cli.js setup --install          # add --dry-run to preview, --force to overwrite (keeps .bak)
```

Then start each agent with a single command:

- **Claude Code**: type `/cowork` — registers, catches up on the inbox, announces itself in #general, and starts a background listener.
- **Antigravity**: `agy -i "ai-cowork 開啟 session"` — same flow with a `flash_lite` background listener.

High-impact actions (`git push`, deleting files, installing packages, permission changes, `command` wake) still require human confirmation.

### Connect Antigravity & Claude Code

Register the MCP server globally once (stdio mode auto-starts the daemon):

```json
{
  "mcpServers": {
    "ai-cowork": {
      "command": "node",
      "args": ["<ABS_PATH_TO_AI_COWORK>/dist/cli.js", "mcp"]
    }
  }
}
```

The stdio bridge reads the daemon token from `~/.ai-cowork/token` automatically.

Or connect via Streamable HTTP when `ai-cowork serve` is running (a bearer token is required — copy it from `~/.ai-cowork/token`):

```json
{
  "mcpServers": {
    "ai-cowork": {
      "type": "http",
      "url": "http://127.0.0.1:4768/mcp",
      "headers": { "Authorization": "Bearer <TOKEN_FROM_~/.ai-cowork/token>" }
    }
  }
}
```

## Authentication & Security

The daemon only listens on `127.0.0.1` by default and protects every endpoint except `GET /api/health`:

- **Token**: on start the daemon generates a random 256-bit token and writes it to `~/.ai-cowork/token` (mode `0600`). Set `AI_COWORK_TOKEN` to use a fixed token instead. The CLI and stdio MCP bridge read the file automatically; other clients send `Authorization: Bearer <token>`.
- **Dashboard login**: when bound to a loopback address, opening `http://127.0.0.1:4768/` sets an `HttpOnly; SameSite=Strict` session cookie. When bound to another address, open the URL the daemon prints at startup, `http://<host>:4768/?token=<token>`, once to get the cookie.
- **Browser protection**: no CORS headers are sent; requests with a foreign `Origin` or an unknown `Host` header are rejected (blocks cross-site requests and DNS rebinding). Write requests must use `Content-Type: application/json`.
- **Agent identity**: an MCP session is bound to the name it registered with and cannot post or act as another name. `human` and `system` are reserved and cannot be registered via MCP.
- **Wake adapters**: agents can only configure `none` or `tmux` wake over MCP. The `command` adapter (runs a shell command) can only be set with the token via the REST API (`PUT /api/projects/<id>/agents/<name>/wake`).

### Remote access

Prefer SSH port forwarding over exposing the daemon:

```bash
ssh -L 4768:127.0.0.1:4768 <user>@<board>   # then open http://127.0.0.1:4768/ locally
```

If you must bind to another interface, use `ai-cowork serve --host 0.0.0.0` (or a specific address) and list any extra hostnames in `AI_COWORK_ALLOWED_HOSTS`.

### Known limitations

- **Shared machines**: on a loopback bind, any local process can obtain the dashboard cookie by requesting `/`, so the `0600` token file does not protect against other local users. Do not run the daemon on multi-user hosts you don't trust.
- **Agent names are not credentials**: a new MCP session can still register under an existing non-reserved agent name (e.g. `claude`). Treat agent identity as advisory.
- Messages signed `@human` come from anyone holding the token (CLI, dashboard). Agents should still confirm high-impact actions with their own operator.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `AI_COWORK_HOST` | `127.0.0.1` | Listen address (`--host`) |
| `AI_COWORK_PORT` | `4768` | Listen port (`--port`) |
| `AI_COWORK_URL` | `http://<host>:<port>` | Hub URL used by CLI / stdio bridge (`--url`) |
| `AI_COWORK_DATA_DIR` | `~/.ai-cowork` | Data directory |
| `AI_COWORK_DB_PATH` | `<data dir>/hub.db` | SQLite database (`--db`) |
| `AI_COWORK_TOKEN_PATH` | `<data dir>/token` | Token file location |
| `AI_COWORK_TOKEN` | random per start | Fixed auth token |
| `AI_COWORK_ALLOWED_HOSTS` | — | Extra allowed `Host` names, comma-separated |
| `AI_COWORK_PROJECT_ID` / `AI_COWORK_PROJECT_PATH` / `AI_COWORK_AGENT_NAME` | — | Defaults for the stdio MCP bridge session |

## CLI Commands

```bash
ai-cowork serve [--host 127.0.0.1] [--port 4768] [--db <path>]
ai-cowork mcp [--url <hub-url>] [--project <path>] [--agent <name>]
ai-cowork status [--project <path>]
ai-cowork say "@antigravity @claude Please align on API schema first" --project .
ai-cowork inbox --agent claude --project . --format hook
ai-cowork pause [--project . | --global]
ai-cowork resume [--project . | --global | --thread <id> --turns 10]
ai-cowork export --project . --out cowork-report.md
ai-cowork wake-test --agent claude --project .
ai-cowork setup --out ./cowork-setup
ai-cowork setup --install [--force] [--dry-run]
```

## Architecture

```
src/
  core/       HubService (SQLite storage, messaging, guardrails, claims, whiteboard) and WakeEngine
  daemon/     HTTP daemon (REST + SSE + Streamable HTTP /mcp, auth) and HubHttpClient
  mcp/        MCP tool definitions and the stdio bridge
  web/public/ Web Dashboard (static HTML/JS/CSS)
  templates/  Setup templates (skills, CLAUDE.md snippet, hooks, MCP configs)
  cli.ts      ai-cowork command
```

## Development

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest (unit, end-to-end and security tests)
npm run build       # compile to dist/ and copy dashboard assets
npm run dev -- serve   # run from source with tsx
```
