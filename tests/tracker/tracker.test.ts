import { describe, expect, it } from 'vitest';
import { createTracker, domainOf, type TrackerStore } from '../../src/core/tracker/tracker';

function setup(maxGapMs = 60_000, storeOver: Partial<TrackerStore> = {}, errors: unknown[] = []) {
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
    ...storeOver,
  };
  const clock = { t: 1000 };
  const tracker = createTracker({ store, now: () => clock.t, maxGapMs, onError: (e) => errors.push(e) });
  return { rows, clock, tracker };
}
const tab = (url: string, extra: object = {}) => ({ tabId: 1, url, title: 't', incognito: false, ...extra });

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

  it('onUrlChanged ignores a tab that is not the active one', async () => {
    const { rows, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    await tracker.onUrlChanged(tab('https://other.com/', { tabId: 2 }));
    expect(rows).toHaveLength(1);
    expect(rows[0].endTs).toBeNull();
  });

  it('same-tab URL change to chrome: closes the session', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 3000;
    await tracker.onUrlChanged(tab('chrome://settings'));
    expect(rows.map((r) => r.endTs)).toEqual([3000]);
  });

  it('idle -> active with no focused tab opens nothing', async () => {
    const { rows, tracker } = setup();
    await tracker.onIdleChange('idle');
    await tracker.onIdleChange('active');
    expect(rows).toHaveLength(0);
  });

  it('switching away from an incognito tab opens the next one without error', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://secret.com/', { incognito: true }));
    clock.t = 2000;
    await tracker.onTabActivated(tab('https://a.com/', { tabId: 2 }));
    expect(rows.map((r) => [r.url, r.startTs, r.endTs])).toEqual([['https://a.com/', 2000, null]]);
  });

  it('blur while openSession is pending still closes with the right id', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { rows, clock, tracker } = setup(60_000, {
      async openSession(s) {
        await gate;
        rows.push({ id: 42, ...s, endTs: null });
        return 42;
      },
    });
    const p1 = tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 4000;
    const p2 = tracker.onWindowBlur();
    release();
    await Promise.all([p1, p2]);
    expect(rows).toEqual([{ id: 42, url: 'https://a.com/', domain: 'a.com', title: 't', startTs: 1000, endTs: 4000 }]);
  });

  it('close is always called before the next open on a switch', async () => {
    const calls: string[] = [];
    const { clock, tracker } = setup(60_000, {
      async openSession(s) {
        calls.push('open ' + s.url);
        return calls.length;
      },
      async closeSession(id) {
        calls.push('close ' + id);
      },
    });
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 2000;
    await tracker.onTabActivated(tab('https://b.com/', { tabId: 2 }));
    expect(calls).toEqual(['open https://a.com/', 'close 1', 'open https://b.com/']);
  });

  it('backward clock does not make sessions overlap', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    await tracker.heartbeat(5000);
    clock.t = 2000;
    await tracker.onTabActivated(tab('https://b.com/', { tabId: 2 }));
    expect(rows[0].endTs).toBe(5000);
    expect(rows[1].startTs).toBeGreaterThanOrEqual(5000);
  });

  it('a failing store call is reported and later events still work', async () => {
    const errors: unknown[] = [];
    let fail = true;
    const { rows, clock, tracker } = setup(
      60_000,
      {
        async closeSession() {
          if (fail) {
            fail = false;
            throw new Error('boom');
          }
        },
      },
      errors,
    );
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 2000;
    await tracker.onTabActivated(tab('https://b.com/', { tabId: 2 })); // close(a) rejects
    clock.t = 3000;
    await expect(tracker.onWindowBlur()).resolves.toBeUndefined();
    await tracker.onTabActivated(tab('https://c.com/', { tabId: 3 }));
    expect(errors).toHaveLength(1);
    expect(rows.map((r) => r.url)).toEqual(['https://a.com/', 'https://b.com/', 'https://c.com/']);
  });
});

describe('seed (startup state, no fake visits)', () => {
  it('opens no session when seeded while blurred or idle', async () => {
    for (const state of [{ focused: false, idle: false }, { focused: true, idle: true }]) {
      const { rows, tracker } = setup();
      await tracker.seed(tab('https://a.com/'), state);
      expect(rows).toEqual([]);
    }
  });
  it('opens exactly one session when seeded focused and active', async () => {
    const { rows, tracker } = setup();
    await tracker.seed(tab('https://a.com/'), { focused: true, idle: false });
    expect(rows).toHaveLength(1);
  });
  it('a seeded blurred tab starts counting once focus returns', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.seed(tab('https://a.com/'), { focused: false, idle: false });
    clock.t = 2000;
    await tracker.onTabActivated(tab('https://a.com/'));
    expect(rows).toHaveLength(1);
  });
});

describe('tracker.split', () => {
  it('closes the open session and opens a new one for the same tab', async () => {
    const { rows, clock, tracker } = setup();
    await tracker.onTabActivated(tab('https://a.com/'));
    clock.t = 4000;
    await tracker.split();
    expect(rows).toEqual([
      { id: 1, url: 'https://a.com/', domain: 'a.com', title: 't', startTs: 1000, endTs: 4000 },
      { id: 2, url: 'https://a.com/', domain: 'a.com', title: 't', startTs: 4000, endTs: null },
    ]);
  });

  it('does nothing while nothing is tracked', async () => {
    const { rows, tracker } = setup();
    await tracker.onTabActivated(tab('chrome://settings'));
    await tracker.split();
    expect(rows).toEqual([]);
  });
});
