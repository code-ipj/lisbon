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
        body: r.detail
          ? `The server answered with ${r.detail}. Check the URL and port.`
          : `Is it running? Start it with ${SERVE_COMMAND}, and check that the port matches.`,
      };
  }
}

export function pathNotice(r: PathChangeResult, url: string): Notice {
  if (r.ok) return { tone: 'ok', title: 'Database switched', body: `Lisbon now uses ${r.dbPath}.` };
  if (r.kind === 'rejected') return { tone: 'bad', title: 'The server refused this path', body: r.message };
  const n = healthNotice(r.kind === 'unreachable' ? { kind: 'unreachable', detail: r.message } : { kind: r.kind }, url);
  return { ...n, title: `Database not changed. ${n.title}` };
}

/** Text of the confirmation shown before a path change. */
export function confirmText(from: string | null, to: string): { title: string; body: string[] } {
  return {
    title: 'Switch the database file?',
    body: [
      `The server will open ${to}, creating it if it does not exist, and record everything there from now on.`,
      from
        ? `The current file ${from} is left untouched: nothing is moved, copied or deleted. Its history will not show in Lisbon until you switch back to it.`
        : 'The current file is left untouched: nothing is moved, copied or deleted. Its history will not show in Lisbon until you switch back to it.',
    ],
  };
}
