import type { KvStorage } from './types';

export interface Settings {
  url: string;
  token: string;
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

export const CLIENT_ID_KEY = 'lisbon.clientId';

type Listener = () => void;
const listeners = new Set<Listener>();
/** In-process notification after setSettings (the RPC store flushes and drops cached status). */
export function onSettingsChanged(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Test hook. */
export const settingsListenerCount = (): number => listeners.size;

export function createSettings(storage: KvStorage) {
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = lock.then(fn, fn);
    lock = p.catch(() => undefined);
    return p;
  };

  /** Side-effect free: never writes. */
  async function load(): Promise<{ url: string; token: string }> {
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
    return { url, token: typeof o.token === 'string' ? o.token : '' };
  }

  /** Generated once under its own key; get-set-get so racing contexts converge on the stored value. */
  async function loadClientId(): Promise<string> {
    const cur = await storage.get(CLIENT_ID_KEY);
    if (typeof cur === 'string' && cur) return cur;
    await storage.set(CLIENT_ID_KEY, crypto.randomUUID());
    const again = await storage.get(CLIENT_ID_KEY);
    if (typeof again === 'string' && again) return again;
    throw new Error('could not persist clientId');
  }

  const getClientId = () => serial(loadClientId);
  return {
    getSettings: () => serial(load),
    getClientId,
    /** url + token + clientId, as the RPC store wants them. */
    getConnection: () =>
      serial(async () => ({ ...(await load()), clientId: await loadClientId() })),
    setSettings: (patch: Partial<Settings>) =>
      serial(async () => {
        const cur = await load();
        const next = { ...cur };
        if (patch.url !== undefined) next.url = validateServerUrl(patch.url);
        if (patch.token !== undefined) next.token = String(patch.token).trim();
        await storage.set(SETTINGS_KEY, next); // never writes clientId
        for (const l of [...listeners]) {
          try {
            l();
          } catch {
            /* listener failure must not fail the save */
          }
        }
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
export const getClientId = (): Promise<string> => def().getClientId();
export const getConnection = () => def().getConnection();
export const setSettings = (patch: Partial<Settings>): Promise<Settings> => def().setSettings(patch);
/** For other contexts: call cb when the settings key changes in storage (wire to store.settingsChanged). */
export function watchSettingsChanges(cb: () => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SETTINGS_KEY in changes) cb();
  });
}
