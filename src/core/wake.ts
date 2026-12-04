import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Agent, Message, Project } from '../types.js';

const execFileAsync = promisify(execFile);

export interface WakeContext {
  project: Project;
  agent: Agent;
  message?: Message;
  reason: string;
}

export interface WakeResult {
  adapter: string;
  ok: boolean;
  detail: string;
  skipped?: boolean;
}

export type CommandExecutor = (
  file: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeout?: number }
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecutor: CommandExecutor = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    env: options?.env,
    timeout: options?.timeout ?? 8000,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

export class WakeEngine {
  private readonly lastWakeAt = new Map<string, number>();
  private readonly executor: CommandExecutor;
  private readonly defaultCooldownMs: number;

  constructor(options: { executor?: CommandExecutor; defaultCooldownMs?: number } = {}) {
    this.executor = options.executor ?? defaultExecutor;
    this.defaultCooldownMs = options.defaultCooldownMs ?? 15000;
  }

  async wake(ctx: WakeContext, opts: { force?: boolean } = {}): Promise<WakeResult> {
    const cfg = ctx.agent.wakeConfig;
    if (!cfg || cfg.type === 'none') {
      return { adapter: 'none', ok: true, detail: 'No wake adapter configured', skipped: true };
    }

    const key = `${ctx.project.id}:${ctx.agent.name}`;
    const cooldownMs = cfg.cooldownMs ?? this.defaultCooldownMs;
    const now = Date.now();
    const prev = this.lastWakeAt.get(key) ?? 0;

    if (!opts.force && now - prev < cooldownMs) {
      return {
        adapter: cfg.type,
        ok: true,
        detail: `Skipped due to cooldown (${cooldownMs - (now - prev)}ms remaining)`,
        skipped: true,
      };
    }

    this.lastWakeAt.set(key, now);

    if (cfg.type === 'tmux') {
      return this.wakeTmux(cfg.target, ctx);
    }

    if (cfg.type === 'command') {
      return this.wakeCommand(cfg.command, ctx);
    }

    return { adapter: 'unknown', ok: false, detail: 'Unsupported wake adapter' };
  }

  private async wakeTmux(target: string, ctx: WakeContext): Promise<WakeResult> {
    const promptText = `[ai-cowork] New message for @${ctx.agent.name} (${ctx.reason}). Call check_inbox to read and respond.`;
    try {
      await this.executor('tmux', ['send-keys', '-t', target, '-l', promptText]);
      await this.executor('tmux', ['send-keys', '-t', target, 'Enter']);
      return { adapter: 'tmux', ok: true, detail: `Sent wake prompt to tmux target ${target}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { adapter: 'tmux', ok: false, detail: `tmux wake failed (${target}): ${msg}` };
    }
  }

  private async wakeCommand(command: string, ctx: WakeContext): Promise<WakeResult> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AI_COWORK_PROJECT_ID: ctx.project.id,
      AI_COWORK_PROJECT_NAME: ctx.project.name,
      AI_COWORK_PROJECT_ROOT: ctx.project.rootPath,
      AI_COWORK_TARGET_AGENT: ctx.agent.name,
      AI_COWORK_WAKE_REASON: ctx.reason,
      AI_COWORK_FROM_AGENT: ctx.message?.fromAgent ?? '',
      AI_COWORK_THREAD_ID: ctx.message?.threadId ?? '',
      AI_COWORK_MESSAGE_ID: ctx.message?.id ?? '',
      AI_COWORK_MESSAGE_KIND: ctx.message?.kind ?? '',
    };

    try {
      const { stdout, stderr } = await this.executor('sh', ['-c', command], { env });
      const output = (stdout || stderr).trim().slice(0, 240);
      return {
        adapter: 'command',
        ok: true,
        detail: output || 'Executed custom wake command',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { adapter: 'command', ok: false, detail: `Custom wake command failed: ${msg}` };
    }
  }
}
