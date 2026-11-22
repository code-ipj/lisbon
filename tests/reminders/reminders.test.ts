import { describe, expect, it } from 'vitest';
import { AWAY_PRESETS_MIN, startReminder } from '../../src/core/reminders/reminders';

const MIN = 60_000;
const base = { targetUrl: 'https://example.com/', goalMs: 60 * MIN, awayMs: 10 * MIN };

describe('presets and validation', () => {
  it('exports presets', () => expect(AWAY_PRESETS_MIN).toEqual([10, 30]));
  it('rejects non-positive or non-finite goal/away', () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(() => startReminder({ ...base, goalMs: bad, now: 0 })).toThrow();
      expect(() => startReminder({ ...base, awayMs: bad, now: 0 })).toThrow();
    }
  });
  it('accepts custom away ms', () => {
    expect(() => startReminder({ ...base, awayMs: 7 * MIN, now: 0 })).not.toThrow();
  });
});

describe('away notifications', () => {
  it('does nothing while focused', () => {
    const r = startReminder({ ...base, now: 0 });
    expect(r.onAlarm(5 * MIN)).toEqual([]);
  });
  it('notifies once past threshold, then every awayMs, not every tick', () => {
    const r = startReminder({ ...base, now: 0 });
    r.onFocusChange(false, 0);
    expect(r.onAlarm(9 * MIN)).toEqual([]);
    expect(r.onAlarm(10 * MIN)).toEqual([{ type: 'notify', message: expect.any(String) }]);
    expect(r.onAlarm(11 * MIN)).toEqual([]);
    expect(r.onAlarm(19 * MIN)).toEqual([]);
    expect(r.onAlarm(20 * MIN)).toHaveLength(1);
    expect(r.onAlarm(21 * MIN)).toEqual([]);
  });
  it('late alarm yields a single notify, repeat measured from it', () => {
    const r = startReminder({ ...base, now: 0 });
    r.onFocusChange(false, 0);
    expect(r.onAlarm(35 * MIN)).toHaveLength(1);
    expect(r.onAlarm(44 * MIN)).toEqual([]);
    expect(r.onAlarm(45 * MIN)).toHaveLength(1);
  });
  it('returning resets the away timer', () => {
    const r = startReminder({ ...base, now: 0 });
    r.onFocusChange(false, 0);
    r.onAlarm(10 * MIN);
    r.onFocusChange(true, 12 * MIN);
    expect(r.onAlarm(13 * MIN)).toEqual([]);
    r.onFocusChange(false, 14 * MIN);
    expect(r.onAlarm(23 * MIN)).toEqual([]);
    expect(r.onAlarm(24 * MIN)).toHaveLength(1);
  });
  it('starting unfocused begins the away timer at start', () => {
    const r = startReminder({ ...base, now: 0, focused: false });
    expect(r.onAlarm(10 * MIN)).toHaveLength(1);
  });
});

describe('goal', () => {
  it('accumulates focus only while focused and completes achieved', () => {
    const r = startReminder({ ...base, goalMs: 30 * MIN, now: 0 });
    r.onFocusChange(false, 10 * MIN); // 10 focused
    r.onFocusChange(true, 20 * MIN);
    expect(r.onAlarm(39 * MIN)).toEqual([]); // 29 focused
    const acts = r.onAlarm(40 * MIN);
    expect(acts[0].type).toBe('notify');
    expect(acts[1]).toEqual({ type: 'complete', achieved: true, focusedMs: 30 * MIN, endedTs: 40 * MIN });
    expect(r.onAlarm(50 * MIN)).toEqual([]);
    expect(r.closeTarget(60 * MIN)).toEqual([]);
  });
  it('idle (isTarget=false) does not count', () => {
    const r = startReminder({ ...base, goalMs: 10 * MIN, now: 0 });
    r.onFocusChange(false, 5 * MIN);
    expect(r.onAlarm(100 * MIN).some((a) => a.type === 'complete')).toBe(false);
  });
});

describe('closeTarget', () => {
  it('not achieved when goal unmet, includes focused so far', () => {
    const r = startReminder({ ...base, now: 0 });
    expect(r.closeTarget(15 * MIN)).toEqual([
      { type: 'complete', achieved: false, focusedMs: 15 * MIN, endedTs: 15 * MIN },
    ]);
    expect(r.onAlarm(99 * MIN)).toEqual([]);
  });
  it('achieved when goal already met', () => {
    const r = startReminder({ ...base, goalMs: 10 * MIN, now: 0 });
    const acts = r.closeTarget(12 * MIN);
    expect(acts).toEqual([{ type: 'complete', achieved: true, focusedMs: 12 * MIN, endedTs: 12 * MIN }]);
  });
  it('closing while away does not count away time as focus', () => {
    const r = startReminder({ ...base, now: 0 });
    r.onFocusChange(false, 5 * MIN);
    expect(r.closeTarget(50 * MIN)).toEqual([
      { type: 'complete', achieved: false, focusedMs: 5 * MIN, endedTs: 50 * MIN },
    ]);
  });
});

describe('clock safety', () => {
  it('backwards clock never yields negative focusedMs', () => {
    const r = startReminder({ ...base, now: 10 * MIN });
    r.onFocusChange(false, 5 * MIN);
    const [c] = r.closeTarget(3 * MIN);
    expect(c.type === 'complete' && c.focusedMs).toBeGreaterThanOrEqual(0);
    expect(c.type === 'complete' && c.endedTs).toBeGreaterThanOrEqual(10 * MIN);
  });
});
