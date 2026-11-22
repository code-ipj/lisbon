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
  /**
   * Reminder ids that must not be closed (the live reminder, a completion in flight). A function is
   * evaluated AFTER the open reminders were read, so a completion that started during the read
   * is still seen.
   */
  keepReminderIds?: readonly number[] | (() => Promise<readonly number[]>);
}

/** Read failures reject (the caller retries later); nothing is written for another client. */
export async function recoverOwn(store: RecoverStore, clientId: string, lastHeartbeat: number, opts: RecoverOptions): Promise<void> {
  const before = opts.before ?? Infinity;
  for (const s of await store.openSessions(clientId)) {
    if (s.startTs >= before) continue;
    await store.closeSession(s.id, Math.max(lastHeartbeat, s.startTs));
  }
  const open = await store.openReminders(clientId);
  const k = opts.keepReminderIds;
  const keep = new Set(typeof k === 'function' ? await k() : (k ?? []));
  for (const r of open) {
    if (r.id == null || keep.has(r.id) || r.createdTs >= before) continue;
    if (r.clientId !== undefined && r.clientId !== clientId) continue; // defensive
    await store.completeReminder(r.id, false, r.focusedMs, opts.now);
  }
}

// ---- recovery points ---------------------------------------------------------------------

/** One background life that ended without closing its rows: its last heartbeat and the next life's start. */
export interface RecoveryPoint {
  hb: number;
  before: number;
}

export const MAX_RECOVERY_POINTS = 50;

export function isRecoveryPoint(p: unknown): p is RecoveryPoint {
  return !!p && typeof p === 'object' && Number.isFinite((p as RecoveryPoint).hb) && Number.isFinite((p as RecoveryPoint).before);
}

/**
 * Queue a recovery point. Merging always errs towards under-counting (an earlier end):
 * - same heartbeat as the last point (the life in between never beat): extend that point;
 * - over the cap: the two oldest merge into {hb: older.hb, before: newer.before}.
 */
export function addRecoveryPoint(points: readonly RecoveryPoint[], p: RecoveryPoint, max = MAX_RECOVERY_POINTS): RecoveryPoint[] {
  const out = [...points];
  const last = out[out.length - 1];
  if (last && last.hb === p.hb) {
    out[out.length - 1] = { hb: last.hb, before: Math.max(last.before, p.before) };
    return out;
  }
  out.push(p);
  while (out.length > Math.max(1, max)) {
    const [older, newer] = out;
    out.splice(0, 2, { hb: older.hb, before: newer.before });
  }
  return out;
}

export interface RecoveryDeps {
  store: RecoverStore & { flush(): Promise<void>; hasPending(): Promise<boolean> };
  clientId: string;
  now(): number;
  /** Raw ids not to close: live reminder and completions in flight (may be negative temp ids). */
  keepReminderIds(): readonly number[];
  /** Temp id -> real id (buffer id map). */
  resolve(tempId: number): Promise<number | undefined>;
  /** Persist that this point is done (remove it from the stored queue). */
  markDone(p: RecoveryPoint): Promise<void>;
  onError?(e: unknown): void;
}

/**
 * Carries out queued points oldest first. Stops (leaving the rest queued) when the buffer has
 * writes not yet on the server, or when the server cannot be read. Returns the points left.
 */
export async function processRecoveryPoints(points: readonly RecoveryPoint[], deps: RecoveryDeps): Promise<RecoveryPoint[]> {
  const rest = [...points];
  if (!rest.length) return rest;
  const keep = async () => {
    const ids: number[] = [];
    for (const id of deps.keepReminderIds()) {
      ids.push(id);
      if (id < 0) {
        const real = await deps.resolve(id);
        if (real !== undefined) ids.push(real);
      }
    }
    return ids;
  };
  try {
    await deps.store.flush();
    while (rest.length) {
      // Rows still in the buffer are not on the server yet; reading now would miss them.
      if (await deps.store.hasPending()) break;
      const p = rest[0];
      await recoverOwn(deps.store, deps.clientId, p.hb, { now: deps.now(), before: p.before, keepReminderIds: keep });
      rest.shift();
      await deps.markDone(p);
    }
  } catch (e) {
    deps.onError?.(e);
  }
  return rest;
}
