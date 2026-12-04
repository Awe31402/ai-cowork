import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { writeTokenFile } from '../config.js';
import { HubError, HubService } from '../core/hub.js';
import { createCoworkMcpServer, createDirectHubBackend } from '../mcp/server.js';
import type { HubEvent, MessageKind, TaskPriority, TaskStatus, ThreadStatus, WakeConfig } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_PUBLIC_DIR = path.resolve(__dirname, '../web/public');
export const AUTH_COOKIE_NAME = 'ai_cowork_token';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function normalizeHostToken(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(normalizeHostToken(host));
}

function parseHostHeader(
  rawHeader: string | string[] | undefined
): { hostname: string; host: string; port: string } | null {
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s@/?#\\]/.test(trimmed)) return null;
  try {
    const url = new URL(`http://${trimmed}`);
    if (!url.hostname) return null;
    return {
      hostname: normalizeHostToken(url.hostname),
      host: url.host.toLowerCase(),
      port: url.port || '80',
    };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  if (!raw) return {};
  const result: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

interface McpSessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof HubError) {
    sendJson(res, err.statusCode, { error: err.message, code: err.code });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, { error: msg, code: 'INTERNAL_ERROR' });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  const maxSize = 2 * 1024 * 1024;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxSize) {
      throw new HubError('PAYLOAD_TOO_LARGE', 'Request body exceeds 2MB limit.', 413);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HubError('INVALID_JSON', 'JSON body must be an object.', 400);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HubError) throw err;
    throw new HubError('INVALID_JSON', 'Invalid JSON body.', 400);
  }
}

export class HubDaemon {
  readonly hub: HubService;
  private readonly token: string;
  private listenHost: string;
  private server: http.Server | null = null;
  private readonly sseClients = new Set<{ res: ServerResponse; projectId?: string }>();
  private readonly mcpSessions = new Map<string, McpSessionEntry>();
  private unsubscribeHub: (() => void) | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;

  constructor(hub: HubService) {
    this.hub = hub;
    this.token = hub.config.authToken?.trim() || crypto.randomBytes(32).toString('hex');
    this.listenHost = hub.config.host;
  }

  get authToken(): string {
    return this.token;
  }

  get address(): { host: string; port: number; url: string } {
    const addr = this.server?.address();
    if (addr && typeof addr === 'object') {
      const host = this.listenHost;
      const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      return { host, port: addr.port, url: `http://${formattedHost}:${addr.port}` };
    }
    return {
      host: this.listenHost,
      port: this.hub.config.port,
      url: this.hub.config.baseUrl,
    };
  }

