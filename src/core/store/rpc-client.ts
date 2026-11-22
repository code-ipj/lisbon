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

export type RpcStore = Store & {
  status(): Promise<ConnectionStatus>;
  flush(): Promise<void>;
  hasPending(): Promise<boolean>;
  /** Call after url/token changed (also triggered automatically by settings.setSettings in-process). */
  settingsChanged(): Promise<void>;
  /** Remove the settings listener and stop scheduled retries. */
  dispose(): void;
};

const BACKOFF_START = 1000;
const BACKOFF_MAX = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const STATUS_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 3000;
const MAX_TITLE = 4096;

type Outcome =
  | { kind: 'ok'; result: unknown }
  | { kind: 'invalid'; status: number }
  | { kind: 'unauthorized' }
  | { kind: 'transient' }
  | { kind: 'blocked' }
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
    const c = await conn();
    if (!c) {
      st.v = 'unconfigured';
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
      st.v = 'unreachable';
      return { kind: 'transient' };
    }
    if (res.status === 401 || res.status === 403) {
      st.v = 'unauthorized';
      return { kind: 'unauthorized' };
    }
    if (res.status !== 400 && res.status >= 400) {
      // 404/405/413/415...: wrong service or an old server, not a poison entry.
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
      if (row.title.length > MAX_TITLE) row.title = row.title.slice(0, MAX_TITLE);
      return (await write('insertSession', [row])) as number;
    },
    async closeSession(id, endTs) {
      await write('closeSession', [id, endTs]);
    },
    async insertReminder(r) {
      return (await write('insertReminder', [await prepare(r)])) as number;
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
  };
}
