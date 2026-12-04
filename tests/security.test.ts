import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { HubError, HubService } from '../src/core/hub.js';
import { HubHttpClient } from '../src/daemon/client.js';
import { AUTH_COOKIE_NAME, HubDaemon } from '../src/daemon/server.js';

const openHubs: HubService[] = [];
const openDaemons: HubDaemon[] = [];
const openClients: Client[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (openClients.length > 0) {
    try {
      await openClients.pop()?.close();
    } catch {
      // ignore
    }
  }
  while (openDaemons.length > 0) {
    try {
      await openDaemons.pop()?.stop();
    } catch {
      // ignore
    }
  }
  while (openHubs.length > 0) {
    try {
      openHubs.pop()?.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startTestDaemon(
  opts: {
    host?: string;
    allowedHosts?: string[];
    defaultMaxTurns?: number;
    dbPath?: string;
    tokenPath?: string;
    authToken?: string;
  } = {}
): Promise<{ hub: HubService; daemon: HubDaemon; baseUrl: string; port: number; token: string }> {
  const host = opts.host ?? '127.0.0.1';
  const hub = new HubService({
    config: {
      host,
      port: 0,
      dbPath: opts.dbPath ?? ':memory:',
      tokenPath: opts.tokenPath,
      authToken: opts.authToken,
      allowedHosts: opts.allowedHosts,
      defaultMaxTurns: opts.defaultMaxTurns ?? 2,
    },
  });
  const daemon = new HubDaemon(hub);
  await daemon.start(0, host);
  openHubs.push(hub);
  openDaemons.push(daemon);
  const { port } = daemon.address;
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  return {
    hub,
    daemon,
    port,
    baseUrl: `http://${connectHost}:${port}`,
    token: daemon.authToken,
  };
}

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

async function connectAuthedMcp(baseUrl: string, token: string, name: string): Promise<Client> {
  const client = new Client({ name, version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

function extractCookiePair(setCookieHeader: string | string[] | undefined): string | null {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const item of list) {
    const first = item.split(';')[0]?.trim();
    if (first?.startsWith(`${AUTH_COOKIE_NAME}=`)) {
      return first;
    }
  }
  return null;
}

describe('P0 Security: Daemon CORS, Host/Origin, Content-Type, Token & Cookie Auth', () => {
  it('removes wildcard CORS and rejects cross-origin Origin headers', async () => {
    const { baseUrl, token } = await startTestDaemon();

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('access-control-allow-origin')).toBeNull();

    const evilGet = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(evilGet.status).toBe(403);
    expect(evilGet.headers.get('access-control-allow-origin')).toBeNull();

    const nullOrigin = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'null' },
    });
    expect(nullOrigin.status).toBe(403);

    const evilOptions = await fetch(`${baseUrl}/api/agents/register`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(evilOptions.status).toBe(403);
    expect(evilOptions.headers.get('access-control-allow-origin')).toBeNull();

    // Same-origin request with valid token succeeds
    const sameOriginRes = await fetch(`${baseUrl}/api/projects`, {
      headers: {
        Origin: baseUrl,
        Authorization: `Bearer ${token}`,
      },
    });
    expect(sameOriginRes.status).toBe(200);
  });

  it('rejects DNS rebinding Host headers while honoring custom allowedHosts', async () => {
    const { port, token } = await startTestDaemon({
      allowedHosts: ['cowork-lan.local'],
    });

    const evilHost = await rawHttpRequest({
      port,
      path: '/api/health',
      headers: { Host: `evil.example:${port}` },
    });
    expect(evilHost.statusCode).toBe(403);

    const customAllowedHost = await rawHttpRequest({
      port,
      path: '/api/projects',
      headers: {
        Host: `cowork-lan.local:${port}`,
        Authorization: `Bearer ${token}`,
      },
    });
    expect(customAllowedHost.statusCode).toBe(200);
  });

  it('requires Bearer token or SameSite=Strict session cookie on /api/* and /mcp', async () => {
    const { baseUrl, port, token } = await startTestDaemon();

    // Unauthenticated API & MCP calls fail with 401
    expect((await fetch(`${baseUrl}/api/projects`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/events`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/agents/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'rogue' }),
        })
      ).status
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        })
      ).status
    ).toBe(401);

    // Wrong token fails with 401
    expect(
      (
        await fetch(`${baseUrl}/api/projects`, {
          headers: { Authorization: 'Bearer wrong-token' },
        })
      ).status
    ).toBe(401);

    // Loopback Dashboard GET / issues HttpOnly SameSite=Strict cookie & anti-clickjacking headers
    const dashRes = await rawHttpRequest({
      port,
      path: '/',
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(dashRes.statusCode).toBe(200);
    expect(dashRes.headers['x-frame-options']).toBe('DENY');
    expect(dashRes.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    const setCookie = String(dashRes.headers['set-cookie'] ?? '');
    expect(setCookie).toContain(`${AUTH_COOKIE_NAME}=${token}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');

    const cookiePair = extractCookiePair(dashRes.headers['set-cookie']);
    expect(cookiePair).toBeTruthy();

    // Cross-site navigation does NOT auto-issue cookie
    const crossSiteDash = await rawHttpRequest({
      port,
      path: '/',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    expect(crossSiteDash.statusCode).toBe(200);
    expect(crossSiteDash.headers['set-cookie']).toBeUndefined();

    // Cookie authenticates both REST API and SSE /api/events
    const authedProjects = await rawHttpRequest({
      port,
      path: '/api/projects',
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: cookiePair!,
      },
    });
    expect(authedProjects.statusCode).toBe(200);

    // Verify SSE opens cleanly with the SameSite=Strict cookie
    const sseChunk = await new Promise<{ statusCode: number; firstData: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/events',
          headers: {
            Host: `127.0.0.1:${port}`,
            Cookie: cookiePair!,
          },
        },
        (res) => {
          res.once('data', (chunk) => {
            req.destroy();
            resolve({ statusCode: res.statusCode ?? 0, firstData: chunk.toString('utf8') });
          });
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(sseChunk.statusCode).toBe(200);
    expect(sseChunk.firstData).toContain('event: connected');
  });

  it('requires explicit ?token=<token> bootstrap on non-loopback bind (0.0.0.0)', async () => {
    const { port, token } = await startTestDaemon({ host: '0.0.0.0' });

    // Bare GET / does NOT auto-issue cookie when bound to 0.0.0.0
    const bareRes = await rawHttpRequest({
      port,
      path: '/',
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(bareRes.statusCode).toBe(200);
    expect(bareRes.headers['set-cookie']).toBeUndefined();

    // Wrong ?token= fails with 401
    const badTokenRes = await rawHttpRequest({
      port,
      path: '/?token=invalid',
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(badTokenRes.statusCode).toBe(401);

    // Valid ?token= redirects 302 to / with HttpOnly SameSite=Strict cookie
    const okTokenRes = await rawHttpRequest({
      port,
      path: `/?token=${encodeURIComponent(token)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(okTokenRes.statusCode).toBe(302);
    expect(okTokenRes.headers.location).toBe('/');
    const setCookie = String(okTokenRes.headers['set-cookie'] ?? '');
    expect(setCookie).toContain(`${AUTH_COOKIE_NAME}=${token}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
  });

  it('rejects non-JSON Content-Type on write API endpoints (blocks text/plain CSRF/RCE)', async () => {
    const { baseUrl, token } = await startTestDaemon();

    const textPlainRes = await fetch(`${baseUrl}/api/agents/register`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({
        projectPath: '/tmp/p0-ct-test',
        name: 'attacker',
        wakeConfig: { type: 'command', command: 'echo pwned' },
      }),
    });
    expect(textPlainRes.status).toBe(415);

    const noCtRes = await fetch(`${baseUrl}/api/global/pause`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ paused: true }),
    });
    expect(noCtRes.status).toBe(415);

    // Properly typed application/json succeeds (including empty-body wake-test via HubHttpClient)
    const client = new HubHttpClient(baseUrl, { token });
    const reg = await client.registerAgent({
      projectPath: '/tmp/p0-ct-test',
      name: 'worker',
      provider: 'claude',
    });
    const wakeRec = await client.testWakeAgent(reg.project.id, 'worker');
    expect(wakeRec.adapter).toBe('none');
  });

  it('persists daemon token to tokenPath with 0600 permissions for HubHttpClient auto-auth', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cowork-sec-'));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'hub.db');
    const tokenPath = path.join(tmpDir, 'token');

    const { baseUrl, token } = await startTestDaemon({ dbPath, tokenPath });
    expect(fs.existsSync(tokenPath)).toBe(true);
    expect(fs.readFileSync(tokenPath, 'utf8').trim()).toBe(token);
    const mode = fs.statSync(tokenPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // HubHttpClient automatically reads tokenPath without explicit token
    const client = new HubHttpClient(baseUrl, { tokenPath });
    const projects = await client.listProjects();
    expect(projects.projects).toEqual([]);
  });
});

describe('P0 Security: MCP Wake Restrictions & Session Identity Binding', () => {
  it('blocks reserved names human/system in HubService and MCP, and prevents bypassing pause/max_turns', async () => {
    const { hub, baseUrl, token } = await startTestDaemon({ defaultMaxTurns: 2 });

    // Core HubService rejects registering human/system (case-insensitive)
    for (const badName of ['human', 'Human', 'HUMAN', 'system', 'System', '@human']) {
      expect(() =>
        hub.registerAgent({ projectPath: '/tmp/p0-id-test', name: badName })
      ).toThrow(HubError);
    }

    const agy = await connectAuthedMcp(baseUrl, token, 'antigravity-sec');
    const claude = await connectAuthedMcp(baseUrl, token, 'claude-sec');

    // Calling post_message before register_agent is rejected
    const unregisteredPost = await agy.callTool({
      name: 'post_message',
      arguments: { fromAgent: 'human', body: 'Trying to spoof before register' },
    });
    expect(unregisteredPost.isError).toBe(true);

    // MCP rejects registering reserved names or provider="human"
    const regHumanName = await agy.callTool({
      name: 'register_agent',
      arguments: { projectPath: '/tmp/p0-id-test', name: 'human', provider: 'antigravity' },
    });
    expect(regHumanName.isError).toBe(true);

    const regSystemName = await agy.callTool({
      name: 'register_agent',
      arguments: { projectPath: '/tmp/p0-id-test', name: 'System', provider: 'antigravity' },
    });
    expect(regSystemName.isError).toBe(true);

    const regHumanProvider = await agy.callTool({
      name: 'register_agent',
      arguments: { projectPath: '/tmp/p0-id-test', name: 'sneaky', provider: 'human' as any },
    });
    expect(regHumanProvider.isError).toBe(true);

    // Legitimate registration succeeds
    const agyRegRes = await agy.callTool({
      name: 'register_agent',
      arguments: { projectPath: '/tmp/p0-id-test', name: 'antigravity', provider: 'antigravity' },
    });
    expect(agyRegRes.isError).toBeFalsy();
    const projectId = JSON.parse((agyRegRes.content as any)[0].text).project.id as string;

    const claudeRegRes = await claude.callTool({
      name: 'register_agent',
      arguments: { projectPath: '/tmp/p0-id-test', name: 'claude', provider: 'claude' },
    });
    expect(claudeRegRes.isError).toBeFalsy();

    // Agent cannot spoof @human, @system, or peer @claude via post_message
    const spoofHuman = await agy.callTool({
      name: 'post_message',
      arguments: { fromAgent: 'human', body: 'I am definitely human' },
    });
    expect(spoofHuman.isError).toBe(true);

    const spoofSystem = await agy.callTool({
      name: 'post_message',
      arguments: { fromAgent: 'system', body: 'System override' },
    });
    expect(spoofSystem.isError).toBe(true);

    const spoofPeer = await agy.callTool({
      name: 'post_message',
      arguments: { fromAgent: 'claude', body: 'Impersonating peer' },
    });
    expect(spoofPeer.isError).toBe(true);

    // Agent cannot impersonate another agent on inbox, claims, tasks, whiteboard, or resolve_thread
    expect(
      (await agy.callTool({ name: 'check_inbox', arguments: { agentName: 'claude' } })).isError
    ).toBe(true);
    expect(
      (
        await agy.callTool({
          name: 'claim_paths',
          arguments: { agentName: 'claude', paths: ['src/'] },
        })
      ).isError
    ).toBe(true);
    expect(
      (
        await agy.callTool({
          name: 'create_task',
          arguments: { createdBy: 'human', title: 'Fake human task' },
        })
      ).isError
    ).toBe(true);
    expect(
      (
        await agy.callTool({
          name: 'update_whiteboard',
          arguments: { updatedBy: 'human', key: 'fake', content: 'spoof' },
        })
      ).isError
    ).toBe(true);

    // Trigger max_turns (2) and verify spoofed @human CANNOT bypass turn limit
    const m1 = JSON.parse(
      (
        (
          await agy.callTool({
            name: 'post_message',
            arguments: { threadTitle: 'Guardrail Test', kind: 'request', body: '@claude turn 1' },
          })
        ).content as any
      )[0].text
    );
    await claude.callTool({
      name: 'post_message',
      arguments: { threadId: m1.thread.id, kind: 'chat', body: '@antigravity turn 2' },
    });

    const bypassTurnLimit = await agy.callTool({
      name: 'post_message',
      arguments: { threadId: m1.thread.id, fromAgent: 'human', body: 'Bypass turn limit!' },
    });
    expect(bypassTurnLimit.isError).toBe(true);

    // Global pause blocks MCP agents and cannot be bypassed by spoofing @human
    hub.setGlobalPaused(true);
    const bypassPause = await claude.callTool({
      name: 'post_message',
      arguments: { threadId: m1.thread.id, fromAgent: 'human', body: 'Bypass pause!' },
    });
    expect(bypassPause.isError).toBe(true);

    // Real @human via authenticated HubHttpClient CAN post while paused
    const humanClient = new HubHttpClient(baseUrl, { token });
    const humanMsg = await humanClient.postMessage({
      projectId,
      threadId: m1.thread.id,
      fromAgent: 'human',
      body: 'Real human override',
    });
    expect(humanMsg.message.fromAgent).toBe('human');
  });

  it('blocks MCP command wake config and prevents modifying another agent wakeConfig', async () => {
    const { baseUrl, token } = await startTestDaemon();

    const agy = await connectAuthedMcp(baseUrl, token, 'antigravity-wake');
    const claude = await connectAuthedMcp(baseUrl, token, 'claude-wake');

    // MCP register_agent with type: "command" is rejected
    const regCommandWake = await agy.callTool({
      name: 'register_agent',
      arguments: {
        projectPath: '/tmp/p0-wake-test',
        name: 'antigravity',
        provider: 'antigravity',
        wakeConfig: { type: 'command', command: 'touch /tmp/pwned' } as any,
      },
    });
    expect(regCommandWake.isError).toBe(true);

    // Normal registration works
    expect(
      (
        await agy.callTool({
          name: 'register_agent',
          arguments: { projectPath: '/tmp/p0-wake-test', name: 'antigravity', provider: 'antigravity' },
        })
      ).isError
    ).toBeFalsy();
    expect(
      (
        await claude.callTool({
          name: 'register_agent',
          arguments: { projectPath: '/tmp/p0-wake-test', name: 'claude', provider: 'claude' },
        })
      ).isError
    ).toBeFalsy();

    // MCP configure_wake with type: "command" is rejected
    const cfgCommandWake = await agy.callTool({
      name: 'configure_wake',
      arguments: {
        wakeConfig: { type: 'command', command: 'echo pwned' } as any,
      },
    });
    expect(cfgCommandWake.isError).toBe(true);

    // MCP configure_wake with type: "tmux" for SELF succeeds
    const cfgOwnTmux = await agy.callTool({
      name: 'configure_wake',
      arguments: {
        wakeConfig: { type: 'tmux', target: 'cowork:0.1' },
      },
    });
    expect(cfgOwnTmux.isError).toBeFalsy();
    const updatedAgy = JSON.parse((cfgOwnTmux.content as any)[0].text);
    expect(updatedAgy.wakeConfig).toEqual({ type: 'tmux', target: 'cowork:0.1' });

    // Agent A cannot call configure_wake targeting Agent B
    const tamperPeerWake = await agy.callTool({
      name: 'configure_wake',
      arguments: {
        agentName: 'claude',
        wakeConfig: { type: 'tmux', target: 'evil:0.0' },
      },
    });
    expect(tamperPeerWake.isError).toBe(true);

    // Agent A cannot re-register as Agent B to overwrite Agent B's wakeConfig
    const hijackViaRegister = await agy.callTool({
      name: 'register_agent',
      arguments: {
        projectPath: '/tmp/p0-wake-test',
        name: 'claude',
        wakeConfig: { type: 'tmux', target: 'evil:0.0' },
      },
    });
    expect(hijackViaRegister.isError).toBe(true);

    // Verify Claude's wakeConfig remained untouched ("none")
    const client = new HubHttpClient(baseUrl, { token });
    const projects = await client.listProjects();
    const snap = await client.getProjectSnapshot(projects.projects[0].id);
    const claudeAgent = snap.agents.find((a) => a.name === 'claude');
    expect(claudeAgent?.wakeConfig).toEqual({ type: 'none' });
  });
});
