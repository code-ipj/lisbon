/**
 * Extension-side client for the local Lisbon server.
 *
 * MV3 service workers are killed at will, so the in-process backoff timer may never fire.
 * The background context MUST therefore call `flush()` on worker start and on its heartbeat
 * alarm (Task 5 wires this); `flush()` is idempotent, shares one in-flight run, and a no-op on an
 * empty buffer. `hasPending()` tells the caller whether anything is waiting.
 * Only the background context may write; UI pages use the read methods only.
 *
 * Inserts carry a client-generated `requestId` (reused on every retry) so the server can
 * deduplicate a replay after a lost response.
 */
import type { Reminder, Session } from '../types';
import type { Buffer, BufferEntry, BufferOp } from './buffer';
import { onSettingsChanged, validateServerUrl } from './settings';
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
  /** Timeout for the /health probe behind status() (default 3000 ms). */
  probeTimeoutMs?: number;
}

/** Ids issued since the last database switch, per table (closes of other real ids are stale). */
const MAX_ISSUED = 10_000;

export type RpcStore = Store & {
  status(): Promise<ConnectionStatus>;
  flush(): Promise<void>;
  hasPending(): Promise<boolean>;
  /** Call after url/token changed (also triggered automatically by settings.setSettings in-process). */
  settingsChanged(): Promise<void>;
  /** Remove the settings listener and stop scheduled retries. */
  dispose(): void;
  /**
   * Called (asynchronously, never inside a store call) when the server reports another database
   * file than before: ids handed out earlier are void, so open rows must be re-created.
   */
  onDbChanged(cb: () => void): void;
};

const BACKOFF_START = 1000;
const BACKOFF_MAX = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const STATUS_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 3000;
/** Same limit as the server's string check (and the legacy import clip). */
const MAX_STR = 4096;
const clip = (v: string): string => (v.length > MAX_STR ? v.slice(0, MAX_STR) : v);

