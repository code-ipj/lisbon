import { chmod } from 'node:fs/promises';
import { build } from 'esbuild';

await build({
  entryPoints: ['server/main.ts'],
  outfile: 'dist/server/lisbon-server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  banner: { js: '#!/usr/bin/env node' },
  // The database and its platform-specific native packages are resolved from node_modules at run time.
  external: ['@tursodatabase/*'],
  logLevel: 'info',
});

// Executable, so `npm link` (package.json "bin") or a symlink in PATH can run it as `lisbon-server`.
await chmod('dist/server/lisbon-server.mjs', 0o755);
