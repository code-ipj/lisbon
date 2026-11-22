import { describe, expect, it } from 'vitest';
import type { Session } from '../../src/core/types';
import { byDomain, byUrl, filterSessions, linkKey, rangeFor, sortRows, timeline } from '../../src/core/stats/stats';

const MIN = 60_000;
const HOUR = 60 * MIN;
const L = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();
const s = (url: string, startTs: number, endTs: number | null, title = 't'): Session => ({
  url, domain: new URL(url).hostname, title, startTs, endTs,
});

describe('rangeFor', () => {
  it('day is local midnight to next midnight', () => {
    const r = rangeFor('day', L(2026, 11, 22, 15, 30));
    expect(r).toEqual({ from: L(2026, 11, 22), to: L(2026, 11, 23) });
  });
  it('week starts Monday (from a Sunday and a Monday)', () => {
    expect(rangeFor('week', L(2026, 11, 22, 10))).toEqual({ from: L(2026, 11, 16), to: L(2026, 11, 23) });
    expect(rangeFor('week', L(2026, 11, 16, 0))).toEqual({ from: L(2026, 11, 16), to: L(2026, 11, 23) });
    expect(new Date(rangeFor('week', L(2026, 11, 18)).from).getDay()).toBe(1);
  });
  it('week crosses month and year boundaries', () => {
    expect(rangeFor('week', L(2026, 1, 1, 12))).toEqual({ from: L(2025, 12, 29), to: L(2026, 1, 5) });
  });
  it('month lengths: Feb (28 and leap), 31-day, 30-day', () => {
    expect(rangeFor('month', L(2026, 2, 10))).toEqual({ from: L(2026, 2, 1), to: L(2026, 3, 1) });
    expect(rangeFor('month', L(2028, 2, 29, 23))).toEqual({ from: L(2028, 2, 1), to: L(2028, 3, 1) });
    expect(rangeFor('month', L(2026, 1, 31, 23, 59))).toEqual({ from: L(2026, 1, 1), to: L(2026, 2, 1) });
    expect(rangeFor('month', L(2026, 12, 31, 23))).toEqual({ from: L(2026, 12, 1), to: L(2027, 1, 1) });
    expect(rangeFor('month', L(2026, 4, 30))).toEqual({ from: L(2026, 4, 1), to: L(2026, 5, 1) });
  });
  it('is half-open: `to` belongs to the next period', () => {
    const r = rangeFor('day', L(2026, 11, 22));
    expect(rangeFor('day', r.to).from).toBe(r.to);
  });
});

describe('byDomain', () => {
  const range = { from: 1000 * HOUR, to: 1010 * HOUR };
  const now = 1005 * HOUR;
  it('empty input returns []', () => expect(byDomain([], now, range)).toEqual([]));
  it('aggregates ms and visits, sorted by ms desc', () => {
    const ss = [
      s('https://a.com/1', 1000 * HOUR, 1001 * HOUR),
      s('https://b.com/', 1001 * HOUR, 1004 * HOUR),
      s('https://a.com/2', 1004 * HOUR, 1005 * HOUR),
    ];
    expect(byDomain(ss, now, range)).toEqual([
      { domain: 'b.com', ms: 3 * HOUR, visits: 1 },
      { domain: 'a.com', ms: 2 * HOUR, visits: 2 },
    ]);
  });
  it('clips sessions at both range edges', () => {
    const ss = [
      s('https://a.com/', 999 * HOUR, 1001 * HOUR),
      s('https://a.com/', 1009 * HOUR, 1012 * HOUR),
    ];
    expect(byDomain(ss, now, range)).toEqual([{ domain: 'a.com', ms: 2 * HOUR, visits: 2 }]);
  });
  it('excludes sessions fully outside, and touching the half-open edges', () => {
    const ss = [
      s('https://a.com/', 990 * HOUR, 1000 * HOUR),
      s('https://a.com/', 1010 * HOUR, 1011 * HOUR),
    ];
    expect(byDomain(ss, now, range)).toEqual([]);
  });
  it('measures open sessions up to now', () => {
    const ss = [s('https://a.com/', 1003 * HOUR, null)];
    expect(byDomain(ss, now, range)).toEqual([{ domain: 'a.com', ms: 2 * HOUR, visits: 1 }]);
  });
  it('open session is also clipped to range end when now is beyond it', () => {
    const ss = [s('https://a.com/', 1008 * HOUR, null)];
    expect(byDomain(ss, 2000 * HOUR, range)).toEqual([{ domain: 'a.com', ms: 2 * HOUR, visits: 1 }]);
  });
  it('without a range, counts full sessions', () => {
    expect(byDomain([s('https://a.com/', 0, 5)], 10)).toEqual([{ domain: 'a.com', ms: 5, visits: 1 }]);
  });
});

