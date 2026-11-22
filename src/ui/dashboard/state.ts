/** Pure view-state logic for the dashboard: period/filter/sort -> query args and view models. */
import {
  byDomain, byUrl, filterSessions, rangeFor, sortRows, timeline,
  type Bucket, type DomainRow, type Period, type Range, type TimelineBucket, type UrlRow,
} from '../../core/stats/stats';
import type { Reminder, Session } from '../../core/types';

export type ViewMode = 'domain' | 'link';
export type SortKey = 'domain' | 'title' | 'ms' | 'visits' | 'lastTs';
export type SortDir = 'asc' | 'desc';

export interface ViewState {
  mode: ViewMode;
  period: Period;
  filter: string;
  sortKey: SortKey;
  sortDir: SortDir;
}

export const initialView: ViewState = { mode: 'domain', period: 'day', filter: '', sortKey: 'ms', sortDir: 'desc' };

export const PERIODS: { value: Period; label: string }[] = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
];

export const bucketFor = (p: Period): Bucket => (p === 'day' ? 'hour' : 'day');

/** Arguments for queries.sessionsInRange. */
export function queryArgs(view: ViewState, now: number): Range {
  return rangeFor(view.period, now);
}

export const MODES: { value: ViewMode; label: string }[] = [
  { value: 'domain', label: 'By domain' },
  { value: 'link', label: 'By link' },
];

const SORT_KEYS: Record<ViewMode, SortKey[]> = {
  domain: ['domain', 'ms', 'visits'],
  link: ['title', 'ms', 'visits', 'lastTs'],
};

/** Switch between the domain and link tables; a sort column the new table lacks falls back to time, descending. */
export function setMode(view: ViewState, mode: ViewMode): ViewState {
  if (SORT_KEYS[mode].includes(view.sortKey)) return { ...view, mode };
  return { ...view, mode, sortKey: 'ms', sortDir: 'desc' };
}

/** Clicking the active column flips direction; a new column starts desc for numbers/dates, asc for text. */
export function toggleSort(view: ViewState, key: SortKey): ViewState {
  if (view.sortKey === key) return { ...view, sortDir: view.sortDir === 'asc' ? 'desc' : 'asc' };
  return { ...view, sortKey: key, sortDir: key === 'domain' || key === 'title' ? 'asc' : 'desc' };
}

export interface DashboardModel {
  range: Range;
  rows: DomainRow[];
  /** One row per link (URL without #fragment), sorted by the view's sort. */
  linkRows: UrlRow[];
  totalMs: number;
  timeline: TimelineBucket[];
  bucket: Bucket;
  /** Top domains (by time, independent of the table sort) for the bar chart. */
  topDomains: DomainRow[];
  /** Top links by time, independent of the table sort. */
  topLinks: UrlRow[];
}

export const TOP_N = 8;

export function buildModel(sessions: Session[], view: ViewState, now: number): DashboardModel {
  const range = queryArgs(view, now);
  const bucket = bucketFor(view.period);
  const filtered = view.filter.trim() ? filterSessions(sessions, { text: view.filter.trim() }) : sessions;
  const byTime = byDomain(filtered, now, range);
  const linksByTime = byUrl(filtered, now, range);
  const domainKey = SORT_KEYS.domain.includes(view.sortKey) ? (view.sortKey as keyof DomainRow) : 'ms';
  const linkKeyName = SORT_KEYS.link.includes(view.sortKey) ? (view.sortKey as keyof UrlRow) : 'ms';
  return {
    range,
    rows: sortRows(byTime, domainKey, view.sortDir),
    linkRows: sortRows(linksByTime, linkKeyName, view.sortDir),
    totalMs: byTime.reduce((a, r) => a + r.ms, 0),
    timeline: timeline(filtered, bucket, range, now),
    bucket,
    topDomains: byTime.slice(0, TOP_N),
    topLinks: linksByTime.slice(0, TOP_N),
  };
}

export type ReminderStatusKind = 'achieved' | 'missed' | 'active';

export interface ReminderView {
  id: number | undefined;
  target: string;
  goalMs: number;
  focusedMs: number;
  awayMs: number;
  createdTs: number;
  status: ReminderStatusKind;
}

export function reminderView(r: Reminder): ReminderView {
  const status: ReminderStatusKind = r.achieved === true ? 'achieved' : r.achieved === false ? 'missed' : 'active';
  return {
    id: r.id, target: r.targetUrl, goalMs: r.goalMs, focusedMs: r.focusedMs, awayMs: r.awayMs,
    createdTs: r.createdTs, status,
  };
}

export const STATUS_TEXT: Record<ReminderStatusKind, { icon: string; label: string }> = {
  achieved: { icon: '✓', label: 'Achieved' },
  missed: { icon: '✗', label: 'Not achieved' },
  active: { icon: '●', label: 'In progress' },
};
