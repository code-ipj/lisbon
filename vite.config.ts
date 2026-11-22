import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';

// Per-browser extension builds are wired up in Task 8.
export default defineConfig({
  plugins: [preact()],
  test: { include: ['tests/**/*.test.ts'] },
});
