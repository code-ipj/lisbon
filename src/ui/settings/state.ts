import { DEFAULT_URL, validateServerUrl } from '../../core/store/settings';
import type { HealthResult, PathChangeResult } from '../data';
import { SERVE_COMMAND, TOKEN_COMMAND } from '../ConnectionBanner';

export const DEFAULT_ORIGIN = DEFAULT_URL; // http://127.0.0.1:27183, covered by the manifest host_permissions

export interface SettingsForm {
  url: string;
  token: string;
}

export type FormCheck = { ok: true; url: string; token: string } | { ok: false; errors: Partial<Record<keyof SettingsForm, string>> };

/** Validates the form; the URL comes back normalised (origin only). */
export function checkForm(f: SettingsForm): FormCheck {
  const errors: Partial<Record<keyof SettingsForm, string>> = {};
  let url = '';
  try {
    url = validateServerUrl(f.url.trim());
  } catch (e) {
    errors.url = e instanceof Error ? e.message : 'Invalid server URL';
  }
  const token = f.token.trim();
  if (!token) errors.token = `Paste the token printed by ${TOKEN_COMMAND}.`;
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, url, token };
}

/**
 * Host permission pattern to request at runtime, or null when the manifest already covers it.
 * Only the default origin is granted at install; any other port (or localhost) is requested.
 * Firefox does not support ports in match patterns (bug 1362809), so it gets a port-less pattern
 * (covered by optional_host_permissions in the manifest).
 */
export function permissionPattern(origin: string, portsInPatterns = true): string | null {
  if (origin === DEFAULT_ORIGIN) return null;
  if (portsInPatterns) return `${origin}/*`;
  const u = new URL(origin);
  return `${u.protocol}//${u.hostname}/*`;
}

export type Tone = 'ok' | 'bad' | 'pending';
export interface Notice { tone: Tone; title: string; body?: string }

export function healthNotice(r: HealthResult, url: string): Notice {
  switch (r.kind) {
    case 'ok':
      return { tone: 'ok', title: `Connected to Lisbon server ${r.version}`, body: `Current database: ${r.dbPath}` };
    case 'unauthorized':
      return { tone: 'bad', title: 'The server rejected this token', body: `Run ${TOKEN_COMMAND} and paste the output into the Token field.` };
    case 'unconfigured':
      return { tone: 'bad', title: 'Enter a server URL and token first' };
    case 'unreachable':
      return {
        tone: 'bad',
        title: `Cannot reach a Lisbon server at ${url}`,
        body: `Is it running? Start it with ${SERVE_COMMAND}, and check that the port matches.`,
      };
    case 'bad-response':
      return { tone: 'bad', title: `Unexpected answer from ${url}`, body: `${r.detail} Check the URL and port.` };
  }
}

export function pathNotice(r: PathChangeResult, url: string): Notice {
  if (r.ok) return { tone: 'ok', title: 'Database switched', body: `Lisbon now uses ${r.dbPath}.` };
  if (r.kind === 'rejected') return { tone: 'bad', title: 'The server refused this path', body: r.message };
  const n = healthNotice(r, url);
  return { ...n, title: `Database not changed. ${n.title}` };
}

/** Text of the confirmation shown before a path change. */
export function confirmText(from: string | null, to: string): { title: string; body: string[] } {
  return {
    title: 'Switch the database file?',
    body: [
      `The server will open ${to}, creating it if it does not exist, and record everything there from now on. If the file exists, it must already be a Lisbon database; other databases are refused.`,
      from
        ? `The current file ${from} stays where it is: nothing is moved, copied or deleted. Its history will not show in Lisbon until you switch back to it.`
        : 'The current file stays where it is: nothing is moved, copied or deleted. Its history will not show in Lisbon until you switch back to it.',
      'Visits and reminders still running are ended in the current file at the switch, and continue in the new one.',
    ],
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Counts of one legacy import: rows read from the old database and what happened to them. */
export interface ImportCounts {
  /** Rows read from the old database (imported + already present + open + damaged). */
  read: number;
  inserted: number;
  skipped: number;
  open: number;
  invalid: number;
}

/** Result notice of a legacy import. */
export function importNotice(r: ImportCounts): Notice {
  const parts: string[] = [`Read ${plural(r.read, 'row')} from the old database.`];
  if (r.skipped) parts.push(`${plural(r.skipped, 'row')} were already on the server and were skipped.`);
  if (r.open) parts.push(`${plural(r.open, 'unfinished session or reminder', 'unfinished sessions or reminders')} had no end time and were not imported.`);
  if (r.invalid) parts.push(`${plural(r.invalid, 'damaged row')} could not be read and were not imported.`);
  return {
    tone: 'ok',
    title: r.inserted ? `Imported ${plural(r.inserted, 'row')} from this browser` : 'Nothing new to import',
    body: parts.join(' '),
  };
}

/** Text of the confirmation before deleting the legacy in-browser database. */
export function deleteLegacyText(files: readonly string[], c: Pick<ImportCounts, 'read' | 'open' | 'invalid'>): { title: string; body: string[] } {
  const lost = c.open + c.invalid;
  return {
    title: 'Delete the old database from this browser?',
    body: [
      `This permanently deletes ${files.join(' and ')} from this browser's Lisbon extension storage: the history Lisbon 0.1 kept inside Chrome (${plural(c.read, 'row')} read).`,
      ...(lost > 0
        ? [`${plural(lost, 'row')} that ${lost === 1 ? 'was' : 'were'} not imported (still open or damaged) will also be deleted.`]
        : []),
      'What you imported stays on the Lisbon server. This cannot be undone.',
    ],
  };
}
