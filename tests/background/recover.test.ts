import { describe, expect, it } from 'vitest';
import { addRecoveryPoint, processRecoveryPoints, recoverOwn, type RecoverStore, type RecoveryDeps, type RecoveryPoint } from '../../src/background/recover';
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

describe('recoverOwn with a completion in flight', () => {
  it('re-evaluates keep ids after reading, so an achieved completion is not overwritten as not achieved', async () => {
    const f = fakeStore([], [rem(10, 'A')]);
    const inFlight = new Set<number>();
    const read = f.store.openReminders;
    f.store.openReminders = async (c) => {
      const rows = await read(c);
      inFlight.add(10); // applyActions cleared the live reminder and started completeReminder(10, true)
      return rows;
    };
    await recoverOwn(f.store, 'A', 1, { now: 2000, keepReminderIds: async () => [...inFlight] });
    expect(f.calls).toEqual([]);
  });
});

describe('addRecoveryPoint', () => {
  it('appends normally', () => {
    expect(addRecoveryPoint([{ hb: 1, before: 2 }], { hb: 5, before: 6 })).toEqual([{ hb: 1, before: 2 }, { hb: 5, before: 6 }]);
  });
  it('same heartbeat as the last point extends it instead of adding one', () => {
    expect(addRecoveryPoint([{ hb: 5, before: 6 }], { hb: 5, before: 9 })).toEqual([{ hb: 5, before: 9 }]);
  });
  it('over the cap merges the two oldest (older hb, newer before) instead of dropping one', () => {
    const pts = [{ hb: 1, before: 2 }, { hb: 3, before: 4 }, { hb: 5, before: 6 }];
    expect(addRecoveryPoint(pts, { hb: 7, before: 8 }, 3)).toEqual([{ hb: 1, before: 4 }, { hb: 5, before: 6 }, { hb: 7, before: 8 }]);
  });
});

describe('processRecoveryPoints', () => {
  function setup(sessions: Row[], reminders: Reminder[] = []) {
    const f = fakeStore(sessions, reminders);
    const state = { pending: false, down: false, flushes: 0, stored: [] as RecoveryPoint[], keep: [] as number[], idMap: new Map<number, number>() };
    const read = f.store.openSessions;
    const store = Object.assign(f.store, {
      openSessions: async (c: string) => {
        if (state.down) throw new Error('unreachable');
        return read(c);
      },
      flush: async () => void state.flushes++,
      hasPending: async () => state.pending,
    });
    const deps: RecoveryDeps = {
      store, clientId: 'A', now: () => 5000,
      keepReminderIds: () => state.keep,
      resolve: async (t) => state.idMap.get(t),
      markDone: async (p) => void (state.stored = state.stored.filter((q) => q !== p)),
    };
    return { f, state, deps };
  }

  it('two queued points close rows at their own heartbeats', async () => {
    const { f, state, deps } = setup([
      { id: 1, clientId: 'A', startTs: 100, endTs: null }, // life 1 (hb 500)
      { id: 2, clientId: 'A', startTs: 1200, endTs: null }, // life 2 (hb 1700)
      { id: 3, clientId: 'A', startTs: 2500, endTs: null }, // current life
      { id: 4, clientId: 'B', startTs: 100, endTs: null },
    ]);
    state.stored = [{ hb: 500, before: 1000 }, { hb: 1700, before: 2000 }];
    const rest = await processRecoveryPoints(state.stored, deps);
    expect(rest).toEqual([]);
    expect(state.stored).toEqual([]);
    expect(f.calls).toEqual(['close 1@500', 'close 2@1700']);
  });

  it('does nothing while the buffer still has writes (after flushing)', async () => {
    const { f, state, deps } = setup([{ id: 1, clientId: 'A', startTs: 100, endTs: null }]);
    state.pending = true;
    state.stored = [{ hb: 500, before: 1000 }];
    expect(await processRecoveryPoints(state.stored, deps)).toEqual([{ hb: 500, before: 1000 }]);
    expect(state.flushes).toBe(1);
    expect(f.calls).toEqual([]);
  });

  it('stops between points when the buffer becomes pending', async () => {
    const { f, state, deps } = setup([
      { id: 1, clientId: 'A', startTs: 100, endTs: null },
      { id: 2, clientId: 'A', startTs: 1200, endTs: null },
    ]);
    state.stored = [{ hb: 500, before: 1000 }, { hb: 1700, before: 2000 }];
    deps.markDone = async (p) => {
      state.stored = state.stored.filter((q) => q !== p);
      state.pending = true;
    };
    expect(await processRecoveryPoints(state.stored, deps)).toEqual([{ hb: 1700, before: 2000 }]);
    expect(f.calls).toEqual(['close 1@500']);
  });

  it('failure mid-way leaves the remaining points queued; a flapping server finishes them later', async () => {
    const { f, state, deps } = setup([
      { id: 1, clientId: 'A', startTs: 100, endTs: null },
      { id: 2, clientId: 'A', startTs: 1200, endTs: null },
    ]);
    const errors: unknown[] = [];
    deps.onError = (e) => errors.push(e);
    state.stored = [{ hb: 500, before: 1000 }, { hb: 1700, before: 2000 }];
    const markDone = deps.markDone;
    deps.markDone = async (p) => {
      await markDone(p);
      state.down = true; // server goes away after the first point
    };
    expect(await processRecoveryPoints(state.stored, deps)).toEqual([{ hb: 1700, before: 2000 }]);
    expect(state.stored).toEqual([{ hb: 1700, before: 2000 }]);
    expect(errors).toHaveLength(1);
    expect(await processRecoveryPoints(state.stored, deps)).toEqual(state.stored); // still down: unchanged
    state.down = false;
    deps.markDone = markDone;
    expect(await processRecoveryPoints(state.stored, deps)).toEqual([]);
    expect(f.calls).toEqual(['close 1@500', 'close 2@1700']);
  });

  it('keeps the live reminder by its buffered temp id resolved to the real id', async () => {
    const { f, state, deps } = setup([], [rem(10, 'A'), rem(11, 'A')]);
    state.keep = [-3];
    state.idMap.set(-3, 11);
    state.stored = [{ hb: 500, before: 1000 }];
    await processRecoveryPoints(state.stored, deps);
    expect(f.calls).toEqual(['complete 10 false 40@5000']);
  });
});
