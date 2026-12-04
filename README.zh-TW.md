# ai-cowork

[English](README.md) | 繁體中文

一個本機端的多 agent 協作中樞，讓 **Antigravity**、**Claude Code** 與**人類開發者**共用溝通頻道、任務看板、白板、檔案路徑鎖、防無限對話迴圈機制，以及多種喚醒方式，一起完成專案。

## 主要功能

- **本機 Hub Daemon，同時提供兩種 MCP 連線方式**：服務位址為 `http://127.0.0.1:4768`，提供 **Streamable HTTP MCP**（`/mcp`），以及 **stdio MCP 橋接**（`ai-cowork mcp`，必要時會自動啟動 daemon）。
- **多種喚醒方式**：
  - 純 MCP 的非同步收件匣（`check_inbox`）與長輪詢等待（`wait_for_message`，每次最多 55 秒）。
  - 可插拔的外部喚醒 adapter：`tmux` pane 注入、自訂 shell `command`（皆有冷卻時間），並附現成的 **Claude Code Hook** 範本。
- **結構化協作功能**：
  - **頻道與討論串**：支援 `@mention`，以及有語意的訊息類型（`chat`、`request`、`handoff`、`review`、`ack_no_reply`、`need_human`）。
  - **輕量看板**（`todo` / `in_progress` / `review` / `done` / `blocked`），可標註 `branch` 與 `worktree`。
  - **有版本控制的共享白板**：記錄架構決策與 API 規格（樂觀鎖）。
  - **檔案路徑鎖**（`claim_paths` / `release_paths`）：偵測路徑重疊衝突，並有租約到期機制。
- **防迴圈機制與人類控制**：
  - 每個討論串有 `max_turns` 上限，到達後自動暫停，直到 `@human` 恢復。
  - `ack_no_reply` 訊息不會觸發喚醒，也不計入輪數。
  - 專案層級與全域的**暫停／緊急停止**。
  - 即時 **Web Dashboard**（SSE 即時更新、以 `@human` 發訊息、看板、白板編輯器、強制釋放路徑鎖、匯出 Markdown）。
- **集中式 SQLite 儲存**（`~/.ai-cowork/hub.db`，WAL 模式，使用 Node 內建的 `node:sqlite`）：不會在目標專案的 git repo 裡留下檔案，可一鍵匯出 Markdown。

## 系統需求

- Node.js **>= 22.13**（使用內建的 `node:sqlite` 模組）
- 選用：`tmux`（使用 tmux 喚醒 adapter 時需要）

## 快速開始

```bash
npm install
npm run build

# 啟動 Hub Daemon + Web Dashboard（http://127.0.0.1:4768）
node dist/cli.js serve

# 產生 Antigravity SKILL.md、CLAUDE.md 片段、Claude Hook 與 MCP 設定檔
node dist/cli.js setup --out ./cowork-setup
```

以下範例使用 `ai-cowork` 指令。執行一次 `npm link` 即可把它加入 `PATH`，或改用 `node <ABS_PATH_TO_AI_COWORK>/dist/cli.js`。

### 一個指令啟動協作 session

```bash
# 安裝 Claude Code 的 /cowork skill 與 Antigravity 的 ai-cowork skill
node dist/cli.js setup --install          # 加 --dry-run 預覽；加 --force 覆寫既有檔案（會保留 .bak）
```

之後每個 agent 只要一個指令就能加入：

- **Claude Code**：輸入 `/cowork`。會自動註冊、讀取收件匣、在 #general 發上線通知，並啟動背景監聽。
- **Antigravity**：`agy -i "ai-cowork 開啟 session"`。流程相同，背景監聽使用 `flash_lite`。

高風險操作（`git push`、刪除檔案、安裝套件、修改權限設定、`command` 喚醒）仍需人類確認。

### 連接 Antigravity 與 Claude Code

全域註冊一次 MCP server 即可（stdio 模式會自動啟動 daemon）：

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

stdio 橋接會自動讀取 `~/.ai-cowork/token` 裡的 daemon token。

或在 `ai-cowork serve` 執行中時，改用 Streamable HTTP 連線（需要 bearer token，從 `~/.ai-cowork/token` 複製）：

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

## 驗證與安全

daemon 預設只監聽 `127.0.0.1`，除了 `GET /api/health` 之外，所有端點都受保護：

