import { useEffect, useRef, useState } from 'preact/hooks';
import { getSettings, setSettings } from '../../core/store/settings';
import { TOKEN_COMMAND } from '../ConnectionBanner';
import { changeDbPath, checkHealth, openDashboard, type Conn } from '../data';
import { ThemeToggle } from '../ThemeToggle';
import {
  DEFAULT_ORIGIN, checkForm, confirmText, healthNotice, pathNotice, permissionPattern,
  type Notice, type SettingsForm,
} from './state';

export interface SettingsApi {
  load(): Promise<Conn>;
  save(s: Conn): Promise<void>;
  /** Asks the browser for a host permission; null when the API is not available. */
  requestOrigin: ((pattern: string) => Promise<boolean>) | null;
  fetch: typeof fetch;
  openDashboard(): void;
  /** False on Firefox, which does not support ports in match patterns. */
  portsInPatterns?: boolean;
}

export const chromeApi: SettingsApi = {
  load: getSettings,
  async save(s) {
    // Writing the settings key wakes the background, which re-probes and flushes its buffer.
    await setSettings(s);
  },
  requestOrigin:
    typeof chrome !== 'undefined' && typeof chrome.permissions?.request === 'function'
      ? (pattern) => chrome.permissions.request({ origins: [pattern] })
      : null,
  fetch: (...a) => globalThis.fetch(...a),
  openDashboard,
  portsInPatterns: __TARGET__ !== 'firefox',
};

function NoticeView({ n, id }: { n: Notice | null; id: string }) {
  // Always mounted so screen readers announce changes; tone drives colour and an explicit word.
  return (
    <div id={id} class="notice-slot" role={n?.tone === 'bad' ? 'alert' : 'status'} aria-live={n?.tone === 'bad' ? 'assertive' : 'polite'}>
      {n && (
        <div class={`notice ${n.tone}`} data-tone={n.tone}>
          <strong>{n.title}</strong>
          {n.body && <p>{n.body}</p>}
        </div>
      )}
    </div>
  );
}

