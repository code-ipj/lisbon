// Owns the Turso database. Exactly one context (Chrome: offscreen document's
// worker; Firefox: background page's worker) may open the file.

export type Params = unknown[];

export interface Db {
  exec(sql: string, params?: Params): Promise<void>;
  all<T = Record<string, unknown>>(sql: string, params?: Params): Promise<T[]>;
  close(): Promise<void>;
}

interface TursoStatement {
  run(...params: unknown[]): Promise<unknown>;
  all(...params: unknown[]): Promise<unknown[]>;
}
interface TursoConnection {
  exec(sql: string): Promise<unknown>;
  prepare(sql: string): TursoStatement | Promise<TursoStatement>;
  close(): Promise<void>;
}
export type ConnectFn = (path: string) => Promise<TursoConnection>;

export interface OpenOptions {
  path?: string;
  /** Injected in Node tests (@tursodatabase/database). Defaults to the WASM build. */
  connect?: ConnectFn;
}

export const DB_PATH = 'lisbon.db';

export async function openDb(opts: OpenOptions = {}): Promise<Db> {
  const path = opts.path ?? DB_PATH;
  const connect: ConnectFn =
    opts.connect ?? ((await import('@tursodatabase/database-wasm')).connect as unknown as ConnectFn);
  const conn = await connect(path);
  return {
    async exec(sql, params) {
      if (params && params.length) await (await conn.prepare(sql)).run(...params);
      else await conn.exec(sql);
    },
    async all<T>(sql: string, params?: Params) {
      return (await (await conn.prepare(sql)).all(...(params ?? []))) as T[];
    },
    close: () => conn.close(),
  };
}