  async start(port = this.hub.config.port, host = this.hub.config.host): Promise<void> {
    if (this.server) return;

    this.listenHost = host;
    if (this.hub.config.dbPath !== ':memory:') {
      writeTokenFile(this.hub.config.tokenPath, this.token);
    }

    this.unsubscribeHub = this.hub.onEvent((event) => this.broadcastEvent(event));

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, () => {
        this.server!.off('error', reject);
        resolve();
      });
    });

    this.keepaliveTimer = setInterval(() => {
      for (const client of Array.from(this.sseClients)) {
        try {
          client.res.write(': keepalive\n\n');
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, 20000);
    this.keepaliveTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.unsubscribeHub) {
      this.unsubscribeHub();
      this.unsubscribeHub = null;
    }
    for (const client of Array.from(this.sseClients)) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    for (const entry of Array.from(this.mcpSessions.values())) {
      try {
        await entry.transport.close();
      } catch {
        // ignore
      }
    }
    this.mcpSessions.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private broadcastEvent(event: HubEvent): void {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      if (client.projectId && event.projectId && client.projectId !== event.projectId) {
        continue;
      }
      try {
        client.res.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private getAllowedHostnames(): Set<string> {
    const allowed = new Set<string>(LOOPBACK_HOSTS);
    const normalizedListen = normalizeHostToken(this.listenHost);

    if (normalizedListen === '0.0.0.0' || normalizedListen === '::' || normalizedListen === '') {
      allowed.add(os.hostname().toLowerCase());
      const interfaces = os.networkInterfaces();
      for (const list of Object.values(interfaces)) {
        if (!list) continue;
        for (const iface of list) {
          if (iface.address) {
            allowed.add(normalizeHostToken(iface.address));
          }
        }
      }
    } else {
      allowed.add(normalizedListen);
    }

    if (this.hub.config.allowedHosts) {
      for (const entry of this.hub.config.allowedHosts) {
        const parsed = parseHostHeader(entry);
        if (parsed) {
          allowed.add(parsed.hostname);
        } else if (entry.trim()) {
          allowed.add(normalizeHostToken(entry));
        }
      }
    }

    return allowed;
  }

  private validateHostAndOrigin(req: IncomingMessage): { hostname: string; host: string; port: string } {
    const parsedHost = parseHostHeader(req.headers.host);
    if (!parsedHost || !this.getAllowedHostnames().has(parsedHost.hostname)) {
      throw new HubError('FORBIDDEN_HOST', 'Forbidden Host header.', 403);
    }

    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (origin !== undefined && origin !== '') {
      let originUrl: URL;
      try {
        originUrl = new URL(origin);
      } catch {
        throw new HubError('FORBIDDEN_ORIGIN', 'Cross-origin requests are not allowed.', 403);
      }
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
        throw new HubError('FORBIDDEN_ORIGIN', 'Cross-origin requests are not allowed.', 403);
      }
      const originHostname = normalizeHostToken(originUrl.hostname);
      const originPort = originUrl.port || (originUrl.protocol === 'https:' ? '443' : '80');
      if (originHostname !== parsedHost.hostname || originPort !== parsedHost.port) {
        throw new HubError('FORBIDDEN_ORIGIN', 'Cross-origin requests are not allowed.', 403);
      }
    }

    return parsedHost;
  }

  private extractRequestToken(req: IncomingMessage): string | undefined {
    const authHeader = req.headers.authorization;
    const auth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (auth) {
      const match = auth.match(/^Bearer\s+(.+)$/i);
      if (match?.[1]) {
        return match[1].trim();
      }
    }
    const cookies = parseCookies(req.headers.cookie);
    return cookies[AUTH_COOKIE_NAME];
  }

  private requireAuth(req: IncomingMessage): void {
    const candidate = this.extractRequestToken(req);
    if (!candidate || !timingSafeEqualStr(candidate, this.token)) {
      throw new HubError(
        'UNAUTHORIZED',
        'Authentication required. Provide Authorization: Bearer <token> or a valid session cookie.',
        401
      );
    }
  }

  private requireJsonContentType(req: IncomingMessage): void {
    const ctHeader = req.headers['content-type'];
    const ct = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader) ?? '';
    const mediaType = ct.split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      throw new HubError(
        'UNSUPPORTED_MEDIA_TYPE',
        'Write API requests must set Content-Type: application/json.',
        415
      );
    }
  }

  private makeSessionCookieHeader(): string {
    return `${AUTH_COOKIE_NAME}=${this.token}; HttpOnly; SameSite=Strict; Path=/`;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';

    try {
      const parsedHost = this.validateHostAndOrigin(req);
      const parsedUrl = new URL(req.url ?? '/', `http://${parsedHost.host}`);
      const pathname = parsedUrl.pathname;

      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      // Streamable HTTP MCP endpoint
      if (pathname === '/mcp') {
        this.requireAuth(req);
        await this.handleMcp(req, res);
        return;
      }

      // API routes
      if (pathname.startsWith('/api/')) {
        if (!(method === 'GET' && pathname === '/api/health')) {
          this.requireAuth(req);
        }
        if (WRITE_METHODS.has(method)) {
          this.requireJsonContentType(req);
        }
        await this.handleApi(method, pathname, parsedUrl, req, res);
        return;
      }

      // Static Web Dashboard (read-only)
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: `Method not allowed: ${method}`, code: 'METHOD_NOT_ALLOWED' });
        return;
      }

      if ((pathname === '/' || pathname === '/index.html') && parsedUrl.searchParams.has('token')) {
        const supplied = parsedUrl.searchParams.get('token') ?? '';
        if (!timingSafeEqualStr(supplied, this.token)) {
          throw new HubError('UNAUTHORIZED', 'Invalid dashboard authentication token.', 401);
        }
        res.writeHead(302, {
          Location: '/',
          'Set-Cookie': this.makeSessionCookieHeader(),
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "frame-ancestors 'none'",
        });
        res.end();
        return;
      }

      this.serveStatic(pathname, req, res);
    } catch (err) {
      if (!res.headersSent) {
        sendError(res, err);
      } else {
        res.end();
      }
    }
  }

  private async handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sessionIdHeader = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

    if (sessionId && this.mcpSessions.has(sessionId)) {
      const entry = this.mcpSessions.get(sessionId)!;
      await entry.transport.handleRequest(req, res);
      return;
    }

    if (req.method === 'POST' && !sessionId) {
      const backend = createDirectHubBackend(this.hub);
      const mcpServer = createCoworkMcpServer(backend);
      let assignedId: string | undefined;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => {
          assignedId = crypto.randomUUID();
          return assignedId;
        },
        onsessioninitialized: (sid) => {
          this.mcpSessions.set(sid, { server: mcpServer, transport });
        },
      });

      transport.onclose = () => {
        const sid = transport.sessionId ?? assignedId;
        if (sid) this.mcpSessions.delete(sid);
      };

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }

    sendJson(res, sessionId ? 404 : 400, {
      error: sessionId
        ? `Unknown MCP session: ${sessionId}`
        : 'Missing mcp-session-id header for non-initialization request',
    });
  }

  private async handleApi(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    // GET /api/health
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        version: '0.1.0',
        globalPaused: this.hub.isGlobalPaused(),
        projectsCount: this.hub.listProjects().length,
      });
      return;
    }

    // GET /api/events (SSE)
    if (method === 'GET' && pathname === '/api/events') {
      const projectId = url.searchParams.get('projectId') ?? undefined;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, globalPaused: this.hub.isGlobalPaused() })}\n\n`);
      const client = { res, projectId };
      this.sseClients.add(client);
      req.on('close', () => {
        this.sseClients.delete(client);
      });
      return;
    }

    // POST /api/global/pause
    if (method === 'POST' && pathname === '/api/global/pause') {
      const body = await readJsonBody(req);
      const paused = this.hub.setGlobalPaused(Boolean(body.paused));
      sendJson(res, 200, { globalPaused: paused });
      return;
    }

    // GET /api/projects
    if (method === 'GET' && pathname === '/api/projects') {
      sendJson(res, 200, {
        globalPaused: this.hub.isGlobalPaused(),
        projects: this.hub.listProjects(),
      });
      return;
    }

    // POST /api/projects
    if (method === 'POST' && pathname === '/api/projects') {
      const body = await readJsonBody(req);
      if (typeof body.rootPath !== 'string' || !body.rootPath.trim()) {
        throw new HubError('INVALID_INPUT', 'rootPath is required.');
      }
      const project = this.hub.ensureProject({
        rootPath: body.rootPath,
        name: typeof body.name === 'string' ? body.name : undefined,
        defaultMaxTurns:
          typeof body.defaultMaxTurns === 'number' ? body.defaultMaxTurns : undefined,
      });
      sendJson(res, 201, { project });
      return;
    }

    // POST /api/agents/register
    if (method === 'POST' && pathname === '/api/agents/register') {
      const body = await readJsonBody(req);
      if (typeof body.name !== 'string' || !body.name.trim()) {
        throw new HubError('INVALID_INPUT', 'name is required.');
      }
      const result = this.hub.registerAgent({
        projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
        projectPath: typeof body.projectPath === 'string' ? body.projectPath : undefined,
        projectName: typeof body.projectName === 'string' ? body.projectName : undefined,
        name: body.name,
        provider: body.provider as 'antigravity' | 'claude' | 'human' | 'other' | undefined,
        role: typeof body.role === 'string' ? body.role : undefined,
        branch: body.branch === null || typeof body.branch === 'string' ? body.branch : undefined,
        worktree:
          body.worktree === null || typeof body.worktree === 'string' ? body.worktree : undefined,
        wakeConfig: body.wakeConfig as WakeConfig | undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    // Match /api/projects/:projectId/...
    const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)(\/.*)?$/);
    if (projectMatch) {
      const projectId = decodeURIComponent(projectMatch[1]);
      const sub = projectMatch[2] ?? '';

      // GET /api/projects/:id/snapshot
      if (method === 'GET' && sub === '/snapshot') {
        sendJson(res, 200, this.hub.getProjectSnapshot(projectId));
        return;
      }

      // GET /api/projects/:id/export
      if (method === 'GET' && sub === '/export') {
        const md = this.hub.exportProjectMarkdown(projectId);
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Length': Buffer.byteLength(md),
        });
        res.end(md);
        return;
      }

      // POST /api/projects/:id/pause
      if (method === 'POST' && sub === '/pause') {
        const body = await readJsonBody(req);
        const project = this.hub.setProjectPaused(projectId, Boolean(body.paused));
        sendJson(res, 200, { project });
        return;
      }

      // GET /api/projects/:id/threads
      if (method === 'GET' && sub === '/threads') {
        const channelName = url.searchParams.get('channelName') ?? undefined;
        const status = (url.searchParams.get('status') ?? undefined) as ThreadStatus | undefined;
        sendJson(res, 200, { threads: this.hub.listThreads(projectId, { channelName, status }) });
        return;
      }

      // POST /api/projects/:id/messages
      if (method === 'POST' && sub === '/messages') {
        const body = await readJsonBody(req);
        if (typeof body.fromAgent !== 'string' || typeof body.body !== 'string') {
          throw new HubError('INVALID_INPUT', 'fromAgent and body are required.');
        }
        const resObj = this.hub.postMessage({
          projectId,
          fromAgent: body.fromAgent,
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          channelName: typeof body.channelName === 'string' ? body.channelName : undefined,
          threadTitle: typeof body.threadTitle === 'string' ? body.threadTitle : undefined,
          toAgents: Array.isArray(body.toAgents) ? body.toAgents.map(String) : undefined,
          kind: body.kind as MessageKind | undefined,
          body: body.body,
          metadata:
            body.metadata && typeof body.metadata === 'object'
              ? (body.metadata as Record<string, unknown>)
              : null,
        });
        sendJson(res, 201, resObj);
        return;
      }

      // POST /api/projects/:id/inbox
      if (method === 'POST' && sub === '/inbox') {
        const body = await readJsonBody(req);
        if (typeof body.agentName !== 'string') {
          throw new HubError('INVALID_INPUT', 'agentName is required.');
        }
        const messages = this.hub.checkInbox(projectId, body.agentName, {
          markRead: typeof body.markRead === 'boolean' ? body.markRead : undefined,
          includeAck: typeof body.includeAck === 'boolean' ? body.includeAck : undefined,
          limit: typeof body.limit === 'number' ? body.limit : undefined,
        });
        sendJson(res, 200, { messages });
        return;
      }

      // POST /api/projects/:id/wait
      if (method === 'POST' && sub === '/wait') {
        const body = await readJsonBody(req);
        if (typeof body.agentName !== 'string') {
          throw new HubError('INVALID_INPUT', 'agentName is required.');
        }
        const result = await this.hub.waitForMessage(projectId, body.agentName, {
          timeoutSeconds:
            typeof body.timeoutSeconds === 'number' ? body.timeoutSeconds : undefined,
          includeAck: typeof body.includeAck === 'boolean' ? body.includeAck : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      // GET /api/projects/:id/tasks
      if (method === 'GET' && sub === '/tasks') {
        const status = (url.searchParams.get('status') ?? undefined) as TaskStatus | undefined;
        const assignee = url.searchParams.get('assignee') ?? undefined;
        sendJson(res, 200, { tasks: this.hub.listTasks(projectId, { status, assignee }) });
        return;
      }

      // POST /api/projects/:id/tasks
      if (method === 'POST' && sub === '/tasks') {
        const body = await readJsonBody(req);
        if (typeof body.title !== 'string' || typeof body.createdBy !== 'string') {
          throw new HubError('INVALID_INPUT', 'title and createdBy are required.');
        }
        const task = this.hub.createTask({
          projectId,
          title: body.title,
          description: typeof body.description === 'string' ? body.description : undefined,
          status: body.status as TaskStatus | undefined,
          priority: body.priority as TaskPriority | undefined,
          assignee:
            body.assignee === null || typeof body.assignee === 'string'
              ? body.assignee
              : undefined,
          reviewer:
            body.reviewer === null || typeof body.reviewer === 'string'
              ? body.reviewer
              : undefined,
          branch:
            body.branch === null || typeof body.branch === 'string' ? body.branch : undefined,
          worktree:
            body.worktree === null || typeof body.worktree === 'string'
              ? body.worktree
              : undefined,
          threadId:
            body.threadId === null || typeof body.threadId === 'string'
              ? body.threadId
              : undefined,
          createdBy: body.createdBy,
        });
        sendJson(res, 201, { task });
        return;
      }

      // GET /api/projects/:id/whiteboard
      if (method === 'GET' && sub === '/whiteboard') {
        sendJson(res, 200, { entries: this.hub.listWhiteboard(projectId) });
        return;
      }

      // PUT /api/projects/:id/whiteboard
      if (method === 'PUT' && sub === '/whiteboard') {
        const body = await readJsonBody(req);
        if (
          typeof body.key !== 'string' ||
          typeof body.content !== 'string' ||
          typeof body.updatedBy !== 'string'
        ) {
          throw new HubError('INVALID_INPUT', 'key, content, and updatedBy are required.');
        }
        const entry = this.hub.upsertWhiteboard({
          projectId,
          key: body.key,
          title: typeof body.title === 'string' ? body.title : undefined,
          content: body.content,
          expectedVersion:
            typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
          updatedBy: body.updatedBy,
        });
        sendJson(res, 200, { entry });
        return;
      }

      // GET /api/projects/:id/claims
      if (method === 'GET' && sub === '/claims') {
        sendJson(res, 200, { claims: this.hub.listClaims(projectId) });
        return;
      }

      // POST /api/projects/:id/claims
      if (method === 'POST' && sub === '/claims') {
        const body = await readJsonBody(req);
        if (typeof body.agentName !== 'string' || !Array.isArray(body.paths)) {
          throw new HubError('INVALID_INPUT', 'agentName and paths[] are required.');
        }
        const result = this.hub.claimPaths({
          projectId,
          agentName: body.agentName,
          paths: body.paths.map(String),
          taskId:
            body.taskId === null || typeof body.taskId === 'string' ? body.taskId : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          ttlSeconds: typeof body.ttlSeconds === 'number' ? body.ttlSeconds : undefined,
          force: typeof body.force === 'boolean' ? body.force : undefined,
        });
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      // POST /api/projects/:id/claims/release
      if (method === 'POST' && sub === '/claims/release') {
        const body = await readJsonBody(req);
        const result = this.hub.releasePaths({
          projectId,
          agentName: typeof body.agentName === 'string' ? body.agentName : undefined,
          paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
          claimId: typeof body.claimId === 'string' ? body.claimId : undefined,
          releaseAll: typeof body.releaseAll === 'boolean' ? body.releaseAll : undefined,
          force: typeof body.force === 'boolean' ? body.force : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      // PUT /api/projects/:id/agents/:agentName/wake
      const wakeMatch = sub.match(/^\/agents\/([^/]+)\/wake$/);
      if (method === 'PUT' && wakeMatch) {
        const agentName = decodeURIComponent(wakeMatch[1]);
        const body = await readJsonBody(req);
        const agent = this.hub.setAgentWakeConfig(
          projectId,
          agentName,
          body.wakeConfig as WakeConfig
        );
        sendJson(res, 200, { agent });
        return;
      }

      // POST /api/projects/:id/agents/:agentName/wake-test
      const wakeTestMatch = sub.match(/^\/agents\/([^/]+)\/wake-test$/);
      if (method === 'POST' && wakeTestMatch) {
        const agentName = decodeURIComponent(wakeTestMatch[1]);
        const record = await this.hub.testWakeAgent(projectId, agentName);
        sendJson(res, 200, { record });
        return;
      }
    }

    // Match /api/threads/:threadId/...
    const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)(\/.*)?$/);
    if (threadMatch) {
      const threadId = decodeURIComponent(threadMatch[1]);
      const sub = threadMatch[2] ?? '';

      if (method === 'GET' && sub === '/messages') {
        const afterSeq = url.searchParams.get('afterSeq')
          ? Number.parseInt(url.searchParams.get('afterSeq')!, 10)
          : 0;
        const limit = url.searchParams.get('limit')
          ? Number.parseInt(url.searchParams.get('limit')!, 10)
          : 100;
        sendJson(res, 200, {
          thread: this.hub.getThread(threadId),
          messages: this.hub.listThreadMessages(threadId, { afterSeq, limit }),
        });
        return;
      }

      if (method === 'POST' && sub === '/resume') {
        const body = await readJsonBody(req);
        const extraTurns = typeof body.extraTurns === 'number' ? body.extraTurns : 10;
        const resumedBy = typeof body.resumedBy === 'string' ? body.resumedBy : 'human';
        const thread = this.hub.resumeThread(threadId, extraTurns, resumedBy);
        sendJson(res, 200, { thread });
        return;
      }

      if (method === 'POST' && sub === '/resolve') {
        const body = await readJsonBody(req);
        const resolvedBy = typeof body.resolvedBy === 'string' ? body.resolvedBy : 'human';
        const thread = this.hub.resolveThread(threadId, resolvedBy);
        sendJson(res, 200, { thread });
        return;
      }
    }

    // Match /api/tasks/:taskId
    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && method === 'PATCH') {
      const taskId = decodeURIComponent(taskMatch[1]);
      const body = await readJsonBody(req);
      const task = this.hub.updateTask(taskId, body as Parameters<HubService['updateTask']>[1]);
      sendJson(res, 200, { task });
      return;
    }

    sendJson(res, 404, { error: `Not found: ${method} ${pathname}`, code: 'NOT_FOUND' });
  }

  private serveStatic(pathname: string, req: IncomingMessage, res: ServerResponse): void {
    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    const resolved = path.resolve(WEB_PUBLIC_DIR, `.${cleanPath}`);
    if (resolved !== WEB_PUBLIC_DIR && !resolved.startsWith(`${WEB_PUBLIC_DIR}${path.sep}`)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    const secFetchSiteHeader = req.headers['sec-fetch-site'];
    const secFetchSite = Array.isArray(secFetchSiteHeader)
      ? secFetchSiteHeader[0]
      : secFetchSiteHeader;
    const shouldIssueLoopbackCookie =
      (cleanPath === '/index.html' || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) &&
      isLoopbackHost(this.listenHost) &&
      secFetchSite !== 'cross-site';

    const baseHeaders: Record<string, string> = {
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "frame-ancestors 'none'",
    };
    if (shouldIssueLoopbackCookie) {
      baseHeaders['Set-Cookie'] = this.makeSessionCookieHeader();
    }

    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      const fallback = path.join(WEB_PUBLIC_DIR, 'index.html');
      if (fs.existsSync(fallback)) {
        const content = fs.readFileSync(fallback);
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(content);
        return;
      }
      sendJson(res, 404, { error: 'Dashboard assets not found' });
      return;
    }
    const ext = path.extname(resolved);
    const content = fs.readFileSync(resolved);
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  }
}
