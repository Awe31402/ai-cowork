import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { loadConfig, type HubConfig } from '../config.js';
import type {
  Agent,
  AgentProvider,
  AgentStatus,
  Channel,
  HubEvent,
  HubEventType,
  InboxMessage,
  Message,
  MessageKind,
  PathClaim,
  PathConflict,
  Project,
  ProjectSnapshot,
  Task,
  TaskPriority,
  TaskStatus,
  Thread,
  ThreadStatus,
  WaitResult,
  WakeConfig,
  WakeRecord,
  WhiteboardEntry,
} from '../types.js';
import {
  claimPathsOverlap,
  extractMentions,
  normalizeClaimPath,
  normalizeProjectRoot,
} from '../utils/paths.js';
import { openDatabase } from './db.js';
import { WakeEngine } from './wake.js';

export const RESERVED_AGENT_NAMES = new Set(['human', 'system']);

export function isReservedAgentName(name: string): boolean {
  return RESERVED_AGENT_NAMES.has(name.trim().replace(/^@/, '').toLowerCase());
}

function validateWakeConfig(wakeConfig: WakeConfig): void {
  if (!wakeConfig || typeof wakeConfig !== 'object') {
    throw new HubError('INVALID_WAKE_CONFIG', 'wakeConfig must be an object.');
  }
  if (wakeConfig.type === 'none') return;
  if (wakeConfig.type === 'tmux') {
    if (typeof wakeConfig.target !== 'string' || !wakeConfig.target.trim()) {
      throw new HubError('INVALID_WAKE_CONFIG', 'tmux wakeConfig requires a non-empty target.');
    }
    return;
  }
  if (wakeConfig.type === 'command') {
    if (typeof wakeConfig.command !== 'string' || !wakeConfig.command.trim()) {
      throw new HubError('INVALID_WAKE_CONFIG', 'command wakeConfig requires a non-empty command.');
    }
    return;
  }
  throw new HubError(
    'INVALID_WAKE_CONFIG',
    `Unsupported wakeConfig type: ${String((wakeConfig as { type?: unknown }).type)}`
  );
}

export class HubError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'HubError';
  }
}

interface ActiveWaiter {
  projectId: string;
  agentName: string;
  includeAck: boolean;
  wake: (reason: 'message' | 'paused' | 'closed') => void;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class HubService {
  readonly config: HubConfig;
  readonly db: DatabaseSync;
  readonly wakeEngine: WakeEngine;
  private readonly emitter = new EventEmitter();
  private readonly activeWaiters = new Set<ActiveWaiter>();

  constructor(options: { config?: Partial<HubConfig>; wakeEngine?: WakeEngine } = {}) {
    this.config = loadConfig(options.config);
    this.db = openDatabase(this.config.dbPath);
    this.wakeEngine =
      options.wakeEngine ??
      new WakeEngine({ defaultCooldownMs: this.config.defaultWakeCooldownMs });
    this.emitter.setMaxListeners(200);
  }

  close(): void {
    for (const waiter of Array.from(this.activeWaiters)) {
      waiter.wake('closed');
    }
    this.activeWaiters.clear();
    this.db.close();
  }

  onEvent(listener: (event: HubEvent) => void): () => void {
    this.emitter.on('hub-event', listener);
    return () => {
      this.emitter.off('hub-event', listener);
    };
  }

  private emit<T>(type: HubEventType, data: T, projectId?: string): void {
    const event: HubEvent<T> = {
      type,
      projectId,
      timestamp: nowIso(),
      data,
    };
    this.emitter.emit('hub-event', event);
  }

  // -------------------- Global Controls --------------------

  isGlobalPaused(): boolean {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get('global_paused') as { value: string } | undefined;
    return row?.value === '1';
  }

  setGlobalPaused(paused: boolean): boolean {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('global_paused', paused ? '1' : '0');
    this.emit('global.updated', { globalPaused: paused });
    if (paused) {
      for (const w of Array.from(this.activeWaiters)) {
        w.wake('paused');
      }
    }
    return paused;
  }

  // -------------------- Projects --------------------

  ensureProject(input: {
    rootPath: string;
    name?: string;
    defaultMaxTurns?: number;
  }): Project {
    const rootPath = normalizeProjectRoot(input.rootPath);
    const existing = this.db
      .prepare('SELECT * FROM projects WHERE root_path = ?')
      .get(rootPath) as Record<string, unknown> | undefined;
    if (existing) {
      return this.mapProject(existing);
    }

    const id = newId('prj');
    const now = nowIso();
    const name = (input.name?.trim() || path.basename(rootPath) || 'workspace').slice(0, 80);
    const defaultMaxTurns = input.defaultMaxTurns ?? this.config.defaultMaxTurns;

    this.db
      .prepare(
        `INSERT INTO projects (id, name, root_path, paused, default_max_turns, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?, ?)`
      )
      .run(id, name, rootPath, defaultMaxTurns, now, now);

    // Create default #general channel
    this.ensureChannel(id, 'general', 'Default project collaboration channel');

    const project = this.getProjectById(id);
    this.emit('project.updated', project, id);
    return project;
  }

  getProjectById(projectId: string): Project {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new HubError('PROJECT_NOT_FOUND', `Project not found: ${projectId}`, 404);
    }
    return this.mapProject(row);
  }

