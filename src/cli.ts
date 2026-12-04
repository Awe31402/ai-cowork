#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { HubService } from './core/hub.js';
import { ensureDaemonRunning, HubHttpClient } from './daemon/client.js';
import { HubDaemon, isLoopbackHost } from './daemon/server.js';
import { runStdioMcpServer } from './mcp/stdio.js';
import { generateSetupTemplates, installSetupTemplates } from './templates/playbook.js';
import type { MessageKind } from './types.js';

function parseFlags(args: string[]): { flags: Record<string, string | boolean>; positional: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }

  return { flags, positional };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === 'true';
}

function printHelp(): void {
  console.log(`ai-cowork — Local multi-agent collaboration hub (Antigravity <-> Claude)

Usage:
  ai-cowork serve [--host 127.0.0.1] [--port 4768] [--db <path>]
      Start the Hub Daemon (Web Dashboard + REST/SSE API + Streamable HTTP /mcp)

  ai-cowork mcp [--url <hub-url>] [--project <path>] [--agent <name>]
      Start stdio MCP server bridge (auto-starts Daemon if not running)

  ai-cowork status [--project <path-or-id>] [--url <hub-url>]
      Show Hub status, projects, agents, tasks, and active path locks

  ai-cowork say <message> [--project <path>] [--thread <id>] [--to <a,b>] [--kind <kind>]
      Post a message as @human into the project

  ai-cowork inbox --agent <name> [--project <path>] [--format text|json|hook] [--peek]
      Check unread messages (use --format hook for Claude Code hooks)

  ai-cowork pause [--project <path> | --global]
      Pause agent posting and wake-ups (project-level or global kill switch)

  ai-cowork resume [--project <path> | --global | --thread <id> --turns <10>]
      Resume paused project/hub or extend a turn-limited thread

  ai-cowork export [--project <path>] [--out <file.md>]
      Export whiteboard decisions, tasks, and threads as Markdown

  ai-cowork wake-test --agent <name> [--project <path>]
      Test an agent's configured wake adapter (tmux / command)

  ai-cowork setup [--out <dir>] [--project <path>]
      Generate Antigravity SKILL.md, Claude /cowork skill, CLAUDE.md snippet, Claude Code hook, and MCP configs

  ai-cowork setup --install [--force] [--dry-run]
      Install the Claude /cowork skill (~/.claude/skills/cowork/) and the Antigravity
      ai-cowork skill (~/.gemini/config/skills/ai-cowork/). Existing files that differ
      are skipped unless --force (a .bak copy is kept)
`);
}

