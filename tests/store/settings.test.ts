import { describe, expect, it } from 'vitest';
import { createSettings, validateServerUrl } from '../../src/core/store/settings';
import type { KvStorage } from '../../src/core/store/types';

function mem(): KvStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(k) {
      return data.get(k);
    },
    async set(k, v) {
      data.set(k, structuredClone(v));
    },
  };
}

describe('settings', () => {
  it('returns defaults and generates clientId once, persisted', async () => {
    const st = mem();
    const s1 = createSettings(st);
    const a = await s1.getSettings();
    expect(a.url).toBe('http://127.0.0.1:27183');
    expect(a.token).toBe('');
    expect(a.clientId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await s1.getSettings()).toEqual(a);
    expect(st.data.has('lisbon.settings')).toBe(true);
    const s2 = createSettings(st);
    expect((await s2.getSettings()).clientId).toBe(a.clientId);
  });

  it('concurrent first reads agree on clientId', async () => {
    const s = createSettings(mem());
    const [a, b] = await Promise.all([s.getSettings(), s.getSettings()]);
    expect(a.clientId).toBe(b.clientId);
  });

  it('setSettings merges, keeps clientId, ignores clientId override', async () => {
    const s = createSettings(mem());
    const a = await s.getSettings();
    const b = await s.setSettings({ token: ' abc ', clientId: 'evil' } as never);
    expect(b.token).toBe('abc');
    expect(b.clientId).toBe(a.clientId);
    const c = await s.setSettings({ url: 'http://localhost:4000' });
    expect(c.url).toBe('http://localhost:4000');
    expect(c.token).toBe('abc');
  });

  it.each([
    'http://127.0.0.1:27183',
    'http://localhost:1234',
    'http://localhost:1234/',
  ])('accepts %s', (u) => {
    expect(() => validateServerUrl(u)).not.toThrow();
  });

  it.each([
    'https://127.0.0.1:27183',
    'http://example.com:27183',
    'http://127.0.0.1.evil.com',
    'http://192.168.1.5:27183',
    'http://0.0.0.0:27183',
    'http://user:pw@127.0.0.1:27183',
    'ftp://127.0.0.1',
    'not a url',
    '',
    'http://127.0.0.1:27183/some/path',
  ])('rejects %s', (u) => {
    expect(() => validateServerUrl(u)).toThrow(/127\.0\.0\.1|localhost|URL/i);
  });

  it('setSettings rejects a remote url and stores nothing', async () => {
    const st = mem();
    const s = createSettings(st);
    await s.getSettings();
    await expect(s.setSettings({ url: 'http://evil.example' })).rejects.toThrow(/localhost/);
    expect((await s.getSettings()).url).toBe('http://127.0.0.1:27183');
  });

  it('a tampered stored url falls back to the default', async () => {
    const st = mem();
    await st.set('lisbon.settings', { url: 'http://evil.example', token: 't', clientId: 'c1' });
    const s = await createSettings(st).getSettings();
    expect(s.url).toBe('http://127.0.0.1:27183');
    expect(s.token).toBe('t');
    expect(s.clientId).toBe('c1');
  });
});
