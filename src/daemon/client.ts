import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, readTokenFile, type HubConfig } from '../config.js';
import type { HubBackend } from '../mcp/backend.js';
import type {
  Agent,
  InboxMessage,
  Message,
  PathClaim,
  PathConflict,
  Project,
  ProjectSnapshot,
  Task,
  Thread,
  WaitResult,
  WakeConfig,
  WakeRecord,
  WhiteboardEntry,
} from '../types.js';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface HubHttpClientOptions {
  token?: string;
  tokenPath?: string;
}

export class HubHttpClient implements HubBackend {
  readonly baseUrl: string;
  private readonly explicitToken?: string;
  private readonly tokenPath: string;
  private cachedToken?: string;

  constructor(baseUrl?: string, opts: HubHttpClientOptions = {}) {
    const cfg = loadConfig();
    this.baseUrl = (baseUrl ?? cfg.baseUrl).replace(/\/+$/, '');
    this.explicitToken = opts.token ?? cfg.authToken;
    this.tokenPath = opts.tokenPath ?? cfg.tokenPath;
  }

  private getToken(forceReload = false): string | undefined {
    if (this.explicitToken) return this.explicitToken;
    if (!forceReload && this.cachedToken) return this.cachedToken;
    this.cachedToken = readTokenFile(this.tokenPath);
    return this.cachedToken;
  }

  private buildHeaders(method: string, hasBody: boolean, forceReloadToken = false): Record<string, string> {
    const headers: Record<string, string> = {};
    const token = this.getToken(forceReloadToken);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (hasBody || WRITE_METHODS.has(method.toUpperCase())) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  private async request<T>(
    method: string,
    endpoint: string,
    body?: unknown,
    opts?: { allowConflict?: boolean }
  ): Promise<T> {
    const upperMethod = method.toUpperCase();
    const serializedBody =
      body !== undefined
        ? JSON.stringify(body)
        : WRITE_METHODS.has(upperMethod)
          ? '{}'
          : undefined;

    let res = await fetch(`${this.baseUrl}${endpoint}`, {
      method: upperMethod,
      headers: this.buildHeaders(upperMethod, body !== undefined, false),
      body: serializedBody,
    });

    // If daemon restarted and rotated token file, reload token once and retry
    if (res.status === 401 && !this.explicitToken) {
      const prev = this.cachedToken;
      const refreshed = this.getToken(true);
      if (refreshed && refreshed !== prev) {
        res = await fetch(`${this.baseUrl}${endpoint}`, {
          method: upperMethod,
          headers: this.buildHeaders(upperMethod, body !== undefined, false),
          body: serializedBody,
        });
      }
    }

    const text = await res.text();
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!res.ok && !(opts?.allowConflict && res.status === 409)) {
      const errMsg =
        typeof data === 'object' && data !== null && 'error' in data
          ? String((data as { error: unknown }).error)
          : `HTTP ${res.status}: ${text}`;
      throw new Error(errMsg);
    }

    return data as T;
  }

  async health(): Promise<{ ok: boolean; version: string; globalPaused: boolean; projectsCount: number }> {
    return this.request('GET', '/api/health');
  }

  async listProjects(): Promise<{ globalPaused: boolean; projects: Project[] }> {
    return this.request('GET', '/api/projects');
  }

  async ensureProject(input: { rootPath: string; name?: string; defaultMaxTurns?: number }): Promise<Project> {
    const res = await this.request<{ project: Project }>('POST', '/api/projects', input);
    return res.project;
  }

  async setGlobalPaused(paused: boolean): Promise<{ globalPaused: boolean }> {
    return this.request('POST', '/api/global/pause', { paused });
  }

