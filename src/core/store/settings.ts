import type { KvStorage } from './types';

export interface Settings {
  url: string;
  token: string;
  clientId: string;
}

export const SETTINGS_KEY = 'lisbon.settings';
export const DEFAULT_URL = 'http://127.0.0.1:27183';

/**
 * The extension may only ever talk to a server on this machine.
 * Returns the normalised origin (no trailing slash); throws a clear error otherwise.
 */
export function validateServerUrl(input: string): string {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    throw new Error('Server URL is not a valid URL');
  }
  if (u.protocol !== 'http:') throw new Error('Server URL must use http:// (local server only)');
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
    throw new Error('Server URL host must be 127.0.0.1 or localhost; remote servers are not allowed');
  }
  if (u.username || u.password) throw new Error('Server URL must not contain credentials (127.0.0.1 or localhost only)');
  if (u.pathname !== '/' || u.search || u.hash) throw new Error('Server URL must not contain a path (127.0.0.1 or localhost origin only)');
  return u.origin;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function createSettings(storage: KvStorage) {
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = lock.then(fn, fn);
    lock = p.catch(() => undefined);
    return p;
  };

  async function load(): Promise<Settings> {
    const raw = await storage.get(SETTINGS_KEY);
    const o = isObj(raw) ? raw : {};
    let url = DEFAULT_URL;
    if (typeof o.url === 'string') {
      try {
        url = validateServerUrl(o.url);
      } catch {
        url = DEFAULT_URL;
      }
    }
    const token = typeof o.token === 'string' ? o.token : '';
    let clientId = typeof o.clientId === 'string' && o.clientId ? o.clientId : '';
    if (!clientId) {
      clientId = crypto.randomUUID();
      await storage.set(SETTINGS_KEY, { url, token, clientId });
      // Another extension context may have raced us; converge on what is stored.
      const again = await storage.get(SETTINGS_KEY);
      if (isObj(again) && typeof again.clientId === 'string' && again.clientId) clientId = again.clientId;
    }
    return { url, token, clientId };
  }

  return {
    getSettings: () => serial(load),
    setSettings: (patch: Partial<Pick<Settings, 'url' | 'token'>>) =>
      serial(async () => {
        const cur = await load();
        const next: Settings = { ...cur };
        if (patch.url !== undefined) next.url = validateServerUrl(patch.url);
        if (patch.token !== undefined) next.token = String(patch.token).trim();
        await storage.set(SETTINGS_KEY, next);
        return next;
      }),
  };
}

/** Adapter over a chrome.storage area (chrome.storage.local by default). */
export function chromeKv(area?: chrome.storage.StorageArea): KvStorage {
  const a = () => area ?? chrome.storage.local;
  return {
    async get(key) {
      const r = await a().get(key);
      return r[key];
    },
    async set(key, value) {
      await a().set({ [key]: value });
    },
  };
}

let shared: ReturnType<typeof createSettings> | undefined;
function def() {
  return (shared ??= createSettings(chromeKv()));
}
export const getSettings = (): Promise<Settings> => def().getSettings();
export const setSettings = (patch: Partial<Pick<Settings, 'url' | 'token'>>): Promise<Settings> => def().setSettings(patch);
