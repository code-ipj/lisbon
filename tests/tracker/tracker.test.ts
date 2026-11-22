import { describe, expect, it } from 'vitest';
import { createTracker, domainOf, type TrackerStore } from '../../src/core/tracker/tracker';

function setup(maxGapMs = 60_000) {
  const rows: { id: number; url: string; domain: string; title: string; startTs: number; endTs: number | null }[] = [];
  const store: TrackerStore = {
    async openSession(s) {
      const id = rows.length + 1;
      rows.push({ id, ...s, endTs: null });
      return id;
    },
    async closeSession(id, endTs) {
      rows.find((r) => r.id === id)!.endTs = endTs;
    },
  };
  const clock = { t: 1000 };
  const tracker = createTracker({ store, now: () => clock.t, maxGapMs });
  return { rows, clock, tracker };
}
const tab = (url: string, extra: object = {}) => ({ url, title: 't', incognito: false, ...extra });

describe('domainOf', () => {
  it('strips www and rejects untracked schemes', () => {
    expect(domainOf('https://www.example.com/a?b')).toBe('example.com');
    expect(domainOf('http://sub.example.com')).toBe('sub.example.com');
    for (const u of ['chrome://settings', 'about:blank', 'file:///x', 'chrome-extension://abc/p.html', 'garbage'])
      expect(domainOf(u)).toBeNull();
  });
});

describe('tracker', () => {
  it('opens a session on activation and closes it on tab switch', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 5000;
    await tracker.onTabActivated(tab('https://www.b.com/x'));
    clock.t = 9000;
    await tracker.onWindowBlur();
    expect(rows).toEqual([
      { id: 1, url: 'https://a.com/', domain: 'a.com', title: 't', startTs: 1000, endTs: 5000 },
      { id: 2, url: 'https://www.b.com/x', domain: 'b.com', title: 't', startTs: 5000, endTs: 9000 },
    ]);
  });

  it('URL change in the same tab closes and opens; same URL does not', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/1'));
    clock.t = 2000;
    await tracker.onUrlChanged(tab('https://a.com/1'));
    expect(rows).toHaveLength(1);
    await tracker.onUrlChanged(tab('https://a.com/2'));
    expect(rows.map((r) => [r.url, r.startTs, r.endTs])).toEqual([
      ['https://a.com/1', 1000, 2000],
      ['https://a.com/2', 2000, null],
    ]);
  });

  it('idle pauses and active resumes', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 3000;
    await tracker.onIdleChange('idle');
    clock.t = 8000;
    await tracker.onIdleChange('active');
    clock.t = 9000;
    await tracker.onIdleChange('locked');
    expect(rows.map((r) => [r.startTs, r.endTs])).toEqual([[1000, 3000], [8000, 9000]]);
  });

  it('window blur pauses; refocus (tab activation) resumes', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 2000;
    await tracker.onWindowBlur();
    clock.t = 7000;
    await tracker.onTabActivated(tab('https://a.com/'));
    expect(rows.map((r) => [r.startTs, r.endTs])).toEqual([[1000, 2000], [7000, null]]);
  });

  it('does not track chrome:, about:, or private windows', async () => {
    const { rows, tracker } = setup();
    await tracker.onTabActivated(tab('chrome://extensions'));
    await tracker.onTabActivated(tab('about:blank'));
    await tracker.onTabActivated(tab('https://secret.com/', { incognito: true }));
    expect(rows).toHaveLength(0);
  });

  it('switching from a tracked tab to an untracked one closes the session', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 2500;
    await tracker.onTabActivated(tab('about:newtab'));
    expect(rows.map((r) => r.endTs)).toEqual([2500]);
  });

  it('a backward clock never yields a negative duration', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 400; // clock jumped back before startTs
    await tracker.onWindowBlur();
    expect(rows[0].endTs).toBe(1000);
    expect(rows[0].endTs! - rows[0].startTs).toBe(0);
  });

  it('a long heartbeat gap (sleep) closes at the last heartbeat, not now', async () => {
    const { rows, clock, tracker } = setup(60_000);
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 31_000;
    await tracker.heartbeat(31_000);
    await tracker.heartbeat(61_000);
    clock.t = 10_000_000; // woke after hours
    await tracker.heartbeat(10_000_000);
    expect(rows[0].endTs).toBe(61_000);
    // still focused and active: a fresh session starts at wake time
    expect(rows[1]).toMatchObject({ startTs: 10_000_000, endTs: null });
  });

  it('heartbeat gap is also detected by other events', async () => {
    const { rows, clock, tracker } = setup(60_000);
    await tracker.onTabActivated(tab('https://a.com/'));
    await tracker.heartbeat(20_000);
    clock.t = 9_000_000;
    await tracker.onIdleChange('idle');
    expect(rows[0].endTs).toBe(20_000);
    expect(rows).toHaveLength(1);
  });

  it('recover closes leftover open sessions at the last heartbeat, clamped to start', async () => {
    const { rows, tracker } = setup();
    rows.push({ id: 10, url: 'https://a.com/', domain: 'a.com', title: '', startTs: 5000, endTs: null });
    rows.push({ id: 11, url: 'https://b.com/', domain: 'b.com', title: '', startTs: 9000, endTs: null });
    await tracker.recover(7000, [
      { id: 10, startTs: 5000 },
      { id: 11, startTs: 9000 },
    ]);
    expect(rows.map((r) => r.endTs)).toEqual([7000, 9000]);
  });
});
