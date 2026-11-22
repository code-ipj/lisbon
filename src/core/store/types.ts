import type { Reminder, Session } from '../types';

/** Storage operations shared by the server and the extension's RPC client. */
export interface Store {
  insertSession(s: Omit<Session, 'id'>): Promise<number>;
  /** With clientId, only that client's row is closed (stale ids from another file cannot hit other clients). */
  closeSession(id: number, endTs: number, clientId?: string): Promise<void>;
  sessionsInRange(from: number, to: number): Promise<Session[]>;
  insertReminder(r: Omit<Reminder, 'id'>): Promise<number>;
  completeReminder(id: number, achieved: boolean, focusedMs: number, endedTs?: number, clientId?: string): Promise<void>;
  listReminders(): Promise<Reminder[]>;
  openSessions(clientId: string): Promise<{ id: number; startTs: number }[]>;
  openReminders(clientId: string): Promise<Reminder[]>;
}

export type ConnectionStatus = 'ok' | 'unreachable' | 'unauthorized' | 'unconfigured';

/** Thrown by reads when the shared store cannot be reached or refuses us. */
export class StoreUnavailableError extends Error {
  readonly status: ConnectionStatus;
  constructor(status: ConnectionStatus, message?: string) {
    super(message ?? `Store unavailable (${status})`);
    this.name = 'StoreUnavailableError';
    this.status = status;
  }
}

/** Minimal async key/value storage (adapter over chrome.storage.local in production). */
export interface KvStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

/** A closed session exported from the legacy in-browser database. */
export interface ImportSession {
  url: string;
  domain: string;
  title: string;
  startTs: number;
  endTs: number;
}
/** An ended reminder exported from the legacy in-browser database. */
export interface ImportReminder {
  targetUrl: string;
  goalMs: number;
  awayMs: number;
  createdTs: number;
  endedTs: number;
  focusedMs: number;
  achieved: boolean | null;
}
export interface ImportRows {
  sessions: ImportSession[];
  reminders: ImportReminder[];
}
/** `inserted` new rows; `skipped` rows already imported earlier (same natural key and client). */
export interface ImportResult {
  inserted: number;
  skipped: number;
}
/** Per-request cap on each array (the 1 MiB body limit is usually reached first). */
export const MAX_IMPORT_ROWS = 5000;
