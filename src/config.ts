import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface HubConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  tokenPath: string;
  authToken?: string;
  allowedHosts?: string[];
  baseUrl: string;
  defaultMaxTurns: number;
  defaultClaimTtlSeconds: number;
  defaultWakeCooldownMs: number;
  maxWaitSeconds: number;
}

export function readTokenFile(tokenPath: string): string | undefined {
  try {
    const raw = fs.readFileSync(tokenPath, 'utf8').trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

export function writeTokenFile(tokenPath: string, token: string): void {
  const dir = path.dirname(tokenPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {
    // ignore on filesystems that don't support POSIX chmod
  }
}

export function loadConfig(overrides: Partial<HubConfig> = {}): HubConfig {
  const host = overrides.host ?? process.env.AI_COWORK_HOST ?? '127.0.0.1';
  const port =
    overrides.port ??
    (process.env.AI_COWORK_PORT ? Number.parseInt(process.env.AI_COWORK_PORT, 10) : 4768);
  const dataDir =
    overrides.dataDir ??
    process.env.AI_COWORK_DATA_DIR ??
    path.join(os.homedir(), '.ai-cowork');
  const dbPath =
    overrides.dbPath ??
    process.env.AI_COWORK_DB_PATH ??
    path.join(dataDir, 'hub.db');
  const tokenPath =
    overrides.tokenPath ??
    process.env.AI_COWORK_TOKEN_PATH ??
    path.join(dataDir, 'token');
  const authToken = overrides.authToken ?? process.env.AI_COWORK_TOKEN;
  const envAllowedHosts = process.env.AI_COWORK_ALLOWED_HOSTS
    ? process.env.AI_COWORK_ALLOWED_HOSTS.split(',')
        .map((h) => h.trim())
        .filter(Boolean)
    : undefined;
  const allowedHosts = overrides.allowedHosts ?? envAllowedHosts;
  const baseUrl =
    overrides.baseUrl ??
    process.env.AI_COWORK_URL ??
    `http://${host}:${port}`;

  return {
    host,
    port,
    dataDir,
    dbPath,
    tokenPath,
    authToken,
    allowedHosts,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    defaultMaxTurns: overrides.defaultMaxTurns ?? 12,
    defaultClaimTtlSeconds: overrides.defaultClaimTtlSeconds ?? 1800,
    defaultWakeCooldownMs: overrides.defaultWakeCooldownMs ?? 15000,
    maxWaitSeconds: overrides.maxWaitSeconds ?? 55,
  };
}
