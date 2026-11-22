import { describe, expect, it, vi } from 'vitest';
import { STORED_REMINDER_VERSION, needsNewRow, rehomeReminder, shouldRehomeOnSwitch, type StoredReminder } from '../../src/background/stored-reminder';

const v1: StoredReminder = { id: 3, targetUrl: 'https://a.com', goalMs: 60_000, awayMs: 10_000, createdTs: 100, targetTabId: 4, focusedMs: 500 };

describe('stored active reminder (I2)', () => {
  it('a 0.1 entry (no version) needs a server row; a 0.2 entry does not', () => {
    expect(needsNewRow(v1)).toBe(true);
    expect(needsNewRow({ ...v1, v: STORED_REMINDER_VERSION })).toBe(false);
  });

  it('rehoming inserts an open row with the same settings and focus so far, and stamps the version', async () => {
    const insert = vi.fn(async (_r: unknown) => 42);
    const out = await rehomeReminder(v1, insert, 'c1');
    expect(insert).toHaveBeenCalledWith({
      targetUrl: 'https://a.com', goalMs: 60_000, awayMs: 10_000, createdTs: 100, endedTs: null, focusedMs: 500, achieved: null, clientId: 'c1',
    });
    expect(out).toEqual({ ...v1, id: 42, v: STORED_REMINDER_VERSION });
  });

  it('a buffered insert (temp id) is fine: the id resolves later', async () => {
    const out = await rehomeReminder(v1, async () => -3, 'c1');
    expect(out.id).toBe(-3);
  });

  it('the focus time can be overridden (live reminder on a database switch)', async () => {
    const insert = vi.fn(async (_r: unknown) => 1);
    await rehomeReminder({ ...v1, v: 2 }, insert, 'c1', 9_000);
    expect(insert.mock.calls[0]![0]).toMatchObject({ focusedMs: 9_000 });
  });
});

describe('rehoming a live reminder on a database switch (no duplicate rows)', () => {
  const buf = (pending: number[], map: Record<number, number>) => ({
    pending: async (t: number) => pending.includes(t),
    resolve: async (t: number) => map[t],
  });

  it('a real id from the old file is rehomed', async () => {
    expect(await shouldRehomeOnSwitch(12, buf([], {}))).toBe(true);
  });
  it('a temp id whose insert is still queued is not: it will land in the new file', async () => {
    expect(await shouldRehomeOnSwitch(-2, buf([-2], {}))).toBe(false);
  });
  it('a temp id already mapped after the switch is not: its row is in the new file', async () => {
    expect(await shouldRehomeOnSwitch(-2, buf([], { [-2]: 5 }))).toBe(false);
  });
  it('a temp id with neither (its insert went to the old file and the map was cleared) is rehomed', async () => {
    expect(await shouldRehomeOnSwitch(-2, buf([], {}))).toBe(true);
  });
});
