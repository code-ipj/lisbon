/** Decides whether a persisted reminder tab id is still trustworthy after the background (re)starts. */
export type TabLookup = { url: string | undefined } | 'gone';

export function restoreTabId(opts: {
  storedTabId: number | null;
  /** True when the browser itself (re)started: stored tab ids may now belong to other tabs. */
  browserStart: boolean;
  lookup: TabLookup;
  targetUrl: string;
  matches: (url: string, target: string) => boolean;
}): number | null {
  if (opts.storedTabId == null) return null;
  // Plain service-worker wake: ids are still valid, even if the tab was closed while asleep
  // (the onRemoved that woke us must still finalise the reminder).
  if (!opts.browserStart) return opts.storedTabId;
  if (opts.lookup !== 'gone' && opts.lookup.url && opts.matches(opts.lookup.url, opts.targetUrl)) return opts.storedTabId;
  return null;
}
