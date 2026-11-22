import { useEffect, useState } from 'preact/hooks';
import type { ReminderStatus } from '../../background/api';
import type { ConnectionStatus } from '../../core/store/types';
import { ConnectionBanner } from '../ConnectionBanner';
import { backgroundStatus, openSettings, sendBg } from '../data';
import { formatDuration } from '../format';
import { ThemeToggle } from '../ThemeToggle';
import {
  AWAY_PRESETS, GOAL_PRESETS, initialForm, isTrackableUrl, planStart,
  type CurrentTab, type FormState, type StartRequest,
} from './state';

export interface PopupApi {
  currentTab: () => Promise<CurrentTab | null>;
  status: () => Promise<ReminderStatus | null>;
  start: (req: StartRequest) => Promise<{ ok: boolean; error?: string }>;
  cancel: () => Promise<void>;
  openDashboard: () => void;
  /** Shared-store connection state from the background (null = unknown). */
  connection?: () => Promise<ConnectionStatus | null>;
  openSettings?: () => void;
}

export const chromeApi: PopupApi = {
  async currentTab() {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    return t ? { id: t.id, url: t.url, title: t.title } : null;
  },
  async status() {
    const r = await sendBg({ type: 'reminder:status' });
    return r.ok ? (r.reminder ?? null) : null;
  },
  async start(req) {
    const r = await sendBg(req);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  },
  async cancel() {
    await sendBg({ type: 'reminder:cancel' });
  },
  openDashboard() {
    // The options page is Settings; the dashboard is a normal extension page.
    void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
  },
  connection: backgroundStatus,
  openSettings,
};

export function App({ api = chromeApi }: { api?: PopupApi }) {
  const [tab, setTab] = useState<CurrentTab | null>(null);
  const [active, setActive] = useState<ReminderStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [form, setForm] = useState<FormState>(initialForm);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [conn, setConn] = useState<ConnectionStatus | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const [t, s] = await Promise.all([api.currentTab().catch(() => null), api.status().catch(() => null)]);
      if (!alive) return;
      setTab(t);
      setActive(s);
      if (!isTrackableUrl(t?.url)) setForm((f) => ({ ...f, target: 'link' }));
      setLoaded(true);
    })();
    // Not awaited before first paint: the status probe may wait for a timeout when the server is down.
    void (api.connection?.() ?? Promise.resolve(null)).then((c) => { if (alive) setConn(c); }, () => undefined);
    return () => { alive = false; };
  }, [api]);
  const toSettings = () => (api.openSettings ?? openSettings)();

  const tabOk = isTrackableUrl(tab?.url);
  const patch = (p: Partial<FormState>) => setForm((f) => ({ ...f, ...p }));

  async function submit(e: Event) {
    e.preventDefault();
    setMessage(null);
    const plan = planStart(form, tab);
    if (!plan.ok) return setErrors(plan.errors as Record<string, string>);
    setErrors({});
    setBusy(true);
    try {
      const res = await api.start(plan.request);
      if (!res.ok) setMessage(res.error ?? 'Could not start the reminder.');
      else setActive(await api.status());
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <div class="popup"><p class="muted">Loading…</p></div>;

  return (
    <div class="popup">
      <header class="row">
        <h1>Lisbon</h1>
        <ThemeToggle />
      </header>

      <ConnectionBanner status={conn} onOpenSettings={toSettings} compact />

      {active ? (
        <section class="card" aria-labelledby="h-active">
          <h2 id="h-active">Reminder running</h2>
          <p class="target" title={active.targetUrl}>{active.targetUrl}</p>
          <p class="muted">
            {formatDuration(active.focusedMs)} of {formatDuration(active.goalMs)} · away limit {formatDuration(active.awayMs)}
          </p>
          <button type="button" onClick={async () => { await api.cancel(); setActive(null); }}>Cancel reminder</button>
        </section>
      ) : (
        <form class="card" onSubmit={submit} noValidate aria-labelledby="h-new">
          <h2 id="h-new">New attention reminder</h2>

          <fieldset>
            <legend>Target</legend>
            <label class="opt">
              <input type="radio" name="target" checked={form.target === 'tab'} disabled={!tabOk} onChange={() => patch({ target: 'tab' })} />
              <span>
                Current tab
                <span class="muted small block">
                  {tabOk ? (tab?.title || tab?.url) : 'Not tracked (browser page)'}
                </span>
              </span>
            </label>
            <label class="opt">
              <input type="radio" name="target" checked={form.target === 'link'} onChange={() => patch({ target: 'link' })} />
              <span>A link</span>
            </label>
            {form.target === 'link' && (
              <div class="field">
                <label for="link" class="sr-only">Link</label>
                <input id="link" type="url" inputMode="url" placeholder="https://example.com/page" value={form.link}
                  aria-invalid={!!errors.target} aria-describedby={errors.target ? 'e-target' : undefined}
                  onInput={(e) => patch({ link: (e.target as HTMLInputElement).value })} />
              </div>
            )}
            {errors.target && <p id="e-target" class="error" role="alert">{errors.target}</p>}
          </fieldset>

          <div class="field">
            <label for="goal">Goal (minutes of focus)</label>
            <input id="goal" type="number" min="1" step="any" inputMode="decimal" value={form.goalMinutes}
              aria-invalid={!!errors.goal} aria-describedby={errors.goal ? 'e-goal' : undefined}
              onInput={(e) => patch({ goalMinutes: (e.target as HTMLInputElement).value })} />
            <div class="chips" role="group" aria-label="Goal presets">
              {GOAL_PRESETS.map((m) => (
                <button type="button" key={m} aria-pressed={form.goalMinutes === String(m)} onClick={() => patch({ goalMinutes: String(m) })}>{m} min</button>
              ))}
            </div>
            {errors.goal && <p id="e-goal" class="error" role="alert">{errors.goal}</p>}
          </div>

          <fieldset>
            <legend>Notify me when away longer than</legend>
            {AWAY_PRESETS.map((m) => (
              <label class="opt" key={m}>
                <input type="radio" name="away" checked={form.away === String(m)} onChange={() => patch({ away: String(m) as FormState['away'] })} />
                <span>{m} minutes</span>
              </label>
            ))}
            <label class="opt">
              <input type="radio" name="away" checked={form.away === 'custom'} onChange={() => patch({ away: 'custom' })} />
              <span>Custom</span>
            </label>
            {form.away === 'custom' && (
              <div class="field">
                <label for="away-custom">Custom away limit (minutes)</label>
                <input id="away-custom" type="number" min="1" step="any" inputMode="decimal" value={form.awayCustom}
                  aria-invalid={!!errors.away} aria-describedby={errors.away ? 'e-away' : undefined}
                  onInput={(e) => patch({ awayCustom: (e.target as HTMLInputElement).value })} />
              </div>
            )}
            {errors.away && <p id="e-away" class="error" role="alert">{errors.away}</p>}
          </fieldset>

          {message && <p class="error" role="alert">{message}</p>}
          <button type="submit" class="primary" disabled={busy}>Start reminder</button>
        </form>
      )}

      <div class="row links">
        <button type="button" class="link-btn" onClick={() => api.openDashboard()}>Open dashboard</button>
        <button type="button" class="link-btn" onClick={toSettings}>Settings</button>
      </div>
    </div>
  );
}
