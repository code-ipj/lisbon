import { useEffect, useMemo, useState } from 'preact/hooks';
import type { Reminder, Session } from '../../core/types';
import type { Range } from '../../core/stats/stats';
import { StoreUnavailableError, type ConnectionStatus } from '../../core/store/types';
import { ConnectionBanner } from '../ConnectionBanner';
import { getReader, openSettings as defaultOpenSettings } from '../data';
import { formatDateTime, formatDuration, formatSpent, isHttpUrl, shortUrl } from '../format';
import { ThemeToggle } from '../ThemeToggle';
import { BarChart, TimelineChart } from './Charts';
import {
  MODES, PERIODS, STATUS_TEXT, buildModel, initialView, queryArgs, reminderView, setMode, toggleSort,
  type SortKey, type ViewMode, type ViewState,
} from './state';

export interface DashboardData { sessions: Session[]; reminders: Reminder[] }
export type Loader = (range: Range) => Promise<DashboardData>;

export const defaultLoader: Loader = async (range) => {
  const r = getReader();
  const [sessions, reminders] = await Promise.all([r.sessionsInRange(range.from, range.to), r.listReminders()]);
  return { sessions, reminders };
};

const REFRESH_MS = 5_000;
const MODE_KEY = 'lisbon.dashboard.mode';

/** The last chosen table view is a per-viewer convenience; storage may be unavailable. */
function savedMode(): ViewMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'link' ? 'link' : 'domain';
  } catch {
    return 'domain';
  }
}
const saveMode = (m: ViewMode) => {
  try {
    localStorage.setItem(MODE_KEY, m);
  } catch {
    /* ignore */
  }
};

