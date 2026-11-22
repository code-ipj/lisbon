/** "1h 05m", "12m", "45s", "<1s" (0 < ms < 1000), "0s". Negative / non-finite values render as 0s. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return '<1s';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

/** Hours with one decimal for chart axes ("1.5"); minutes below 1h are fractional hours. */
export const msToHours = (ms: number): number => Math.round((ms / 3_600_000) * 100) / 100;

export function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Duration of a table row: a row that counts a visit never reads "0s" (a same-millisecond view shows "<1s"). */
export const formatSpent = (ms: number, visits: number): string =>
  ms <= 0 && visits > 0 ? '<1s' : formatDuration(ms);

/** Only http(s) URLs may become links. */
export function isHttpUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

/** "https://www.example.com/a?b" -> "example.com/a?b", cut to `max` characters with an ellipsis. */
export function shortUrl(url: string, max = 60): string {
  const s = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^www\./i, '').replace(/^([^/?#]*)\/$/, '$1');
  return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '\u2026' : s;
}
