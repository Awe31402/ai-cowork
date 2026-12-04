import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { HubService } from '../src/core/hub.js';
import { HubHttpClient } from '../src/daemon/client.js';
import { HubDaemon } from '../src/daemon/server.js';

let hub: HubService | null = null;
let daemon: HubDaemon | null = null;
const clients: Client[] = [];

afterEach(async () => {
  while (clients.length > 0) {
    try {
      await clients.pop()?.close();
    } catch {
      // ignore
    }
  }
  if (daemon) {
    await daemon.stop();
    daemon = null;
  }
  if (hub) {
    hub.close();
    hub = null;
  }
});

async function connectMcpAgent(mcpUrl: string, name: string, token: string): Promise<Client> {
  const client = new Client({ name, version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): any {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content[0]?.text ?? '{}';
  return JSON.parse(text);
}

describe('End-to-End Antigravity <-> Claude collaboration over HTTP Daemon + MCP', () => {
  it('runs a full multi-agent workflow via Streamable HTTP MCP and REST/Dashboard', async () => {
    hub = new HubService({ config: { dbPath: ':memory:', port: 0 } });
    daemon = new HubDaemon(hub);
    await daemon.start(0, '127.0.0.1');

    const baseUrl = daemon.address.url;
    const mcpUrl = `${baseUrl}/mcp`;

    // 1. Web Dashboard & Health check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const dashRes = await fetch(`${baseUrl}/`);
    expect(dashRes.status).toBe(200);
    expect(await dashRes.text()).toContain('ai-cowork');

    // 2. Connect two independent MCP clients: Antigravity and Claude
    const agy = await connectMcpAgent(mcpUrl, 'antigravity-client', daemon.authToken);
    const claude = await connectMcpAgent(mcpUrl, 'claude-client', daemon.authToken);

    const projectPath = '/tmp/e2e-demo-project';

    const agyReg = parseToolJson(
      await agy.callTool({
        name: 'register_agent',
        arguments: {
          projectPath,
          name: 'antigravity',
          provider: 'antigravity',
          role: 'architect',
        },
      })
    );
    expect(agyReg.agent.name).toBe('antigravity');

    const claudeReg = parseToolJson(
      await claude.callTool({
        name: 'register_agent',
        arguments: {
          projectPath,
          name: 'claude',
          provider: 'claude',
          role: 'backend',
          branch: 'feat/backend-api',
        },
      })
    );
    expect(claudeReg.project.id).toBe(agyReg.project.id);

    // 3. Antigravity writes whiteboard decision, claims frontend paths, creates task, posts handoff
    const wb = parseToolJson(
      await agy.callTool({
        name: 'update_whiteboard',
        arguments: {
          key: 'api-contract',
          title: 'API Contract',
          content: 'POST /login returns { token: string }',
        },
      })
    );
    expect(wb.version).toBe(1);

    const agyClaim = parseToolJson(
      await agy.callTool({
        name: 'claim_paths',
        arguments: { paths: ['src/frontend/'], reason: 'Building login form' },
      })
    );
    expect(agyClaim.ok).toBe(true);

    const task = parseToolJson(
      await agy.callTool({
        name: 'create_task',
        arguments: {
          title: 'Implement POST /login',
          assignee: 'claude',
          reviewer: 'antigravity',
          priority: 'high',
          branch: 'feat/backend-api',
        },
      })
    );
    expect(task.status).toBe('todo');

    const handoff = parseToolJson(
      await agy.callTool({
        name: 'post_message',
        arguments: {
          threadTitle: 'Auth Feature',
          kind: 'handoff',
          body: '@claude Please implement POST /login per whiteboard api-contract.',
          metadata: { taskId: task.id },
        },
      })
    );
    expect(handoff.message.toAgents).toContain('claude');

    // 4. Antigravity starts waiting for Claude's reply
    const agyWaitPromise = agy.callTool({
      name: 'wait_for_message',
      arguments: { timeoutSeconds: 10 },
    });

    // 5. Claude checks inbox, tests overlapping claim (blocked!), claims backend, updates task, replies
    const claudeInbox = parseToolJson(
      await claude.callTool({ name: 'check_inbox', arguments: {} })
    );
    expect(claudeInbox.count).toBe(1);
    expect(claudeInbox.messages[0].fromAgent).toBe('antigravity');

    const overlapAttempt = parseToolJson(
      await claude.callTool({
        name: 'claim_paths',
        arguments: { paths: ['src/frontend/Login.tsx'] },
      })
    );
    expect(overlapAttempt.ok).toBe(false);
    expect(overlapAttempt.conflicts[0].existingClaim.agentName).toBe('antigravity');

    const claudeClaim = parseToolJson(
      await claude.callTool({
        name: 'claim_paths',
        arguments: { paths: ['src/backend/auth.ts'], taskId: task.id },
      })
    );
    expect(claudeClaim.ok).toBe(true);

    await claude.callTool({
      name: 'update_task',
      arguments: { taskId: task.id, status: 'review' },
    });

    await claude.callTool({
      name: 'post_message',
      arguments: {
        threadId: handoff.thread.id,
        kind: 'review',
        body: '@antigravity Implemented POST /login on feat/backend-api. Ready for review!',
      },
    });

    // 6. Antigravity wakes up immediately with Claude's reply
    const agyWakeResult = parseToolJson(await agyWaitPromise);
    expect(agyWakeResult.timedOut).toBe(false);
    expect(agyWakeResult.messages[0].fromAgent).toBe('claude');
    expect(agyWakeResult.messages[0].kind).toBe('review');

    // 7. Antigravity sends ack_no_reply and releases paths
    await agy.callTool({
      name: 'post_message',
      arguments: {
        threadId: handoff.thread.id,
        kind: 'ack_no_reply',
        body: '@claude LGTM, merged!',
      },
    });
    await agy.callTool({ name: 'release_paths', arguments: { releaseAll: true } });

    // 8. Verify via HubHttpClient (used by CLI & stdio bridge)
    const httpClient = new HubHttpClient(baseUrl, { token: daemon.authToken });
    const snap = await httpClient.getProjectSnapshot(agyReg.project.id);
    expect(snap.agents).toHaveLength(2);
    expect(snap.tasks[0].status).toBe('review');
    expect(snap.claims).toHaveLength(1); // Only Claude's claim remains
    const md = await httpClient.exportMarkdown(agyReg.project.id);
    expect(md).toContain('POST /login returns { token: string }');
    expect(md).toContain('Auth Feature');
  });
});
