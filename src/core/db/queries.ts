import type { Db } from './db';
import type { Reminder, Session } from '../types';
import type { ImportResult, ImportRows } from '../store/types';

interface SessionRow { id: number; url: string; domain: string; title: string; start_ts: number; end_ts: number | null }
interface ReminderRow {
  id: number; target_url: string; goal_ms: number; away_ms: number; created_ts: number;
  ended_ts: number | null; focused_ms: number; achieved: number | null;
}

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

async function insertReturningId(db: Db, sql: string, params: unknown[]): Promise<number> {
  const rows = await db.all<{ id: number | bigint }>(`${sql} RETURNING id`, params);
  return num(rows[0].id);
}

/**
 * Insert; when requestId is given the insert is idempotent per (client_id, request_id):
 * a repeat returns the existing id. Callers must serialise (the server store's queue does).
 */
async function insertIdempotent(
  db: Db, table: 'sessions' | 'reminders', sql: string, params: unknown[],
  clientId: string | undefined, requestId: string | undefined,
): Promise<number> {
  if (!requestId || !clientId) return insertReturningId(db, sql, params);
  const rows = await db.all<{ id: number | bigint }>(`${sql} ON CONFLICT DO NOTHING RETURNING id`, params);
  if (rows.length > 0) return num(rows[0].id);
  const ex = await db.all<{ id: number | bigint }>(
    `SELECT id FROM ${table} WHERE client_id = ? AND request_id = ?`, [clientId, requestId],
  );
  return num(ex[0].id);
}

export async function insertSession(db: Db, s: Omit<Session, 'id'>): Promise<number> {
  return insertIdempotent(
    db, 'sessions',
    'INSERT INTO sessions (url, domain, title, start_ts, end_ts, client_id, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [s.url, s.domain, s.title, s.startTs, s.endTs, s.clientId ?? null, s.requestId ?? null],
    s.clientId, s.requestId,
  );
}

/**
 * First close wins: an already-closed session is left untouched (no error).
 * With a clientId only that client's row is touched, so a stale id cannot close another client's row.
 */
export async function closeSession(db: Db, id: number, endTs: number, clientId?: string): Promise<void> {
  if (clientId === undefined) {
    await db.exec('UPDATE sessions SET end_ts = ? WHERE id = ? AND end_ts IS NULL', [endTs, id]);
  } else {
    await db.exec('UPDATE sessions SET end_ts = ? WHERE id = ? AND end_ts IS NULL AND client_id = ?', [endTs, id, clientId]);
  }
}

/** Sessions overlapping the half-open range [from, to), including open sessions (null end_ts). */
export async function sessionsInRange(db: Db, from: number, to: number): Promise<Session[]> {
  const rows = await db.all<SessionRow>(
    `SELECT id, url, domain, title, start_ts, end_ts FROM sessions
     WHERE start_ts < ? AND (end_ts IS NULL OR end_ts > ? OR start_ts >= ?)
     ORDER BY start_ts, id`,
    [to, from, from],
  );
  return rows.map((r) => ({
    id: num(r.id), url: r.url, domain: r.domain, title: r.title,
    startTs: num(r.start_ts), endTs: numOrNull(r.end_ts),
  }));
}

