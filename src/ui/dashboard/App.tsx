import { useEffect, useMemo, useState } from 'preact/hooks';
import type { Reminder, Session } from '../../core/types';
import type { Range } from '../../core/stats/stats';
import { listReminders, sessionsInRange } from '../../core/db/queries';
import { getDb } from '../data';
import { formatDateTime, formatDuration } from '../format';
import { ThemeToggle } from '../ThemeToggle';
import { DomainBarChart, TimelineChart } from './Charts';
import {
  PERIODS, STATUS_TEXT, buildModel, initialView, queryArgs, reminderView, toggleSort,
  type SortKey, type ViewState,
} from './state';

export interface DashboardData { sessions: Session[]; reminders: Reminder[] }
export type Loader = (range: Range) => Promise<DashboardData>;

export const defaultLoader: Loader = async (range) => {
  const db = getDb();
  const [sessions, reminders] = await Promise.all([sessionsInRange(db, range.from, range.to), listReminders(db)]);
  return { sessions, reminders };
};

const REFRESH_MS = 30_000;

export function App({ load = defaultLoader, now = Date.now, charts = true }: { load?: Loader; now?: () => number; charts?: boolean }) {
  const [view, setView] = useState<ViewState>(initialView);
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    const run = () =>
      load(queryArgs(view, now())).then(
        (d) => { if (alive) { setData(d); setError(null); } },
        (e) => { if (alive) setError(String(e instanceof Error ? e.message : e)); },
      );
    void run();
    const id = setInterval(() => { void run(); setTick((t) => t + 1); }, REFRESH_MS);
    return () => { alive = false; clearInterval(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.period, load]);

  const model = useMemo(
    () => buildModel(data?.sessions ?? [], view, now()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, view, tick],
  );
  const reminders = useMemo(() => (data?.reminders ?? []).map(reminderView), [data]);

  const sortHeader = (key: SortKey, label: string, align?: 'right') => {
    const active = view.sortKey === key;
    const aria = active ? (view.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
    return (
      <th scope="col" aria-sort={aria} class={align}>
        <button type="button" class="link" onClick={() => setView(toggleSort(view, key))}>
          {label} <span aria-hidden="true">{active ? (view.sortDir === 'asc' ? '▲' : '▼') : ''}</span>
        </button>
      </th>
    );
  };

  return (
    <div class="page">
      <header class="top">
        <h1>Lisbon</h1>
        <div class="top-actions">
          <div role="group" aria-label="Period" class="seg">
            {PERIODS.map((p) => (
              <button type="button" key={p.value} aria-pressed={view.period === p.value} onClick={() => setView({ ...view, period: p.value })}>
                {p.label}
              </button>
            ))}
          </div>
          <ThemeToggle />
        </div>
      </header>

      {error && <p class="error" role="alert">Could not load data: {error}</p>}

      <section class="card" aria-labelledby="h-domains">
        <div class="row-between">
          <h2 id="h-domains">Time per domain</h2>
          <span class="muted" data-testid="total">Total {formatDuration(model.totalMs)}</span>
        </div>
        <div class="filter">
          <label for="filter">Filter</label>
          <input id="filter" type="search" placeholder="domain, URL or title" value={view.filter} onInput={(e) => setView({ ...view, filter: (e.target as HTMLInputElement).value })} />
        </div>
        {data === null && !error ? (
          <p class="empty">Loading…</p>
        ) : model.rows.length === 0 ? (
          <p class="empty">{view.filter.trim() ? 'No activity matches this filter.' : 'No activity recorded for this period yet.'}</p>
        ) : (
          <table>
            <thead>
              <tr>{sortHeader('domain', 'Domain')}{sortHeader('ms', 'Time', 'right')}{sortHeader('visits', 'Visits', 'right')}</tr>
            </thead>
            <tbody>
              {model.rows.map((r) => (
                <tr key={r.domain}>
                  <th scope="row">{r.domain}</th>
                  <td class="right">{formatDuration(r.ms)}</td>
                  <td class="right">{r.visits}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <div class="grid2">
        <section class="card" aria-labelledby="h-bar">
          <h2 id="h-bar">Top domains</h2>
          {model.topDomains.length === 0 ? <p class="empty">Nothing to chart yet.</p> : charts ? <DomainBarChart rows={model.topDomains} /> : null}
        </section>
        <section class="card" aria-labelledby="h-tl">
          <h2 id="h-tl">Timeline</h2>
          {model.totalMs === 0 ? <p class="empty">Nothing to chart yet.</p> : charts ? <TimelineChart buckets={model.timeline} bucket={model.bucket} /> : null}
        </section>
      </div>

      <section class="card" aria-labelledby="h-rem">
        <h2 id="h-rem">Attention reminders</h2>
        {reminders.length === 0 ? (
          <p class="empty">No reminders yet. Start one from the toolbar popup.</p>
        ) : (
          <ul class="reminders">
            {reminders.map((r) => {
              const s = STATUS_TEXT[r.status];
              return (
                <li key={r.id} data-status={r.status}>
                  <span class={`badge ${r.status === 'achieved' ? 'ok' : r.status === 'missed' ? 'bad' : 'pending'}`}>
                    <span aria-hidden="true">{s.icon}</span> {s.label}
                  </span>
                  <div class="rem-main">
                    <div class="target" title={r.target}>{r.target}</div>
                    <div class="muted">
                      {formatDuration(r.focusedMs)} of {formatDuration(r.goalMs)} goal · away limit {formatDuration(r.awayMs)} · {formatDateTime(r.createdTs)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
