import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';
import { cpSync, copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

type Target = 'chrome' | 'firefox';

// `vite build --mode chrome|firefox` emits a loadable extension to dist/<target>.
// HTML pages live in src/pages so they land at the extension root (popup.html, dashboard.html).
// Both targets share one background code path (storage is the local server over RPC).
export default defineConfig(({ mode }) => {
  const target: Target | null = mode === 'chrome' || mode === 'firefox' ? mode : null;
  const root = resolve(import.meta.dirname, 'src/pages');
  const input: Record<string, string> = {
    background: resolve(import.meta.dirname, 'src/background/index.ts'),
    popup: resolve(root, 'popup.html'),
    dashboard: resolve(root, 'dashboard.html'),
    settings: resolve(root, 'settings.html'),
  };

  return {
    plugins: [
      preact(),
      {
        name: 'lisbon-manifest',
        closeBundle() {
          if (!target) return;
          const out = resolve(import.meta.dirname, 'dist', target);
          mkdirSync(out, { recursive: true });
          cpSync(resolve(root, 'icons'), resolve(out, 'icons'), { recursive: true });
          copyFileSync(resolve(import.meta.dirname, 'manifests', `${target}.json`), resolve(out, 'manifest.json'));
        },
      },
    ],
    define: { __TARGET__: JSON.stringify(target ?? 'test') },
    ...(target
      ? {
          root,
          publicDir: false,
          build: {
            outDir: resolve(import.meta.dirname, 'dist', target),
            emptyOutDir: true,
            target: 'esnext', // @tursodatabase/database-wasm uses top-level await
            minify: false,
            rollupOptions: {
              input,
              output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js', assetFileNames: 'assets/[name]-[hash][extname]' },
            },
          },
          worker: { format: 'es' as const },
        }
      : {}),
    test: { include: ['tests/**/*.test.{ts,tsx}'], root: import.meta.dirname },
  };
});
