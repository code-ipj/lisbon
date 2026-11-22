import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAX_IMPORT_ROWS } from '../src/core/store/types';
import { DbChangedError, type RpcMethod, type ServerStore } from './store';

const MAX_BODY = 1024 * 1024;
const MAX_STR = 4096;
const MAX_CLIENT_ID = 128;

const VERSION: string = (() => {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
      try {
        const raw = readFileSync(join(dir, 'package.json'), 'utf8');
        return String((JSON.parse(raw) as { version?: unknown }).version ?? 'unknown');
      } catch {
        const up = dirname(dir);
        if (up === dir) break;
        dir = up;
      }
    }
  } catch {
    /* fall through */
  }
  return 'unknown';
})();

class HttpError extends Error {
  constructor(readonly status: number, readonly body: unknown, readonly closeConn = false) {
    super('http error');
  }
}
const INVALID = (): HttpError => new HttpError(400, { ok: false, error: 'invalid arguments' });

// ---- argument validators: return cleaned arguments or throw INVALID ----
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw INVALID();
  return v;
};
const posNum = (v: unknown): number => {
  const n = num(v);
  if (n <= 0) throw INVALID();
  return n;
};
const numOrNull = (v: unknown): number | null => (v === null ? null : num(v));
const id = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw INVALID();
  return v;
};
const str = (v: unknown): string => {
  if (typeof v !== 'string' || v.length > MAX_STR) throw INVALID();
  return v;
};
const clientId = (v: unknown): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_CLIENT_ID) throw INVALID();
  return v;
};
const optClientId = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : clientId(v));
const requestId = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(v)) throw INVALID();
  return v;
};
const reqId = (o: Record<string, unknown>): { requestId?: string } => {
  const r = requestId(o.requestId);
  return r === undefined ? {} : { requestId: r };
};
const arity = (args: unknown[], min: number, max = min): void => {
  if (args.length < min || args.length > max) throw INVALID();
};
const boundedArray = (v: unknown): unknown[] => {
  if (!Array.isArray(v) || v.length > MAX_IMPORT_ROWS) throw INVALID();
  return v;
};
/** A closed interval: end present and not before start. */
const closedEnd = (start: number, v: unknown): number => {
  const end = num(v);
  if (end < start) throw INVALID();
  return end;
};
const importSession = (o: unknown) => {
  if (!isObj(o)) throw INVALID();
  const startTs = num(o.startTs);
  return { url: str(o.url), domain: str(o.domain), title: str(o.title), startTs, endTs: closedEnd(startTs, o.endTs) };
};
const importReminder = (o: unknown) => {
  if (!isObj(o)) throw INVALID();
  if (o.achieved !== null && typeof o.achieved !== 'boolean') throw INVALID();
  const createdTs = num(o.createdTs);
  return {
    targetUrl: str(o.targetUrl), goalMs: posNum(o.goalMs), awayMs: posNum(o.awayMs), createdTs,
    endedTs: closedEnd(createdTs, o.endedTs), focusedMs: num(o.focusedMs), achieved: o.achieved,
  };
};

type Validator = (args: unknown[]) => unknown[];
const validators: Record<string, Validator> = {
  insertSession: (a) => {
    arity(a, 1);
    const o = a[0];
    if (!isObj(o)) throw INVALID();
    return [{ url: str(o.url), domain: str(o.domain), title: str(o.title), startTs: num(o.startTs), endTs: numOrNull(o.endTs), clientId: clientId(o.clientId), ...reqId(o) }];
  },
  closeSession: (a) => {
    arity(a, 2, 3);
    return [id(a[0]), num(a[1]), optClientId(a[2])];
  },
  sessionsInRange: (a) => {
    arity(a, 2);
    const from = num(a[0]);
    const to = num(a[1]);
    if (from > to) throw INVALID();
    return [from, to];
  },
  insertReminder: (a) => {
    arity(a, 1);
    const o = a[0];
    if (!isObj(o)) throw INVALID();
    if (o.achieved !== null && typeof o.achieved !== 'boolean') throw INVALID();
    return [{
      targetUrl: str(o.targetUrl), goalMs: posNum(o.goalMs), awayMs: posNum(o.awayMs), createdTs: num(o.createdTs),
      endedTs: numOrNull(o.endedTs), focusedMs: num(o.focusedMs), achieved: o.achieved, clientId: clientId(o.clientId), ...reqId(o),
    }];
  },
  completeReminder: (a) => {
    arity(a, 3, 5);
    if (typeof a[1] !== 'boolean') throw INVALID();
    // [id, achieved, focusedMs, endedTs?, clientId?]: an absent/null endedTs means "now".
    return [id(a[0]), a[1], num(a[2]), a[3] === undefined || a[3] === null ? undefined : num(a[3]), optClientId(a[4])];
  },
  listReminders: (a) => {
    arity(a, 0);
    return [];
  },
  openSessions: (a) => {
    arity(a, 1);
    return [clientId(a[0])];
  },
  openReminders: (a) => {
    arity(a, 1);
    return [clientId(a[0])];
  },
  importRows: (a) => {
    arity(a, 2);
    const rows = a[0];
    if (!isObj(rows)) throw INVALID();
    const sessions = boundedArray(rows.sessions).map(importSession);
    const reminders = boundedArray(rows.reminders).map(importReminder);
    return [{ sessions, reminders }, clientId(a[1])];
  },
};