  async setProjectPaused(projectId: string, paused: boolean): Promise<Project> {
    const res = await this.request<{ project: Project }>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/pause`,
      { paused }
    );
    return res.project;
  }

  async exportMarkdown(projectId: string): Promise<string> {
    const url = `${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/export`;
    let res = await fetch(url, {
      headers: this.buildHeaders('GET', false, false),
    });
    if (res.status === 401 && !this.explicitToken) {
      const prev = this.cachedToken;
      const refreshed = this.getToken(true);
      if (refreshed && refreshed !== prev) {
        res = await fetch(url, {
          headers: this.buildHeaders('GET', false, false),
        });
      }
    }
    if (!res.ok) throw new Error(`Export failed: HTTP ${res.status}`);
    return res.text();
  }

  async resumeThread(threadId: string, extraTurns = 10, resumedBy = 'human'): Promise<Thread> {
    const res = await this.request<{ thread: Thread }>(
      'POST',
      `/api/threads/${encodeURIComponent(threadId)}/resume`,
      { extraTurns, resumedBy }
    );
    return res.thread;
  }

  async testWakeAgent(projectId: string, agentName: string): Promise<WakeRecord> {
    const res = await this.request<{ record: WakeRecord }>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentName)}/wake-test`
    );
    return res.record;
  }

  // -------------------- HubBackend Implementation --------------------

  async registerAgent(
    input: Parameters<HubBackend['registerAgent']>[0]
  ): Promise<{ project: Project; agent: Agent }> {
    return this.request('POST', '/api/agents/register', input);
  }

