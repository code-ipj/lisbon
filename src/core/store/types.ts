import type { Reminder, Session } from '../types';

/** Storage operations shared by the server and the extension's RPC client. */
export interface Store {
  insertSession(s: Omit<Session, 'id'>): Promise<number>;
  closeSession(id: number, endTs: number): Promise<void>;
  sessionsInRange(from: number, to: number): Promise<Session[]>;
  insertReminder(r: Omit<Reminder, 'id'>): Promise<number>;
  completeReminder(id: number, achieved: boolean, focusedMs: number, endedTs?: number): Promise<void>;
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
