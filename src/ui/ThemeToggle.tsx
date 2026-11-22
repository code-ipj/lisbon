import { useState } from 'preact/hooks';
import { applyTheme, initTheme, nextTheme, saveTheme, type ThemeChoice } from './theme';

const LABEL: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' };

export function ThemeToggle() {
  const [theme, setTheme] = useState<ThemeChoice>(() => initTheme());
  const next = nextTheme(theme);
  return (
    <button
      type="button"
      class="theme-toggle"
      aria-label={`Theme: ${LABEL[theme]}. Switch to ${LABEL[next]}`}
      onClick={() => {
        applyTheme(next);
        saveTheme(next);
        setTheme(next);
      }}
    >
      Theme: {LABEL[theme]}
    </button>
  );
}