describe('byUrl', () => {
  it('empty input returns []', () => expect(byUrl([], 0)).toEqual([]));
  it('groups by url with title (latest wins), ms, visits', () => {
    const ss = [
      s('https://a.com/x', 0, 10, 'Old'),
      s('https://a.com/y', 10, 15, 'Y'),
      s('https://a.com/x', 20, 40, 'New'),
    ];
    expect(byUrl(ss, 100)).toEqual([
      { url: 'https://a.com/x', title: 'New', ms: 30, visits: 2, lastTs: 40 },
      { url: 'https://a.com/y', title: 'Y', ms: 5, visits: 1, lastTs: 15 },
    ]);
  });
  it('clips to range and uses now for open sessions', () => {
    const ss = [s('https://a.com/x', 0, null)];
    expect(byUrl(ss, 50, { from: 10, to: 100 })).toEqual([
      { url: 'https://a.com/x', title: 't', ms: 40, visits: 1, lastTs: 50 },
    ]);
  });
});

describe('linkKey', () => {
  it('drops the #fragment, keeps scheme/host/path/query', () => {
    expect(linkKey('https://a.com/x?q=1#top')).toBe('https://a.com/x?q=1');
    expect(linkKey('https://a.com/x#')).toBe('https://a.com/x');
    expect(linkKey('https://a.com/x')).toBe('https://a.com/x');
    expect(linkKey('https://a.com/x?q=1')).not.toBe(linkKey('https://a.com/x?q=2'));
  });
});

describe('byUrl: per-link merging', () => {
  it('merges sessions of the same link across tabs/revisits, and URLs differing only by #fragment', () => {
    const ss = [
      s('https://a.com/x', 0, 10, 'X'),
      s('https://a.com/x#sec', 20, 25, 'X'),
      s('https://a.com/x?q=1', 30, 40, 'X q'),
      s('https://a.com/x', 50, 60, 'X'),
    ];
    const rows = byUrl(ss, 100);
    expect(rows).toEqual([
      { url: 'https://a.com/x', title: 'X', ms: 25, visits: 3, lastTs: 60 },
      { url: 'https://a.com/x?q=1', title: 'X q', ms: 10, visits: 1, lastTs: 40 },
    ]);
  });
  it('title is the latest non-empty one', () => {
    const ss = [s('https://a.com/', 0, 5, 'Old'), s('https://a.com/', 10, 15, 'Newest'), s('https://a.com/', 20, 25, '')];
    expect(byUrl(ss, 100)[0].title).toBe('Newest');
  });
  it('title falls back to empty when every session has none', () => {
    expect(byUrl([s('https://a.com/', 0, 5, '')], 100)[0].title).toBe('');
  });
  it('lastTs is the end of the latest session; an open session is measured to now', () => {
    expect(byUrl([s('https://a.com/', 0, 5), s('https://a.com/', 10, null)], 77)[0]).toMatchObject({ ms: 72, visits: 2, lastTs: 77 });
  });
  it('clips to the range and counts only overlapping sessions', () => {
    const range = { from: 100, to: 200 };
    const ss = [s('https://a.com/', 50, 120), s('https://a.com/', 190, 260), s('https://a.com/', 0, 100), s('https://a.com/', 200, 300)];
    expect(byUrl(ss, 1000, range)).toEqual([{ url: 'https://a.com/', title: 't', ms: 30, visits: 2, lastTs: 260 }]);
  });
});

