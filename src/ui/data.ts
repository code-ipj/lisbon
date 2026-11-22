/**
 * UI-side access: read-only calls to the local Lisbon server, and messages to the background
 * (reminder control, connection status).
 *
 * Popup, dashboard and settings are READ-ONLY clients of the server: they never write the offline
 * buffer and never generate a clientId (the background owns both). The only writes here are the
 * explicit database path change from the settings page (`POST /config`) and the one-time legacy
 * import (core/store/import.ts), which uses the background-owned clientId.
 * The token is sent only in the Authorization header and is never logged.
 */
import { BG_MESSAGE_TARGET, type BgRequest, type BgResponse } from '../background/api';
import { CLIENT_ID_KEY, getSettings, validateServerUrl } from '../core/store/settings';
import { StoreUnavailableError, type ConnectionStatus } from '../core/store/types';
import type { Reminder, Session } from '../core/types';

export async function sendBg(req: Omit<BgRequest, 'target'>): Promise<BgResponse> {
  const res = (await chrome.runtime.sendMessage({ ...req, target: BG_MESSAGE_TARGET })) as BgResponse | undefined;
  return res ?? { ok: false, error: 'no response from background' };
}

/** Connection state as the background sees it (null if the background did not answer). */
export async function backgroundStatus(): Promise<ConnectionStatus | null> {
  try {
    const r = await sendBg({ type: 'status' });
    return r.ok && r.status ? r.status : null;
  } catch {
    return null;
  }
}

/**
 * This browser's clientId for the legacy import: read from storage, or asked from the background
 * (which owns generation) when it does not exist yet. Never generated here.
 */
export async function browserClientId(
  read: () => Promise<unknown> = async () => (await chrome.storage.local.get(CLIENT_ID_KEY))[CLIENT_ID_KEY],
  ask: () => Promise<BgResponse> = () => sendBg({ type: 'clientId' }),
): Promise<string> {
  const cur = await read();
  if (typeof cur === 'string' && cur) return cur;
  const r = await ask();
  if (r.ok && typeof r.clientId === 'string' && r.clientId) return r.clientId;
  throw new Error(r.ok ? 'The background did not return an id for this browser.' : r.error);
}

export interface Conn {
  url: string;
  token: string;
}

const REQUEST_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 3000;

const timeout = (ms: number): AbortSignal | undefined =>
  typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;

/** Normalised base URL, or undefined when the settings cannot be used (no token / non-local URL). */
function base(conn: Conn): string | undefined {
  if (!conn.token) return undefined;
  try {
    return validateServerUrl(conn.url);
  } catch {
    return undefined;
  }
}

async function errorText(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body?.error === 'string' ? body.error : undefined;
  } catch {
    return undefined;
  }
}

/** Sentence describing an unexpected (non-auth, non-400) HTTP answer, with the server's error text if any. */
async function httpDetail(res: Response): Promise<string> {
  const err = await errorText(res);
  return `The server answered with HTTP ${res.status}${err ? ` (${err})` : ''}.`;
}
export const NOT_LISBON = 'The answer did not come from a Lisbon server.';

export type HealthResult =
  | { kind: 'ok'; version: string; dbPath: string }
  | { kind: 'unauthorized' }
  /** Network failure only: nothing answered. */
  | { kind: 'unreachable' }
  /** Something answered, but not as a working Lisbon server would. `detail` is a full sentence. */
  | { kind: 'bad-response'; detail: string }
  | { kind: 'unconfigured' };

/** `GET /health` with the given (possibly unsaved) url and token. Never throws. */
export async function checkHealth(conn: Conn, f: typeof fetch = globalThis.fetch): Promise<HealthResult> {
  const b = base(conn);
  if (!b) return { kind: 'unconfigured' };
  let res: Response;
  try {
    res = await f(`${b}/health`, { headers: { Authorization: `Bearer ${conn.token}` }, signal: timeout(HEALTH_TIMEOUT_MS) });
  } catch {
    return { kind: 'unreachable' };
  }
  if (res.status === 401 || res.status === 403) return { kind: 'unauthorized' };
  if (!res.ok) return { kind: 'bad-response', detail: await httpDetail(res) };
  try {
    const body = (await res.json()) as { ok?: unknown; version?: unknown; dbPath?: unknown };
    if (body?.ok !== true || typeof body.dbPath !== 'string') throw new Error('shape');
    return { kind: 'ok', version: typeof body.version === 'string' ? body.version : 'unknown', dbPath: body.dbPath };
  } catch {
    return { kind: 'bad-response', detail: NOT_LISBON };
  }
}

