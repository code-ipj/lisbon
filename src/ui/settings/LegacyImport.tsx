/**
 * "Old data in this browser" card (Chrome only): imports the Lisbon 0.1 in-browser database into
 * the shared server, then offers to delete it. Hidden when no legacy database exists.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  LEGACY_FILES, deleteLegacy, legacyDbPresent, opfsRoot, postImport, readLegacy,
  type ImportProgress, type LegacyExport,
} from '../../core/store/import';
import type { ImportResult, ImportRows } from '../../core/store/types';
import { browserClientId, type Conn } from '../data';
import { NoticeView } from './Notice';
import { deleteLegacyText, importNotice, type ImportCounts, type Notice } from './state';

export interface LegacyApi {
  present(): Promise<boolean>;
  read(): Promise<LegacyExport>;
  /** This browser's clientId (never generated in the page). */
  clientId(): Promise<string>;
  post(conn: Conn, clientId: string, rows: ImportRows, f: typeof fetch, onProgress: (p: ImportProgress) => void): Promise<ImportResult>;
  remove(): Promise<void>;
}

export const chromeLegacy: LegacyApi = {
  async present() {
    if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return false;
    return legacyDbPresent(await opfsRoot());
  },
  read: async () => readLegacy(await opfsRoot()),
  clientId: () => browserClientId(),
  post: (conn, clientId, rows, f, onProgress) => postImport({ conn, clientId, rows, fetch: f, onProgress }),
  remove: async () => deleteLegacy(await opfsRoot()),
};

type Phase = 'checking' | 'absent' | 'ready' | 'reading' | 'importing' | 'imported' | 'confirm' | 'deleting' | 'deleted';

export function LegacyImport({ api, getConn, fetch: f, disabled }: {
  api: LegacyApi;
  /** Validated server URL and token from the form, or null (the form then shows why). */
  getConn: () => Conn | null;
  fetch: typeof fetch;
  disabled?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>('checking');
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [counts, setCounts] = useState<ImportCounts | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let alive = true;
    api.present().then(
      (yes) => alive && setPhase(yes ? 'ready' : 'absent'),
      () => alive && setPhase('absent'),
    );
    return () => { alive = false; };
  }, [api]);

  useEffect(() => { if (phase === 'confirm') confirmRef.current?.focus(); }, [phase]);

  if (phase === 'checking' || phase === 'absent') return null;

  async function onImport() {
    const conn = getConn();
    if (!conn) {
      setNotice({ tone: 'bad', title: 'Fill in the server URL and token above first.' });
      return;
    }
    setNotice(null);
    setPhase('reading');
    let data: LegacyExport;
    try {
      data = await api.read();
    } catch (e) {
      setNotice({ tone: 'bad', title: 'Could not read the old database', body: e instanceof Error ? e.message : String(e) });
      setPhase('ready');
      return;
    }
    setPhase('importing');
    try {
      const clientId = await api.clientId();
      const r = await api.post(conn, clientId, data.rows, f, setProgress);
      const c: ImportCounts = {
        ...r, open: data.open, invalid: data.invalid,
        read: data.rows.sessions.length + data.rows.reminders.length + data.open + data.invalid,
      };
      setCounts(c);
      setNotice(importNotice(c));
      setPhase('imported');
    } catch (e) {
      setNotice({
        tone: 'bad',
        title: 'Import stopped',
        body: `${e instanceof Error ? e.message : String(e)} Nothing in this browser was changed; importing again skips what already arrived.`,
      });
      setPhase('ready');
    } finally {
      setProgress(null);
    }
  }

  async function onDelete() {
    setPhase('deleting');
    try {
      await api.remove();
      setNotice({ tone: 'ok', title: 'Old database deleted', body: 'This browser no longer keeps a separate copy of its history.' });
      setPhase('deleted');
    } catch (e) {
      setNotice({ tone: 'bad', title: 'Could not delete the old database', body: e instanceof Error ? e.message : String(e) });
      setPhase('imported');
    }
  }

  function cancel() {
    setPhase('imported');
    deleteRef.current?.focus();
  }

  const busy = disabled || phase === 'reading' || phase === 'importing' || phase === 'deleting';
  const ct = deleteLegacyText(LEGACY_FILES, counts ?? { read: 0, open: 0, invalid: 0 });

  return (
    <section class="card stack" aria-labelledby="h-legacy" aria-busy={busy}>
      <div>
        <h2 id="h-legacy">Old data in this browser</h2>
        {phase !== 'deleted' && (
          <p class="muted lead">
            Lisbon 0.1 kept your history inside this browser. Import it into the server so it shows with your other browsers.
            Rows that are already on the server are skipped, so importing again is safe.
          </p>
        )}
      </div>

      {(phase === 'ready' || phase === 'reading' || phase === 'importing') && (
        <div class="actions">
          <button type="button" class="primary" disabled={busy} onClick={onImport}>
            {phase === 'reading' ? 'Reading old data…' : phase === 'importing' ? 'Importing…' : "Import this browser's old data"}
          </button>
        </div>
      )}

      {phase === 'importing' && progress && (
        <div class="field">
          <label for="import-progress">Imported {progress.done.toLocaleString('en-US')} of {progress.total.toLocaleString('en-US')} rows</label>
          <progress id="import-progress" max={Math.max(progress.total, 1)} value={progress.done} />
        </div>
      )}

      {(phase === 'imported' || phase === 'deleting') && (
        <div class="actions">
          <button type="button" ref={deleteRef} disabled={busy} onClick={() => setPhase('confirm')}>
            {phase === 'deleting' ? 'Deleting…' : 'Delete old data from this browser…'}
          </button>
        </div>
      )}

      {phase === 'confirm' && (
        <div class="confirm" role="alertdialog" aria-modal="false" aria-labelledby="legacy-confirm-title" aria-describedby="legacy-confirm-body"
          onKeyDown={(e) => { if (e.key === 'Escape') cancel(); }}>
          <h3 id="legacy-confirm-title">{ct.title}</h3>
          <div id="legacy-confirm-body">{ct.body.map((p) => <p key={p}>{p}</p>)}</div>
          <div class="actions">
            <button type="button" class="danger" ref={confirmRef} onClick={onDelete}>Delete old data</button>
            <button type="button" onClick={cancel}>Cancel</button>
          </div>
        </div>
      )}

      <NoticeView n={notice} id="legacy-notice" />
    </section>
  );
}