describe('zero-length sessions are still visits (short views must show up)', () => {
  const range = { from: 100, to: 200 };
  it('byDomain and byUrl count a same-millisecond session with 0 ms', () => {
    expect(byDomain([s('https://a.com/', 150, 150)], 1000, range)).toEqual([{ domain: 'a.com', ms: 0, visits: 1 }]);
    expect(byUrl([s('https://a.com/', 150, 150)], 1000, range)).toEqual([{ url: 'https://a.com/', title: 't', ms: 0, visits: 1, lastTs: 150 }]);
  });
  it('they still sum ms with the other sessions', () => {
    const ss = [s('https://a.com/', 150, 150), s('https://a.com/', 160, 180)];
    expect(byDomain(ss, 1000, range)).toEqual([{ domain: 'a.com', ms: 20, visits: 2 }]);
  });
  it('a session that has just opened (open, start == now) is listed immediately with 0 ms', () => {
    expect(byDomain([s('https://a.com/', 150, null)], 150, range)).toEqual([{ domain: 'a.com', ms: 0, visits: 1 }]);
    expect(byUrl([s('https://a.com/', 150, null)], 150, range)[0]).toMatchObject({ ms: 0, visits: 1, lastTs: 150 });
  });
  it('zero-length at range.from is inside, at range.to is outside (half-open)', () => {
    expect(byDomain([s('https://a.com/', 100, 100)], 1000, range)).toHaveLength(1);
    expect(byDomain([s('https://a.com/', 200, 200)], 1000, range)).toEqual([]);
    expect(byDomain([s('https://a.com/', 99, 99)], 1000, range)).toEqual([]);
  });
  it('without a range a zero-length session counts', () => {
    expect(byDomain([s('https://a.com/', 5, 5)], 10)).toEqual([{ domain: 'a.com', ms: 0, visits: 1 }]);
  });
});

describe('timeline', () => {
  it('empty input gives zero-filled hour buckets', () => {
    const range = { from: L(2026, 11, 22), to: L(2026, 11, 23) };
    const t = timeline([], 'hour', range, range.to);
    expect(t).toHaveLength(24);
    expect(t.every((b) => b.ms === 0)).toBe(true);
    expect(t[0].start).toBe(range.from);
  });
  it('splits a session across hour buckets', () => {
    const range = { from: L(2026, 11, 22), to: L(2026, 11, 22, 4) };
    const ss = [s('https://a.com/', L(2026, 11, 22, 1, 30), L(2026, 11, 22, 2, 15))];
    expect(timeline(ss, 'hour', range, range.to).map((b) => b.ms)).toEqual([0, 30 * MIN, 15 * MIN, 0]);
  });
  it('day buckets across a week, zero-filled, with clipping and open session', () => {
    const range = rangeFor('week', L(2026, 11, 18));
    const now = L(2026, 11, 18, 12);
    const ss = [
      s('https://a.com/', L(2026, 11, 15, 23), L(2026, 11, 16, 1)),
      s('https://a.com/', L(2026, 11, 18, 10), null),
    ];
    const t = timeline(ss, 'day', range, now);
    expect(t).toHaveLength(7);
    expect(t.map((b) => b.ms)).toEqual([HOUR, 0, 2 * HOUR, 0, 0, 0, 0]);
    expect(t[0].start).toBe(L(2026, 11, 16));
  });
  it('month range yields one bucket per day (Feb 28, Jan 31)', () => {
    expect(timeline([], 'day', rangeFor('month', L(2026, 2, 5)), 0)).toHaveLength(28);
    expect(timeline([], 'day', rangeFor('month', L(2026, 1, 5)), 0)).toHaveLength(31);
  });
  it('bucket sum equals clipped total', () => {
    const range = rangeFor('day', L(2026, 11, 22));
    const ss = [s('https://a.com/', L(2026, 11, 21, 23), L(2026, 11, 22, 3, 30))];
    const total = timeline(ss, 'hour', range, range.to).reduce((a, b) => a + b.ms, 0);
    expect(total).toBe(3.5 * HOUR);
  });
});

