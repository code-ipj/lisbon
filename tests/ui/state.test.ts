import { describe, expect, it } from 'vitest';
import { buildModel, initialView, queryArgs, reminderView, toggleSort, type ViewState } from '../../src/ui/dashboard/state';
import { rangeFor } from '../../src/core/stats/stats';
import { formatDuration } from '../../src/ui/format';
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
