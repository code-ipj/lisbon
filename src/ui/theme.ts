export type ThemeChoice = 'system' | 'light' | 'dark';
export const THEME_KEY = 'lisbon-theme';
const ORDER: ThemeChoice[] = ['system', 'light', 'dark'];

export const isThemeChoice = (v: unknown): v is ThemeChoice => v === 'system' || v === 'light' || v === 'dark';

/** Cycles system -> light -> dark -> system. */
export const nextTheme = (t: ThemeChoice): ThemeChoice => ORDER[(ORDER.indexOf(t) + 1) % ORDER.length];

/** Sets/removes data-theme on <html>; 'system' leaves the prefers-color-scheme media query in charge. */
export function applyTheme(choice: ThemeChoice, root: HTMLElement = document.documentElement): void {
  if (choice === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
}

/** Storage is best-effort: any failure falls back to 'system'. */
export function loadTheme(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): ThemeChoice {
  try {
    const v = storage?.getItem(THEME_KEY);
    return isThemeChoice(v) ? v : 'system';
  } catch {
    return 'system';
  }
}

export function saveTheme(choice: ThemeChoice, storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
  try {
    storage?.setItem(THEME_KEY, choice);
  } catch {
    /* persistence is optional */
  }
}

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Apply the persisted theme as early as possible (call before first render to avoid a flash). */
export function initTheme(): ThemeChoice {
  const t = loadTheme();
  applyTheme(t);
  return t;
}
