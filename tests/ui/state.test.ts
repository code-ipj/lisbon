import { describe, expect, it } from 'vitest';
import { buildModel, initialView, queryArgs, reminderView, setMode, toggleSort, type ViewState } from '../../src/ui/dashboard/state';
import { rangeFor } from '../../src/core/stats/stats';
import { formatDuration, formatSpent, isHttpUrl, shortUrl } from '../../src/ui/format';
import { applyTheme, loadTheme, nextTheme, saveTheme } from '../../src/ui/theme';
import type { Session } from '../../src/core/types';

const at = (h: number, m = 0) => new Date(2026, 10, 18, h, m).getTime(); // Wed 2026-11-18
const NOW = at(18);
const S = (domain: string, a: number, b: number | null, url = `https://${domain}/`, title = domain): Session => ({
  url, domain, title, startTs: a, endTs: b,
});
const sessions = [
  S('youtube.com', at(9), at(10)),
  S('reddit.com', at(10), at(10, 20)),
  S('youtube.com', at(11), at(11, 30), 'https://youtube.com/w?v=1', 'Cat video'),
  S('github.com', at(12), at(12, 10)),
];

describe('formatDuration', () => {
  it('formats', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(12 * 60_000)).toBe('12m');
    expect(formatDuration(65 * 60_000)).toBe('1h 05m');
    expect(formatDuration(-5)).toBe('0s');
    expect(formatDuration(NaN)).toBe('0s');
  });
  it('shows <1s for a real but sub-second duration', () => {
    expect(formatDuration(1)).toBe('<1s');
    expect(formatDuration(999)).toBe('<1s');
    expect(formatDuration(1000)).toBe('1s');
  });
  it('formatSpent: a counted visit never reads 0s', () => {
    expect(formatSpent(0, 1)).toBe('<1s');
    expect(formatSpent(0, 0)).toBe('0s');
    expect(formatSpent(2500, 3)).toBe('2s');
  });
});

describe('shortUrl / isHttpUrl', () => {
  it('drops scheme, www and a bare trailing slash', () => {
    expect(shortUrl('https://www.example.com/')).toBe('example.com');
    expect(shortUrl('http://example.com/a/b?q=1')).toBe('example.com/a/b?q=1');
  });
  it('truncates with an ellipsis to max chars', () => {
    const u = shortUrl('https://example.com/' + 'x'.repeat(100), 30);
    expect(u).toHaveLength(30);
    expect(u.endsWith('\u2026')).toBe(true);
  });
  it('only http(s) is linkable', () => {
    expect(isHttpUrl('https://a.com/')).toBe(true);
    expect(isHttpUrl('http://a.com/')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('chrome://extensions')).toBe(false);
    expect(isHttpUrl('not a url')).toBe(false);
  });
});

describe('queryArgs / period', () => {
  it.each(['day', 'week', 'month'] as const)('%s maps to rangeFor', (period) => {
    expect(queryArgs({ ...initialView, period }, NOW)).toEqual(rangeFor(period, NOW));
  });
});

describe('buildModel', () => {
  it('aggregates, sorts by time desc by default, and totals', () => {
    const m = buildModel(sessions, initialView, NOW);
    expect(m.rows.map((r) => r.domain)).toEqual(['youtube.com', 'reddit.com', 'github.com']);
    expect(m.totalMs).toBe(120 * 60_000);
    expect(m.bucket).toBe('hour');
    expect(m.timeline).toHaveLength(24);
  });
  it('filters by text on domain, url or title (case-insensitive)', () => {
    expect(buildModel(sessions, { ...initialView, filter: 'REDDIT' }, NOW).rows.map((r) => r.domain)).toEqual(['reddit.com']);
    expect(buildModel(sessions, { ...initialView, filter: 'cat video' }, NOW).rows).toHaveLength(1);
    expect(buildModel(sessions, { ...initialView, filter: 'nothing-matches' }, NOW).rows).toEqual([]);
    expect(buildModel(sessions, { ...initialView, filter: '  ' }, NOW).rows).toHaveLength(3);
  });
  it('sorts by domain / visits / time in both directions', () => {
    const v = (sortKey: ViewState['sortKey'], sortDir: ViewState['sortDir']): string[] =>
      buildModel(sessions, { ...initialView, sortKey, sortDir }, NOW).rows.map((r) => r.domain);
    expect(v('domain', 'asc')).toEqual(['github.com', 'reddit.com', 'youtube.com']);
    expect(v('domain', 'desc')).toEqual(['youtube.com', 'reddit.com', 'github.com']);
    expect(v('ms', 'asc')).toEqual(['github.com', 'reddit.com', 'youtube.com']);
    expect(v('visits', 'desc')[0]).toBe('youtube.com');
  });
  it('week/month use day buckets', () => {
    expect(buildModel(sessions, { ...initialView, period: 'week' }, NOW).bucket).toBe('day');
    expect(buildModel(sessions, { ...initialView, period: 'month' }, NOW).timeline).toHaveLength(30);
  });
  it('empty input does not throw', () => {
    const m = buildModel([], initialView, NOW);
    expect(m.rows).toEqual([]);
    expect(m.totalMs).toBe(0);
    expect(m.topDomains).toEqual([]);
  });
  it('open session counts up to now', () => {
    const m = buildModel([S('a.com', at(17), null)], initialView, NOW);
    expect(m.totalMs).toBe(3_600_000);
  });
});

describe('toggleSort', () => {
  it('flips the active column, starts new columns sensibly', () => {
    expect(toggleSort(initialView, 'ms').sortDir).toBe('asc');
    expect(toggleSort(initialView, 'domain')).toMatchObject({ sortKey: 'domain', sortDir: 'asc' });
    expect(toggleSort({ ...initialView, sortKey: 'domain', sortDir: 'asc' }, 'visits')).toMatchObject({ sortKey: 'visits', sortDir: 'desc' });
  });
});

