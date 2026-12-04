import { afterEach, describe, expect, it } from 'vitest';
import { HubError, HubService } from '../src/core/hub.js';
import { WakeEngine } from '../src/core/wake.js';
import { claimPathsOverlap, extractMentions, normalizeClaimPath } from '../src/utils/paths.js';

const openHubs: HubService[] = [];

function createTestHub(wakeCalls?: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }>) {
  const wakeEngine = new WakeEngine({
    defaultCooldownMs: 5000,
    executor: async (file, args, options) => {
      wakeCalls?.push({ file, args, env: options?.env });
      return { stdout: 'ok', stderr: '' };
    },
  });
  const hub = new HubService({
    config: { dbPath: ':memory:', defaultMaxTurns: 3, maxWaitSeconds: 5 },
    wakeEngine,
  });
  openHubs.push(hub);
  return hub;
}

afterEach(() => {
  while (openHubs.length > 0) {
    openHubs.pop()?.close();
  }
});

describe('path utilities', () => {
  it('normalizes paths and detects overlaps conservatively', () => {
    expect(normalizeClaimPath('./src/auth/')).toBe('src/auth');
    expect(claimPathsOverlap('src/auth/', 'src/auth/login.ts')).toBe(true);
    expect(claimPathsOverlap('src/auth/*', 'src/auth/jwt.ts')).toBe(true);
    expect(claimPathsOverlap('src/auth/', 'src/ui/')).toBe(false);
    expect(claimPathsOverlap('*', 'src/ui/Button.tsx')).toBe(true);
  });

  it('extracts @mentions without duplicates', () => {
    expect(extractMentions('Hey @claude and @antigravity, cc @claude!', ['human'])).toEqual([
      'human',
      'claude',
      'antigravity',
    ]);
  });
});

