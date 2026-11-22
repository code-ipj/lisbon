/** "1h 05m", "12m", "45s", "0s". Negative / non-finite values render as 0s. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return '0s';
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
