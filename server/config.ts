import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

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

/**
 * Default database location for a config dir. When the user passed an explicit `--config-dir`
 * that is not the standard one (a test or a second instance), the database defaults to
 * `<configDir>/lisbon.db` so the real user data dir is never touched. The service unit always
 * passes `--config-dir` with the standard dir, which keeps the platform default.
 */
export function defaultDbPathFor(o: { configDir: string; explicit: boolean; platform: string; home: string }): string {
  const custom = o.explicit && resolve(o.configDir) !== resolve(defaultConfigDir(o.platform, o.home));
  return custom ? join(resolve(o.configDir), 'lisbon.db') : defaultDbPath(o.platform, o.home);
}

export interface ConfigEnv {
  platform: string;
  home: string;
  /** Overrides the platform default dbPath (see defaultDbPathFor). */
  dbDefault?: string;
}

export class ConfigError extends Error {
  constructor(file: string, detail: string) {
    super(`Invalid Lisbon config file ${file}: ${detail}. Fix the file or delete it to start fresh.`);
    this.name = 'ConfigError';
  }
}

/** Atomic write: temp file (0600) in the same directory, then rename over the target. */
export async function saveConfig(dir: string, cfg: Config): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = configPath(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

function validate(file: string, raw: unknown, defaults: Config | null): Config {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(file, 'not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.token !== 'string' || !/^[0-9a-f]{64}$/.test(o.token)) throw new ConfigError(file, 'token must be 64 hex characters');
  const port = o.port === undefined && defaults ? defaults.port : o.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new ConfigError(file, 'port must be an integer between 1024 and 65535');
  }
  const dbPath = o.dbPath === undefined && defaults ? defaults.dbPath : o.dbPath;
  if (typeof dbPath !== 'string' || !isAbsolute(dbPath)) throw new ConfigError(file, 'dbPath must be an absolute path');
  return { token: o.token, port, dbPath };
}

/**
 * Reads the config. A missing file creates defaults; an unreadable or invalid file throws
 * ConfigError and is never overwritten.
 */
export async function loadConfig(
  dir: string,
  env: ConfigEnv = { platform: process.platform, home: process.env.HOME ?? '' },
): Promise<Config> {
  const file = configPath(dir);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ConfigError(file, `cannot read (${(e as Error).message})`);
    const cfg: Config = {
      token: randomBytes(32).toString('hex'),
      port: DEFAULT_PORT,
      dbPath: env.dbDefault ?? defaultDbPath(env.platform, env.home),
    };
    await saveConfig(dir, cfg);
    return cfg;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError(file, 'not valid JSON');
  }
  return validate(file, raw, { token: '', port: DEFAULT_PORT, dbPath: env.dbDefault ?? defaultDbPath(env.platform, env.home) });
}
