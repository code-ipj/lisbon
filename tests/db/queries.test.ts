import { beforeEach, describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { openDb, type Db } from '../../src/core/db/db-worker';
import { migrate } from '../../src/core/db/schema';
import {
  closeSession,
  completeReminder,
  insertReminder,
  insertSession,
  listReminders,
  openSessions,
  sessionsInRange,
} from '../../src/core/db/queries';

let db: Db;
beforeEach(async () => {
  db = await openDb({ path: ':memory:', connect });
  await migrate(db);
});

const sess = (o: Partial<Parameters<typeof insertSession>[1]> = {}) => ({
  url: 'https://a.com/x', domain: 'a.com', title: 'A', startTs: 100, endTs: null, ...o,
});

describe('sessions', () => {
  it('migrate is idempotent', async () => {
    await migrate(db);
    await migrate(db);
  });

  it('inserts an open session and closes it', async () => {
    const id = await insertSession(db, sess());
    expect(id).toBeGreaterThan(0);
    let rows = await sessionsInRange(db, 0, 1000);
    expect(rows).toEqual([{ id, url: 'https://a.com/x', domain: 'a.com', title: 'A', startTs: 100, endTs: null }]);
    await closeSession(db, id, 250);
    rows = await sessionsInRange(db, 0, 1000);
    expect(rows[0].endTs).toBe(250);
  });

  it('sessionsInRange filters by overlap and includes open sessions', async () => {
    await insertSession(db, sess({ startTs: 0, endTs: 50 })); // before
    const overlapStart = await insertSession(db, sess({ startTs: 50, endTs: 150 }));
    const inside = await insertSession(db, sess({ startTs: 120, endTs: 180 }));
    const open = await insertSession(db, sess({ startTs: 190, endTs: null }));
    await insertSession(db, sess({ startTs: 300, endTs: 400 })); // after
    const openBefore = await insertSession(db, sess({ startTs: 10, endTs: null })); // open, started before range
    const rows = await sessionsInRange(db, 100, 200);
    expect(rows.map((r) => r.id)).toEqual([openBefore, overlapStart, inside, open]);
  });

  it('range is half-open [from,to): end_ts=from and start_ts=to excluded', async () => {
    await insertSession(db, sess({ startTs: 0, endTs: 100 }));
    await insertSession(db, sess({ startTs: 200, endTs: 300 }));
    const ok = await insertSession(db, sess({ startTs: 199, endTs: 201 }));
    const rows = await sessionsInRange(db, 100, 200);
    expect(rows.map((r) => r.id)).toEqual([ok]);
  });

  it('a zero-length session (start == end) inside the range is returned; at to or before from it is not', async () => {
    const inside = await insertSession(db, sess({ startTs: 150, endTs: 150 }));
    const atFrom = await insertSession(db, sess({ startTs: 100, endTs: 100 }));
    await insertSession(db, sess({ startTs: 200, endTs: 200 }));
    await insertSession(db, sess({ startTs: 99, endTs: 99 }));
    const rows = await sessionsInRange(db, 100, 200);
    expect(rows.map((r) => r.id)).toEqual([atFrom, inside]);
  });

  it('concurrent inserts return their own ids', async () => {
    const ids = await Promise.all([1, 2, 3, 4, 5].map((n) => insertSession(db, sess({ title: `t${n}`, startTs: n }))));
    expect(new Set(ids).size).toBe(5);
    const rows = await sessionsInRange(db, 0, 1000);
    ids.forEach((id, i) => expect(rows.find((r) => r.id === id)!.title).toBe(`t${i + 1}`));
  });

  it('closeSession: first close wins, a later close neither overwrites nor throws', async () => {
    const id = await insertSession(db, sess());
    await closeSession(db, id, 250);
    await expect(closeSession(db, id, 900)).resolves.toBeUndefined();
    expect((await sessionsInRange(db, 0, 1000))[0].endTs).toBe(250);
  });

  it('closeSession on a missing id does not throw', async () => {
    await expect(closeSession(db, 9999, 5)).resolves.toBeUndefined();
  });

  it('migrate keeps existing rows', async () => {
    const id = await insertSession(db, sess());
    await migrate(db);
    expect((await sessionsInRange(db, 0, 1000)).map((r) => r.id)).toEqual([id]);
  });
});

describe('reminders', () => {
  const rem = (o = {}) => ({
    targetUrl: 'https://a.com', goalMs: 1000, awayMs: 500, createdTs: 10,
    endedTs: null, focusedMs: 0, achieved: null, ...o,
  });

  it('inserts and lists reminders, newest first', async () => {
    const a = await insertReminder(db, rem({ createdTs: 10 }));
    const b = await insertReminder(db, rem({ createdTs: 20 }));
    const list = await listReminders(db);
    expect(list.map((r) => r.id)).toEqual([b, a]);
    expect(list[0]).toEqual({ id: b, targetUrl: 'https://a.com', goalMs: 1000, awayMs: 500, createdTs: 20, endedTs: null, focusedMs: 0, achieved: null });
  });

  it('round-trips achieved true/false/null and concurrent ids', async () => {
    const ids = await Promise.all([true, false, null].map((a, i) => insertReminder(db, rem({ achieved: a, createdTs: i }))));
    const by = Object.fromEntries((await listReminders(db)).map((r) => [r.id, r]));
    expect([by[ids[0]].achieved, by[ids[1]].achieved, by[ids[2]].achieved]).toEqual([true, false, null]);
  });

  it('completeReminder records achieved, focusedMs and endedTs', async () => {
    const a = await insertReminder(db, rem());
    const b = await insertReminder(db, rem({ createdTs: 11 }));
    await completeReminder(db, a, true, 1200, 99);
    await completeReminder(db, b, false, 300, 98);
    const byId = Object.fromEntries((await listReminders(db)).map((r) => [r.id, r]));
    expect(byId[a]).toMatchObject({ achieved: true, focusedMs: 1200, endedTs: 99 });
    expect(byId[b]).toMatchObject({ achieved: false, focusedMs: 300, endedTs: 98 });
  });

  it('completeReminder: first completion wins (achieved is not overwritten by a later orphan close)', async () => {
    const a = await insertReminder(db, rem());
    await completeReminder(db, a, true, 1200, 99);
    await expect(completeReminder(db, a, false, 40, 500)).resolves.toBeUndefined();
    expect((await listReminders(db))[0]).toMatchObject({ achieved: true, focusedMs: 1200, endedTs: 99 });
  });
});

describe('openSessions', () => {
  it('returns only sessions with end_ts IS NULL, oldest first', async () => {
    const a = await insertSession(db, sess({ startTs: 300, clientId: 'c' }));
    const b = await insertSession(db, sess({ startTs: 100, clientId: 'c' }));
    const c = await insertSession(db, sess({ startTs: 200, clientId: 'c' }));
    await closeSession(db, c, 250);
    expect(await openSessions(db, 'c')).toEqual([
      { id: b, startTs: 100 },
      { id: a, startTs: 300 },
    ]);
  });

  it('returns [] when nothing is open', async () => {
    expect(await openSessions(db, 'c')).toEqual([]);
  });
});