export function App({ api = chromeApi }: { api?: SettingsApi }) {
  const [form, setForm] = useState<SettingsForm>({ url: DEFAULT_ORIGIN, token: '' });
  const [errors, setErrors] = useState<Partial<Record<keyof SettingsForm, string>>>({});
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'path'>(null);
  const [connNotice, setConnNotice] = useState<Notice | null>(null);
  const [currentPath, setCurrentPath] = useState<string | null>(null);
  const [newPath, setNewPath] = useState('');
  const [pathError, setPathError] = useState<string | null>(null);
  const [pathNoticeState, setPathNotice] = useState<Notice | null>(null);
  const [confirming, setConfirming] = useState<{ conn: Conn; to: string } | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);

  async function test(conn: Conn): Promise<void> {
    const r = await checkHealth(conn, api.fetch);
    setConnNotice(healthNotice(r, conn.url));
    if (r.kind === 'ok') {
      setCurrentPath(r.dbPath);
      setNewPath((p) => p || r.dbPath);
    }
  }

  useEffect(() => {
    let alive = true;
    void api.load().then(
      async (s) => {
        if (!alive) return;
        setForm({ url: s.url, token: s.token });
        setLoaded(true);
        if (s.token) {
          setBusy('test');
          try { await test(s); } finally { if (alive) setBusy(null); }
        }
      },
      () => { if (alive) setLoaded(true); },
    );
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  useEffect(() => { if (confirming) confirmRef.current?.focus(); }, [confirming]);

  const patch = (p: Partial<SettingsForm>) => setForm((f) => ({ ...f, ...p }));

  function validated(): Conn | null {
    const c = checkForm(form);
    if (!c.ok) {
      setErrors(c.errors);
      return null;
    }
    setErrors({});
    return { url: c.url, token: c.token };
  }

  async function save(e: Event) {
    e.preventDefault();
    const conn = validated();
    if (!conn) return;
    setBusy('save');
    try {
      // Firefox only allows permissions.request directly from the user gesture: ask before any other await.
      const pattern = permissionPattern(conn.url, api.portsInPatterns ?? true);
      if (pattern && api.requestOrigin) {
        let granted = false;
        try {
          granted = await api.requestOrigin(pattern);
        } catch {
          granted = false;
        }
        if (!granted) {
          setConnNotice({
            tone: 'bad',
            title: 'Settings not saved',
            body: `The browser did not allow Lisbon to reach ${conn.url}. Save again and accept the permission prompt, or use the default ${DEFAULT_ORIGIN}.`,
          });
          return;
        }
      }
      await api.save(conn);
      setForm({ url: conn.url, token: conn.token });
      setConnNotice({ tone: 'ok', title: 'Settings saved', body: 'Checking the connection…' });
      await test(conn);
    } catch (err) {
      setConnNotice({ tone: 'bad', title: 'Settings not saved', body: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  async function onTest() {
    const conn = validated();
    if (!conn) return;
    setBusy('test');
    setConnNotice({ tone: 'pending', title: 'Testing the connection…' });
    try { await test(conn); } finally { setBusy(null); }
  }

  function onChangePath(e: Event) {
    e.preventDefault();
    setPathNotice(null);
    const to = newPath.trim();
    if (!to) return setPathError('Enter the full path of a .db file, for example /home/you/lisbon/lisbon.db.');
    if (to === currentPath) return setPathError('This is already the current database.');
    const conn = validated();
    if (!conn) return setPathError('Fill in the server URL and token above first.');
    setPathError(null);
    setConfirming({ conn, to });
  }

  async function confirmChange() {
    if (!confirming) return;
    const { conn, to } = confirming;
    setConfirming(null);
    setBusy('path');
    try {
      const r = await changeDbPath(conn, to, api.fetch);
      setPathNotice(pathNotice(r, conn.url));
      if (r.ok) {
        setCurrentPath(r.dbPath);
        setNewPath(r.dbPath);
      }
    } finally {
      setBusy(null);
      changeRef.current?.focus();
    }
  }

  function cancelChange() {
    setConfirming(null);
    changeRef.current?.focus();
  }

  const ct = confirming ? confirmText(currentPath, confirming.to) : null;

  return (
    <div class="page settings">
      <header class="top">
        <h1>Lisbon settings</h1>
        <div class="top-actions">
          <button type="button" onClick={() => api.openDashboard()}>Open dashboard</button>
          <ThemeToggle />
        </div>
      </header>

      <form class="card stack" onSubmit={save} noValidate aria-labelledby="h-server" aria-busy={!loaded}>
        <div>
          <h2 id="h-server">Server</h2>
          <p class="muted lead">
            Lisbon keeps your history in a small server on this computer, shared by all your browsers.
            Print the token with <code class="cmd">{TOKEN_COMMAND}</code> and paste it below.
          </p>
        </div>

        <div class="field">
          <label for="url">Server URL</label>
          <input id="url" type="url" inputMode="url" autoComplete="off" spellcheck={false} value={form.url}
            aria-invalid={!!errors.url} aria-describedby={errors.url ? 'e-url' : 'h-url'}
            onInput={(e) => patch({ url: (e.target as HTMLInputElement).value })} />
          {errors.url
            ? <p id="e-url" class="error" role="alert">{errors.url}</p>
            : <p id="h-url" class="muted small">Only this computer is allowed (127.0.0.1 or localhost). Default {DEFAULT_ORIGIN}.</p>}
        </div>

        <div class="field">
          <label for="token">Token</label>
          <input id="token" type="password" autoComplete="off" spellcheck={false} value={form.token}
            aria-invalid={!!errors.token} aria-describedby={errors.token ? 'e-token' : undefined}
            onInput={(e) => patch({ token: (e.target as HTMLInputElement).value })} />
          {errors.token && <p id="e-token" class="error" role="alert">{errors.token}</p>}
        </div>

        <div class="actions">
          <button type="submit" class="primary" disabled={busy !== null}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
          <button type="button" disabled={busy !== null} onClick={onTest}>{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
        </div>
        <NoticeView n={connNotice} id="conn-notice" />
      </form>

      <form class="card stack" onSubmit={onChangePath} noValidate aria-labelledby="h-db">
        <div>
          <h2 id="h-db">Database file</h2>
          <p class="muted lead">
            Current database: <span class={currentPath ? 'path' : ''} data-testid="current-path">{currentPath ?? 'unknown (test the connection to see it)'}</span>
          </p>
        </div>
        <div class="field">
          <label for="dbpath">Database path</label>
          <div class="inline">
            <input id="dbpath" type="text" autoComplete="off" spellcheck={false} placeholder="/home/you/lisbon/lisbon.db" value={newPath}
              aria-invalid={!!pathError} aria-describedby={pathError ? 'e-path' : 'h-path'}
              onInput={(e) => setNewPath((e.target as HTMLInputElement).value)} />
            <button type="submit" ref={changeRef} disabled={busy !== null || confirming !== null}>{busy === 'path' ? 'Changing…' : 'Change'}</button>
          </div>
          {pathError
            ? <p id="e-path" class="error" role="alert">{pathError}</p>
            : <p id="h-path" class="muted small">An absolute path ending in .db, in a folder that exists. The old file is never moved or deleted.</p>}
        </div>

        {ct && (
          <div class="confirm" role="alertdialog" aria-modal="false" aria-labelledby="confirm-title" aria-describedby="confirm-body"
            onKeyDown={(e) => { if (e.key === 'Escape') cancelChange(); }}>
            <h3 id="confirm-title">{ct.title}</h3>
            <div id="confirm-body">{ct.body.map((p) => <p key={p}>{p}</p>)}</div>
            <div class="actions">
              <button type="button" class="primary" ref={confirmRef} onClick={confirmChange}>Switch database</button>
              <button type="button" onClick={cancelChange}>Cancel</button>
            </div>
          </div>
        )}
        <NoticeView n={pathNoticeState} id="path-notice" />
      </form>
    </div>
  );
}