describe('reminderView', () => {
  const base = { targetUrl: 'https://a.com', goalMs: 1, awayMs: 1, createdTs: 1, endedTs: null, focusedMs: 0 };
  it('maps achieved tri-state', () => {
    expect(reminderView({ ...base, achieved: true }).status).toBe('achieved');
    expect(reminderView({ ...base, achieved: false }).status).toBe('missed');
    expect(reminderView({ ...base, achieved: null }).status).toBe('active');
  });
});

describe('theme', () => {
  it('cycles and persists, tolerating bad/failed storage', () => {
    expect(nextTheme('system')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('system');
    const mem = new Map<string, string>();
    const st = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    expect(loadTheme(st)).toBe('system');
    saveTheme('dark', st);
    expect(loadTheme(st)).toBe('dark');
    mem.set('lisbon-theme', 'bogus');
    expect(loadTheme(st)).toBe('system');
    const bad = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
    expect(loadTheme(bad)).toBe('system');
    expect(() => saveTheme('light', bad)).not.toThrow();
  });
  it('applyTheme sets/clears data-theme', () => {
    const el = { attrs: {} as Record<string, string>, setAttribute(k: string, v: string) { this.attrs[k] = v; }, removeAttribute(k: string) { delete this.attrs[k]; } };
    applyTheme('dark', el as unknown as HTMLElement);
    expect(el.attrs['data-theme']).toBe('dark');
    applyTheme('system', el as unknown as HTMLElement);
    expect(el.attrs['data-theme']).toBeUndefined();
  });
});


describe('link view model', () => {
  const link = { ...initialView, mode: 'link' as const };
  const ls = [
    S('youtube.com', at(9), at(10), 'https://youtube.com/w?v=1', 'Cat video'),
    S('youtube.com', at(11), at(11, 30), 'https://youtube.com/w?v=1#t=30', 'Cat video 2'),
    S('youtube.com', at(11, 40), at(11, 50), 'https://youtube.com/w?v=2', 'Dog video'),
    S('github.com', at(12), at(12, 10), 'https://github.com/a', 'Repo'),
    S('github.com', at(13), at(13), 'https://github.com/a', 'Repo'), // zero-length
  ];
  it('defaults to the domain view', () => expect(initialView.mode).toBe('domain'));
  it('one row per link (fragment merged), default sorted by time desc', () => {
    const m = buildModel(ls, link, NOW);
    expect(m.linkRows.map((r) => [r.url, r.ms, r.visits, r.title])).toEqual([
      ['https://youtube.com/w?v=1', 90 * 60_000, 2, 'Cat video 2'],
      ['https://youtube.com/w?v=2', 10 * 60_000, 1, 'Dog video'],
      ['https://github.com/a', 10 * 60_000, 2, 'Repo'],
    ]);
    expect(m.totalMs).toBe(110 * 60_000);
  });
  it('sorts by title, visits and last visited, asc and desc', () => {
    const urls = (v: ViewState) => buildModel(ls, v, NOW).linkRows.map((r) => r.url.split('/').pop());
    expect(urls({ ...link, sortKey: 'title', sortDir: 'asc' })).toEqual(['w?v=1', 'w?v=2', 'a']);
    expect(urls({ ...link, sortKey: 'visits', sortDir: 'desc' })[2]).toBe('w?v=2');
    expect(urls({ ...link, sortKey: 'lastTs', sortDir: 'desc' })).toEqual(['a', 'w?v=2', 'w?v=1']);
    expect(urls({ ...link, sortKey: 'lastTs', sortDir: 'asc' })).toEqual(['w?v=1', 'w?v=2', 'a']);
  });
  it('the text filter applies to the link view (URL or title)', () => {
    expect(buildModel(ls, { ...link, filter: 'dog' }, NOW).linkRows.map((r) => r.url)).toEqual(['https://youtube.com/w?v=2']);
    expect(buildModel(ls, { ...link, filter: 'github.com/a' }, NOW).linkRows).toHaveLength(1);
  });
  it('top links (bar chart) are the top N by time, independent of table sort', () => {
    const m = buildModel(ls, { ...link, sortKey: 'title', sortDir: 'desc' }, NOW);
    expect(m.topLinks[0].url).toBe('https://youtube.com/w?v=1');
  });
  it('the domain view is unchanged and counts the zero-length visit', () => {
    const m = buildModel(ls, initialView, NOW);
    expect(m.rows.map((r) => [r.domain, r.visits])).toEqual([['youtube.com', 3], ['github.com', 2]]);
  });
  it('setMode keeps a sort key valid in both views and resets one that is not', () => {
    expect(setMode({ ...initialView, sortKey: 'ms', sortDir: 'asc' }, 'link')).toMatchObject({ mode: 'link', sortKey: 'ms', sortDir: 'asc' });
    expect(setMode({ ...initialView, sortKey: 'domain', sortDir: 'asc' }, 'link')).toMatchObject({ mode: 'link', sortKey: 'ms', sortDir: 'desc' });
    expect(setMode({ ...link, sortKey: 'lastTs', sortDir: 'asc' }, 'domain')).toMatchObject({ mode: 'domain', sortKey: 'ms', sortDir: 'desc' });
  });
  it('toggleSort: text columns start asc, lastTs starts desc', () => {
    expect(toggleSort(link, 'title')).toMatchObject({ sortKey: 'title', sortDir: 'asc' });
    expect(toggleSort(link, 'lastTs')).toMatchObject({ sortKey: 'lastTs', sortDir: 'desc' });
  });
});