type Outcome =
  | { kind: 'ok'; result: unknown }
  | { kind: 'invalid'; status: number }
  | { kind: 'unauthorized' }
  | { kind: 'transient' }
  | { kind: 'blocked' }
  | { kind: 'stale' }
  | { kind: 'unconfigured' };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createRpcStore(opts: RpcStoreOptions): RpcStore {
  const { buffer } = opts;
  const sleep = opts.sleep ?? defaultSleep;
  const doFetch = (...a: Parameters<typeof fetch>) => (opts.fetch ?? globalThis.fetch)(...a);

  const now = opts.now ?? Date.now;
  let lastStatusRaw: ConnectionStatus | undefined;
  let lastStatusAt = 0;
  // Every assignment records when we learned it.
  const st = {
    get v() {
      return lastStatusRaw;
    },
    set v(x: ConnectionStatus | undefined) {
      lastStatusRaw = x;
      lastStatusAt = now();
    },
  };
  let flushing: Promise<void> | undefined;
  let retryPending = false;
  let disposed = false;
  let fallbackTemp = -1_000_000_000;
  let delay = BACKOFF_START;
  // Database-switch tracking: after a switch seen in this worker life, a close/complete is only
  // sent for ids learned since (from inserts or reads); anything older pointed into the old file.
  let switched = false;
  const issued = { closeSession: new Set<number>(), completeReminder: new Set<number>() };
  const changeListeners: (() => void)[] = [];
  const remember = (set: Set<number>, id: unknown) => {
    if (!switched || typeof id !== 'number' || id <= 0) return;
    set.add(id);
    if (set.size > MAX_ISSUED) set.delete(set.values().next().value as number);
  };

  async function seenDb(db: unknown): Promise<void> {
    if (typeof db !== 'string' || !db) return;
    if ((await buffer.noteDb(db)) !== 'changed') return;
    switched = true;
    issued.closeSession.clear();
    issued.completeReminder.clear();
    for (const cb of changeListeners) {
      queueMicrotask(() => {
        try {
          cb();
        } catch {
          /* listener failures are the listener's business */
        }
      });
    }
  }

  /** Records ids found in a successful answer so later closes for them are known to be current. */
  function learn(method: string, result: unknown): void {
    if (!switched) return;
    if (method === 'insertSession') remember(issued.closeSession, result);
    else if (method === 'insertReminder') remember(issued.completeReminder, result);
    else if (method === 'openSessions' && Array.isArray(result)) for (const r of result) remember(issued.closeSession, (r as { id?: unknown })?.id);
    else if (method === 'openReminders' && Array.isArray(result)) for (const r of result) remember(issued.completeReminder, (r as { id?: unknown })?.id);
  }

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
    if ((method === 'closeSession' || method === 'completeReminder') && !(Number.isSafeInteger(args[0]) && (args[0] as number) > 0)) {
      return { kind: 'blocked' }; // a temp / non-positive id is never transmitted
    }
    const isClose = method === 'closeSession' || method === 'completeReminder';
    if (isClose && switched && !issued[method].has(args[0] as number)) {
      return { kind: 'stale' }; // the id predates the database switch
    }
    const c = await conn();
    if (!c) {
      st.v = 'unconfigured';
      return { kind: 'unconfigured' };
    }
    const db = isClose ? await buffer.getDb() : undefined;
    let res: Response;
    try {
      res = await doFetch(`${c.base}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(db === undefined ? { method, args } : { method, args, db }),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      });
    } catch {
      st.v = 'unreachable';
      return { kind: 'transient' };
    }
    if (res.status === 401 || res.status === 403) {
      st.v = 'unauthorized';
      return { kind: 'unauthorized' };
    }
    if (res.status === 409) {
      // The server switched database files since our ids were issued.
      st.v = 'ok';
      try {
        await seenDb(((await res.json()) as { db?: unknown }).db);
      } catch {
        /* no body: the next answer tells us */
      }
      return { kind: 'stale' };
    }
    if (res.status === 413) {
      st.v = 'ok'; // permanent: the same body will always be too large
      return { kind: 'invalid', status: 413 };
    }
    if (res.status !== 400 && res.status >= 400) {
      // 404/405/415...: wrong service or an old server, not a poison entry.
      st.v = 'unreachable';
      return { kind: 'transient' };
    }
    if (res.status >= 500) {
      st.v = 'unreachable';
      return { kind: 'transient' };
    }
    if (res.status === 400) {
      st.v = 'ok'; // the server answered and accepted our token
      return { kind: 'invalid', status: res.status };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      st.v = 'unreachable';
      return { kind: 'transient' };
    }
    if (typeof body !== 'object' || body === null || (body as { ok?: unknown }).ok !== true) {
      st.v = 'unreachable';
      return { kind: 'transient' };
    }
    st.v = 'ok';
    const result = (body as { result?: unknown }).result;
    await seenDb((body as { db?: unknown }).db);
    learn(method, result);
    return { kind: 'ok', result };
  }

  // ---- flush ----------------------------------------------------------

  function scheduleRetry(): void {
    if (retryPending) return;
    retryPending = true;
    const ms = delay;
    delay = Math.min(delay * 2, BACKOFF_MAX);
    void sleep(ms).then(() => {
      retryPending = false;
      if (!disposed) void flush();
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
            await buffer.remove(entry.seq);
            continue;
          }
          args[0] = real;
        }
      }
      const out = await send(entry.op, args);
      if (out.kind === 'ok') {
        const mapping: [number, number] | undefined =
          entry.tempId !== undefined && typeof out.result === 'number' ? [entry.tempId, out.result] : undefined;
        if (!(await buffer.remove(entry.seq, mapping))) {
          drop(entry, 'was dropped by the buffer cap while in flight (already applied by the server)');
        }
        delay = BACKOFF_START;
        continue;
      }
      if (out.kind === 'invalid') {
        drop(entry, `rejected by server (${out.status})`);
        await buffer.remove(entry.seq);
        continue;
      }
      if (out.kind === 'stale') {
        drop(entry, 'the server switched database files; this row was closed there');
        await buffer.remove(entry.seq);
        continue;
      }
      if (out.kind === 'blocked') {
        // Permanent: an unsendable id can never succeed; never wedge the queue behind it.
        drop(entry, 'unsendable id; dropped');
        await buffer.remove(entry.seq);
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
        st.v = st.v === 'unauthorized' ? st.v : 'unreachable';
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
    // Storage failures (quota, ...) must never reject into the tracker.
    const storageFailed = (e: unknown): number | undefined => {
      drop({ seq: 0, op, args }, `buffer storage failed: ${e instanceof Error ? e.message : 'error'}`);
      return isInsert ? --fallbackTemp : undefined; // unmapped: a later close for it is dropped as an orphan
    };
    let decision: Awaited<ReturnType<Buffer['route']>>;
    try {
      decision = await buffer.route(op, args);
    } catch (e) {
      return storageFailed(e);
    }
    if (decision.action === 'dropped') return undefined;
    if (decision.action === 'queued') {
      kick();
      return decision.tempId;
    }
    const out = await send(op, decision.args);
    if (out.kind === 'ok') {
      delay = BACKOFF_START;
      return typeof out.result === 'number' ? out.result : undefined;
    }
    if (out.kind === 'invalid') throw new Error(`Invalid request rejected by server (${out.status})`);
    if (out.kind === 'stale') {
      drop({ seq: 0, op, args: decision.args }, 'the server switched database files; this row was closed there');
      return undefined;
    }
    // Transient / unauthorized / unconfigured / blocked: keep the data, never throw.
    let tmp: number | undefined;
    try {
      tmp = await buffer.push(op, decision.args);
    } catch (e) {
      return storageFailed(e);
    }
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

  async function prepare<T extends Omit<Session, 'id'> | Omit<Reminder, 'id'>>(row: T): Promise<T> {
    const out = { ...row } as T;
    if (!out.clientId) {
      const s = await opts.getSettings();
      if (s.clientId) out.clientId = s.clientId;
    }
    if (!out.requestId) out.requestId = crypto.randomUUID();
    return out;
  }

  async function probe(): Promise<ConnectionStatus> {
    const c = await conn();
    if (!c) return 'unconfigured';
    try {
      const res = await doFetch(`${c.base}/health`, {
        headers: { Authorization: `Bearer ${c.token}` },
        signal: AbortSignal.timeout(opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS),
      });
      st.v = res.status === 401 || res.status === 403 ? 'unauthorized' : res.ok ? 'ok' : 'unreachable';
      if (res.ok) {
        try {
          await seenDb(((await res.json()) as { dbId?: unknown }).dbId);
        } catch {
          /* older server or no body: fine */
        }
      }
    } catch {
      st.v = 'unreachable';
    }
    return st.v!;
  }

  async function settingsChanged(): Promise<void> {
    lastStatusRaw = undefined;
    lastStatusAt = 0;
    delay = BACKOFF_START;
    await flush();
  }
  const unsubscribe = onSettingsChanged(() => void settingsChanged());

  return {
    async insertSession(s) {
      const row = await prepare(s);
      row.url = clip(row.url);
      row.domain = clip(row.domain);
      row.title = clip(row.title);
      return (await write('insertSession', [row])) as number;
    },
    async closeSession(id, endTs, clientId) {
      const cid = clientId ?? (await opts.getSettings()).clientId;
      await write('closeSession', cid ? [id, endTs, cid] : [id, endTs]);
    },
    async insertReminder(r) {
      const row = await prepare(r);
      row.targetUrl = clip(row.targetUrl);
      return (await write('insertReminder', [row])) as number;
    },
    async completeReminder(id, achieved, focusedMs, endedTs, clientId) {
      const cid = clientId ?? (await opts.getSettings()).clientId;
      const args: unknown[] = [id, achieved, focusedMs];
      if (cid) args.push(endedTs ?? null, cid);
      else if (endedTs !== undefined) args.push(endedTs);
      await write('completeReminder', args);
    },
    sessionsInRange: (from, to) => read('sessionsInRange', [from, to]),
    listReminders: () => read('listReminders', []),
    openSessions: (clientId) => read('openSessions', [clientId]),
    openReminders: (clientId) => read('openReminders', [clientId]),
    async status() {
      const c = await conn();
      if (!c) return 'unconfigured';
      if (lastStatusRaw === 'ok' && now() - lastStatusAt < STATUS_TTL_MS) return 'ok';
      return probe();
    },
    flush,
    hasPending: async () => (await buffer.size()) > 0,
    settingsChanged,
    dispose() {
      disposed = true;
      unsubscribe();
    },
    onDbChanged(cb) {
      changeListeners.push(cb);
    },
  };
}