async function resolveProjectIdFromClient(
  client: HubHttpClient,
  projectArg?: string
): Promise<string> {
  const { projects } = await client.listProjects();
  if (projectArg) {
    const resolvedPath = path.resolve(projectArg);
    const match = projects.find(
      (p) => p.id === projectArg || p.name === projectArg || p.rootPath === resolvedPath
    );
    if (match) return match.id;
    const created = await client.ensureProject({ rootPath: resolvedPath });
    return created.id;
  }

  const cwd = path.resolve(process.cwd());
  const byCwd = projects.find((p) => p.rootPath === cwd);
  if (byCwd) return byCwd.id;
  if (projects.length === 1) return projects[0].id;
  const created = await client.ensureProject({ rootPath: cwd });
  return created.id;
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  const { flags, positional } = parseFlags(rest);
  const url = strFlag(flags, 'url');

  if (cmd === 'serve') {
    const host = strFlag(flags, 'host');
    const portStr = strFlag(flags, 'port');
    const dbPath = strFlag(flags, 'db');
    const hub = new HubService({
      config: {
        ...(host ? { host } : {}),
        ...(portStr ? { port: Number.parseInt(portStr, 10) } : {}),
        ...(dbPath ? { dbPath } : {}),
      },
    });
    const daemon = new HubDaemon(hub);
    await daemon.start();
    const addr = daemon.address;
    console.log(`[ai-cowork] Hub Daemon listening on ${addr.url}`);
    if (isLoopbackHost(addr.host)) {
      console.log(`[ai-cowork] Web Dashboard: ${addr.url}/`);
    } else {
      console.log(`[ai-cowork] Web Dashboard (open with token): ${addr.url}/?token=${daemon.authToken}`);
    }
    console.log(`[ai-cowork] Streamable HTTP MCP: ${addr.url}/mcp (Bearer token required)`);
    console.log(`[ai-cowork] Auth Token File: ${hub.config.tokenPath}`);
    console.log(`[ai-cowork] SQLite DB: ${hub.config.dbPath}`);

    const shutdown = async () => {
      await daemon.stop();
      hub.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  if (cmd === 'mcp') {
    await runStdioMcpServer({
      url,
      projectPath: strFlag(flags, 'project'),
      agentName: strFlag(flags, 'agent'),
    });
    return;
  }

  if (cmd === 'setup') {
    const cfg = loadConfig();
    const outDir = strFlag(flags, 'out');
    const projectPath = strFlag(flags, 'project') ?? process.cwd();
    const templates = generateSetupTemplates({
      cliCommand: 'ai-cowork',
      hubUrl: url ?? cfg.baseUrl,
      projectPath,
    });

    if (boolFlag(flags, 'install')) {
      const dryRun = boolFlag(flags, 'dry-run');
      const results = installSetupTemplates(templates, {
        force: boolFlag(flags, 'force'),
        dryRun,
      });
      console.log(dryRun ? 'Dry run — no files written:' : 'Installed ai-cowork skills:');
      for (const r of results) {
        console.log(`  [${r.status}] ${r.label}: ${r.path}`);
      }
      if (results.some((r) => r.status === 'skipped')) {
        console.log('Some files differ from the template and were kept. Re-run with --force to overwrite (a .bak copy is kept).');
      }
      console.log('\nStart a session: in Claude Code type /cowork; in Antigravity run: agy -i "ai-cowork 開啟 session"');
      if (!outDir) return;
    }

    if (outDir) {
      const target = path.resolve(outDir);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'SKILL.md'), templates.antigravitySkill, 'utf8');
      fs.writeFileSync(path.join(target, 'claude-cowork-SKILL.md'), templates.claudeCoworkSkill, 'utf8');
      fs.writeFileSync(path.join(target, 'CLAUDE-cowork.md'), templates.claudeMdSnippet, 'utf8');
      fs.writeFileSync(path.join(target, 'claude-hooks.json'), templates.claudeHookConfig, 'utf8');
      fs.writeFileSync(path.join(target, 'mcp-stdio.json'), templates.mcpConfigStdio, 'utf8');
      fs.writeFileSync(path.join(target, 'mcp-http.json'), templates.mcpConfigHttp, 'utf8');
      console.log(`Setup templates written to ${target}:`);
      console.log('  - SKILL.md           (Antigravity skill)');
      console.log('  - claude-cowork-SKILL.md (Claude Code /cowork skill → ~/.claude/skills/cowork/SKILL.md)');
      console.log('  - CLAUDE-cowork.md   (Append to project CLAUDE.md)');
      console.log('  - claude-hooks.json  (Merge into .claude/settings.json)');
      console.log('  - mcp-stdio.json     (Global stdio MCP config)');
      console.log('  - mcp-http.json      (Streamable HTTP MCP config)');
    } else {
      console.log('=== MCP Config (stdio — auto-starts daemon) ===\n' + templates.mcpConfigStdio);
      console.log('\n=== MCP Config (Streamable HTTP) ===\n' + templates.mcpConfigHttp);
      console.log('\n=== Claude Code Hook Snippet ===\n' + templates.claudeHookConfig);
      console.log('\nTip: pass --out ./cowork-setup to write skill files, or --install to install the skills globally.');
    }
    return;
  }

  // Commands below communicate with the running Daemon
  const client = await ensureDaemonRunning(url ? { baseUrl: url } : {});

  if (cmd === 'status') {
    const projectArg = strFlag(flags, 'project');
    const { globalPaused, projects } = await client.listProjects();
    console.log(`Hub URL: ${client.baseUrl} | Global Paused: ${globalPaused ? 'YES' : 'no'}`);
    if (projects.length === 0) {
      console.log('No projects registered yet.');
      return;
    }
    if (projectArg) {
      const pid = await resolveProjectIdFromClient(client, projectArg);
      const snap = await client.getProjectSnapshot(pid);
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    for (const p of projects) {
      const snap = await client.getProjectSnapshot(p.id);
      console.log(
        `\nProject: ${p.name} (${p.id}) ${p.paused ? '[PAUSED]' : ''}\n  Path: ${p.rootPath}`
      );
      console.log(
        `  Agents (${snap.agents.length}): ${snap.agents.map((a) => `@${a.name}[${a.status}]`).join(', ') || 'none'}`
      );
      console.log(
        `  Threads: ${snap.threads.length} | Tasks: ${snap.tasks.length} | Whiteboard: ${snap.whiteboard.length} | Claims: ${snap.claims.length}`
      );
    }
    return;
  }

  if (cmd === 'say') {
    const body = positional.join(' ').trim();
    if (!body) {
      throw new Error('Usage: ai-cowork say "<message>" [--project <path>] [--to <agent>]');
    }
    const projectId = await resolveProjectIdFromClient(client, strFlag(flags, 'project'));
    const toRaw = strFlag(flags, 'to');
    const toAgents = toRaw
      ? toRaw.split(',').map((s) => s.trim().replace(/^@/, '')).filter(Boolean)
      : undefined;
    const res = await client.postMessage({
      projectId,
      fromAgent: 'human',
      threadId: strFlag(flags, 'thread'),
      threadTitle: strFlag(flags, 'title'),
      channelName: strFlag(flags, 'channel'),
      toAgents,
      kind: (strFlag(flags, 'kind') as MessageKind | undefined) ?? 'chat',
      body,
    });
    console.log(`Posted #${res.message.seq} in thread "${res.thread.title}" (${res.thread.id})`);
    return;
  }

  if (cmd === 'inbox') {
    const agentName = strFlag(flags, 'agent') ?? process.env.AI_COWORK_AGENT_NAME;
    if (!agentName) {
      throw new Error('Usage: ai-cowork inbox --agent <name> [--project <path>] [--format text|json|hook]');
    }
    const projectId = await resolveProjectIdFromClient(client, strFlag(flags, 'project'));
    const format = strFlag(flags, 'format') ?? 'text';
    const peek = boolFlag(flags, 'peek');
    const messages = await client.checkInbox(projectId, agentName, {
      markRead: !peek,
      includeAck: format !== 'hook',
    });

    if (format === 'json') {
      console.log(JSON.stringify({ count: messages.length, messages }, null, 2));
      return;
    }

    if (format === 'hook') {
      if (messages.length === 0) return; // Silent when no unread messages
      console.log(`[ai-cowork] ${messages.length} unread message(s) for @${agentName}:`);
      for (const m of messages) {
        console.log(`- [#${m.channelName} / ${m.threadTitle}] @${m.fromAgent} (${m.kind}): ${m.body}`);
      }
      console.log('Call ai-cowork MCP tools (check_inbox / post_message) to reply.');
      return;
    }

    if (messages.length === 0) {
      console.log(`No unread messages for @${agentName}.`);
      return;
    }
    for (const m of messages) {
      console.log(`[#${m.seq}] (${m.kind}) @${m.fromAgent} in "${m.threadTitle}": ${m.body}`);
    }
    return;
  }

  if (cmd === 'pause') {
    if (boolFlag(flags, 'global')) {
      await client.setGlobalPaused(true);
      console.log('Global pause enabled.');
      return;
    }
    const projectId = await resolveProjectIdFromClient(client, strFlag(flags, 'project'));
    const p = await client.setProjectPaused(projectId, true);
    console.log(`Project paused: ${p.name} (${p.id})`);
    return;
  }

  if (cmd === 'resume') {
    const threadId = strFlag(flags, 'thread');
    if (threadId) {
      const turns = strFlag(flags, 'turns') ? Number.parseInt(strFlag(flags, 'turns')!, 10) : 10;
      const t = await client.resumeThread(threadId, turns, 'human');
      console.log(`Thread resumed: "${t.title}" (${t.turnCount}/${t.maxTurns})`);
      return;
    }
    if (boolFlag(flags, 'global')) {
      await client.setGlobalPaused(false);
      console.log('Global pause lifted.');
      return;
    }
    const projectId = await resolveProjectIdFromClient(client, strFlag(flags, 'project'));
    const p = await client.setProjectPaused(projectId, false);
    console.log(`Project resumed: ${p.name} (${p.id})`);
    return;
  }

  if (cmd === 'export') {
    const projectId = await resolveProjectIdFromClient(client, strFlag(flags, 'project'));
    const md = await client.exportMarkdown(projectId);
    const out = strFlag(flags, 'out');
    if (out) {
      fs.writeFileSync(path.resolve(out), md, 'utf8');
      console.log(`Exported Markdown to ${path.resolve(out)}`);
    } else {
      console.log(md);
    }
    return;
  }

  if (cmd === 'wake-test') {
    const agentName = strFlag(flags, 'agent');
    if (!agentName) throw new Error('Usage: ai-cowork wake-test --agent <name> [--project <path>]');
    const projectId = await resolveProjectIdFromClient(client, strFlag(flags, 'project'));
    const rec = await client.testWakeAgent(projectId, agentName);
    console.log(JSON.stringify(rec, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run "ai-cowork --help" for usage.`);
}

main().catch((err) => {
  console.error(`[ai-cowork] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
