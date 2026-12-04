import type {
  Agent,
  AgentProvider,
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
  WhiteboardEntry,
} from '../types.js';

export interface HubBackend {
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
  }): Promise<{ project: Project; agent: Agent }>;

  getProjectSnapshot(projectId: string): Promise<ProjectSnapshot>;

  listThreads(
    projectId: string,
    filter?: { channelName?: string; status?: ThreadStatus }
  ): Promise<Thread[]>;

  listThreadMessages(
    threadId: string,
    opts?: { limit?: number; afterSeq?: number }
  ): Promise<Message[]>;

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
  }): Promise<{ message: Message; thread: Thread; turnLimitReached: boolean }>;

  resolveThread(threadId: string, resolvedBy: string): Promise<Thread>;

  checkInbox(
    projectId: string,
    agentName: string,
    opts?: { markRead?: boolean; includeAck?: boolean; limit?: number }
  ): Promise<InboxMessage[]>;

  waitForMessage(
    projectId: string,
    agentName: string,
    opts?: { timeoutSeconds?: number; includeAck?: boolean }
  ): Promise<WaitResult>;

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
  }): Promise<Task>;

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
  ): Promise<Task>;

  listTasks(
    projectId: string,
    filter?: { status?: TaskStatus; assignee?: string }
  ): Promise<Task[]>;

  listWhiteboard(projectId: string): Promise<WhiteboardEntry[]>;

  upsertWhiteboard(input: {
    projectId: string;
    key: string;
    title?: string;
    content: string;
    expectedVersion?: number;
    updatedBy: string;
  }): Promise<WhiteboardEntry>;

  listClaims(projectId: string): Promise<PathClaim[]>;

  claimPaths(input: {
    projectId: string;
    agentName: string;
    paths: string[];
    taskId?: string | null;
    reason?: string;
    ttlSeconds?: number;
    force?: boolean;
  }): Promise<{ ok: boolean; claimed: PathClaim[]; conflicts: PathConflict[] }>;

  releasePaths(input: {
    projectId: string;
    agentName?: string;
    paths?: string[];
    claimId?: string;
    releaseAll?: boolean;
    force?: boolean;
  }): Promise<{ released: number }>;

  setAgentWakeConfig(
    projectId: string,
    agentName: string,
    wakeConfig: WakeConfig
  ): Promise<Agent>;
}
