import { mkdtemp, stat, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, defaultConfigDir, defaultDbPath, defaultDbPathFor, loadConfig } from '../../server/config';
import { createStore } from '../../server/store';

const env = { platform: 'linux', home: '/h' };

describe('config', () => {
  it('creates a 64-hex token with mode 0600 and reuses it', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'lisbon-cfg-')), 'nested');
    const a = await loadConfig(dir, env);
    expect(a.token).toMatch(/^[0-9a-f]{64}$/);
    expect(a.port).toBe(27183);
    expect(a.dbPath).toBe('/h/.local/share/lisbon/lisbon.db');
    expect((await stat(join(dir, 'config.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const b = await loadConfig(dir, env);
    expect(b).toEqual(a);
    expect(JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')).token).toBe(a.token);
  });

  it('default paths per platform', () => {
    expect(defaultDbPath('linux', '/h')).toBe('/h/.local/share/lisbon/lisbon.db');
    expect(defaultDbPath('darwin', '/Users/u')).toBe('/Users/u/Library/Application Support/Lisbon/lisbon.db');
    expect(defaultDbPath('win32', 'C:/u')).toBe('C:/u/.lisbon/lisbon.db');
    expect(defaultConfigDir('linux', '/h')).toBe('/h/.config/lisbon');
  });

  it('corrupt or invalid config throws ConfigError and is never overwritten', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lisbon-cfg-'));
    const file = join(dir, 'config.json');
    const good = 'a'.repeat(64);
    for (const body of [
      '{ nope', '[]', '{"token":"short","port":27183,"dbPath":"/x.db"}',
      `{"token":"${good}","port":80,"dbPath":"/x.db"}`,
      `{"token":"${good}","port":27183.5,"dbPath":"/x.db"}`,
      `{"token":"${good}","port":27183,"dbPath":"rel.db"}`,
    ]) {
      await writeFile(file, body);
      const err = await loadConfig(dir, env).catch((e) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect(err.message).toContain(file);
      expect(await readFile(file, 'utf8')).toBe(body);
    }
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('an explicit non-standard --config-dir puts the default database inside it', () => {
    expect(defaultDbPathFor({ configDir: '/tmp/x', explicit: true, platform: 'linux', home: '/h' })).toBe('/tmp/x/lisbon.db');
    // not given, or given as the standard dir (the service unit always passes it): platform default
    expect(defaultDbPathFor({ configDir: '/h/.config/lisbon', explicit: false, platform: 'linux', home: '/h' })).toBe('/h/.local/share/lisbon/lisbon.db');
    expect(defaultDbPathFor({ configDir: '/h/.config/lisbon/', explicit: true, platform: 'linux', home: '/h' })).toBe('/h/.local/share/lisbon/lisbon.db');
  });

  it('a fresh custom config dir creates its database there, never in the user data dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lisbon-cfg-'));
    const home = join(root, 'home'); // fake home: the real one is never consulted
    const configDir = join(root, 'cfg');
    const env = { platform: 'linux', home, dbDefault: defaultDbPathFor({ configDir, explicit: true, platform: 'linux', home }) };
    const cfg = await loadConfig(configDir, env);
    expect(cfg.dbPath).toBe(join(configDir, 'lisbon.db'));
    const store = await createStore({ configDir, env });
    try {
      expect(store.getDbPath()).toBe(join(configDir, 'lisbon.db'));
      expect((await stat(join(configDir, 'lisbon.db'))).isFile()).toBe(true);
      await expect(stat(join(home, '.local'))).rejects.toThrow();
    } finally {
      await store.close();
    }
  });

  it('a config file without dbPath falls back to dbDefault', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lisbon-cfg-'));
    await writeFile(join(dir, 'config.json'), JSON.stringify({ token: 'a'.repeat(64), port: 27183 }));
    expect((await loadConfig(dir, { ...env, dbDefault: join(dir, 'lisbon.db') })).dbPath).toBe(join(dir, 'lisbon.db'));
  });
});
