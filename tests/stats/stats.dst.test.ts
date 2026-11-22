(globalThis as unknown as { process: { env: Record<string, string> } }).process.env.TZ = 'America/New_York';
import { describe, expect, it } from 'vitest';
import { rangeFor, timeline } from '../../src/core/stats/stats';

const HOUR = 3_600_000;
const L = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).getTime();

describe('DST (America/New_York)', () => {
  it('TZ took effect', () => {
    expect(new Date(2026, 10, 1).getTimezoneOffset()).toBe(240);
    expect(new Date(2026, 10, 2).getTimezoneOffset()).toBe(300);
  });
  it('fall-back day (2026-11-01) has 25 hour buckets, each <= 1h', () => {
    const range = rangeFor('day', L(2026, 11, 1, 12));
    expect(range.to - range.from).toBe(25 * HOUR);
    const start = L(2026, 11, 1);
    const t = timeline([{ url: 'https://a.com/', domain: 'a.com', title: 't', startTs: start - HOUR, endTs: range.to + HOUR }], 'hour', range, 0);
    expect(t).toHaveLength(25);
    expect(t.every((b) => b.ms === HOUR)).toBe(true);
    expect(t.reduce((a, b) => a + b.ms, 0)).toBe(25 * HOUR);
  });
  it('spring-forward day (2026-03-08) has 23 hour buckets; sum equals clipped total', () => {
    const range = rangeFor('day', L(2026, 3, 8, 12));
    const t = timeline([{ url: 'https://a.com/', domain: 'a.com', title: 't', startTs: range.from + 30 * 60_000, endTs: range.to + 5 * HOUR }], 'hour', range, 0);
    expect(t).toHaveLength(23);
    expect(t.reduce((a, b) => a + b.ms, 0)).toBe(range.to - range.from - 30 * 60_000);
  });
  it('day buckets across the DST week align with rangeFor boundaries', () => {
    const range = rangeFor('week', L(2026, 11, 1, 12));
    const t = timeline([], 'day', range, 0);
    expect(t).toHaveLength(7);
    expect(t[0].start).toBe(range.from);
    expect(t[6].start).toBe(L(2026, 11, 1));
    expect(range.to).toBe(L(2026, 11, 2));
  });
});

describe('DST at midnight (America/Sao_Paulo not asserted)', () => {
  it.skip('skipped: Sao Paulo abolished DST in 2019 and ICU data varies; covered by calendar-date day bucketing', () => {});
});
