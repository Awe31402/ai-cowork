import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isReservedAgentName, type HubService } from '../core/hub.js';
import type { HubBackend } from './backend.js';
import type { WakeConfig } from '../types.js';

export interface SessionDefaults {
  projectId?: string;
  projectPath?: string;
  agentName?: string;
}

const MCP_INSTRUCTIONS = `You are connected to ai-cowork, a local collaboration hub for Antigravity, Claude, and human collaborators.

Collaboration etiquette:
1. Start every session by calling register_agent with your projectPath, name (e.g. "antigravity" or "claude"), provider, and role.
2. Call get_project_overview to inspect active agents, shared whiteboard decisions, open tasks, and currently claimed file paths.
3. Before editing files in a shared directory, call claim_paths for the files/folders you will modify. If there is a conflict, coordinate with the holder first. Release paths once done.
4. Use kind="ack_no_reply" when merely acknowledging completion or saying thanks — NEVER create polite reply loops.
5. Use kind="need_human" (and @human) when blocked on a human decision or when a thread hits its turn limit.
6. Use wait_for_message when actively waiting for a peer's reply (capped per call; safe to recall if timedOut=true).`;

function jsonText(payload: unknown): { content: [{ type: 'text'; text: string }] } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errorText(err: unknown): { content: [{ type: 'text'; text: string }]; isError: true } {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

export function createDirectHubBackend(hub: HubService): HubBackend {
  return {
    registerAgent: async (i) => hub.registerAgent(i),
    getProjectSnapshot: async (id) => hub.getProjectSnapshot(id),
    listThreads: async (id, f) => hub.listThreads(id, f),
    listThreadMessages: async (id, o) => hub.listThreadMessages(id, o),
    postMessage: async (i) => hub.postMessage(i),
    resolveThread: async (id, by) => hub.resolveThread(id, by),
    checkInbox: async (id, a, o) => hub.checkInbox(id, a, o),
    waitForMessage: async (id, a, o) => hub.waitForMessage(id, a, o),
    createTask: async (i) => hub.createTask(i),
    updateTask: async (id, p) => hub.updateTask(id, p),
    listTasks: async (id, f) => hub.listTasks(id, f),
    listWhiteboard: async (id) => hub.listWhiteboard(id),
    upsertWhiteboard: async (i) => hub.upsertWhiteboard(i),
    listClaims: async (id) => hub.listClaims(id),
    claimPaths: async (i) => hub.claimPaths(i),
    releasePaths: async (i) => hub.releasePaths(i),
    setAgentWakeConfig: async (id, a, c) => hub.setAgentWakeConfig(id, a, c),
  };
}

const mcpWakeConfigSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({
    type: z.literal('tmux'),
    target: z.string().min(1).describe('tmux target pane, e.g. "cowork:0.1" or "%3"'),
    cooldownMs: z.number().int().min(1000).max(300000).optional(),
  }),
]);

function assertSafeMcpWakeConfig(wakeConfig: unknown): void {
  if (wakeConfig === undefined) return;
  if (
    typeof wakeConfig === 'object' &&
    wakeConfig !== null &&
    (wakeConfig as { type?: unknown }).type === 'command'
  ) {
    throw new Error(
      'Wake adapter type "command" cannot be configured via MCP. Configure it via CLI or Dashboard instead.'
    );
  }
}

