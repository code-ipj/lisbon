import type { Reminder, Session } from '../types';
import type { Buffer, BufferEntry, BufferOp } from './buffer';
import { validateServerUrl } from './settings';
import { StoreUnavailableError, type ConnectionStatus, type Store } from './types';

export interface RpcSettings {
  url: string;
  token: string;
  clientId?: string;
}

export interface RpcStoreOptions {
  getSettings(): Promise<RpcSettings>;
  fetch?: typeof fetch;
  buffer: Buffer;
  now?: () => number;
  /** Timer for backoff; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Called when a buffered entry is discarded (poison, orphan, cap). Never receives the token. */
  onDrop?: (entry: BufferEntry, reason: string) => void;
}

export type RpcStore = Store & { status(): Promise<ConnectionStatus>; flush(): Promise<void> };

const BACKOFF_START = 1000;
const BACKOFF_MAX = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

type Outcome =
  | { kind: 'ok'; result: unknown }
  | { kind: 'invalid'; status: number }
  | { kind: 'unauthorized' }
  | { kind: 'transient' }
  | { kind: 'unconfigured' };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createRpcStore(opts: RpcStoreOptions): RpcStore {
  const { buffer } = opts;
  const sleep = opts.sleep ?? defaultSleep;
  const doFetch = (...a: Parameters<typeof fetch>) => (opts.fetch ?? globalThis.fetch)(...a);

  let lastStatus: ConnectionStatus | undefined;
  let flushing: Promise<void> | undefined;
  let retryPending = false;
  let delay = BACKOFF_START;

  const drop = (e: BufferEntry, reason: string) => {
    try {
      opts.onDrop?.(e, reason);
    } catch {
      /* ignore logger failures */
    }
  };

  async function conn(): Promise<{ base: string; token: string; clientId?: string } | undefined> {
    const s = await opts.getSettings();
    if (!s.token) return undefined;
    let base: string;
    try {
      base = validateServerUrl(s.url);
    } catch {
      return undefined; // never talk to a non-local host
    }
    return { base, token: s.token, clientId: s.clientId };
  }

  async function send(method: string, args: unknown[]): Promise<Outcome> {
    const c = await conn();
    if (!c) {
      lastStatus = 'unconfigured';
      return { kind: 'unconfigured' };
    }
    let res: Response;
    try {
      res = await doFetch(`${c.base}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, args }),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      });
    } catch {
      lastStatus = 'unreachable';
      return { kind: 'transient' };
    }
    if (res.status === 401 || res.status === 403) {
      lastStatus = 'unauthorized';
      return { kind: 'unauthorized' };
    }
    if (res.status >= 500) {
      lastStatus = 'unreachable';
      return { kind: 'transient' };
    }
    if (res.status >= 400) {
      lastStatus = 'ok'; // the server answered and accepted our token
      return { kind: 'invalid', status: res.status };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      lastStatus = 'unreachable';
      return { kind: 'transient' };
    }
    if (typeof body !== 'object' || body === null || (body as { ok?: unknown }).ok !== true) {
      lastStatus = 'unreachable';
      return { kind: 'transient' };
    }
    lastStatus = 'ok';
    return { kind: 'ok', result: (body as { result?: unknown }).result };
  }

  // ---- flush ----------------------------------------------------------

  function scheduleRetry(): void {
    if (retryPending) return;
    retryPending = true;
    const ms = delay;
    delay = Math.min(delay * 2, BACKOFF_MAX);
    void sleep(ms).then(() => {
      retryPending = false;
      void flush();
    });
  }

  async function runFlush(): Promise<void> {
    for (;;) {
      const entry = await buffer.peek();
      if (!entry) {
        delay = BACKOFF_START;
        return;
      }
      const args = [...entry.args];
      if (entry.op === 'closeSession' || entry.op === 'completeReminder') {
        const id = args[0];
        if (typeof id === 'number' && id < 0) {
          const real = await buffer.resolve(id);
          if (real === undefined) {
            drop(entry, 'references an unknown temporary id (its insert was dropped)');
            await buffer.shift();
            continue;
          }
          args[0] = real;
        }
      }
      const out = await send(entry.op, args);
      if (out.kind === 'ok') {
        const mapping: [number, number] | undefined =
          entry.tempId !== undefined && typeof out.result === 'number' ? [entry.tempId, out.result] : undefined;
        await buffer.shift(mapping);
        delay = BACKOFF_START;
        continue;
      }
      if (out.kind === 'invalid') {
        drop(entry, `rejected by server (${out.status})`);
        await buffer.shift();
        continue;
      }
      if (out.kind === 'unconfigured') return; // nothing to retry until settings change
      scheduleRetry();
      return;
    }
  }

  function flush(): Promise<void> {
    if (flushing) return flushing;
    flushing = runFlush()
      .catch(() => {
        lastStatus = lastStatus === 'unauthorized' ? lastStatus : 'unreachable';
        scheduleRetry();
      })
      .finally(() => {
        flushing = undefined;
      });
    return flushing;
  }

  /** Start a flush now unless one is running (a pending backoff timer is left alone, never duplicated). */
  function kick(): void {
    void flush();
  }

  // ---- writes ---------------------------------------------------------

  async function write(op: BufferOp, args: unknown[]): Promise<number | undefined> {
    const isInsert = op === 'insertSession' || op === 'insertReminder';
    args = [...args];
    if (!isInsert) {
      const id = args[0];
      if (typeof id === 'number' && id < 0) {
        const real = await buffer.resolve(id);
        if (real !== undefined) {
          args[0] = real;
        } else if (!(await buffer.hasPendingInsert(id))) {
          drop({ op, args }, 'references an unknown temporary id (its insert was dropped)');
          return undefined;
        }
      }
    }
    const queue = () => buffer.push(op, args);

    // Preserve order: anything pending goes first. (A still-negative id implies a pending insert.)
    if ((await buffer.size()) > 0) {
      const tmp = await queue();
      kick();
      return tmp;
    }
    const out = await send(op, args);
    if (out.kind === 'ok') {
      delay = BACKOFF_START;
      return typeof out.result === 'number' ? out.result : undefined;
    }
    if (out.kind === 'invalid') throw new Error(`Invalid request rejected by server (${out.status})`);
    const tmp = await queue();
    if (out.kind !== 'unconfigured') scheduleRetry();
    return tmp;
  }

  // ---- reads ----------------------------------------------------------

  async function read<T>(method: string, args: unknown[]): Promise<T> {
    const out = await send(method, args);
    if (out.kind === 'ok') return out.result as T;
    if (out.kind === 'unauthorized') throw new StoreUnavailableError('unauthorized', 'Server rejected the token');
    if (out.kind === 'unconfigured') throw new StoreUnavailableError('unconfigured', 'Server URL or token is not configured');
    if (out.kind === 'invalid') throw new Error(`Invalid request rejected by server (${out.status})`);
    throw new StoreUnavailableError('unreachable', 'Cannot reach the Lisbon server');
  }

  async function withClient<T extends Omit<Session, 'id'> | Omit<Reminder, 'id'>>(row: T): Promise<T> {
    if (row.clientId) return row;
    const s = await opts.getSettings();
    return s.clientId ? { ...row, clientId: s.clientId } : row;
  }

  return {
    async insertSession(s) {
      return (await write('insertSession', [await withClient(s)])) as number;
    },
    async closeSession(id, endTs) {
      await write('closeSession', [id, endTs]);
    },
    async insertReminder(r) {
      return (await write('insertReminder', [await withClient(r)])) as number;
    },
    async completeReminder(id, achieved, focusedMs, endedTs) {
      const args: unknown[] = [id, achieved, focusedMs];
      if (endedTs !== undefined) args.push(endedTs);
      await write('completeReminder', args);
    },
    sessionsInRange: (from, to) => read('sessionsInRange', [from, to]),
    listReminders: () => read('listReminders', []),
    openSessions: (clientId) => read('openSessions', [clientId]),
    openReminders: (clientId) => read('openReminders', [clientId]),
    async status() {
      const c = await conn();
      if (!c) return 'unconfigured';
      if (lastStatus) return lastStatus;
      try {
        const res = await doFetch(`${c.base}/health`, { headers: { Authorization: `Bearer ${c.token}` } });
        lastStatus = res.status === 401 || res.status === 403 ? 'unauthorized' : res.ok ? 'ok' : 'unreachable';
      } catch {
        lastStatus = 'unreachable';
      }
      return lastStatus;
    },
    flush,
  };
}
