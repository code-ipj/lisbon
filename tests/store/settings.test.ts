import { describe, expect, it, vi } from 'vitest';
import { createSettings, onSettingsChanged, validateServerUrl } from '../../src/core/store/settings';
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
  it('returns defaults and reads are side-effect free', async () => {
    const st = mem();
    const a = await createSettings(st).getSettings();
    expect(a).toEqual({ url: 'http://127.0.0.1:27183', token: '' });
    expect(st.data.size).toBe(0);
  });

  it('clientId lives under its own key, generated once, stable across instances', async () => {
    const st = mem();
    const id = await createSettings(st).getClientId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(st.data.get('lisbon.clientId')).toBe(id);
    expect(await createSettings(st).getClientId()).toBe(id);
    expect(st.data.has('lisbon.settings')).toBe(false);
  });

  it('concurrent first reads agree on clientId', async () => {
    const s = createSettings(mem());
    const [a, b] = await Promise.all([s.getClientId(), s.getClientId()]);
    expect(a).toBe(b);
  });

  it('two contexts racing converge on the stored clientId', async () => {
    const st = mem();
    const [a, b] = await Promise.all([createSettings(st).getClientId(), createSettings(st).getClientId()]);
    expect(a).toBe(b);
  });

  it('setSettings merges, never writes clientId, notifies listeners', async () => {
    const st = mem();
    const s = createSettings(st);
    const cb = vi.fn();
    const off = onSettingsChanged(cb);
    const b = await s.setSettings({ token: ' abc ', clientId: 'evil' } as never);
    expect(b.token).toBe('abc');
    expect(st.data.has('lisbon.clientId')).toBe(false);
    expect(JSON.stringify(st.data.get('lisbon.settings'))).not.toContain('evil');
    const c = await s.setSettings({ url: 'http://localhost:4000' });
    expect(c).toEqual({ url: 'http://localhost:4000', token: 'abc' });
    expect(cb).toHaveBeenCalledTimes(2);
    off();
  });

  it('getConnection returns url, token and clientId', async () => {
    const s = createSettings(mem());
    const c = await s.getConnection();
    expect(c.clientId).toMatch(/^[0-9a-f-]{36}$/);
    expect(c.url).toBe('http://127.0.0.1:27183');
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
    await expect(s.setSettings({ url: 'http://evil.example' })).rejects.toThrow(/localhost/);
    expect(st.data.size).toBe(0);
  });

  it('a tampered stored url falls back to the default', async () => {
    const st = mem();
    await st.set('lisbon.settings', { url: 'http://evil.example', token: 't' });
    expect(await createSettings(st).getSettings()).toEqual({ url: 'http://127.0.0.1:27183', token: 't' });
  });
});
