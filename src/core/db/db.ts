// Thin wrapper over a Turso connection (the server opens it with the native Node binding).

export type Params = unknown[];

export interface Db {
  exec(sql: string, params?: Params): Promise<void>;
  all<T = Record<string, unknown>>(sql: string, params?: Params): Promise<T[]>;
  close(): Promise<void>;
}

interface TursoStatement {
  run(...params: unknown[]): Promise<unknown>;
  all(...params: unknown[]): Promise<unknown[]>;
  /** Releases the prepared statement. */
  close?(): void | Promise<void>;
}
interface TursoConnection {
  exec(sql: string): Promise<unknown>;
  prepare(sql: string): TursoStatement | Promise<TursoStatement>;
  close(): Promise<void>;
}
export type ConnectFn = (path: string) => Promise<TursoConnection>;

export interface OpenOptions {
  path: string;
  /** The Turso `connect` (server: native @tursodatabase/database). */
  connect: ConnectFn;
}

async function safeClose(stmt: TursoStatement): Promise<void> {
  try {
    await stmt.close?.();
  } catch {
    // never mask the original error
  }
}

export async function openDb(opts: OpenOptions): Promise<Db> {
  const conn = await opts.connect(opts.path);
  return {
    async exec(sql, params) {
      if (params && params.length) {
        const stmt = await conn.prepare(sql);
        try {
          await stmt.run(...params);
        } finally {
          await safeClose(stmt);
        }
      } else await conn.exec(sql);
    },
    async all<T>(sql: string, params?: Params) {
      const stmt = await conn.prepare(sql);
      try {
        return (await stmt.all(...(params ?? []))) as T[];
      } finally {
        await safeClose(stmt);
      }
    },
    close: () => conn.close(),
  };
}
