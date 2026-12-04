import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ensureDaemonRunning } from '../daemon/client.js';
import { createCoworkMcpServer } from './server.js';

export async function runStdioMcpServer(options?: {
  url?: string;
  projectId?: string;
  projectPath?: string;
  agentName?: string;
}): Promise<void> {
  const client = await ensureDaemonRunning(
    options?.url ? { baseUrl: options.url } : {}
  );
  const server = createCoworkMcpServer(client, {
    projectId: options?.projectId,
    projectPath: options?.projectPath,
    agentName: options?.agentName,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
