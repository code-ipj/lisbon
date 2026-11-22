/**
 * Message client for the single database owner.
 *
 * Single-owner invariant: exactly ONE context ever opens the Turso file (Chrome: the
 * offscreen document; Firefox: the background page). Every other context (service
 * worker, popup, dashboard) talks to it through this client. The client implements
 * `Db`, so the query helpers in queries.ts work unchanged against it.
 *
 * Requests made before the owner is ready (e.g. the Chrome service worker woke up and the
 * offscreen document is still starting) are queued and flushed in call order, never dropped.
 */
import type { Db, Params } from './db-worker';

export type DbRequest =
  | { type: 'query'; sql: string; params?: Params }
  | { type: 'write'; sql: string; params?: Params }
  | { type: 'ping' };

export type DbResponse = { ok: true; rows: unknown[] } | { ok: false; error: string };

export type Transport = (req: DbRequest) => Promise<DbResponse>;

export interface DbClientOptions {
  transport: Transport;
  /** Resolves when the owner can accept requests (creates it if needed). May reject; it is retried. */
  ready: () => Promise<void>;
  /** Delay between readiness retries. Default 250 ms. */
  retryMs?: number;
  /** Readiness attempts before giving up and rejecting queued requests. Default 20 (about 5 s). */
  maxAttempts?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createDbClient(opts: DbClientOptions): Db {
  const retryMs = opts.retryMs ?? 250;
  const maxAttempts = opts.maxAttempts ?? 20;
  let readyP: Promise<void> | null = null;

  const becomeReady = (): Promise<void> => {
    if (!readyP) {
      const p = (async () => {
        let last: unknown;
        for (let i = 0; i < maxAttempts; i++) {
          try {
            await opts.ready();
            return;
          } catch (e) {
            last = e;
            if (i < maxAttempts - 1) await sleep(retryMs);
          }
        }
        throw new Error(`Database host did not become ready after ${maxAttempts} attempts: ${(last as Error)?.message ?? last}`);
      })();
      readyP = p;
      // A failed attempt must not stick: the next request starts a fresh round.
      p.catch(() => {
        if (readyP === p) readyP = null;
      });
    }
    return readyP;
  };

  async function request(req: DbRequest): Promise<unknown[]> {
    await becomeReady();
    let res: DbResponse;
    try {
      res = await opts.transport(req);
    } catch {
      // Owner vanished (e.g. offscreen document closed): bring it back once and re-send.
      readyP = null;
      await becomeReady();
      res = await opts.transport(req);
    }
    if (!res.ok) throw new Error(res.error);
    return res.rows;
  }

  return {
    async exec(sql, params) {
      await request({ type: 'write', sql, params });
    },
    async all<T>(sql: string, params?: Params) {
      return (await request({ type: 'query', sql, params })) as T[];
    },
    async close() {},
  };
}
