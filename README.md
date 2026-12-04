# ai-cowork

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
- **Centralized SQLite Storage** (`~/.ai-cowork/hub.db`, WAL mode, using Node 24 built-in `node:sqlite`) — keeps target project git repos clean, with one-click Markdown export.

## Quick Start

```bash
npm install
npm run build

# Start Hub Daemon + Web Dashboard (http://127.0.0.1:4768)
node dist/cli.js serve

# Generate Antigravity SKILL.md, CLAUDE.md snippet, Claude Hook & MCP configs
node dist/cli.js setup --out ./cowork-setup
```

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
      "args": ["/home/radxa/disk/ai-cowork/dist/cli.js", "mcp"]
    }
  }
}
```

Or connect via Streamable HTTP when `ai-cowork serve` is running:

```json
{
  "mcpServers": {
    "ai-cowork": {
      "type": "http",
      "url": "http://127.0.0.1:4768/mcp"
    }
  }
}
```

## CLI Commands

```bash
ai-cowork serve [--host 127.0.0.1] [--port 4768]
ai-cowork mcp [--project <path>] [--agent <name>]
ai-cowork status [--project <path>]
ai-cowork say "@antigravity @claude Please align on API schema first" --project .
ai-cowork inbox --agent claude --project . --format hook
ai-cowork pause [--project . | --global]
ai-cowork resume [--project . | --global | --thread <id> --turns 10]
ai-cowork export --project . --out cowork-report.md
ai-cowork setup --out ./cowork-setup
ai-cowork setup --install [--force] [--dry-run]
```