describe('HubService core & guardrails', () => {
  it('enforces advisory path lock conflicts and allows renewal/force/release', () => {
    const hub = createTestHub();
    const { project } = hub.registerAgent({
      projectPath: '/tmp/proj-locks',
      name: 'antigravity',
      provider: 'antigravity',
    });
    hub.registerAgent({ projectId: project.id, name: 'claude', provider: 'claude' });

    const first = hub.claimPaths({
      projectId: project.id,
      agentName: 'antigravity',
      paths: ['src/auth/'],
      reason: 'Implementing OAuth',
    });
    expect(first.ok).toBe(true);
    expect(first.claimed).toHaveLength(1);

    // Overlapping claim by peer is rejected cleanly
    const conflict = hub.claimPaths({
      projectId: project.id,
      agentName: 'claude',
      paths: ['src/auth/session.ts'],
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.conflicts).toHaveLength(1);
    expect(conflict.conflicts[0].existingClaim.agentName).toBe('antigravity');

    // Non-overlapping claim succeeds
    const separate = hub.claimPaths({
      projectId: project.id,
      agentName: 'claude',
      paths: ['src/db/'],
    });
    expect(separate.ok).toBe(true);

    // Release frees the lock
    hub.releasePaths({ projectId: project.id, agentName: 'antigravity', releaseAll: true });
    const afterRelease = hub.claimPaths({
      projectId: project.id,
      agentName: 'claude',
      paths: ['src/auth/session.ts'],
    });
    expect(afterRelease.ok).toBe(true);
  });

  it('prevents polite loops with ack_no_reply and enforces max_turns with human resume', () => {
    const hub = createTestHub();
    const { project } = hub.registerAgent({
      projectPath: '/tmp/proj-turns',
      name: 'antigravity',
      provider: 'antigravity',
    });
    hub.registerAgent({ projectId: project.id, name: 'claude', provider: 'claude' });

    const r1 = hub.postMessage({
      projectId: project.id,
      fromAgent: 'antigravity',
      threadTitle: 'API Design',
      kind: 'request',
      body: '@claude Please draft the schema',
    });
    expect(r1.thread.turnCount).toBe(1);
    expect(r1.turnLimitReached).toBe(false);

    // ack_no_reply does NOT increment turnCount
    const ack = hub.postMessage({
      projectId: project.id,
      threadId: r1.thread.id,
      fromAgent: 'claude',
      kind: 'ack_no_reply',
      body: 'Ack, starting now',
    });
    expect(ack.thread.turnCount).toBe(1);

    // Turns 2 and 3 reach defaultMaxTurns=3
    hub.postMessage({
      projectId: project.id,
      threadId: r1.thread.id,
      fromAgent: 'claude',
      kind: 'handoff',
      body: '@antigravity Draft ready',
    });
    const r3 = hub.postMessage({
      projectId: project.id,
      threadId: r1.thread.id,
      fromAgent: 'antigravity',
      kind: 'review',
      body: '@claude Please adjust field X',
    });
    expect(r3.turnLimitReached).toBe(true);
    expect(r3.thread.status).toBe('paused_turn_limit');

    // Further agent message is blocked
    expect(() =>
      hub.postMessage({
        projectId: project.id,
        threadId: r1.thread.id,
        fromAgent: 'claude',
        kind: 'chat',
        body: 'Trying to keep talking',
      })
    ).toThrow(HubError);

    // Human resumes thread (+5 turns), then agent can post again
    const resumed = hub.resumeThread(r1.thread.id, 5, 'human');
    expect(resumed.status).toBe('active');
    expect(resumed.maxTurns).toBe(8);

    const r4 = hub.postMessage({
      projectId: project.id,
      threadId: r1.thread.id,
      fromAgent: 'claude',
      kind: 'handoff',
      body: '@antigravity Adjusted field X',
    });
    expect(r4.thread.turnCount).toBe(4);
  });

  it('wakes wait_for_message immediately on actionable message and respects pause', async () => {
    const hub = createTestHub();
    const { project } = hub.registerAgent({
      projectPath: '/tmp/proj-wait',
      name: 'antigravity',
      provider: 'antigravity',
    });
    hub.registerAgent({ projectId: project.id, name: 'claude', provider: 'claude' });

    const start = Date.now();
    const waitPromise = hub.waitForMessage(project.id, 'antigravity', { timeoutSeconds: 5 });

    // Send ack_no_reply first — should NOT wake waiter
    setTimeout(() => {
      hub.postMessage({
        projectId: project.id,
        fromAgent: 'claude',
        kind: 'ack_no_reply',
        body: '@antigravity noted',
      });
    }, 30);

    // Send real request shortly after — SHOULD wake waiter immediately
    setTimeout(() => {
      hub.postMessage({
        projectId: project.id,
        fromAgent: 'claude',
        kind: 'request',
        body: '@antigravity Ready for your review!',
      });
    }, 80);

    const result = await waitPromise;
    const elapsed = Date.now() - start;
    expect(result.timedOut).toBe(false);
    expect(elapsed).toBeLessThan(1500);
    expect(result.messages.some((m) => m.body.includes('Ready for your review!'))).toBe(true);

    // Global pause blocks agent posting and interrupts waiter
    hub.setGlobalPaused(true);
    expect(() =>
      hub.postMessage({
        projectId: project.id,
        fromAgent: 'claude',
        body: 'Should fail while paused',
      })
    ).toThrow(/paused/i);

    const pausedWait = await hub.waitForMessage(project.id, 'antigravity', { timeoutSeconds: 5 });
    expect(pausedWait.paused).toBe(true);
  });

  it('triggers external tmux & command wake adapters with cooldown and skips ack_no_reply', async () => {
    const wakeCalls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const hub = createTestHub(wakeCalls);

    const { project } = hub.registerAgent({
      projectPath: '/tmp/proj-wake',
      name: 'antigravity',
      provider: 'antigravity',
    });
    hub.registerAgent({
      projectId: project.id,
      name: 'claude',
      provider: 'claude',
      wakeConfig: { type: 'tmux', target: 'cowork:0.1', cooldownMs: 10000 },
    });

    // ack_no_reply must NOT trigger wake
    hub.postMessage({
      projectId: project.id,
      fromAgent: 'antigravity',
      kind: 'ack_no_reply',
      body: '@claude thanks',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(wakeCalls).toHaveLength(0);

    // request with @claude SHOULD trigger tmux wake (2 calls: send-keys text + Enter)
    hub.postMessage({
      projectId: project.id,
      fromAgent: 'antigravity',
      kind: 'request',
      body: '@claude please implement endpoint',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(wakeCalls).toHaveLength(2);
    expect(wakeCalls[0].file).toBe('tmux');
    expect(wakeCalls[0].args).toContain('cowork:0.1');

    // Immediate second message within cooldown is skipped
    hub.postMessage({
      projectId: project.id,
      fromAgent: 'antigravity',
      kind: 'request',
      body: '@claude one more note',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(wakeCalls).toHaveLength(2);
  });

  it('enforces whiteboard optimistic versioning and exports Markdown', () => {
    const hub = createTestHub();
    const { project } = hub.registerAgent({
      projectPath: '/tmp/proj-wb',
      name: 'antigravity',
      provider: 'antigravity',
    });

    const v1 = hub.upsertWhiteboard({
      projectId: project.id,
      key: 'architecture',
      title: 'System Architecture',
      content: 'Use REST + SSE.',
      updatedBy: 'antigravity',
    });
    expect(v1.version).toBe(1);

    const v2 = hub.upsertWhiteboard({
      projectId: project.id,
      key: 'architecture',
      content: 'Use REST + SSE + SQLite WAL.',
      expectedVersion: 1,
      updatedBy: 'claude',
    });
    expect(v2.version).toBe(2);

    expect(() =>
      hub.upsertWhiteboard({
        projectId: project.id,
        key: 'architecture',
        content: 'Stale write',
        expectedVersion: 1,
        updatedBy: 'antigravity',
      })
    ).toThrow(/version conflict/i);

    hub.createTask({
      projectId: project.id,
      title: 'Build auth module',
      assignee: 'claude',
      branch: 'feat/auth',
      createdBy: 'antigravity',
    });

    const md = hub.exportProjectMarkdown(project.id);
    expect(md).toContain('System Architecture');
    expect(md).toContain('Build auth module');
    expect(md).toContain('feat/auth');
  });
});