export type PathChangeResult =
  | { ok: true; dbPath: string }
  | { ok: false; kind: 'rejected'; message: string }
  | { ok: false; kind: 'unauthorized' | 'unreachable' | 'unconfigured' }
  | { ok: false; kind: 'bad-response'; detail: string };

/** `POST /config {dbPath}`. A 400 carries the server's validation message. Never throws. */
export async function changeDbPath(conn: Conn, dbPath: string, f: typeof fetch = globalThis.fetch): Promise<PathChangeResult> {
  const b = base(conn);
  if (!b) return { ok: false, kind: 'unconfigured' };
  let res: Response;
  try {
    res = await f(`${b}/config`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dbPath }),
      signal: timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: 'unreachable' };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, kind: 'unauthorized' };
  if (res.status === 400) return { ok: false, kind: 'rejected', message: (await errorText(res)) ?? 'The server rejected this path.' };
  if (!res.ok) return { ok: false, kind: 'bad-response', detail: await httpDetail(res) };
  try {
    const body = (await res.json()) as { ok?: unknown; dbPath?: unknown };
    if (body?.ok === true && typeof body.dbPath === 'string') return { ok: true, dbPath: body.dbPath };
  } catch {
    /* fall through */
  }
  return { ok: false, kind: 'bad-response', detail: NOT_LISBON };
}

export interface Reader {
  sessionsInRange(from: number, to: number): Promise<Session[]>;
  listReminders(): Promise<Reminder[]>;
}

/**
 * Read-only RPC client for the UI. Connection problems (no settings, wrong token, nothing
 * listening) throw StoreUnavailableError so pages can show the right banner; a server that
 * answers with an error throws a plain Error carrying its detail. No buffer, no clientId, no retries.
 */
export function createReader(opts: { getSettings: () => Promise<Conn>; fetch?: typeof fetch }): Reader {
  async function read<T>(method: string, args: unknown[]): Promise<T> {
    const conn = await opts.getSettings();
    const b = base(conn);
    if (!b) throw new StoreUnavailableError('unconfigured', 'Server URL or token is not configured');
    let res: Response;
    try {
      res = await (opts.fetch ?? globalThis.fetch)(`${b}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, args }),
        signal: timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new StoreUnavailableError('unreachable', 'Cannot reach the Lisbon server');
    }
    if (res.status === 401 || res.status === 403) throw new StoreUnavailableError('unauthorized', 'Server rejected the token');
    // The server answered: these are server or protocol errors, not "server not running".
    if (res.status === 400) throw new Error(`Invalid request rejected by server: ${(await errorText(res)) ?? 'bad request'}`);
    if (!res.ok) throw new Error(`Server error: ${await httpDetail(res)}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error(NOT_LISBON);
    }
    if (typeof body !== 'object' || body === null || (body as { ok?: unknown }).ok !== true) throw new Error(NOT_LISBON);
    return (body as { result: T }).result;
  }
  return {
    sessionsInRange: (from, to) => read('sessionsInRange', [from, to]),
    listReminders: () => read('listReminders', []),
  };
}

let shared: Reader | undefined;
/** One reader per page, using the saved url/token (side-effect free: never creates a clientId). */
export function getReader(): Reader {
  return (shared ??= createReader({ getSettings }));
}

export function openSettings(): void {
  void chrome.runtime.openOptionsPage();
}

export interface TabsApi {
  query(q: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>;
  update(id: number, p: chrome.tabs.UpdateProperties): Promise<unknown>;
  create(p: chrome.tabs.CreateProperties): Promise<unknown>;
  focusWindow(windowId: number): Promise<unknown>;
}

const chromeTabs = (): TabsApi => ({
  query: (q) => chrome.tabs.query(q),
  update: (id, p) => chrome.tabs.update(id, p),
  create: (p) => chrome.tabs.create(p),
  focusWindow: (w) => chrome.windows.update(w, { focused: true }),
});

/** Focus an already open tab showing `url` (query/hash ignored), else open a new one. */
export async function openOrFocus(url: string, api: TabsApi = chromeTabs()): Promise<void> {
  const same = (u?: string) => !!u && (u === url || u.startsWith(`${url}?`) || u.startsWith(`${url}#`));
  let existing: chrome.tabs.Tab | undefined;
  try {
    existing = (await api.query({})).find((t) => t.id !== undefined && same(t.url));
  } catch {
    existing = undefined;
  }
  if (existing?.id !== undefined) {
    await api.update(existing.id, { active: true });
    if (existing.windowId !== undefined) await api.focusWindow(existing.windowId).catch(() => undefined);
    return;
  }
  await api.create({ url });
}

export function openDashboard(): void {
  void openOrFocus(chrome.runtime.getURL('dashboard.html'));
}