  async getProjectSnapshot(projectId: string): Promise<ProjectSnapshot> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/snapshot`);
  }

  async listThreads(
    projectId: string,
    filter?: Parameters<HubBackend['listThreads']>[1]
  ): Promise<Thread[]> {
    const params = new URLSearchParams();
    if (filter?.channelName) params.set('channelName', filter.channelName);
    if (filter?.status) params.set('status', filter.status);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await this.request<{ threads: Thread[] }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/threads${qs}`
    );
    return res.threads;
  }

  async listThreadMessages(
    threadId: string,
    opts?: { limit?: number; afterSeq?: number }
  ): Promise<Message[]> {
    const params = new URLSearchParams();
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.afterSeq) params.set('afterSeq', String(opts.afterSeq));
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await this.request<{ messages: Message[] }>(
      'GET',
      `/api/threads/${encodeURIComponent(threadId)}/messages${qs}`
    );
    return res.messages;
  }

  async postMessage(
    input: Parameters<HubBackend['postMessage']>[0]
  ): Promise<{ message: Message; thread: Thread; turnLimitReached: boolean }> {
    const { projectId, ...rest } = input;
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/messages`, rest);
  }

  async resolveThread(threadId: string, resolvedBy: string): Promise<Thread> {
    const res = await this.request<{ thread: Thread }>(
      'POST',
      `/api/threads/${encodeURIComponent(threadId)}/resolve`,
      { resolvedBy }
    );
    return res.thread;
  }

  async checkInbox(
    projectId: string,
    agentName: string,
    opts?: { markRead?: boolean; includeAck?: boolean; limit?: number }
  ): Promise<InboxMessage[]> {
    const res = await this.request<{ messages: InboxMessage[] }>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/inbox`,
      { agentName, ...opts }
    );
    return res.messages;
  }

  async waitForMessage(
    projectId: string,
    agentName: string,
    opts?: { timeoutSeconds?: number; includeAck?: boolean }
  ): Promise<WaitResult> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/wait`, {
      agentName,
      ...opts,
    });
  }

  async createTask(input: Parameters<HubBackend['createTask']>[0]): Promise<Task> {
    const { projectId, ...rest } = input;
    const res = await this.request<{ task: Task }>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/tasks`,
      rest
    );
    return res.task;
  }

  async updateTask(
    taskId: string,
    patch: Parameters<HubBackend['updateTask']>[1]
  ): Promise<Task> {
    const res = await this.request<{ task: Task }>(
      'PATCH',
      `/api/tasks/${encodeURIComponent(taskId)}`,
      patch
    );
    return res.task;
  }

  async listTasks(
    projectId: string,
    filter?: Parameters<HubBackend['listTasks']>[1]
  ): Promise<Task[]> {
    const params = new URLSearchParams();
    if (filter?.status) params.set('status', filter.status);
    if (filter?.assignee) params.set('assignee', filter.assignee);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await this.request<{ tasks: Task[] }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/tasks${qs}`
    );
    return res.tasks;
  }

  async listWhiteboard(projectId: string): Promise<WhiteboardEntry[]> {
    const res = await this.request<{ entries: WhiteboardEntry[] }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/whiteboard`
    );
    return res.entries;
  }

  async upsertWhiteboard(
    input: Parameters<HubBackend['upsertWhiteboard']>[0]
  ): Promise<WhiteboardEntry> {
    const { projectId, ...rest } = input;
    const res = await this.request<{ entry: WhiteboardEntry }>(
      'PUT',
      `/api/projects/${encodeURIComponent(projectId)}/whiteboard`,
      rest
    );
    return res.entry;
  }

  async listClaims(projectId: string): Promise<PathClaim[]> {
    const res = await this.request<{ claims: PathClaim[] }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/claims`
    );
    return res.claims;
  }

  async claimPaths(
    input: Parameters<HubBackend['claimPaths']>[0]
  ): Promise<{ ok: boolean; claimed: PathClaim[]; conflicts: PathConflict[] }> {
    const { projectId, ...rest } = input;
    return this.request(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/claims`,
      rest,
      { allowConflict: true }
    );
  }

  async releasePaths(
    input: Parameters<HubBackend['releasePaths']>[0]
  ): Promise<{ released: number }> {
    const { projectId, ...rest } = input;
    return this.request(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/claims/release`,
      rest
    );
  }

  async setAgentWakeConfig(
    projectId: string,
    agentName: string,
    wakeConfig: WakeConfig
  ): Promise<Agent> {
    const res = await this.request<{ agent: Agent }>(
      'PUT',
      `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentName)}/wake`,
      { wakeConfig }
    );
    return res.agent;
  }
}

export async function ensureDaemonRunning(
  configOverrides: Partial<HubConfig> = {}
): Promise<HubHttpClient> {
  const cfg = loadConfig(configOverrides);
  const client = new HubHttpClient(cfg.baseUrl, {
    token: cfg.authToken,
    tokenPath: cfg.tokenPath,
  });

  try {
    await client.health();
    return client;
  } catch {
    // Spawn daemon in background
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const distCli = path.resolve(__dirname, '../cli.js');
  const srcCli = path.resolve(__dirname, '../cli.ts');

  const logDir = cfg.dataDir;
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = fs.openSync(path.join(logDir, 'daemon.log'), 'a');

  const isCompiled = fs.existsSync(distCli) && __dirname.includes(`${path.sep}dist${path.sep}`);
  const cmd = process.execPath;
  const args = isCompiled
    ? [distCli, 'serve', '--host', cfg.host, '--port', String(cfg.port)]
    : ['--import', 'tsx', srcCli, 'serve', '--host', cfg.host, '--port', String(cfg.port)];

  const child = spawn(cmd, args, {
    detached: true,
    stdio: ['ignore', logFile, logFile],
    env: {
      ...process.env,
      AI_COWORK_HOST: cfg.host,
      AI_COWORK_PORT: String(cfg.port),
      AI_COWORK_DATA_DIR: cfg.dataDir,
      AI_COWORK_DB_PATH: cfg.dbPath,
      AI_COWORK_TOKEN_PATH: cfg.tokenPath,
      ...(cfg.authToken ? { AI_COWORK_TOKEN: cfg.authToken } : {}),
    },
  });
  child.unref();
  fs.closeSync(logFile);

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      await client.health();
      return client;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  throw new Error(
    `Failed to auto-start ai-cowork daemon at ${cfg.baseUrl}. Check ${path.join(logDir, 'daemon.log')}`
  );
}
