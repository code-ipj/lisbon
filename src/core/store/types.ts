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