function sha256(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

function tokenOk(header: string | undefined, token: string): boolean {
  const m = /^bearer (.*)$/i.exec(header ?? '');
  const given = sha256(m ? m[1]! : '');
  const ok = timingSafeEqual(given, sha256(token));
  return ok && m !== null;
}

function readJson(req: IncomingMessage): Promise<unknown> {
  const ct = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (ct !== 'application/json') return Promise.reject(new HttpError(415, { ok: false, error: 'unsupported media type' }));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) {
        done = true;
        chunks.length = 0;
        reject(new HttpError(413, { ok: false, error: 'payload too large' }, true));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, { ok: false, error: 'invalid JSON' }));
      }
    });
    req.on('error', () => {
      if (!done) {
        done = true;
        reject(new HttpError(400, { ok: false, error: 'bad request' }));
      }
    });
  });
}

export function createHttpServer(store: ServerStore, cfg: { token: string; port: number }): Server {
  const server: Server = createServer((req, res) => {
    res.setHeader('vary', 'Origin');
    res.setHeader('cache-control', 'no-store');
    handle(req, res).catch((e: unknown) => {
      if (e instanceof HttpError) return send(res, e.status, e.body, e.closeConn, req);
      console.error('Lisbon server internal error:', e instanceof Error ? e.message : 'unknown');
      send(res, 500, { ok: false, error: 'internal error' });
    });
  });

  function send(res: ServerResponse, status: number, body?: unknown, closeConn = false, req?: IncomingMessage): void {
    if (res.headersSent) return;
    if (body === undefined) {
      res.writeHead(status, closeConn ? { connection: 'close' } : {});
      res.end();
    } else {
      const text = JSON.stringify(body);
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(text),
        ...(closeConn ? { connection: 'close' } : {}),
      });
      res.end(text);
    }
    if (closeConn && req) res.once('finish', () => req.destroy());
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const actual = (server.address() as AddressInfo | null)?.port ?? cfg.port;
    const host = req.headers.host;
    const hostCount = req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'host').length;
    if (hostCount !== 1 || host !== `127.0.0.1:${actual}` && host !== `localhost:${actual}`) return send(res, 403);

    const origin = req.headers.origin;
    let allowed: string | null = null;
    if (origin !== undefined) {
      if (!origin.startsWith('chrome-extension://') && !origin.startsWith('moz-extension://')) return send(res, 403);
      allowed = origin;
      res.setHeader('access-control-allow-origin', origin);
    }

    if (req.method === 'OPTIONS') {
      if (!allowed) return send(res, 403);
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('access-control-max-age', '600');
      return send(res, 204);
    }

    if (!tokenOk(req.headers.authorization, cfg.token)) return send(res, 401);

    const path = (req.url ?? '').split('?')[0];
    const method = req.method ?? '';
    const only = (m: string): void => {
      if (method !== m) throw new HttpError(405, { ok: false, error: 'method not allowed' });
    };

    switch (path) {
      case '/health':
        only('GET');
        return send(res, 200, { ok: true, version: VERSION, dbPath: store.getDbPath(), dbId: store.getDbId() });
      case '/config': {
        if (method === 'GET') return send(res, 200, { dbPath: store.getDbPath() });
        only('POST');
        const body = await readJson(req);
        if (!isObj(body) || typeof body.dbPath !== 'string' || body.dbPath.length === 0 || body.dbPath.length > MAX_STR) {
          throw INVALID();
        }
        try {
          await store.setDbPath(body.dbPath);
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'invalid path';
          return send(res, 400, { ok: false, error: msg });
        }
        return send(res, 200, { ok: true, dbPath: store.getDbPath() });
      }
      case '/rpc': {
        only('POST');
        const body = await readJson(req);
        if (!isObj(body) || typeof body.method !== 'string' || !Array.isArray(body.args)) throw INVALID();
        if (!Object.hasOwn(validators, body.method)) {
          throw new HttpError(400, { ok: false, error: 'unknown method' });
        }
        // Optional `db`: the database id the client's ids came from; a mismatch is refused (409).
        if (body.db !== undefined && (typeof body.db !== 'string' || body.db.length === 0 || body.db.length > 64)) throw INVALID();
        const args = validators[body.method]!(body.args as unknown[]);
        let out: { result: unknown; db: string };
        try {
          out = await store.call(body.method as RpcMethod, args, body.db as string | undefined);
        } catch (e) {
          if (e instanceof DbChangedError) return send(res, 409, { ok: false, error: 'database changed', db: e.current });
          throw e;
        }
        return send(res, 200, { ok: true, result: out.result === undefined ? null : out.result, db: out.db });
      }
      default:
        throw new HttpError(404, { ok: false, error: 'not found' });
    }
  }

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 64;
  return server;
}