describe('filterSessions', () => {
  const ss = [
    s('https://News.Example.com/a', 0, 1, 'Headlines'),
    s('https://docs.dev/guide', 0, 1, 'Guide to Example'),
    s('https://other.org/', 0, 1, 'Other'),
  ];
  it('no filters returns all; empty input returns []', () => {
    expect(filterSessions(ss, {})).toHaveLength(3);
    expect(filterSessions([], { text: 'x' })).toEqual([]);
  });
  it('domain filter is case-insensitive substring', () => {
    expect(filterSessions(ss, { domain: 'EXAMPLE' })).toEqual([ss[0]]);
  });
  it('text matches domain, url or title case-insensitively', () => {
    expect(filterSessions(ss, { text: 'example' })).toEqual([ss[0], ss[1]]);
    expect(filterSessions(ss, { text: '/GUIDE' })).toEqual([ss[1]]);
    expect(filterSessions(ss, { text: 'other.org' })).toEqual([ss[2]]);
  });
  it('combines domain and text with AND', () => {
    expect(filterSessions(ss, { domain: 'docs', text: 'example' })).toEqual([ss[1]]);
    expect(filterSessions(ss, { domain: 'other', text: 'example' })).toEqual([]);
  });
});

describe('sortRows', () => {
  const rows = [
    { n: 'a', v: 2 }, { n: 'b', v: 1 }, { n: 'c', v: 2 }, { n: 'd', v: 1 },
  ];
  it('sorts numbers asc/desc, stable on ties', () => {
    expect(sortRows(rows, 'v', 'asc').map((r) => r.n)).toEqual(['b', 'd', 'a', 'c']);
    expect(sortRows(rows, 'v', 'desc').map((r) => r.n)).toEqual(['a', 'c', 'b', 'd']);
  });
  it('sorts strings', () => {
    expect(sortRows(rows, 'n', 'desc').map((r) => r.n)).toEqual(['d', 'c', 'b', 'a']);
  });
  it('does not mutate input; empty returns []', () => {
    const copy = [...rows];
    sortRows(rows, 'v', 'asc');
    expect(rows).toEqual(copy);
    expect(sortRows([], 'v' as never, 'asc')).toEqual([]);
  });
});

describe('edge cases', () => {
  it('endTs < startTs counts 0ms and is skipped', () => {
    const bad = [s('https://a.com/', 100, 50)];
    expect(byDomain(bad, 200)).toEqual([]);
    expect(byUrl(bad, 200)).toEqual([]);
    expect(timeline(bad, 'hour', { from: 0, to: 2 * HOUR }, 200).map((b) => b.ms)).toEqual([0, 0]);
  });
  it('byDomain: open session that began before the range is clipped to [from, now]', () => {
    const range = { from: 100, to: 1000 };
    expect(byDomain([s('https://a.com/', 10, null)], 400, range)).toEqual([
      { domain: 'a.com', ms: 300, visits: 1 },
    ]);
  });
  it('sortRows string asc and NaN does not throw', () => {
    const rows = [{ n: 'b', v: NaN }, { n: 'a', v: 1 }, { n: 'c', v: 0 }];
    expect(sortRows(rows, 'n', 'asc').map((r) => r.n)).toEqual(['a', 'b', 'c']);
    expect(() => sortRows(rows, 'v', 'asc')).not.toThrow();
  });
});