export function App({
  load = defaultLoader, now = Date.now, charts = true, openSettings = defaultOpenSettings,
}: { load?: Loader; now?: () => number; charts?: boolean; openSettings?: () => void }) {
  const [view, setView] = useState<ViewState>(() => setMode(initialView, savedMode()));
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Connection problems (server down, wrong token, not set up) get a banner with instructions
  // instead of the generic load error; the last good data stays on screen.
  const [conn, setConn] = useState<ConnectionStatus | null>(null);
  const [tick, setTick] = useState(0);

  // Light auto-refresh: every 5 s while the page is visible, and at once when it becomes visible or
  // focused again. Only data changes; filter, sort and scroll live in `view` and the keyed DOM.
  useEffect(() => {
    let alive = true;
    let inflight = false;
    const run = async () => {
      if (inflight) return; // never stack requests behind a slow database
      inflight = true;
      try {
        const d = await load(queryArgs(view, now()));
        if (alive) { setData(d); setError(null); setConn('ok'); setTick((t) => t + 1); }
      } catch (e) {
        if (!alive) return;
        if (e instanceof StoreUnavailableError) {
          setConn(e.status);
          setError(null);
        } else {
          // The server answered (with an error): it is reachable and accepted the token, so no
          // connection banner; show the error itself.
          setConn(null);
          setError(String(e instanceof Error ? e.message : e));
        }
      } finally {
        inflight = false;
      }
    };
    const visible = () => document.visibilityState !== 'hidden';
    const refreshIfVisible = () => { if (visible()) void run(); };
    void run();
    const id = setInterval(refreshIfVisible, REFRESH_MS);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.period, load]);

  const model = useMemo(
    () => buildModel(data?.sessions ?? [], view, now()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, view, tick],
  );
  const isLink = view.mode === 'link';
  const rowCount = isLink ? model.linkRows.length : model.rows.length;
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
          <div role="group" aria-label="View" class="seg">
            {MODES.map((m) => (
              <button type="button" key={m.value} aria-pressed={view.mode === m.value} onClick={() => { saveMode(m.value); setView(setMode(view, m.value)); }}>
                {m.label}
              </button>
            ))}
          </div>
          <div role="group" aria-label="Period" class="seg">
            {PERIODS.map((p) => (
              <button type="button" key={p.value} aria-pressed={view.period === p.value} onClick={() => setView({ ...view, period: p.value })}>
                {p.label}
              </button>
            ))}
          </div>
          <button type="button" onClick={openSettings}>Settings</button>
          <ThemeToggle />
        </div>
      </header>

      <ConnectionBanner status={conn} onOpenSettings={openSettings} />
      {error && <p class="error" role="alert">Could not load data: {error}</p>}

      <section class="card" aria-labelledby="h-domains">
        <div class="row-between">
          <h2 id="h-domains">{isLink ? 'Time per link' : 'Time per domain'}</h2>
          <span class="muted" data-testid="total">Total {formatDuration(model.totalMs)}</span>
        </div>
        <div class="filter">
          <label for="filter">Filter</label>
          <input id="filter" type="search" placeholder="domain, URL or title" value={view.filter} onInput={(e) => setView({ ...view, filter: (e.target as HTMLInputElement).value })} />
        </div>
        {data === null && conn !== null && conn !== 'ok' ? (
          <p class="empty">Your activity appears here once Lisbon is connected to its server.</p>
        ) : data === null && !error ? (
          <p class="empty">Loading…</p>
        ) : rowCount === 0 ? (
          <p class="empty">{view.filter.trim() ? 'No activity matches this filter.' : 'No activity recorded for this period yet.'}</p>
        ) : (
          isLink ? (
            <table class="links">
              <thead>
                <tr>{sortHeader('title', 'Page')}{sortHeader('ms', 'Time', 'right')}{sortHeader('visits', 'Visits', 'right')}{sortHeader('lastTs', 'Last visited', 'right')}</tr>
              </thead>
              <tbody>
                {model.linkRows.map((r) => (
                  <tr key={r.url}>
                    <th scope="row" class="link-cell">
                      <div class="link-title">{r.title || shortUrl(r.url)}</div>
                      {isHttpUrl(r.url) ? (
                        <a class="link-url" href={r.url} target="_blank" rel="noreferrer" title={r.url}>{shortUrl(r.url)}</a>
                      ) : (
                        <span class="link-url muted" title={r.url}>{shortUrl(r.url)}</span>
                      )}
                    </th>
                    <td class="right">{formatSpent(r.ms, r.visits)}</td>
                    <td class="right">{r.visits}</td>
                    <td class="right nowrap">{formatDateTime(r.lastTs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table>
              <thead>
                <tr>{sortHeader('domain', 'Domain')}{sortHeader('ms', 'Time', 'right')}{sortHeader('visits', 'Visits', 'right')}</tr>
              </thead>
              <tbody>
                {model.rows.map((r) => (
                  <tr key={r.domain}>
                    <th scope="row">{r.domain}</th>
                    <td class="right">{formatSpent(r.ms, r.visits)}</td>
                    <td class="right">{r.visits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        )}
      </section>

      <div class="grid2">
        <section class="card" aria-labelledby="h-bar">
          <h2 id="h-bar">{isLink ? 'Top links' : 'Top domains'}</h2>
          {rowCount === 0 ? (
            <p class="empty">Nothing to chart yet.</p>
          ) : charts ? (
            isLink ? (
              <BarChart items={model.topLinks.map((r) => ({ label: shortUrl(r.url, 20), ms: r.ms }))} ariaLabel="Bar chart of hours per link" />
            ) : (
              <BarChart items={model.topDomains.map((r) => ({ label: r.domain, ms: r.ms }))} ariaLabel="Bar chart of hours per domain" />
            )
          ) : null}
        </section>
        <section class="card" aria-labelledby="h-tl">
          <h2 id="h-tl">Timeline</h2>
          {model.totalMs === 0 ? <p class="empty">Nothing to chart yet.</p> : charts ? <TimelineChart buckets={model.timeline} bucket={model.bucket} /> : null}
        </section>
      </div>

      <section class="card" aria-labelledby="h-rem">
        <h2 id="h-rem">Attention reminders</h2>
        {reminders.length === 0 ? (
          <p class="empty">{data === null && conn !== null && conn !== 'ok' ? 'Reminders appear here once Lisbon is connected to its server.' : 'No reminders yet. Start one from the toolbar popup.'}</p>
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