  resolveProject(projectRef: { projectId?: string; projectPath?: string }): Project {
    if (projectRef.projectId) {
      const byId = this.db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(projectRef.projectId) as Record<string, unknown> | undefined;
      if (byId) return this.mapProject(byId);

      const byName = this.db
        .prepare('SELECT * FROM projects WHERE name = ?')
        .get(projectRef.projectId) as Record<string, unknown> | undefined;
      if (byName) return this.mapProject(byName);
    }

    if (projectRef.projectPath) {
      return this.ensureProject({ rootPath: projectRef.projectPath });
    }

    throw new HubError(
      'PROJECT_REQUIRED',
      'Either projectId or projectPath must be provided.',
      400
    );
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY updated_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  setProjectPaused(projectId: string, paused: boolean): Project {
    const project = this.getProjectById(projectId);
    const now = nowIso();
    this.db
      .prepare('UPDATE projects SET paused = ?, updated_at = ? WHERE id = ?')
      .run(paused ? 1 : 0, now, project.id);
    const updated = this.getProjectById(project.id);
    this.emit('project.updated', updated, project.id);
    if (paused) {
      for (const w of Array.from(this.activeWaiters)) {
        if (w.projectId === project.id) w.wake('paused');
      }
    }
    return updated;
  }

  // -------------------- Agents --------------------

  registerAgent(input: {
    projectId?: string;
    projectPath?: string;
    projectName?: string;
    name: string;
    provider?: AgentProvider;
    role?: string;
    branch?: string | null;
    worktree?: string | null;
    wakeConfig?: WakeConfig;
  }): { project: Project; agent: Agent } {
    const project = input.projectId
      ? this.getProjectById(input.projectId)
      : this.ensureProject({
          rootPath: input.projectPath ?? process.cwd(),
          name: input.projectName,
        });

    const cleanName = input.name.trim().replace(/^@/, '');
    if (!cleanName || !/^[a-zA-Z0-9_-]{1,48}$/.test(cleanName)) {
      throw new HubError(
        'INVALID_AGENT_NAME',
        'Agent name must be 1-48 chars of letters, digits, hyphens, or underscores.'
      );
    }
    if (isReservedAgentName(cleanName)) {
      throw new HubError(
        'RESERVED_AGENT_NAME',
        `Agent name "${cleanName}" is reserved and cannot be registered.`,
        403
      );
    }
    if (input.wakeConfig !== undefined) {
      validateWakeConfig(input.wakeConfig);
    }

    const now = nowIso();
    const existing = this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? AND name = ?')
      .get(project.id, cleanName) as Record<string, unknown> | undefined;

    if (existing) {
      const current = this.mapAgent(existing);
      const provider = input.provider ?? current.provider;
      const role = input.role !== undefined ? input.role : current.role;
      const branch = input.branch !== undefined ? input.branch : current.branch;
      const worktree = input.worktree !== undefined ? input.worktree : current.worktree;
      const wakeConfig = input.wakeConfig ?? current.wakeConfig;

      this.db
        .prepare(
          `UPDATE agents
           SET provider = ?, role = ?, status = 'online', branch = ?, worktree = ?, wake_config_json = ?, last_seen_at = ?
           WHERE id = ?`
        )
        .run(
          provider,
          role,
          branch,
          worktree,
          JSON.stringify(wakeConfig),
          now,
          current.id
        );
    } else {
      const id = newId('agt');
      this.db
        .prepare(
          `INSERT INTO agents (id, project_id, name, provider, role, status, branch, worktree, wake_config_json, last_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          project.id,
          cleanName,
          input.provider ?? 'other',
          input.role ?? '',
          input.branch ?? null,
          input.worktree ?? null,
          JSON.stringify(input.wakeConfig ?? { type: 'none' }),
          now,
          now
        );

      this.db
        .prepare(
          `INSERT OR IGNORE INTO agent_cursors (project_id, agent_name, last_read_seq, updated_at)
           VALUES (?, ?, 0, ?)`
        )
        .run(project.id, cleanName, now);
    }

    const agent = this.getAgent(project.id, cleanName)!;
    this.emit('agent.updated', agent, project.id);
    return { project, agent };
  }

  getAgent(projectId: string, name: string): Agent | null {
    const row = this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? AND name = ?')
      .get(projectId, name) as Record<string, unknown> | undefined;
    return row ? this.mapAgent(row) : null;
  }

  listAgents(projectId: string): Agent[] {
    const rows = this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? ORDER BY name ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAgent(r));
  }

  updateAgentStatus(
    projectId: string,
    agentName: string,
    status: AgentStatus,
    extra?: { branch?: string | null; worktree?: string | null; role?: string }
  ): Agent | null {
    const agent = this.getAgent(projectId, agentName);
    if (!agent) return null;
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE agents
         SET status = ?, branch = ?, worktree = ?, role = ?, last_seen_at = ?
         WHERE id = ?`
      )
      .run(
        status,
        extra?.branch !== undefined ? extra.branch : agent.branch,
        extra?.worktree !== undefined ? extra.worktree : agent.worktree,
        extra?.role !== undefined ? extra.role : agent.role,
        now,
        agent.id
      );
    const updated = this.getAgent(projectId, agentName)!;
    this.emit('agent.updated', updated, projectId);
    return updated;
  }

  setAgentWakeConfig(projectId: string, agentName: string, wakeConfig: WakeConfig): Agent {
    if (isReservedAgentName(agentName)) {
      throw new HubError(
        'RESERVED_AGENT_NAME',
        `Cannot configure wake for reserved name "${agentName}".`,
        403
      );
    }
    validateWakeConfig(wakeConfig);
    const agent = this.getAgent(projectId, agentName);
    if (!agent) {
      throw new HubError('AGENT_NOT_FOUND', `Agent not found: ${agentName}`, 404);
    }
    this.db
      .prepare('UPDATE agents SET wake_config_json = ?, last_seen_at = ? WHERE id = ?')
      .run(JSON.stringify(wakeConfig), nowIso(), agent.id);
    const updated = this.getAgent(projectId, agentName)!;
    this.emit('agent.updated', updated, projectId);
    return updated;
  }

  async testWakeAgent(projectId: string, agentName: string): Promise<WakeRecord> {
    const project = this.getProjectById(projectId);
    const agent = this.getAgent(projectId, agentName);
    if (!agent) {
      throw new HubError('AGENT_NOT_FOUND', `Agent not found: ${agentName}`, 404);
    }
    const res = await this.wakeEngine.wake(
      { project, agent, reason: 'manual wake test' },
      { force: true }
    );
    return this.recordWake(project.id, agent.name, res.adapter, 'manual wake test', res.ok, res.detail);
  }

  // -------------------- Channels & Threads --------------------

  ensureChannel(projectId: string, name: string, description = ''): Channel {
    const clean = name.trim().replace(/^#/, '').toLowerCase() || 'general';
    const existing = this.db
      .prepare('SELECT * FROM channels WHERE project_id = ? AND name = ?')
      .get(projectId, clean) as Record<string, unknown> | undefined;
    if (existing) return this.mapChannel(existing);

    const id = newId('chn');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO channels (id, project_id, name, description, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, projectId, clean, description, now);

    const channel = this.mapChannel(
      this.db.prepare('SELECT * FROM channels WHERE id = ?').get(id) as Record<string, unknown>
    );
    this.emit('channel.created', channel, projectId);
    return channel;
  }

  listChannels(projectId: string): Channel[] {
    const rows = this.db
      .prepare('SELECT * FROM channels WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapChannel(r));
  }

  createThread(input: {
    projectId: string;
    channelName?: string;
    title: string;
    createdBy: string;
    maxTurns?: number;
  }): Thread {
    const project = this.getProjectById(input.projectId);
    const channel = this.ensureChannel(project.id, input.channelName ?? 'general');
    const id = newId('thr');
    const now = nowIso();
    const maxTurns = input.maxTurns ?? project.defaultMaxTurns;

    this.db
      .prepare(
        `INSERT INTO threads (id, project_id, channel_id, title, status, turn_count, max_turns, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 0, ?, ?, ?, ?)`
      )
      .run(id, project.id, channel.id, input.title.trim() || 'Untitled thread', maxTurns, input.createdBy, now, now);

    const thread = this.getThread(id);
    this.emit('thread.updated', thread, project.id);
    return thread;
  }

  getThread(threadId: string): Thread {
    const row = this.db
      .prepare('SELECT * FROM threads WHERE id = ?')
      .get(threadId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new HubError('THREAD_NOT_FOUND', `Thread not found: ${threadId}`, 404);
    }
    return this.mapThread(row);
  }

  listThreads(
    projectId: string,
    filter: { channelName?: string; status?: ThreadStatus } = {}
  ): Thread[] {
    let sql = `
      SELECT t.*
      FROM threads t
      JOIN channels c ON c.id = t.channel_id
      WHERE t.project_id = ?
    `;
    const params: (string | number)[] = [projectId];
    if (filter.channelName) {
      sql += ' AND c.name = ?';
      params.push(filter.channelName.trim().replace(/^#/, '').toLowerCase());
    }
    if (filter.status) {
      sql += ' AND t.status = ?';
      params.push(filter.status);
    }
    sql += ' ORDER BY t.updated_at DESC';

    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapThread(r));
  }

  resumeThread(threadId: string, extraTurns = 10, resumedBy = 'human'): Thread {
    const thread = this.getThread(threadId);
    const newMax = Math.max(thread.maxTurns, thread.turnCount) + Math.max(1, extraTurns);
    const now = nowIso();

    this.db
      .prepare(`UPDATE threads SET status = 'active', max_turns = ?, updated_at = ? WHERE id = ?`)
      .run(newMax, now, thread.id);

    const updated = this.getThread(thread.id);
    this.emit('thread.updated', updated, thread.projectId);

    this.postMessage({
      projectId: thread.projectId,
      threadId: thread.id,
      fromAgent: 'system',
      kind: 'system',
      body: `Thread resumed by @${resumedBy}. Turn limit extended to ${newMax} (current: ${updated.turnCount}).`,
    });

    return updated;
  }

  resolveThread(threadId: string, resolvedBy: string): Thread {
    const thread = this.getThread(threadId);
    const now = nowIso();
    this.db
      .prepare(`UPDATE threads SET status = 'resolved', updated_at = ? WHERE id = ?`)
      .run(now, thread.id);
    const updated = this.getThread(thread.id);
    this.emit('thread.updated', updated, thread.projectId);

    this.postMessage({
      projectId: thread.projectId,
      threadId: thread.id,
      fromAgent: 'system',
      kind: 'system',
      body: `Thread marked resolved by @${resolvedBy}.`,
    });
    return updated;
  }

  // -------------------- Messages & Guardrails --------------------

  postMessage(input: {
    projectId: string;
    threadId?: string;
    channelName?: string;
    threadTitle?: string;
    fromAgent: string;
    toAgents?: string[];
    kind?: MessageKind;
    body: string;
    metadata?: Record<string, unknown> | null;
  }): { message: Message; thread: Thread; turnLimitReached: boolean } {
    const project = this.getProjectById(input.projectId);
    const fromAgent = input.fromAgent.trim().replace(/^@/, '');
    const kind: MessageKind = input.kind ?? 'chat';
    const isPrivileged = fromAgent === 'human' || fromAgent === 'system';

    if (!isPrivileged && (this.isGlobalPaused() || project.paused)) {
      throw new HubError(
        'PAUSED',
        'Collaboration is currently paused by @human. Wait until resumed before posting.',
        423
      );
    }

    let thread: Thread;
    if (input.threadId) {
      thread = this.getThread(input.threadId);
      if (thread.projectId !== project.id) {
        throw new HubError('THREAD_PROJECT_MISMATCH', 'Thread does not belong to this project.', 400);
      }
    } else if (input.threadTitle) {
      thread = this.createThread({
        projectId: project.id,
        channelName: input.channelName ?? 'general',
        title: input.threadTitle,
        createdBy: fromAgent,
      });
    } else {
      const existing = this.listThreads(project.id, {
        channelName: input.channelName ?? 'general',
      });
      if (existing.length > 0) {
        thread = existing[0];
      } else {
        thread = this.createThread({
          projectId: project.id,
          channelName: input.channelName ?? 'general',
          title: 'General Collaboration',
          createdBy: fromAgent,
        });
      }
    }

    if (!isPrivileged && thread.status === 'paused_turn_limit') {
      throw new HubError(
        'TURN_LIMIT_REACHED',
        `Thread "${thread.title}" reached its turn limit (${thread.turnCount}/${thread.maxTurns}). Ask @human to resume or extend max_turns.`,
        429
      );
    }

    const toAgents = extractMentions(input.body, input.toAgents ?? []);
    const now = nowIso();
    const id = newId('msg');

    const insertResult = this.db
      .prepare(
        `INSERT INTO messages (id, project_id, thread_id, from_agent, to_agents_json, kind, body, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        project.id,
        thread.id,
        fromAgent,
        JSON.stringify(toAgents),
        kind,
        input.body,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now
      );

    const seq = Number(insertResult.lastInsertRowid);

    // Update sender's last_seen_at if registered
    if (!isPrivileged) {
      this.db
        .prepare(`UPDATE agents SET last_seen_at = ?, status = 'online' WHERE project_id = ? AND name = ?`)
        .run(now, project.id, fromAgent);
    }

    // Advance turn count only for non-privileged, non-ack messages
    let turnCount = thread.turnCount;
    let status: ThreadStatus = thread.status;
    let turnLimitReached = false;

    if (!isPrivileged && kind !== 'ack_no_reply' && kind !== 'system') {
      turnCount += 1;
      if (turnCount >= thread.maxTurns) {
        status = 'paused_turn_limit';
        turnLimitReached = true;
      } else if (status === 'resolved') {
        status = 'active';
      }
    } else if (fromAgent === 'human' && status === 'resolved') {
      status = 'active';
    }

    this.db
      .prepare('UPDATE threads SET turn_count = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(turnCount, status, now, thread.id);
    this.db
      .prepare('UPDATE projects SET updated_at = ? WHERE id = ?')
      .run(now, project.id);

    const updatedThread = this.getThread(thread.id);
    const message: Message = {
      id,
      seq,
      projectId: project.id,
      threadId: thread.id,
      fromAgent,
      toAgents,
      kind,
      body: input.body,
      metadata: input.metadata ?? null,
      createdAt: now,
    };

    this.emit('message.created', message, project.id);
    if (updatedThread.turnCount !== thread.turnCount || updatedThread.status !== thread.status) {
      this.emit('thread.updated', updatedThread, project.id);
    }

    // Notify in-memory long-poll waiters & trigger external wake adapters
    this.dispatchNotifications(project, updatedThread, message);

    return { message, thread: updatedThread, turnLimitReached };
  }

  listThreadMessages(
    threadId: string,
    opts: { limit?: number; afterSeq?: number } = {}
  ): Message[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const afterSeq = opts.afterSeq ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE thread_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .all(threadId, afterSeq, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapMessage(r));
  }

  checkInbox(
    projectId: string,
    agentName: string,
    opts: { markRead?: boolean; includeAck?: boolean; limit?: number } = {}
  ): InboxMessage[] {
    const cleanAgent = agentName.trim().replace(/^@/, '');
    const markRead = opts.markRead !== false;
    const includeAck = opts.includeAck !== false;
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);

    const cursorRow = this.db
      .prepare('SELECT last_read_seq FROM agent_cursors WHERE project_id = ? AND agent_name = ?')
      .get(projectId, cleanAgent) as { last_read_seq: number } | undefined;
    const lastReadSeq = cursorRow?.last_read_seq ?? 0;

    const rows = this.db
      .prepare(
        `SELECT m.*, t.title AS thread_title, c.name AS channel_name
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         JOIN channels c ON c.id = t.channel_id
         WHERE m.project_id = ? AND m.seq > ? AND m.from_agent != ?
         ORDER BY m.seq ASC
         LIMIT ?`
      )
      .all(projectId, lastReadSeq, cleanAgent, limit * 2) as Record<string, unknown>[];

    const matched: InboxMessage[] = [];
    let maxSeenSeq = lastReadSeq;

    for (const row of rows) {
      const msg = this.mapMessage(row);
      if (msg.seq > maxSeenSeq) maxSeenSeq = msg.seq;

      if (!this.isMessageTargetedTo(msg, cleanAgent)) continue;
      if (!includeAck && msg.kind === 'ack_no_reply') continue;

      matched.push({
        ...msg,
        threadTitle: String(row.thread_title ?? ''),
        channelName: String(row.channel_name ?? 'general'),
      });
      if (matched.length >= limit) break;
    }

    if (markRead && maxSeenSeq > lastReadSeq) {
      this.db
        .prepare(
          `INSERT INTO agent_cursors (project_id, agent_name, last_read_seq, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(project_id, agent_name) DO UPDATE SET last_read_seq = excluded.last_read_seq, updated_at = excluded.updated_at`
        )
        .run(projectId, cleanAgent, maxSeenSeq, nowIso());
    }

    return matched;
  }

  async waitForMessage(
    projectId: string,
    agentName: string,
    opts: { timeoutSeconds?: number; includeAck?: boolean } = {}
  ): Promise<WaitResult> {
    const project = this.getProjectById(projectId);
    const cleanAgent = agentName.trim().replace(/^@/, '');
    const includeAck = opts.includeAck ?? false;
    const timeoutSeconds = Math.min(
      Math.max(opts.timeoutSeconds ?? 30, 1),
      this.config.maxWaitSeconds
    );

    if (this.isGlobalPaused() || project.paused) {
      return {
        timedOut: false,
        paused: true,
        messages: [],
        hint: 'Project or hub is currently paused by @human. Stop waiting until resumed.',
      };
    }

    // Immediate check before blocking
    const pending = this.checkInbox(project.id, cleanAgent, {
      markRead: false,
      includeAck: true,
    });
    const hasActionable = pending.some((m) => includeAck || m.kind !== 'ack_no_reply');
    if (hasActionable) {
      const delivered = this.checkInbox(project.id, cleanAgent, {
        markRead: true,
        includeAck: true,
      });
      return {
        timedOut: false,
        messages: delivered,
        hint: 'New messages received. Review and respond if needed (use ack_no_reply if no further turn is needed).',
      };
    }

    this.updateAgentStatus(project.id, cleanAgent, 'waiting');

    const reason = await new Promise<'message' | 'paused' | 'closed' | 'timeout'>((resolve) => {
      let settled = false;
      const finish = (r: 'message' | 'paused' | 'closed' | 'timeout') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeWaiters.delete(waiter);
        resolve(r);
      };

      const waiter: ActiveWaiter = {
        projectId: project.id,
        agentName: cleanAgent,
        includeAck,
        wake: finish,
      };
      this.activeWaiters.add(waiter);

      const timer = setTimeout(() => finish('timeout'), timeoutSeconds * 1000);
    });

    this.updateAgentStatus(project.id, cleanAgent, 'online');

    if (reason === 'paused') {
      return {
        timedOut: false,
        paused: true,
        messages: [],
        hint: 'Collaboration was paused by @human while waiting.',
      };
    }

    if (reason === 'message') {
      const delivered = this.checkInbox(project.id, cleanAgent, {
        markRead: true,
        includeAck: true,
      });
      return {
        timedOut: false,
        messages: delivered,
        hint: 'New messages received. Review and respond (use ack_no_reply if no further reply is needed).',
      };
    }

    return {
      timedOut: true,
      messages: [],
      hint: `No new actionable messages arrived within ${timeoutSeconds}s. You may call wait_for_message again or proceed with independent work.`,
    };
  }

  private isMessageTargetedTo(msg: Message, agentName: string): boolean {
    if (msg.fromAgent === agentName) return false;
    if (msg.toAgents.length === 0) return true;
    return msg.toAgents.includes(agentName) || msg.toAgents.includes('all');
  }

  private dispatchNotifications(project: Project, thread: Thread, message: Message): void {
    const waitingAgents = new Set<string>();

    // 1. Wake in-memory long-poll waiters
    for (const waiter of Array.from(this.activeWaiters)) {
      if (waiter.projectId !== project.id) continue;
      if (!this.isMessageTargetedTo(message, waiter.agentName)) continue;
      if (!waiter.includeAck && message.kind === 'ack_no_reply') continue;
      waitingAgents.add(waiter.agentName);
      waiter.wake('message');
    }

    // 2. External WakeEngine: never wake on ack_no_reply, system, or paused hub/project
    if (
      message.kind === 'ack_no_reply' ||
      message.kind === 'system' ||
      this.isGlobalPaused() ||
      project.paused
    ) {
      return;
    }

    // If thread just hit turn limit, don't wake peer agents (waiting for human)
    if (thread.status === 'paused_turn_limit') {
      return;
    }

    const agents = this.listAgents(project.id);
    for (const agent of agents) {
      if (agent.name === message.fromAgent) continue;
      if (agent.provider === 'human') continue;
      if (waitingAgents.has(agent.name)) continue;
      if (!agent.wakeConfig || agent.wakeConfig.type === 'none') continue;

      // Only wake on explicit @mention / 'all' OR direct message from @human
      const explicitlyTargeted =
        message.toAgents.includes(agent.name) ||
        message.toAgents.includes('all') ||
        (message.toAgents.length === 0 && message.fromAgent === 'human');

      if (!explicitlyTargeted) continue;

      const reason = `from @${message.fromAgent} (${message.kind}) in "${thread.title}"`;
      void this.wakeEngine
        .wake({ project, agent, message, reason })
        .then((res) => {
          if (!res.skipped) {
            this.recordWake(project.id, agent.name, res.adapter, reason, res.ok, res.detail);
          }
        })
        .catch(() => {
          // Swallow unexpected wake errors so messaging never fails
        });
    }
  }

  private recordWake(
    projectId: string,
    targetAgent: string,
    adapter: string,
    reason: string,
    ok: boolean,
    detail: string
  ): WakeRecord {
    const record: WakeRecord = {
      id: newId('wak'),
      projectId,
      targetAgent,
      adapter,
      reason,
      ok,
      detail,
      createdAt: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO wake_records (id, project_id, target_agent, adapter, reason, ok, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.projectId,
        record.targetAgent,
        record.adapter,
        record.reason,
        record.ok ? 1 : 0,
        record.detail,
        record.createdAt
      );
    this.emit('wake.triggered', record, projectId);
    return record;
  }

  listRecentWakes(projectId: string, limit = 20): WakeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM wake_records WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`
      )
      .all(projectId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      targetAgent: String(r.target_agent),
      adapter: String(r.adapter),
      reason: String(r.reason),
      ok: Number(r.ok) === 1,
      detail: String(r.detail ?? ''),
      createdAt: String(r.created_at),
    }));
  }

  // -------------------- Tasks --------------------

  createTask(input: {
    projectId: string;
    title: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    assignee?: string | null;
    reviewer?: string | null;
    branch?: string | null;
    worktree?: string | null;
    threadId?: string | null;
    createdBy: string;
  }): Task {
    const project = this.getProjectById(input.projectId);
    const id = newId('tsk');
    const now = nowIso();

    this.db
      .prepare(
        `INSERT INTO tasks (id, project_id, title, description, status, priority, assignee, reviewer, branch, worktree, thread_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        project.id,
        input.title.trim(),
        input.description ?? '',
        input.status ?? 'todo',
        input.priority ?? 'medium',
        input.assignee?.trim().replace(/^@/, '') || null,
        input.reviewer?.trim().replace(/^@/, '') || null,
        input.branch ?? null,
        input.worktree ?? null,
        input.threadId ?? null,
        input.createdBy.trim().replace(/^@/, ''),
        now,
        now
      );

    const task = this.getTask(id);
    this.emit('task.updated', task, project.id);
    return task;
  }

  getTask(taskId: string): Task {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new HubError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    return this.mapTask(row);
  }

  updateTask(
    taskId: string,
    patch: Partial<{
      title: string;
      description: string;
      status: TaskStatus;
      priority: TaskPriority;
      assignee: string | null;
      reviewer: string | null;
      branch: string | null;
      worktree: string | null;
      threadId: string | null;
    }>
  ): Task {
    const current = this.getTask(taskId);
    const now = nowIso();

    this.db
      .prepare(
        `UPDATE tasks
         SET title = ?, description = ?, status = ?, priority = ?, assignee = ?, reviewer = ?, branch = ?, worktree = ?, thread_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title !== undefined ? patch.title.trim() : current.title,
        patch.description !== undefined ? patch.description : current.description,
        patch.status !== undefined ? patch.status : current.status,
        patch.priority !== undefined ? patch.priority : current.priority,
        patch.assignee !== undefined
          ? patch.assignee?.trim().replace(/^@/, '') || null
          : current.assignee,
        patch.reviewer !== undefined
          ? patch.reviewer?.trim().replace(/^@/, '') || null
          : current.reviewer,
        patch.branch !== undefined ? patch.branch : current.branch,
        patch.worktree !== undefined ? patch.worktree : current.worktree,
        patch.threadId !== undefined ? patch.threadId : current.threadId,
        now,
        current.id
      );

    const updated = this.getTask(current.id);
    this.emit('task.updated', updated, current.projectId);
    return updated;
  }

  listTasks(
    projectId: string,
    filter: { status?: TaskStatus; assignee?: string } = {}
  ): Task[] {
    let sql = 'SELECT * FROM tasks WHERE project_id = ?';
    const params: string[] = [projectId];
    if (filter.status) {
      sql += ' AND status = ?';
      params.push(filter.status);
    }
    if (filter.assignee) {
      sql += ' AND assignee = ?';
      params.push(filter.assignee.trim().replace(/^@/, ''));
    }
    sql += ' ORDER BY updated_at DESC';
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  // -------------------- Whiteboard --------------------

  listWhiteboard(projectId: string): WhiteboardEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM whiteboard_entries WHERE project_id = ? ORDER BY key ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapWhiteboard(r));
  }

  getWhiteboardEntry(projectId: string, key: string): WhiteboardEntry | null {
    const cleanKey = key.trim().toLowerCase();
    const row = this.db
      .prepare('SELECT * FROM whiteboard_entries WHERE project_id = ? AND key = ?')
      .get(projectId, cleanKey) as Record<string, unknown> | undefined;
    return row ? this.mapWhiteboard(row) : null;
  }

  upsertWhiteboard(input: {
    projectId: string;
    key: string;
    title?: string;
    content: string;
    expectedVersion?: number;
    updatedBy: string;
  }): WhiteboardEntry {
    const project = this.getProjectById(input.projectId);
    const cleanKey = input.key.trim().toLowerCase();
    if (!cleanKey) {
      throw new HubError('INVALID_KEY', 'Whiteboard key is required.');
    }

    const existing = this.getWhiteboardEntry(project.id, cleanKey);
    const now = nowIso();

    if (existing) {
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== existing.version
      ) {
        throw new HubError(
          'VERSION_CONFLICT',
          `Whiteboard "${cleanKey}" version conflict: expected v${input.expectedVersion}, current is v${existing.version}. Re-read before updating.`,
          409
        );
      }

      const nextVersion = existing.version + 1;
      this.db
        .prepare(
          `UPDATE whiteboard_entries
           SET title = ?, content = ?, version = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.title?.trim() || existing.title,
          input.content,
          nextVersion,
          input.updatedBy.trim().replace(/^@/, ''),
          now,
          existing.id
        );
    } else {
      const id = newId('wb');
      this.db
        .prepare(
          `INSERT INTO whiteboard_entries (id, project_id, key, title, content, version, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          id,
          project.id,
          cleanKey,
          input.title?.trim() || cleanKey,
          input.content,
          input.updatedBy.trim().replace(/^@/, ''),
          now
        );
    }

    const updated = this.getWhiteboardEntry(project.id, cleanKey)!;
    this.emit('whiteboard.updated', updated, project.id);
    return updated;
  }

  // -------------------- Advisory Path Claims --------------------

  pruneExpiredClaims(projectId: string): number {
    const res = this.db
      .prepare('DELETE FROM path_claims WHERE project_id = ? AND expires_at <= ?')
      .run(projectId, nowIso());
    return Number(res.changes ?? 0);
  }

  listClaims(projectId: string): PathClaim[] {
    this.pruneExpiredClaims(projectId);
    const rows = this.db
      .prepare('SELECT * FROM path_claims WHERE project_id = ? ORDER BY path_pattern ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapClaim(r));
  }

  claimPaths(input: {
    projectId: string;
    agentName: string;
    paths: string[];
    taskId?: string | null;
    reason?: string;
    ttlSeconds?: number;
    force?: boolean;
  }): { ok: boolean; claimed: PathClaim[]; conflicts: PathConflict[] } {
    const project = this.getProjectById(input.projectId);
    const agentName = input.agentName.trim().replace(/^@/, '');
    const activeClaims = this.listClaims(project.id);
    const normalizedPaths = Array.from(
      new Set(input.paths.map((p) => normalizeClaimPath(p)).filter(Boolean))
    );

    if (normalizedPaths.length === 0) {
      throw new HubError('EMPTY_PATHS', 'At least one path pattern is required.');
    }

    const conflicts: PathConflict[] = [];
    for (const reqPath of normalizedPaths) {
      for (const existing of activeClaims) {
        if (existing.agentName === agentName) continue;
        if (claimPathsOverlap(reqPath, existing.pathPattern)) {
          conflicts.push({ existingClaim: existing, requestedPattern: reqPath });
        }
      }
    }

    if (conflicts.length > 0 && !input.force) {
      return { ok: false, claimed: [], conflicts };
    }

    const ttlSeconds = Math.min(
      Math.max(input.ttlSeconds ?? this.config.defaultClaimTtlSeconds, 60),
      86400
    );
    const now = nowIso();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const claimed: PathClaim[] = [];
    for (const reqPath of normalizedPaths) {
      const ownExisting = activeClaims.find(
        (c) => c.agentName === agentName && c.pathPattern === reqPath
      );
      if (ownExisting) {
        this.db
          .prepare(
            `UPDATE path_claims SET task_id = ?, reason = ?, expires_at = ?, updated_at = ? WHERE id = ?`
          )
          .run(
            input.taskId !== undefined ? input.taskId : ownExisting.taskId,
            input.reason !== undefined ? input.reason : ownExisting.reason,
            expiresAt,
            now,
            ownExisting.id
          );
        const row = this.db
          .prepare('SELECT * FROM path_claims WHERE id = ?')
          .get(ownExisting.id) as Record<string, unknown>;
        claimed.push(this.mapClaim(row));
      } else {
        const id = newId('clm');
        this.db
          .prepare(
            `INSERT INTO path_claims (id, project_id, agent_name, path_pattern, task_id, reason, expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            project.id,
            agentName,
            reqPath,
            input.taskId ?? null,
            input.reason ?? '',
            expiresAt,
            now,
            now
          );
        const row = this.db
          .prepare('SELECT * FROM path_claims WHERE id = ?')
          .get(id) as Record<string, unknown>;
        claimed.push(this.mapClaim(row));
      }
    }

    this.emit('claim.updated', { claims: this.listClaims(project.id) }, project.id);
    return { ok: true, claimed, conflicts };
  }

  releasePaths(input: {
    projectId: string;
    agentName?: string;
    paths?: string[];
    claimId?: string;
    releaseAll?: boolean;
    force?: boolean;
  }): { released: number } {
    const project = this.getProjectById(input.projectId);
    let released = 0;

    if (input.claimId) {
      const row = this.db
        .prepare('SELECT * FROM path_claims WHERE id = ? AND project_id = ?')
        .get(input.claimId, project.id) as Record<string, unknown> | undefined;
      if (row) {
        const claim = this.mapClaim(row);
        if (!input.force && input.agentName && claim.agentName !== input.agentName) {
          throw new HubError(
            'FORBIDDEN_RELEASE',
            `Claim belongs to @${claim.agentName}. Pass force=true (or ask @human) to release.`,
            403
          );
        }
        const res = this.db.prepare('DELETE FROM path_claims WHERE id = ?').run(claim.id);
        released += Number(res.changes ?? 0);
      }
    } else if (input.releaseAll && input.agentName) {
      const res = this.db
        .prepare('DELETE FROM path_claims WHERE project_id = ? AND agent_name = ?')
        .run(project.id, input.agentName.trim().replace(/^@/, ''));
      released += Number(res.changes ?? 0);
    } else if (input.paths && input.paths.length > 0) {
      for (const raw of input.paths) {
        const norm = normalizeClaimPath(raw);
        if (input.force || !input.agentName) {
          const res = this.db
            .prepare('DELETE FROM path_claims WHERE project_id = ? AND path_pattern = ?')
            .run(project.id, norm);
          released += Number(res.changes ?? 0);
        } else {
          const res = this.db
            .prepare(
              'DELETE FROM path_claims WHERE project_id = ? AND agent_name = ? AND path_pattern = ?'
            )
            .run(project.id, input.agentName.trim().replace(/^@/, ''), norm);
          released += Number(res.changes ?? 0);
        }
      }
    }

    if (released > 0) {
      this.emit('claim.updated', { claims: this.listClaims(project.id) }, project.id);
    }
    return { released };
  }

  // -------------------- Snapshot & Markdown Export --------------------

  getProjectSnapshot(projectId: string): ProjectSnapshot {
    const project = this.getProjectById(projectId);
    return {
      globalPaused: this.isGlobalPaused(),
      project,
      agents: this.listAgents(project.id),
      channels: this.listChannels(project.id),
      threads: this.listThreads(project.id),
      tasks: this.listTasks(project.id),
      whiteboard: this.listWhiteboard(project.id),
      claims: this.listClaims(project.id),
      recentWakes: this.listRecentWakes(project.id, 15),
    };
  }

  exportProjectMarkdown(projectId: string): string {
    const snap = this.getProjectSnapshot(projectId);
    const lines: string[] = [];

    lines.push(`# AI Cowork Export: ${snap.project.name}`);
    lines.push('');
    lines.push(`- **Project Path**: \`${snap.project.rootPath}\``);
    lines.push(`- **Exported At**: ${nowIso()}`);
    lines.push(`- **Agents**: ${snap.agents.map((a) => `@${a.name} (${a.provider}${a.role ? ` / ${a.role}` : ''})`).join(', ') || 'None'}`);
    lines.push('');

    lines.push('## Shared Whiteboard & Decisions');
    lines.push('');
    if (snap.whiteboard.length === 0) {
      lines.push('_No whiteboard entries._');
      lines.push('');
    } else {
      for (const wb of snap.whiteboard) {
        lines.push(`### ${wb.title} (\`${wb.key}\`, v${wb.version} by @${wb.updatedBy})`);
        lines.push('');
        lines.push(wb.content);
        lines.push('');
      }
    }

    lines.push('## Task Board');
    lines.push('');
    if (snap.tasks.length === 0) {
      lines.push('_No tasks._');
      lines.push('');
    } else {
      lines.push('| Status | Priority | Title | Assignee | Reviewer | Branch |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const t of snap.tasks) {
        lines.push(
          `| ${t.status} | ${t.priority} | ${t.title.replace(/\|/g, '\\|')} | ${t.assignee ? '@' + t.assignee : '-'} | ${t.reviewer ? '@' + t.reviewer : '-'} | ${t.branch ?? '-'} |`
        );
      }
      lines.push('');
    }

    lines.push('## Conversation Threads');
    lines.push('');
    if (snap.threads.length === 0) {
      lines.push('_No threads._');
    } else {
      const channelById = new Map(snap.channels.map((c) => [c.id, c.name]));
      for (const thr of snap.threads) {
        const chName = channelById.get(thr.channelId) ?? 'general';
        lines.push(
          `### #${chName} — ${thr.title} (\`${thr.status}\`, turns ${thr.turnCount}/${thr.maxTurns})`
        );
        lines.push('');
        const msgs = this.listThreadMessages(thr.id, { limit: 500 });
        for (const m of msgs) {
          const to = m.toAgents.length > 0 ? ` → ${m.toAgents.map((a) => '@' + a).join(', ')}` : '';
          lines.push(`- **@${m.fromAgent}**${to} _[${m.kind}]_ (${m.createdAt}):`);
          lines.push('');
          for (const bodyLine of m.body.split('\n')) {
            lines.push(`  ${bodyLine}`);
          }
          lines.push('');
        }
      }
    }

    return lines.join('\n');
  }

  // -------------------- Row Mappers --------------------

  private mapProject(row: Record<string, unknown>): Project {
    return {
      id: String(row.id),
      name: String(row.name),
      rootPath: String(row.root_path),
      paused: Number(row.paused) === 1,
      defaultMaxTurns: Number(row.default_max_turns),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapAgent(row: Record<string, unknown>): Agent {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      provider: String(row.provider) as AgentProvider,
      role: String(row.role ?? ''),
      status: String(row.status) as AgentStatus,
      branch: row.branch ? String(row.branch) : null,
      worktree: row.worktree ? String(row.worktree) : null,
      wakeConfig: parseJson<WakeConfig>(row.wake_config_json, { type: 'none' }),
      lastSeenAt: String(row.last_seen_at),
      createdAt: String(row.created_at),
    };
  }

  private mapChannel(row: Record<string, unknown>): Channel {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      description: String(row.description ?? ''),
      createdAt: String(row.created_at),
    };
  }

  private mapThread(row: Record<string, unknown>): Thread {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      channelId: String(row.channel_id),
      title: String(row.title),
      status: String(row.status) as ThreadStatus,
      turnCount: Number(row.turn_count),
      maxTurns: Number(row.max_turns),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapMessage(row: Record<string, unknown>): Message {
    return {
      id: String(row.id),
      seq: Number(row.seq),
      projectId: String(row.project_id),
      threadId: String(row.thread_id),
      fromAgent: String(row.from_agent),
      toAgents: parseJson<string[]>(row.to_agents_json, []),
      kind: String(row.kind) as MessageKind,
      body: String(row.body),
      metadata: parseJson<Record<string, unknown> | null>(row.metadata_json, null),
      createdAt: String(row.created_at),
    };
  }

  private mapTask(row: Record<string, unknown>): Task {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      title: String(row.title),
      description: String(row.description ?? ''),
      status: String(row.status) as TaskStatus,
      priority: String(row.priority) as TaskPriority,
      assignee: row.assignee ? String(row.assignee) : null,
      reviewer: row.reviewer ? String(row.reviewer) : null,
      branch: row.branch ? String(row.branch) : null,
      worktree: row.worktree ? String(row.worktree) : null,
      threadId: row.thread_id ? String(row.thread_id) : null,
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapWhiteboard(row: Record<string, unknown>): WhiteboardEntry {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      key: String(row.key),
      title: String(row.title),
      content: String(row.content),
      version: Number(row.version),
      updatedBy: String(row.updated_by),
      updatedAt: String(row.updated_at),
    };
  }

  private mapClaim(row: Record<string, unknown>): PathClaim {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      agentName: String(row.agent_name),
      pathPattern: String(row.path_pattern),
      taskId: row.task_id ? String(row.task_id) : null,
      reason: String(row.reason ?? ''),
      expiresAt: String(row.expires_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
