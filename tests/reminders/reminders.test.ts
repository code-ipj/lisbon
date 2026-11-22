import { describe, expect, it } from 'vitest';
import { AWAY_PRESETS_MIN, startReminder } from '../../src/core/reminders/reminders';

const MIN = 60_000;
const base = { targetUrl: 'https://example.com/', goalMs: 60 * MIN, awayMs: 10 * MIN, maxGapMs: Infinity };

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
  it('sleep gap (2h without alarms) is not credited and goal is not achieved', () => {
    const r = startReminder({ ...base, maxGapMs: 90_000, goalMs: 60 * MIN, now: 0 });
    expect(r.onAlarm(120 * MIN)).toEqual([]);
    expect(r.focusedMs(120 * MIN)).toBe(0);
    expect(r.closeTarget(120 * MIN)).toEqual([
      { type: 'complete', achieved: false, focusedMs: 0, endedTs: 120 * MIN },
    ]);
  });
  it('normal 60s ticks accrue fully with default maxGapMs', () => {
    const { maxGapMs: _omit, ...noGap } = base;
    const r = startReminder({ ...noGap, goalMs: 10 * MIN, now: 0 });
    let acts: unknown[] = [];
    for (let i = 1; i <= 10; i++) acts = r.onAlarm(i * MIN);
    expect(acts).toEqual([
      { type: 'notify', message: expect.any(String) },
      { type: 'complete', achieved: true, focusedMs: 10 * MIN, endedTs: 10 * MIN },
    ]);
  });
  it('backwards clock while focused leaves focusedMs unchanged', () => {
    const r = startReminder({ ...base, now: 10 * MIN });
    r.onAlarm(12 * MIN);
    r.onFocusChange(true, 5 * MIN);
    expect(r.focusedMs(5 * MIN)).toBe(2 * MIN);
    expect(r.closeTarget(3 * MIN)).toEqual([
      { type: 'complete', achieved: false, focusedMs: 2 * MIN, endedTs: 12 * MIN },
    ]);
  });
  it('goal reached then focus lost before the alarm still completes achieved', () => {
    const r = startReminder({ ...base, maxGapMs: 90_000, goalMs: 2 * MIN, now: 0 });
    r.onAlarm(1 * MIN);
    r.onFocusChange(false, 2 * MIN);
    const acts = r.onAlarm(2 * MIN + 30_000);
    expect(acts[1]).toEqual({ type: 'complete', achieved: true, focusedMs: 2 * MIN, endedTs: 2 * MIN + 30_000 });
  });
  it('backwards clock never yields negative focusedMs', () => {
    const r = startReminder({ ...base, now: 10 * MIN });
    r.onFocusChange(false, 5 * MIN);
    const [c] = r.closeTarget(3 * MIN);
    expect(c.type === 'complete' && c.focusedMs).toBeGreaterThanOrEqual(0);
    expect(c.type === 'complete' && c.endedTs).toBeGreaterThanOrEqual(10 * MIN);
  });
});

describe('restoring after a background restart', () => {
  it('starts from previously accumulated focus time', () => {
    const r = startReminder({ targetUrl: 'u', goalMs: 10 * MIN, awayMs: 10 * MIN, now: 0, accumulatedMs: 9 * MIN });
    expect(r.focusedMs(0)).toBe(9 * MIN);
    const actions = r.onAlarm(MIN);
    expect(actions.some((a) => a.type === 'complete' && a.achieved)).toBe(true);
  });
  it('rejects negative or non-finite accumulatedMs', () => {
    expect(() => startReminder({ targetUrl: 'u', goalMs: 1, awayMs: 1, accumulatedMs: -1 })).toThrow(RangeError);
  });
});
