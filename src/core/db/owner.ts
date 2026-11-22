/** Owner-side request handler: runs on the one context that holds the open Db. */
import type { Db } from './db-worker';
import type { DbRequest, DbResponse } from './client';

/** JSON-safe: bigint -> number (or string when beyond 2^53), recursively over row objects. */
function plain(v: unknown): unknown {
  if (typeof v === 'bigint') {
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  }
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}

export function createDbHandler(db: Db): (req: DbRequest) => Promise<DbResponse> {
  let chain: Promise<unknown> = Promise.resolve(); // strict arrival order, one statement at a time
  return (req) => {
    const run = chain.then(async (): Promise<DbResponse> => {
      try {
        if (req.type === 'ping') return { ok: true, rows: [] };
        if (req.type === 'write') {
          await db.exec(req.sql, req.params);
          return { ok: true, rows: [] };
        }
        return { ok: true, rows: plain(await db.all(req.sql, req.params)) as unknown[] };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
    chain = run;
    return run;
  };
}
