/**
 * Crash/restart recovery for ONE browser client of the shared store.
 *
 * Other browsers write to the same database, so recovery must only ever touch rows carrying this
 * client's id: its sessions left open by a previous background life are closed at that life's last
 * heartbeat, and its reminder rows with no live reminder are closed as not achieved.
 */
import type { Store } from '../core/store/types';

export type RecoverStore = Pick<Store, 'openSessions' | 'openReminders' | 'closeSession' | 'completeReminder'>;

export interface RecoverOptions {
  /** Timestamp used to end orphan reminders. */
  now: number;
  /** Only rows that started before this (the current background life's start) are recovered. */
  before?: number;
  /** Reminder ids that belong to the live reminder (real id and/or buffered temp id). */
  keepReminderIds?: readonly number[];
}

/** Read failures reject (the caller retries later); nothing is written for another client. */
export async function recoverOwn(store: RecoverStore, clientId: string, lastHeartbeat: number, opts: RecoverOptions): Promise<void> {
  const before = opts.before ?? Infinity;
  for (const s of await store.openSessions(clientId)) {
    if (s.startTs >= before) continue;
    await store.closeSession(s.id, Math.max(lastHeartbeat, s.startTs));
  }
  const keep = new Set(opts.keepReminderIds ?? []);
  for (const r of await store.openReminders(clientId)) {
    if (r.id == null || keep.has(r.id) || r.createdTs >= before) continue;
    if (r.clientId !== undefined && r.clientId !== clientId) continue; // defensive
    await store.completeReminder(r.id, false, r.focusedMs, opts.now);
  }
}