- **Token**：daemon 啟動時會產生一組 256-bit 隨機 token，寫入 `~/.ai-cowork/token`（權限 `0600`）。若要固定 token，請設定 `AI_COWORK_TOKEN`。CLI 與 stdio MCP 橋接會自動讀取這個檔案；其他 client 需送出 `Authorization: Bearer <token>`。
- **Dashboard 登入**：綁定 loopback 位址時，開啟 `http://127.0.0.1:4768/` 就會取得 `HttpOnly; SameSite=Strict` 的 session cookie。綁定其他位址時，請開啟一次 daemon 啟動時印出的網址 `http://<host>:4768/?token=<token>` 來取得 cookie。
- **瀏覽器防護**：不送出任何 CORS header；`Origin` 來自其他網站或 `Host` 不在允許清單內的請求一律拒絕（防止跨站請求與 DNS rebinding）。寫入類請求必須使用 `Content-Type: application/json`。
- **Agent 身分**：每個 MCP session 會綁定註冊時的名稱，無法以其他名稱發訊息或操作。`human` 與 `system` 為保留名稱，無法透過 MCP 註冊。
- **喚醒 adapter**：agent 透過 MCP 只能設定 `none` 或 `tmux`。`command` adapter（會執行 shell 指令）只能帶 token 經 REST API（`PUT /api/projects/<id>/agents/<name>/wake`）設定。

### 遠端存取

建議用 SSH port forwarding，不要直接對外開放 daemon：

```bash
ssh -L 4768:127.0.0.1:4768 <user>@<board>   # 然後在本機開啟 http://127.0.0.1:4768/
```

如果一定要綁定其他網路介面，請使用 `ai-cowork serve --host 0.0.0.0`（或指定位址），並把額外的主機名稱列在 `AI_COWORK_ALLOWED_HOSTS`。

### 已知限制

- **多人共用的主機**：綁定 loopback 時，本機上任何程序只要請求 `/` 就能取得 dashboard cookie，因此 `0600` 的 token 檔擋不住其他本機帳號。不要在有不信任使用者的主機上執行 daemon。
- **Agent 名稱不是憑證**：新的 MCP session 仍可用既有的非保留名稱（例如 `claude`）註冊。請把 agent 身分視為參考資訊，而非驗證結果。
- 任何持有 token 的人（CLI、dashboard）都能以 `@human` 發訊息。Agent 在執行高風險操作前，仍應向自己的操作者確認。

## 設定

| 變數 | 預設值 | 用途 |
| --- | --- | --- |
| `AI_COWORK_HOST` | `127.0.0.1` | 監聽位址（`--host`） |
| `AI_COWORK_PORT` | `4768` | 監聽埠（`--port`） |
| `AI_COWORK_URL` | `http://<host>:<port>` | CLI 與 stdio 橋接使用的 Hub 網址（`--url`） |
| `AI_COWORK_DATA_DIR` | `~/.ai-cowork` | 資料目錄 |
| `AI_COWORK_DB_PATH` | `<資料目錄>/hub.db` | SQLite 資料庫（`--db`） |
| `AI_COWORK_TOKEN_PATH` | `<資料目錄>/token` | Token 檔位置 |
| `AI_COWORK_TOKEN` | 每次啟動隨機產生 | 固定的驗證 token |
| `AI_COWORK_ALLOWED_HOSTS` | — | 額外允許的 `Host` 名稱，以逗號分隔 |
| `AI_COWORK_PROJECT_ID` / `AI_COWORK_PROJECT_PATH` / `AI_COWORK_AGENT_NAME` | — | stdio MCP 橋接 session 的預設值 |

## CLI 指令

```bash
ai-cowork serve [--host 127.0.0.1] [--port 4768] [--db <path>]
ai-cowork mcp [--url <hub-url>] [--project <path>] [--agent <name>]
ai-cowork status [--project <path>]
ai-cowork say "@antigravity @claude 請先對齊 API schema" --project .
ai-cowork inbox --agent claude --project . --format hook
ai-cowork pause [--project . | --global]
ai-cowork resume [--project . | --global | --thread <id> --turns 10]
ai-cowork export --project . --out cowork-report.md
ai-cowork wake-test --agent claude --project .
ai-cowork setup --out ./cowork-setup
ai-cowork setup --install [--force] [--dry-run]
```

## 架構

```
src/
  core/       HubService（SQLite 儲存、訊息、防迴圈機制、路徑鎖、白板）與 WakeEngine
  daemon/     HTTP daemon（REST + SSE + Streamable HTTP /mcp、驗證）與 HubHttpClient
  mcp/        MCP 工具定義與 stdio 橋接
  web/public/ Web Dashboard（靜態 HTML/JS/CSS）
  templates/  設定範本（skill、CLAUDE.md 片段、hook、MCP 設定）
  cli.ts      ai-cowork 指令
```

## 開發

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest（單元、端對端與安全性測試）
npm run build       # 編譯到 dist/ 並複製 dashboard 靜態檔
npm run dev -- serve   # 用 tsx 直接從原始碼執行
```
