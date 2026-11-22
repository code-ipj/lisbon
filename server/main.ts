import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { ConfigError, defaultConfigDir, defaultDbPathFor, loadConfig, type ConfigEnv } from './config';
import { createHttpServer } from './http';
import { installService, uninstallService } from './service';
import { createStore } from './store';

function parseArgs(argv: string[]): { cmd: string; port?: number; configDir: string; configDirGiven: boolean; enable: boolean; apply: boolean } {
  const cmd = argv[0] ?? '';
  let port: number | undefined;
  let configDir = defaultConfigDir(process.platform, homedir());
  let configDirGiven = false;
  let enable = false;
  let apply = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') {
      const v = argv[++i] ?? '';
      const n = Number(v);
      if (!/^\d+$/.test(v) || n < 1024 || n > 65535) throw new Error('--port must be an integer between 1024 and 65535');
      port = n;
    } else if (a === '--config-dir') {
      const v = argv[++i];
      if (!v) throw new Error('--config-dir needs a directory');
      configDir = v;
      configDirGiven = true;
    } else if (a === '--enable' && cmd === 'install-service') {
      enable = true;
    } else if (a === '--apply' && cmd === 'uninstall-service') {
      apply = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return { cmd, port, configDir, configDirGiven, enable, apply };
}

async function main(): Promise<void> {
  const { cmd, port: flagPort, configDir, configDirGiven, enable, apply } = parseArgs(process.argv.slice(2));
  const home = homedir();
  const env: ConfigEnv = {
    platform: process.platform,
    home,
    dbDefault: defaultDbPathFor({ configDir, explicit: configDirGiven, platform: process.platform, home }),
  };
  if (cmd === 'install-service') {
    await installService({
      home: homedir(), platform: process.platform, nodePath: process.execPath,
      entry: resolve(process.argv[1] ?? ''), configDir: resolve(configDir), port: flagPort, enable,
    });
    return;
  }
  if (cmd === 'uninstall-service') {
    const r = await uninstallService({ home: homedir(), platform: process.platform, apply });
    if (r.failed) process.exitCode = 1;
    return;
  }
  if (cmd === 'token') {
    process.stdout.write(`${(await loadConfig(configDir, env)).token}\n`);
    return;
  }
  if (cmd === 'path') {
    process.stdout.write(`${(await loadConfig(configDir, env)).dbPath}\n`);
    return;
  }
  if (cmd !== 'serve') {
    process.stderr.write('Usage: lisbon-server serve [--port N] [--config-dir DIR] | token | path | install-service [--enable] [--port N] [--config-dir DIR] | uninstall-service [--apply]\n');
    process.exit(1);
  }
  // Everything the server creates (config, database, WAL) is private to the user.
  process.umask(0o077);
  const cfg = await loadConfig(configDir, env);
  const port = flagPort ?? cfg.port;
  let store: Awaited<ReturnType<typeof createStore>>;
  try {
    store = await createStore({ configDir, env });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/lock|busy|locked/i.test(msg)) {
      throw new Error(`Cannot open the database (${msg}). Another Lisbon server may already be using this database file.`);
    }
    throw e;
  }
  const server = createHttpServer(store, { token: cfg.token, port });
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') {
      process.stderr.write(`Port ${port} is already in use. Pick another with --port N (and set the same port in the extension).\n`);
    } else {
      process.stderr.write(`Server error: ${e.message}\n`);
    }
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`Lisbon server listening on http://127.0.0.1:${port} (database: ${store.getDbPath()})\n`);
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => {
      void store.close().finally(() => process.exit(0));
    });
    server.closeAllConnections();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e: unknown) => {
  if (e instanceof ConfigError) process.stderr.write(`${e.message}\n`);
  else process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
