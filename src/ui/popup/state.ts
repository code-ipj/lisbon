/** Pure popup logic: form validation and the reminder:start request it produces. */
import { domainOf } from '../../core/tracker/tracker';

export const AWAY_PRESETS = [10, 30] as const;
export const GOAL_PRESETS = [15, 25, 45, 60] as const;
export const MAX_MINUTES = 24 * 60;

export type AwayChoice = '10' | '30' | 'custom';
export type TargetChoice = 'tab' | 'link';

export interface FormState {
  target: TargetChoice;
  link: string;
  goalMinutes: string;
  away: AwayChoice;
  awayCustom: string;
}

export const initialForm: FormState = { target: 'tab', link: '', goalMinutes: '25', away: '10', awayCustom: '' };

/** Whole or fractional minutes > 0 and <= 24h; null when invalid. Accepts "7", "7.5", rejects "", "0", "-3", "abc", "1e3". */
export function parseMinutes(s: string): number | null {
  const t = s.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return n > 0 && n <= MAX_MINUTES ? n : null;
}

export const minutesToMs = (m: number): number => Math.round(m * 60_000);

/** True for http(s) pages only; chrome://, about:, file:, extension pages are untracked. */
export const isTrackableUrl = (url: string | undefined): url is string => !!url && domainOf(url) !== null;

/** Normalises a typed link: adds https:// when no scheme is present. Null if not a trackable URL. */
export function normalizeLink(input: string): string | null {
  const t = input.trim();
  if (!t) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`;
  try {
    const u = new URL(withScheme);
    return isTrackableUrl(u.href) ? u.href : null;
  } catch {
    return null;
  }
}

export interface CurrentTab { id?: number; url?: string; title?: string }

export interface StartRequest { type: 'reminder:start'; targetUrl: string; goalMs: number; awayMs: number; tabId?: number }

export type StartPlan =
  | { ok: true; request: StartRequest }
  | { ok: false; errors: Partial<Record<'target' | 'goal' | 'away', string>> };

export function planStart(form: FormState, tab: CurrentTab | null): StartPlan {
  const errors: Partial<Record<'target' | 'goal' | 'away', string>> = {};

  let targetUrl: string | null = null;
  let tabId: number | undefined;
  if (form.target === 'tab') {
    if (tab && isTrackableUrl(tab.url)) {
      targetUrl = tab.url;
      tabId = tab.id;
    } else errors.target = 'This page is not tracked. Pick a link instead.';
  } else {
    targetUrl = normalizeLink(form.link);
    if (!targetUrl) errors.target = 'Enter a web address (http or https).';
  }

  const goal = parseMinutes(form.goalMinutes);
  if (goal === null) errors.goal = `Enter minutes between 1 and ${MAX_MINUTES}.`;

  const away = form.away === 'custom' ? parseMinutes(form.awayCustom) : Number(form.away);
  if (away === null) errors.away = `Enter minutes between 1 and ${MAX_MINUTES}.`;

  if (Object.keys(errors).length || targetUrl === null || goal === null || away === null) return { ok: false, errors };
  return {
    ok: true,
    request: { type: 'reminder:start', targetUrl, goalMs: minutesToMs(goal), awayMs: minutesToMs(away), ...(tabId != null ? { tabId } : {}) },
  };
}
