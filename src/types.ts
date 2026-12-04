export type AgentProvider = 'antigravity' | 'claude' | 'human' | 'other';
export type AgentStatus = 'online' | 'waiting' | 'idle' | 'offline';

export type WakeConfig =
  | { type: 'none' }
  | { type: 'tmux'; target: string; cooldownMs?: number }
  | { type: 'command'; command: string; cooldownMs?: number };

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  paused: boolean;
  defaultMaxTurns: number;
  createdAt: string;
  updatedAt: string;
}

export interface Agent {
  id: string;
  projectId: string;
  name: string;
  provider: AgentProvider;
  role: string;
  status: AgentStatus;
  branch: string | null;
  worktree: string | null;
  wakeConfig: WakeConfig;
  lastSeenAt: string;
  createdAt: string;
}

export interface Channel {
  id: string;
  projectId: string;
  name: string;
  description: string;
  createdAt: string;
}

export type ThreadStatus = 'active' | 'paused_turn_limit' | 'resolved';

export interface Thread {
  id: string;
  projectId: string;
  channelId: string;
  title: string;
  status: ThreadStatus;
  turnCount: number;
  maxTurns: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type MessageKind =
  | 'chat'
  | 'request'
  | 'handoff'
  | 'review'
  | 'ack_no_reply'
  | 'need_human'
  | 'system';

export interface Message {
  id: string;
  seq: number;
  projectId: string;
  threadId: string;
  fromAgent: string;
  toAgents: string[];
  kind: MessageKind;
  body: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export type TaskStatus = 'todo' | 'in_progress' | 'review' | 'done' | 'blocked';
export type TaskPriority = 'low' | 'medium' | 'high';

export interface Task {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: string | null;
  reviewer: string | null;
  branch: string | null;
  worktree: string | null;
  threadId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface WhiteboardEntry {
  id: string;
  projectId: string;
  key: string;
  title: string;
  content: string;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

export interface PathClaim {
  id: string;
  projectId: string;
  agentName: string;
  pathPattern: string;
  taskId: string | null;
  reason: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface PathConflict {
  existingClaim: PathClaim;
  requestedPattern: string;
}

export interface WakeRecord {
  id: string;
  projectId: string;
  targetAgent: string;
  adapter: string;
  reason: string;
  ok: boolean;
  detail: string;
  createdAt: string;
}

export type HubEventType =
  | 'global.updated'
  | 'project.updated'
  | 'agent.updated'
  | 'channel.created'
  | 'thread.updated'
  | 'message.created'
  | 'task.updated'
  | 'whiteboard.updated'
  | 'claim.updated'
  | 'wake.triggered';

export interface HubEvent<T = unknown> {
  type: HubEventType;
  projectId?: string;
  timestamp: string;
  data: T;
}

export interface InboxMessage extends Message {
  threadTitle: string;
  channelName: string;
}

export interface WaitResult {
  timedOut: boolean;
  paused?: boolean;
  messages: InboxMessage[];
  hint: string;
}

export interface ProjectSnapshot {
  globalPaused: boolean;
  project: Project;
  agents: Agent[];
  channels: Channel[];
  threads: Thread[];
  tasks: Task[];
  whiteboard: WhiteboardEntry[];
  claims: PathClaim[];
  recentWakes: WakeRecord[];
}
