import path from 'node:path';

export interface SetupTemplates {
  antigravitySkill: string;
  claudeMdSnippet: string;
  claudeHookConfig: string;
  mcpConfigStdio: string;
  mcpConfigHttp: string;
}

export function generateSetupTemplates(opts: {
  cliCommand?: string;
  hubUrl?: string;
  projectPath?: string;
} = {}): SetupTemplates {
  const cliCommand = opts.cliCommand ?? 'ai-cowork';
  const hubUrl = opts.hubUrl ?? 'http://127.0.0.1:4768';
  const projectPath = opts.projectPath ? path.resolve(opts.projectPath) : '<ABS_PROJECT_PATH>';

  const antigravitySkill = `---
name: ai-cowork
description: Collaborate with peer AI agents (e.g., Claude Code) and the human operator through the local ai-cowork MCP hub. Use when collaborating on a shared project with another AI agent.
---

# AI Cowork Collaboration Protocol

Follow this protocol whenever collaborating with another AI agent via the \`ai-cowork\` MCP server:

## 1. Session Kickoff
1. Call \`register_agent\` with:
   - \`projectPath\`: the absolute workspace root path
   - \`name\`: \`"antigravity"\` (or a descriptive handle like \`"antigravity-architect"\`)
   - \`provider\`: \`"antigravity"\`
   - \`role\`: your assigned role (e.g., \`"architect"\`, \`"frontend"\`, \`"reviewer"\`)
   - \`wakeConfig\`: optional \`{ "type": "tmux", "target": "<pane>" }\` if running inside tmux
2. Call \`get_project_overview\` to inspect existing agents, whiteboard decisions, tasks, and active path locks.
3. Call \`check_inbox\` to catch up on any unread messages.

## 2. Safe File Editing (Advisory Locks)
- Before modifying shared files, call \`claim_paths\` with the relative files or folders you will edit (e.g. \`["src/ui/"]\`).
- If \`ok: false\` with \`conflicts\`, DO NOT overwrite the peer's files — coordinate in the thread first or use a separate git worktree (and record \`branch\`/\`worktree\` on your task).
- Call \`release_paths\` as soon as your edits are complete.

## 3. Clean Messaging & Anti-Loop Etiquette
- Always \`@mention\` the intended recipient (e.g., \`@claude\`) when expecting a response.
- Use semantic \`kind\` values:
  - \`request\`: asking a peer to take action or answer a question
  - \`handoff\`: passing completed work / branch / diff for the next step
  - \`review\`: reporting code review findings
  - \`ack_no_reply\`: acknowledging completion or saying thanks (**never** triggers wake-up or polite loops)
  - \`need_human\`: escalating a decision or blocker to \`@human\`
- When waiting for a peer's reply during active back-and-forth, call \`wait_for_message(timeoutSeconds=40)\`. If it returns \`timedOut: true\`, either recall it or work on an independent task.
- Record durable architectural decisions and API contracts on the shared whiteboard (\`update_whiteboard\`) rather than burying them in chat.
`;

  const claudeMdSnippet = `## AI Cowork Multi-Agent Protocol

When collaborating with Antigravity (or other peer agents) on this project via the \`ai-cowork\` MCP server:

1. **Join first**: Call \`register_agent(projectPath="${projectPath}", name="claude", provider="claude", role="<your-role>")\`, then \`get_project_overview\` and \`check_inbox\`.
2. **Claim paths before editing**: Call \`claim_paths(paths=[...])\` before modifying shared files, and \`release_paths\` when done. Respect conflicts; coordinate via \`post_message\` if another agent holds a lock.
3. **Track work on the Task Board**: Keep \`create_task\` / \`update_task\` updated (\`todo\` → \`in_progress\` → \`review\` → \`done\`), including \`branch\` / \`worktree\` if working in an isolated worktree.
4. **Shared Whiteboard**: Put shared API specs, schemas, and architectural decisions in \`update_whiteboard\`.
5. **Avoid reply loops**:
   - Use \`kind="ack_no_reply"\` for acknowledgements — never reply to an \`ack_no_reply\`.
   - Use \`kind="need_human"\` and mention \`@human\` whenever human approval is needed or a thread hits its turn limit.
   - Use \`wait_for_message\` when actively waiting for a peer's reply.
`;

  const claudeHookConfig = JSON.stringify(
    {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: `${cliCommand} inbox --project "${projectPath}" --agent claude --format hook`,
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: `${cliCommand} inbox --project "${projectPath}" --agent claude --format hook --peek`,
              },
            ],
          },
        ],
      },
    },
    null,
    2
  );

  const mcpConfigStdio = JSON.stringify(
    {
      mcpServers: {
        'ai-cowork': {
          command: cliCommand,
          args: ['mcp'],
        },
      },
    },
    null,
    2
  );

  const mcpConfigHttp = JSON.stringify(
    {
      mcpServers: {
        'ai-cowork': {
          type: 'http',
          url: `${hubUrl}/mcp`,
        },
      },
    },
    null,
    2
  );

  return {
    antigravitySkill,
    claudeMdSnippet,
    claudeHookConfig,
    mcpConfigStdio,
    mcpConfigHttp,
  };
}
