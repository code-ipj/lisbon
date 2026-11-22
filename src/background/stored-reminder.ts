import type { Reminder } from '../core/types';

/** Format of the persisted active reminder; bumped when its `id` started meaning a server row (0.2). */
export const STORED_REMINDER_VERSION = 2;

export interface StoredReminder {
  /** Absent in Lisbon 0.1, whose `id` was a row of the in-browser database. */
  v?: number;
  id: number;
  targetUrl: string;
  goalMs: number;
  awayMs: number;
  createdTs: number;
  targetTabId: number | null;
  focusedMs: number;
}

/** True when the stored id does not name a row on the server (an entry written by Lisbon 0.1). */
export const needsNewRow = (s: StoredReminder): boolean => s.v !== STORED_REMINDER_VERSION;

/**
 * Gives a running reminder a fresh open row on the server (after an upgrade from 0.1, or after the
 * server switched database files) and returns the entry to persist, stamped with the current version.
 */
export async function rehomeReminder(
  s: StoredReminder,
  insert: (r: Omit<Reminder, 'id'>) => Promise<number>,
  clientId: string,
  focusedMs: number = s.focusedMs,
): Promise<StoredReminder> {
  const id = await insert({
    targetUrl: s.targetUrl, goalMs: s.goalMs, awayMs: s.awayMs, createdTs: s.createdTs,
    endedTs: null, focusedMs, achieved: null, clientId,
  });
  return { ...s, id, v: STORED_REMINDER_VERSION };
}

/**
 * After a database switch, does the live reminder need a new row? A real id pointed into the old
 * file: yes. A temp id whose insert is still queued, or that already resolved after the switch
 * (the buffer forgets old-file mappings at the switch), names a row in the new file: no.
 */
export async function shouldRehomeOnSwitch(
  id: number,
  buffer: { pending(tempId: number): Promise<boolean>; resolve(tempId: number): Promise<number | undefined> },
): Promise<boolean> {
  if (id > 0) return true;
  if (await buffer.pending(id)) return false;
  return (await buffer.resolve(id)) === undefined;
}
