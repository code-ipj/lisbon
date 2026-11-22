import { describe, expect, it } from 'vitest';
import { recoverOwn, type RecoverStore } from '../../src/background/recover';
import type { Reminder } from '../../src/core/types';

interface Row { id: number; clientId: string; startTs: number; endTs: number | null }

function fakeStore(sessions: Row[], reminders: Reminder[]) {
  const calls: string[] = [];
  const store: RecoverStore = {
    async openSessions(clientId) {
      return sessions.filter((s) => s.clientId === clientId && s.endTs == null).map((s) => ({ id: s.id, startTs: s.startTs }));
    },
    async openReminders(clientId) {
      return reminders.filter((r) => r.clientId === clientId && r.endedTs == null);
    },
    async closeSession(id, endTs) {
      calls.push(`close ${id}@${endTs}`);
      const s = sessions.find((x) => x.id === id)!;
      s.endTs = endTs;
    },
    async completeReminder(id, achieved, focusedMs, endedTs) {
      calls.push(`complete ${id} ${achieved} ${focusedMs}@${endedTs}`);
      const r = reminders.find((x) => x.id === id)!;
      r.endedTs = endedTs ?? null;
      r.achieved = achieved;
    },
  };
  return { store, calls, sessions, reminders };
}

const rem = (id: number, clientId: string, over: Partial<Reminder> = {}): Reminder => ({
  id, clientId, targetUrl: 'https://a.com', goalMs: 1000, awayMs: 500, createdTs: 10, endedTs: null, focusedMs: 40, achieved: null, ...over,
});

describe('recoverOwn', () => {
  it('closes only this client\'s open sessions and orphan reminders', async () => {
    const f = fakeStore(
      [
        { id: 1, clientId: 'A', startTs: 100, endTs: null },
        { id: 2, clientId: 'B', startTs: 100, endTs: null },
        { id: 3, clientId: 'A', startTs: 900, endTs: null }, // started after the last heartbeat
        { id: 4, clientId: 'A', startTs: 50, endTs: 60 },
      ],
      [rem(10, 'A'), rem(11, 'B'), rem(12, 'A', { endedTs: 70, achieved: true })],
    );
    await recoverOwn(f.store, 'A', 500, { now: 2000 });
    expect(f.calls).toEqual(['close 1@500', 'close 3@900', 'complete 10 false 40@2000']);
    expect(f.sessions.find((s) => s.id === 2)!.endTs).toBeNull();
    expect(f.reminders.find((r) => r.id === 11)!.endedTs).toBeNull();
  });

  it('keeps the live reminder and anything this worker life started (before cutoff)', async () => {
    const f = fakeStore(
      [
        { id: 1, clientId: 'A', startTs: 100, endTs: null },
        { id: 5, clientId: 'A', startTs: 1500, endTs: null }, // opened by the current life
      ],
      [rem(10, 'A'), rem(13, 'A'), rem(14, 'A', { createdTs: 1600 })],
    );
    await recoverOwn(f.store, 'A', 500, { now: 2000, before: 1000, keepReminderIds: [13] });
    expect(f.calls).toEqual(['close 1@500', 'complete 10 false 40@2000']);
  });

  it('propagates read failures so the caller can retry later', async () => {
    const f = fakeStore([], []);
    f.store.openSessions = async () => { throw new Error('unreachable'); };
    await expect(recoverOwn(f.store, 'A', 1, { now: 2 })).rejects.toThrow('unreachable');
  });
});