export async function insertReminder(db: Db, r: Omit<Reminder, 'id'>): Promise<number> {
  return insertIdempotent(
    db, 'reminders',
    `INSERT INTO reminders (target_url, goal_ms, away_ms, created_ts, ended_ts, focused_ms, achieved, client_id, request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [r.targetUrl, r.goalMs, r.awayMs, r.createdTs, r.endedTs, r.focusedMs, r.achieved == null ? null : r.achieved ? 1 : 0, r.clientId ?? null, r.requestId ?? null],
    r.clientId, r.requestId,
  );
}

/** First completion wins: an already-ended reminder is left untouched (no error). Scoped like closeSession. */
export async function completeReminder(
  db: Db, id: number, achieved: boolean, focusedMs: number, endedTs: number = Date.now(), clientId?: string,
): Promise<void> {
  const sql = 'UPDATE reminders SET achieved = ?, focused_ms = ?, ended_ts = ? WHERE id = ? AND ended_ts IS NULL';
  const params = [achieved ? 1 : 0, focusedMs, endedTs, id];
  if (clientId === undefined) await db.exec(sql, params);
  else await db.exec(`${sql} AND client_id = ?`, [...params, clientId]);
}

/**
 * Ends every row still open, of every client, at `ts` (never before the row's start); reminders
 * as not achieved with their stored focus time. Run on the old file when the server switches files.
 */
export async function closeAllOpen(db: Db, ts: number): Promise<void> {
  await db.exec('UPDATE sessions SET end_ts = MAX(start_ts, ?) WHERE end_ts IS NULL', [ts]);
  await db.exec('UPDATE reminders SET ended_ts = MAX(created_ts, ?), achieved = 0 WHERE ended_ts IS NULL', [ts]);
}

/** Newest first. */
export async function listReminders(db: Db): Promise<Reminder[]> {
  const rows = await db.all<ReminderRow>(
    `SELECT id, target_url, goal_ms, away_ms, created_ts, ended_ts, focused_ms, achieved
     FROM reminders ORDER BY created_ts DESC, id DESC`,
  );
  return rows.map((r) => ({
    id: num(r.id), targetUrl: r.target_url, goalMs: num(r.goal_ms), awayMs: num(r.away_ms),
    createdTs: num(r.created_ts), endedTs: numOrNull(r.ended_ts), focusedMs: num(r.focused_ms),
    achieved: r.achieved == null ? null : num(r.achieved) !== 0,
  }));
}

/** This client's sessions never closed (end_ts IS NULL), oldest first. Used for crash recovery. */
export async function openSessions(db: Db, clientId: string): Promise<{ id: number; startTs: number }[]> {
  const rows = await db.all<{ id: number; start_ts: number }>(
    'SELECT id, start_ts FROM sessions WHERE end_ts IS NULL AND client_id = ? ORDER BY start_ts, id',
    [clientId],
  );
  return rows.map((r) => ({ id: num(r.id), startTs: num(r.start_ts) }));
}

/** This client's reminders that have not ended yet, oldest first. */
export async function openReminders(db: Db, clientId: string): Promise<Reminder[]> {
  const rows = await db.all<ReminderRow>(
    `SELECT id, target_url, goal_ms, away_ms, created_ts, ended_ts, focused_ms, achieved
     FROM reminders WHERE ended_ts IS NULL AND client_id = ? ORDER BY created_ts, id`,
    [clientId],
  );
  return rows.map((r) => ({
    id: num(r.id), targetUrl: r.target_url, goalMs: num(r.goal_ms), awayMs: num(r.away_ms),
    createdTs: num(r.created_ts), endedTs: numOrNull(r.ended_ts), focusedMs: num(r.focused_ms),
    achieved: r.achieved == null ? null : num(r.achieved) !== 0, clientId,
  }));
}

/**
 * Legacy import, one transaction per call. Rows are marked `imported = 1` and are idempotent per
 * natural key (sessions: client_id, start_ts, url; reminders: client_id, created_ts, target_url):
 * a row seen before is counted as skipped. Callers must serialise (the server store's queue does).
 */
export async function importRows(db: Db, rows: ImportRows, clientId: string): Promise<ImportResult> {
  let inserted = 0;
  let skipped = 0;
  const count = (r: unknown[]) => (r.length > 0 ? inserted++ : skipped++);
  await db.exec('BEGIN');
  try {
    for (const s of rows.sessions) {
      count(await db.all(
        `INSERT INTO sessions (url, domain, title, start_ts, end_ts, client_id, imported) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT DO NOTHING RETURNING id`,
        [s.url, s.domain, s.title, s.startTs, s.endTs, clientId],
      ));
    }
    for (const r of rows.reminders) {
      count(await db.all(
        `INSERT INTO reminders (target_url, goal_ms, away_ms, created_ts, ended_ts, focused_ms, achieved, client_id, imported)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT DO NOTHING RETURNING id`,
        [r.targetUrl, r.goalMs, r.awayMs, r.createdTs, r.endedTs, r.focusedMs, r.achieved == null ? null : r.achieved ? 1 : 0, clientId],
      ));
    }
    await db.exec('COMMIT');
  } catch (e) {
    try {
      await db.exec('ROLLBACK');
    } catch {
      /* keep the original error */
    }
    throw e;
  }
  return { inserted, skipped };
}
