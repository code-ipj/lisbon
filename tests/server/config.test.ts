import { mkdtemp, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfigDir, defaultDbPath, loadConfig } from '../../server/config';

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
});
