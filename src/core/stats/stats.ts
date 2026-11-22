import type { Session } from '../types';

export type Period = 'day' | 'week' | 'month';
export type Bucket = 'hour' | 'day';
export interface Range { from: number; to: number }
export interface DomainRow { domain: string; ms: number; visits: number }
export interface UrlRow { url: string; title: string; ms: number; visits: number }
export interface TimelineBucket { start: number; ms: number }

/** Local-time, half-open [from, to) range containing `now`. Weeks start Monday. */
export function rangeFor(period: Period, now: number | Date): Range {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  if (period === 'day') {
    return { from: new Date(y, m, day).getTime(), to: new Date(y, m, day + 1).getTime() };
  }
  if (period === 'week') {
    const sinceMonday = (d.getDay() + 6) % 7;
    return {
      from: new Date(y, m, day - sinceMonday).getTime(),
      to: new Date(y, m, day - sinceMonday + 7).getTime(),
    };
  }
  return { from: new Date(y, m, 1).getTime(), to: new Date(y, m + 1, 1).getTime() };
}

/** Overlap of a session with [from, to) in ms; open sessions end at `now`. */
function overlap(s: Session, now: number, range?: Range): number {
  let a = s.startTs;
  let b = s.endTs ?? now;
  if (range) {
    a = Math.max(a, range.from);
    b = Math.min(b, range.to);
  }
  return b > a ? b - a : 0;
}

export function byDomain(sessions: Session[], now: number, range?: Range): DomainRow[] {
  const map = new Map<string, DomainRow>();
  for (const s of sessions) {
    const ms = overlap(s, now, range);
    if (ms <= 0) continue;
    const row = map.get(s.domain) ?? { domain: s.domain, ms: 0, visits: 0 };
    row.ms += ms;
    row.visits += 1;
    map.set(s.domain, row);
  }
  return sortRows([...map.values()], 'ms', 'desc');
}

export function byUrl(sessions: Session[], now: number, range?: Range): UrlRow[] {
  const map = new Map<string, UrlRow & { latest: number }>();
  for (const s of sessions) {
    const ms = overlap(s, now, range);
    if (ms <= 0) continue;
    const row = map.get(s.url) ?? { url: s.url, title: s.title, ms: 0, visits: 0, latest: -Infinity };
    row.ms += ms;
    row.visits += 1;
    if (s.startTs >= row.latest) {
      row.latest = s.startTs;
      row.title = s.title;
    }
    map.set(s.url, row);
  }
  return sortRows(
    [...map.values()].map(({ latest: _l, ...r }) => r),
    'ms',
    'desc',
  );
}

/** Zero-filled buckets covering [range.from, range.to); bucket edges use local-time setters (DST-safe). */
export function timeline(sessions: Session[], bucket: Bucket, range: Range, now: number): TimelineBucket[] {
  const starts: number[] = [];
  if (bucket === 'hour') {
    // Real elapsed hours: DST days naturally yield 23 or 25 buckets.
    for (let t = range.from; t < range.to; t += 3_600_000) starts.push(t);
  } else {
    // Calendar days computed from the start date (not by accumulating), so edges match rangeFor.
    const f = new Date(range.from);
    for (let i = 0; ; i++) {
      const t = new Date(f.getFullYear(), f.getMonth(), f.getDate() + i).getTime();
      if (t >= range.to) break;
      starts.push(t);
    }
  }
  const out = starts.map((start, i) => ({
    start,
    end: Math.min(starts[i + 1] ?? range.to, range.to),
    ms: 0,
  }));
  for (const s of sessions) {
    const a = s.startTs;
    const b = s.endTs ?? now;
    if (b <= a) continue;
    for (const o of out) {
      if (o.end <= a) continue;
      if (o.start >= b) break;
      o.ms += Math.min(b, o.end) - Math.max(a, o.start);
    }
  }
  return out.map(({ start, ms }) => ({ start, ms }));
}

export function filterSessions(sessions: Session[], f: { domain?: string; text?: string }): Session[] {
  const dom = f.domain?.toLowerCase();
  const text = f.text?.toLowerCase();
  return sessions.filter((s) => {
    if (dom && !s.domain.toLowerCase().includes(dom)) return false;
    if (text) {
      const hay = [s.domain, s.url, s.title].some((v) => v.toLowerCase().includes(text));
      if (!hay) return false;
    }
    return true;
  });
}

/** Stable, non-mutating sort by a key; numbers compare numerically, others by string. */
export function sortRows<T, K extends keyof T>(rows: T[], key: K, dir: 'asc' | 'desc'): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i }))
    .sort((x, y) => {
      const a = x.row[key];
      const b = y.row[key];
      let c: number;
      if (typeof a === 'number' && typeof b === 'number') c = a < b ? -1 : a > b ? 1 : 0;
      else c = String(a).localeCompare(String(b));
      return c !== 0 ? c * sign : x.i - y.i;
    })
    .map((e) => e.row);
}
