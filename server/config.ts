import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Config { token: string; port: number; dbPath: string }

export const DEFAULT_PORT = 27183;

export function defaultConfigDir(_platform: string, home: string): string {
  return join(home, '.config', 'lisbon');
}

export function defaultDbPath(platform: string, home: string): string {
  if (platform === 'linux') return join(home, '.local', 'share', 'lisbon', 'lisbon.db');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Lisbon', 'lisbon.db');
  return join(home, '.lisbon', 'lisbon.db');
}

export const configPath = (dir: string): string => join(dir, 'config.json');

export async function saveConfig(dir: string, cfg: Config): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = configPath(dir);
  await writeFile(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  await chmod(file, 0o600);
}

/** Reads the config, creating token and defaults on first run. */
export async function loadConfig(
  dir: string,
  env: { platform: string; home: string } = { platform: process.platform, home: process.env.HOME ?? '' },
): Promise<Config> {
  let existing: Partial<Config> = {};
  try {
    existing = JSON.parse(await readFile(configPath(dir), 'utf8')) as Partial<Config>;
  } catch {
    // first run or unreadable: fall through to defaults
  }
  const cfg: Config = {
    token: typeof existing.token === 'string' && /^[0-9a-f]{64}$/.test(existing.token)
      ? existing.token
      : randomBytes(32).toString('hex'),
    port: typeof existing.port === 'number' ? existing.port : DEFAULT_PORT,
    dbPath: typeof existing.dbPath === 'string' ? existing.dbPath : defaultDbPath(env.platform, env.home),
  };
  if (JSON.stringify(cfg) !== JSON.stringify(existing)) await saveConfig(dir, cfg);
  return cfg;
}
