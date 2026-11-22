/** Pure view-state logic for the dashboard: period/filter/sort -> query args and view models. */
import {
  byDomain, filterSessions, rangeFor, sortRows, timeline,
  type Bucket, type DomainRow, type Period, type Range, type TimelineBucket,
} from '../../core/stats/stats';
import type { Reminder, Session } from '../../core/types';

export type SortKey = 'domain' | 'ms' | 'visits';
export type SortDir = 'asc' | 'desc';

export interface ViewState {
  period: Period;
  filter: string;
  sortKey: SortKey;
  sortDir: SortDir;
}

export const initialView: ViewState = { period: 'day', filter: '', sortKey: 'ms', sortDir: 'desc' };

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

/** Clicking the active column flips direction; a new column starts desc for numbers, asc for text. */
export function toggleSort(view: ViewState, key: SortKey): ViewState {
  if (view.sortKey === key) return { ...view, sortDir: view.sortDir === 'asc' ? 'desc' : 'asc' };
  return { ...view, sortKey: key, sortDir: key === 'domain' ? 'asc' : 'desc' };
}

export interface DashboardModel {
  range: Range;
  rows: DomainRow[];
  totalMs: number;
  timeline: TimelineBucket[];
  bucket: Bucket;
  /** Top domains (by time, independent of the table sort) for the bar chart. */
  topDomains: DomainRow[];
}

export const TOP_N = 8;

export function buildModel(sessions: Session[], view: ViewState, now: number): DashboardModel {
  const range = queryArgs(view, now);
  const bucket = bucketFor(view.period);
  const filtered = view.filter.trim() ? filterSessions(sessions, { text: view.filter.trim() }) : sessions;
  const byTime = byDomain(filtered, now, range);
  return {
    range,
    rows: sortRows(byTime, view.sortKey, view.sortDir),
    totalMs: byTime.reduce((a, r) => a + r.ms, 0),
    timeline: timeline(filtered, bucket, range, now),
    bucket,
    topDomains: byTime.slice(0, TOP_N),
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