export function createCoworkMcpServer(
  backend: HubBackend,
  initialDefaults: SessionDefaults = {}
): McpServer {
  const rawInitialAgent = (initialDefaults.agentName ?? process.env.AI_COWORK_AGENT_NAME)
    ?.trim()
    .replace(/^@/, '');
  if (rawInitialAgent && isReservedAgentName(rawInitialAgent)) {
    throw new Error(`Reserved agent name "${rawInitialAgent}" cannot be bound to an MCP session.`);
  }

  const state: SessionDefaults = {
    projectId: initialDefaults.projectId ?? process.env.AI_COWORK_PROJECT_ID,
    projectPath: initialDefaults.projectPath ?? process.env.AI_COWORK_PROJECT_PATH,
    agentName: rawInitialAgent || undefined,
  };

  const server = new McpServer(
    { name: 'ai-cowork', version: '0.1.0' },
    { instructions: MCP_INSTRUCTIONS }
  );

  const requireProjectId = (explicit?: string): string => {
    const id = explicit ?? state.projectId;
    if (!id) {
      throw new Error(
        'No active projectId. Call register_agent first or pass projectId explicitly.'
      );
    }
    return id;
  };

  const resolveBoundAgentName = (explicit?: string): string => {
    if (!state.agentName) {
      throw new Error(
        'No active agentName bound to this MCP session. Call register_agent first.'
      );
    }
    if (isReservedAgentName(state.agentName)) {
      throw new Error(`Reserved identity "${state.agentName}" cannot be used via MCP.`);
    }
    if (explicit !== undefined) {
      const clean = explicit.trim().replace(/^@/, '');
      if (!clean) {
        throw new Error('Agent name cannot be empty.');
      }
      if (isReservedAgentName(clean)) {
        throw new Error(`Reserved identity "${clean}" cannot be impersonated via MCP.`);
      }
      if (clean !== state.agentName) {
        throw new Error(
          `Agent identity mismatch: this MCP session is bound to "${state.agentName}" and cannot act as "${clean}".`
        );
      }
    }
    return state.agentName;
  };

  // 1. register_agent
  server.tool(
    'register_agent',
    'Register this AI agent in a project room (binds projectId & agentName for this session).',
    {
      projectPath: z
        .string()
        .optional()
        .describe('Absolute path to the project workspace root (creates project if new)'),
      projectId: z.string().optional().describe('Existing project ID (if already known)'),
      projectName: z.string().optional().describe('Optional friendly project display name'),
      name: z.string().min(1).describe('Agent handle, e.g. "antigravity", "claude", "claude-backend"'),
      provider: z
        .enum(['antigravity', 'claude', 'other'])
        .optional()
        .describe('Agent platform'),
      role: z.string().optional().describe('Short role description, e.g. "architect", "coder", "reviewer"'),
      branch: z.string().optional().describe('Optional git branch this agent is working on'),
      worktree: z.string().optional().describe('Optional git worktree path if isolated'),
      wakeConfig: mcpWakeConfigSchema
        .optional()
        .describe('Optional external wake-up adapter when idle (none or tmux only via MCP)'),
    },
    async (args) => {
      try {
        const cleanName = args.name.trim().replace(/^@/, '');
        if (!cleanName) {
          throw new Error('Agent name cannot be empty.');
        }
        if (isReservedAgentName(cleanName)) {
          throw new Error(
            `Reserved agent name "${cleanName}" cannot be registered via MCP.`
          );
        }
        if ((args.provider as string | undefined) === 'human') {
          throw new Error('Provider "human" cannot be registered via MCP.');
        }
        if (state.agentName && cleanName !== state.agentName) {
          throw new Error(
            `MCP session is already bound to "${state.agentName}". Cannot re-register or modify another agent "${cleanName}".`
          );
        }
        assertSafeMcpWakeConfig(args.wakeConfig);

        const res = await backend.registerAgent({
          projectId: args.projectId ?? state.projectId,
          projectPath: args.projectPath ?? state.projectPath,
          projectName: args.projectName,
          name: cleanName,
          provider: args.provider,
          role: args.role,
          branch: args.branch,
          worktree: args.worktree,
          wakeConfig: args.wakeConfig as WakeConfig | undefined,
        });
        state.projectId = res.project.id;
        state.projectPath = res.project.rootPath;
        state.agentName = res.agent.name;
        return jsonText(res);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 2. get_project_overview
  server.tool(
    'get_project_overview',
    'Get full snapshot of the project: agents, channels, threads, tasks, whiteboard, active path claims, and pause state.',
    {
      projectId: z.string().optional(),
    },
    async (args) => {
      try {
        const snap = await backend.getProjectSnapshot(requireProjectId(args.projectId));
        return jsonText(snap);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 3. post_message
  server.tool(
    'post_message',
    'Post a message to a thread (or start a new thread). Use kind="ack_no_reply" for acknowledgements that do not need a reply, and kind="need_human" to escalate to @human.',
    {
      projectId: z.string().optional(),
      fromAgent: z.string().optional().describe('Defaults to your registered agent name'),
      threadId: z.string().optional().describe('Existing thread ID; omit to create or use default channel thread'),
      channelName: z.string().optional().describe('Channel name when starting a thread (default: "general")'),
      threadTitle: z.string().optional().describe('Creates a new thread with this title when threadId is omitted'),
      toAgents: z.array(z.string()).optional().describe('Target agent names (also parsed from @mentions in body)'),
      kind: z
        .enum(['chat', 'request', 'handoff', 'review', 'ack_no_reply', 'need_human'])
        .optional()
        .describe('Semantic message kind'),
      body: z.string().min(1).describe('Markdown message content'),
      metadata: z.record(z.unknown()).optional().describe('Optional structured metadata (e.g. taskId, commit, files)'),
    },
    async (args) => {
      try {
        const res = await backend.postMessage({
          projectId: requireProjectId(args.projectId),
          fromAgent: resolveBoundAgentName(args.fromAgent),
          threadId: args.threadId,
          channelName: args.channelName,
          threadTitle: args.threadTitle,
          toAgents: args.toAgents,
          kind: args.kind,
          body: args.body,
          metadata: args.metadata ?? null,
        });
        return jsonText(res);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 4. check_inbox
  server.tool(
    'check_inbox',
    'Non-blocking check for unread messages addressed to you (or broadcast in the project).',
    {
      projectId: z.string().optional(),
      agentName: z.string().optional(),
      markRead: z.boolean().optional().describe('Advance read cursor (default: true)'),
      includeAck: z.boolean().optional().describe('Include ack_no_reply messages (default: true)'),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async (args) => {
      try {
        const messages = await backend.checkInbox(
          requireProjectId(args.projectId),
          resolveBoundAgentName(args.agentName),
          {
            markRead: args.markRead,
            includeAck: args.includeAck,
            limit: args.limit,
          }
        );
        return jsonText({ count: messages.length, messages });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 5. wait_for_message
  server.tool(
    'wait_for_message',
    'Long-poll wait for the next actionable message addressed to you. Returns immediately when a peer or @human replies, or after timeoutSeconds (max 55s).',
    {
      projectId: z.string().optional(),
      agentName: z.string().optional(),
      timeoutSeconds: z.number().int().min(1).max(55).optional().describe('Wait timeout in seconds (default: 30, max: 55)'),
      includeAck: z.boolean().optional().describe('Wake up even on ack_no_reply messages (default: false)'),
    },
    async (args) => {
      try {
        const res = await backend.waitForMessage(
          requireProjectId(args.projectId),
          resolveBoundAgentName(args.agentName),
          {
            timeoutSeconds: args.timeoutSeconds,
            includeAck: args.includeAck,
          }
        );
        return jsonText(res);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 6. read_thread
  server.tool(
    'read_thread',
    'Read messages in a specific conversation thread.',
    {
      threadId: z.string().min(1),
      afterSeq: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
    async (args) => {
      try {
        const messages = await backend.listThreadMessages(args.threadId, {
          afterSeq: args.afterSeq,
          limit: args.limit,
        });
        return jsonText({ threadId: args.threadId, count: messages.length, messages });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 7. resolve_thread
  server.tool(
    'resolve_thread',
    'Mark a conversation thread as resolved once discussion is complete.',
    {
      threadId: z.string().min(1),
      agentName: z.string().optional(),
    },
    async (args) => {
      try {
        const thread = await backend.resolveThread(
          args.threadId,
          resolveBoundAgentName(args.agentName)
        );
        return jsonText(thread);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 8. create_task
  server.tool(
    'create_task',
    'Create a task on the shared project Task Board (optionally linked to a branch/worktree and thread).',
    {
      projectId: z.string().optional(),
      createdBy: z.string().optional(),
      title: z.string().min(1),
      description: z.string().optional(),
      status: z.enum(['todo', 'in_progress', 'review', 'done', 'blocked']).optional(),
      priority: z.enum(['low', 'medium', 'high']).optional(),
      assignee: z.string().nullable().optional(),
      reviewer: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      worktree: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
    },
    async (args) => {
      try {
        const task = await backend.createTask({
          projectId: requireProjectId(args.projectId),
          createdBy: resolveBoundAgentName(args.createdBy),
          title: args.title,
          description: args.description,
          status: args.status,
          priority: args.priority,
          assignee: args.assignee,
          reviewer: args.reviewer,
          branch: args.branch,
          worktree: args.worktree,
          threadId: args.threadId,
        });
        return jsonText(task);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 9. update_task
  server.tool(
    'update_task',
    'Update a task status, assignee, reviewer, branch/worktree, or description.',
    {
      taskId: z.string().min(1),
      title: z.string().optional(),
      description: z.string().optional(),
      status: z.enum(['todo', 'in_progress', 'review', 'done', 'blocked']).optional(),
      priority: z.enum(['low', 'medium', 'high']).optional(),
      assignee: z.string().nullable().optional(),
      reviewer: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      worktree: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
    },
    async (args) => {
      try {
        const { taskId, ...patch } = args;
        const task = await backend.updateTask(taskId, patch);
        return jsonText(task);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 10. list_tasks
  server.tool(
    'list_tasks',
    'List tasks on the project Task Board, optionally filtered by status or assignee.',
    {
      projectId: z.string().optional(),
      status: z.enum(['todo', 'in_progress', 'review', 'done', 'blocked']).optional(),
      assignee: z.string().optional(),
    },
    async (args) => {
      try {
        const tasks = await backend.listTasks(requireProjectId(args.projectId), {
          status: args.status,
          assignee: args.assignee,
        });
        return jsonText({ count: tasks.length, tasks });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 11. read_whiteboard
  server.tool(
    'read_whiteboard',
    'Read shared project whiteboard entries (architecture decisions, API contracts, conventions).',
    {
      projectId: z.string().optional(),
      key: z.string().optional().describe('Specific entry key; omit to list all entries'),
    },
    async (args) => {
      try {
        const entries = await backend.listWhiteboard(requireProjectId(args.projectId));
        if (args.key) {
          const clean = args.key.trim().toLowerCase();
          const found = entries.find((e) => e.key === clean) ?? null;
          return jsonText(found);
        }
        return jsonText({ count: entries.length, entries });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 12. update_whiteboard
  server.tool(
    'update_whiteboard',
    'Create or update a shared whiteboard entry. Pass expectedVersion for optimistic concurrency safety.',
    {
      projectId: z.string().optional(),
      updatedBy: z.string().optional(),
      key: z.string().min(1).describe('Short slug key, e.g. "architecture", "api-contract", "decisions"'),
      title: z.string().optional(),
      content: z.string().describe('Markdown content'),
      expectedVersion: z.number().int().min(1).optional().describe('Expected current version to prevent lost updates'),
    },
    async (args) => {
      try {
        const entry = await backend.upsertWhiteboard({
          projectId: requireProjectId(args.projectId),
          key: args.key,
          title: args.title,
          content: args.content,
          expectedVersion: args.expectedVersion,
          updatedBy: resolveBoundAgentName(args.updatedBy),
        });
        return jsonText(entry);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 13. claim_paths
  server.tool(
    'claim_paths',
    'Acquire advisory locks on project-relative file or directory paths before editing to prevent concurrent overwrite conflicts.',
    {
      projectId: z.string().optional(),
      agentName: z.string().optional(),
      paths: z.array(z.string().min(1)).min(1).describe('Relative paths or globs, e.g. ["src/auth/", "package.json"]'),
      taskId: z.string().nullable().optional(),
      reason: z.string().optional(),
      ttlSeconds: z.number().int().min(60).max(86400).optional().describe('Lease duration in seconds (default: 1800)'),
      force: z.boolean().optional().describe('Override overlap warning (use only after coordinating with holder)'),
    },
    async (args) => {
      try {
        const res = await backend.claimPaths({
          projectId: requireProjectId(args.projectId),
          agentName: resolveBoundAgentName(args.agentName),
          paths: args.paths,
          taskId: args.taskId,
          reason: args.reason,
          ttlSeconds: args.ttlSeconds,
          force: args.force,
        });
        return jsonText(res);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 14. release_paths
  server.tool(
    'release_paths',
    'Release advisory path locks after finishing edits.',
    {
      projectId: z.string().optional(),
      agentName: z.string().optional(),
      paths: z.array(z.string()).optional(),
      claimId: z.string().optional(),
      releaseAll: z.boolean().optional().describe('Release all claims held by this agent'),
    },
    async (args) => {
      try {
        const res = await backend.releasePaths({
          projectId: requireProjectId(args.projectId),
          agentName: resolveBoundAgentName(args.agentName),
          paths: args.paths,
          claimId: args.claimId,
          releaseAll: args.releaseAll,
        });
        return jsonText(res);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 15. list_claims
  server.tool(
    'list_claims',
    'List all active (non-expired) advisory path claims in the project.',
    {
      projectId: z.string().optional(),
    },
    async (args) => {
      try {
        const claims = await backend.listClaims(requireProjectId(args.projectId));
        return jsonText({ count: claims.length, claims });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // 16. configure_wake
  server.tool(
    'configure_wake',
    'Configure or disable external wake-up notifications (none or tmux only via MCP; command wake must be configured via CLI/Dashboard) when this agent is idle.',
    {
      projectId: z.string().optional(),
      agentName: z.string().optional(),
      wakeConfig: mcpWakeConfigSchema,
    },
    async (args) => {
      try {
        assertSafeMcpWakeConfig(args.wakeConfig);
        const agent = await backend.setAgentWakeConfig(
          requireProjectId(args.projectId),
          resolveBoundAgentName(args.agentName),
          args.wakeConfig as WakeConfig
        );
        return jsonText(agent);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  return server;
}
