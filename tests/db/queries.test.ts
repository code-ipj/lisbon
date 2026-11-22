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

  it('completeReminder records achieved, focusedMs and endedTs', async () => {
    const a = await insertReminder(db, rem());
    const b = await insertReminder(db, rem({ createdTs: 11 }));
    await completeReminder(db, a, true, 1200, 99);
    await completeReminder(db, b, false, 300, 98);
    const byId = Object.fromEntries((await listReminders(db)).map((r) => [r.id, r]));
    expect(byId[a]).toMatchObject({ achieved: true, focusedMs: 1200, endedTs: 99 });
    expect(byId[b]).toMatchObject({ achieved: false, focusedMs: 300, endedTs: 98 });
  });
});
