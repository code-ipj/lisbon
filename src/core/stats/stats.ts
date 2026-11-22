import type { Session } from '../types';

export type Period = 'day' | 'week' | 'month';
export type Bucket = 'hour' | 'day';
export interface Range { from: number; to: number }
export interface DomainRow { domain: string; ms: number; visits: number }
export interface UrlRow { url: string; title: string; ms: number; visits: number; lastTs: number }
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

/**
 * Clipped overlap of a session with [from, to) in ms, or null when the session does not belong
 * to the range at all. Open sessions end at `now`.
 *
 * A zero-length session (a view that opened and closed within one millisecond, or one that has
 * just opened) still belongs to the range when its instant is inside it: it counts as a visit
 * with 0 ms, so a short view is never invisible.
 */
function overlap(s: Session, now: number, range?: Range): number | null {
  const a = s.startTs;
  const b = s.endTs ?? now;
  if (b < a) return null; // corrupt (end before start)
  if (b === a) return !range || (a >= range.from && a < range.to) ? 0 : null;
  const lo = range ? Math.max(a, range.from) : a;
  const hi = range ? Math.min(b, range.to) : b;
  return hi > lo ? hi - lo : null;
}

/**
 * Link identity: the URL with its #fragment removed; scheme, host, path and query stay.
 * Sessions of the same link merge into one row even across tabs, revisits and #anchors.
 */
export function linkKey(url: string): string {
  const i = url.indexOf('#');
  return i < 0 ? url : url.slice(0, i);
}

export function byDomain(sessions: Session[], now: number, range?: Range): DomainRow[] {
  const map = new Map<string, DomainRow>();
  for (const s of sessions) {
    const ms = overlap(s, now, range);
    if (ms === null) continue;
    const row = map.get(s.domain) ?? { domain: s.domain, ms: 0, visits: 0 };
    row.ms += ms;
    row.visits += 1;
    map.set(s.domain, row);
  }
  return sortRows([...map.values()], 'ms', 'desc');
}

/** One row per link (see linkKey). Title is the latest non-empty one; lastTs is the latest session end (now if open). */
export function byUrl(sessions: Session[], now: number, range?: Range): UrlRow[] {
  const map = new Map<string, UrlRow & { titleAt: number }>();
  for (const s of sessions) {
    const ms = overlap(s, now, range);
    if (ms === null) continue;
    const key = linkKey(s.url);
    const row = map.get(key) ?? { url: key, title: '', ms: 0, visits: 0, lastTs: -Infinity, titleAt: -Infinity };
    row.ms += ms;
    row.visits += 1;
    row.lastTs = Math.max(row.lastTs, s.endTs ?? now);
    if (s.title && s.startTs >= row.titleAt) {
      row.titleAt = s.startTs;
      row.title = s.title;
    }
    map.set(key, row);
  }
  return sortRows(
    [...map.values()].map(({ titleAt: _t, ...r }) => r),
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
