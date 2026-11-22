/**
 * UI-side access: read-only calls to the local Lisbon server, and messages to the background
 * (reminder control, connection status).
 *
 * Popup, dashboard and settings are READ-ONLY clients of the server: they never write the offline
 * buffer and never generate a clientId (the background owns both). The only write here is the
 * explicit database path change from the settings page (`POST /config`).
 * The token is sent only in the Authorization header and is never logged.
 */
import { BG_MESSAGE_TARGET, type BgRequest, type BgResponse } from '../background/api';
import { getSettings, validateServerUrl } from '../core/store/settings';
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

export type HealthResult =
  | { kind: 'ok'; version: string; dbPath: string }
  | { kind: 'unauthorized' }
  | { kind: 'unreachable'; detail?: string }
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
  if (!res.ok) return { kind: 'unreachable', detail: `unexpected response (HTTP ${res.status})` };
  try {
    const body = (await res.json()) as { ok?: unknown; version?: unknown; dbPath?: unknown };
    if (body?.ok !== true || typeof body.dbPath !== 'string') throw new Error('shape');
    return { kind: 'ok', version: typeof body.version === 'string' ? body.version : 'unknown', dbPath: body.dbPath };
  } catch {
    return { kind: 'unreachable', detail: 'the answer was not from a Lisbon server' };
  }
}

export type PathChangeResult =
  | { ok: true; dbPath: string }
  | { ok: false; kind: 'rejected'; message: string }
  | { ok: false; kind: Exclude<HealthResult['kind'], 'ok'>; message?: string };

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
  if (!res.ok) return { ok: false, kind: 'unreachable', message: `unexpected response (HTTP ${res.status})` };
  try {
    const body = (await res.json()) as { ok?: unknown; dbPath?: unknown };
    if (body?.ok === true && typeof body.dbPath === 'string') return { ok: true, dbPath: body.dbPath };
  } catch {
    /* fall through */
  }
  return { ok: false, kind: 'unreachable', message: 'the answer was not from a Lisbon server' };
}

export interface Reader {
  sessionsInRange(from: number, to: number): Promise<Session[]>;
  listReminders(): Promise<Reminder[]>;
}

/**
 * Read-only RPC client for the UI. Failures throw StoreUnavailableError with the connection
 * status so pages can show the right banner. No buffer, no clientId, no retries.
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
    if (res.status === 400) throw new Error(`Invalid request rejected by server: ${(await errorText(res)) ?? 'bad request'}`);
    if (!res.ok) throw new StoreUnavailableError('unreachable', `Unexpected response from the server (HTTP ${res.status})`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new StoreUnavailableError('unreachable', 'The answer was not from a Lisbon server');
    }
    if (typeof body !== 'object' || body === null || (body as { ok?: unknown }).ok !== true) {
      throw new StoreUnavailableError('unreachable', 'The answer was not from a Lisbon server');
    }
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
