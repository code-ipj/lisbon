import type { DbRequest } from './client';

/** Envelope so the DB owner ignores unrelated runtime messages (and vice versa). */
export const DB_MESSAGE_TARGET = 'lisbon-db';

export interface DbMessage {
  target: typeof DB_MESSAGE_TARGET;
  req: DbRequest;
}

export const wrapDb = (req: DbRequest): DbMessage => ({ target: DB_MESSAGE_TARGET, req });

export function isDbMessage(m: unknown): m is DbMessage {
  return !!m && typeof m === 'object' && (m as DbMessage).target === DB_MESSAGE_TARGET && !!(m as DbMessage).req;
}
