# Lisbon

A browser extension that tracks how long you spend on each tab and domain, and nudges you with attention reminders. All data stays on your machine.

Status: Chrome (Chromium, Manifest V3) and Firefox (128+) both work. Since 0.2.0 both browsers store their history through a small local server (`lisbon-server`), so one database file holds the history of every browser on the machine.

## Features

- Time per tab and domain, counted only while the tab is focused and you are not idle.
- Dashboard with day, week and month ranges, light/dark/system themes, filter and sort, and two views chosen with a "By domain | By link" toggle (the choice is remembered; By domain is the default):
  - By domain: time, visits per domain, and a top-domains chart.
  - By link: one row per distinct link with page title, shortened URL (full URL on hover, opens in a new tab; http/https only), total time, visits and last visited, and a top-links chart. A link is the URL with its `#fragment` removed (the query string is kept), so the same page in several tabs, revisited, or opened with different `#anchors` is a single row.
- Every focused view is recorded, however short: a view of under a second is listed as "<1s" and still counts as a visit. A session still running is shown immediately, measured up to now.
- The dashboard refreshes itself every 5 s while visible, and at once when you return to it. Your filter, sort and scroll position are kept.
- Attention reminders: pick the current tab or a link, set a focus goal and an away limit; get a desktop notification when you drift off; history of achieved and not-achieved reminders.
- Toolbar popup to start and cancel a reminder.
- Crash and restart recovery: sessions left open are closed at the last saved heartbeat; an active reminder is restored.

## Install

Lisbon has two parts: the local server, which owns the database file, and the extension, one per browser. Both are built from this repository.

### 1. The server

Needs Node.js 22 or newer, on a platform the native Turso 0.8.4 binding ships for: Linux x64 or arm64 with glibc, macOS on Apple silicon (arm64), or Windows x64. Intel Macs and musl-based Linux (Alpine) are not supported.

```sh
npm ci
npm run build:server                          # bundles to dist/server/lisbon-server.mjs
node dist/server/lisbon-server.mjs serve      # or: npm run server (builds, then serves)
```

In this README and in the extension, `lisbon-server` means `node /path/to/lisbon/dist/server/lisbon-server.mjs`. To have a real `lisbon-server` command, run `npm link` in the repository after building (package.json declares it as a `bin`; the bundle is executable), or symlink `dist/server/lisbon-server.mjs` into a directory on your `PATH`. The bundle keeps `@tursodatabase/database` and its native platform packages external, so the repository's `node_modules` must stay next to `dist/`.

| Command | What it does |
|---|---|
| `lisbon-server serve [--port N] [--config-dir DIR]` | Run the server in the foreground |
| `lisbon-server token [--config-dir DIR]` | Print the access token to paste into the extension |
| `lisbon-server path [--config-dir DIR]` | Print the database file path |
| `lisbon-server install-service [--enable] [--port N] [--config-dir DIR]` | Install it as a user service (see below) |
| `lisbon-server uninstall-service [--apply]` | Remove the user service (dry run without `--apply`) |

Settings live in `config.json` in the config directory (default `~/.config/lisbon`): `token`, `port`, `dbPath`.

- Port: 27183 by default (a high, unprivileged port outside Linux's ephemeral range). Change it with `--port N` or `port` in `config.json`, and use the same port in the extension settings.
- Database file: `~/.local/share/lisbon/lisbon.db` on Linux, `~/Library/Application Support/Lisbon/lisbon.db` on macOS. With a non-default `--config-dir`, the default is `lisbon.db` inside that directory. Change it from the extension settings (see below) or with `dbPath` (absolute path) in `config.json`.

### 2. The extension

Chrome or Chromium:

```sh
npm run build:chrome
```

Open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and select `dist/chrome`.

Firefox (128 or newer):

```sh
npm run build:firefox
```

Open `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on…" and select `dist/firefox/manifest.json`. A temporary add-on is removed when Firefox quits. The build is not signed, so a permanent install needs a Firefox edition that accepts unsigned add-ons (Developer Edition, Nightly or ESR with `xpinstall.signatures.required` set to `false`) or your own signing.

Incognito and private windows are never tracked.

### 3. Connect them

Open the extension's settings (the "Settings" link on the dashboard, or the extension's options page). Run `lisbon-server token`, paste the output into Token, and choose Save. The page then shows "Connected to Lisbon server" and the current database file. Do this once in each browser.

If you run the server on another port, enter that URL (for example `http://127.0.0.1:27190`) before saving. The browser then asks for permission to reach it: accept the prompt, or the settings are not saved. Firefox asks for all ports of `127.0.0.1` at once, because its permission patterns cannot name a port.

When the server is not running or the token is wrong, the popup, dashboard and settings pages show a banner saying what to do. Tracking continues while the server is down: events are kept in the browser (up to 5000 entries, about 4 MB, oldest dropped first) and sent when the server is back.

### Change the database file

In Settings, under "Database file", enter an absolute path ending in `.db` in a folder that exists, choose Change, and confirm. The server opens the file (creating it if needed) and records everything there from then on. Visits and reminders still running are ended in the old file at the moment of the switch and continue in the new one (each browser notices the switch and re-opens its current visit there). The old file is never moved, copied or deleted; its history shows again if you switch back to it. To back up or copy a database, stop the server first and copy the `.db` file together with its `.db-wal` file: recent data may live only in the WAL. The server refuses a path that is not absolute, whose folder does not exist or is not writable, or that points at an existing file that is not a SQLite/Turso database or that holds another application's tables.

### Run the server as a service

```sh
lisbon-server install-service [--enable] [--port N] [--config-dir DIR]
lisbon-server uninstall-service [--apply]
```

`install-service` writes `~/.config/systemd/user/lisbon.service` (Linux) or `~/Library/LaunchAgents/ch.lisbon.server.plist` (macOS) and prints the exact commands to enable it (`systemctl --user daemon-reload && systemctl --user enable --now lisbon.service`, or `launchctl bootstrap gui/$UID <plist>`). It only runs them when you pass `--enable`. Re-running it with unchanged settings changes nothing; if the file changes, the old one is kept as `<file>.bak.<UTC timestamp>`. `uninstall-service` without `--apply` is a dry run: it changes nothing and prints the ordered commands (stop and disable, remove the file, reload). With `--apply` it runs them. Other platforms (Windows) are not supported by these commands: start the server yourself, for example from a login script.

A systemd user service runs only while you are logged in unless lingering is on: `loginctl enable-linger $USER`. Read its logs with `journalctl --user -u lisbon` (on macOS see the `logs` folder in the config directory). The service records the absolute path of the built file and of the Node binary: if you move the repository or switch Node versions, re-run `install-service`.

### Upgrading from 0.1.x (Chrome)

Lisbon 0.1 kept its history inside Chrome. To bring it over:

1. Build 0.2.0 into the same folder you loaded before (`dist/chrome`), then choose Reload on the Lisbon card in `chrome://extensions`. An unpacked extension's identity, and so its old data, is tied to the folder: loading it from a different folder starts empty and cannot see the old data.
2. Start the server and connect the extension (above).
3. In Settings, under "Old data in this browser", choose "Import this browser's old data". Rows already on the server are skipped, so importing twice is safe. Sessions that were still open when Chrome last quit (no end time) are not imported; the result says how many.
4. Afterwards you can delete the old copy with "Delete old data from this browser…". This cannot be undone, and is offered only after a successful import.

## Development

| Command | What it does |
|---|---|
| `npm ci` | Install exact dependencies |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build:chrome` | Build the Chrome extension to `dist/chrome` |
| `npm run build:firefox` | Build the Firefox extension to `dist/firefox` |
| `npm run build:server` | Bundle the server to `dist/server/lisbon-server.mjs` |
| `npm run server` | Build the server, then run `serve` |

The version lives in `package.json` (reported by the server's `/health`) and in `manifests/chrome.json` and `manifests/firefox.json`; change all three together. Smoke-test records: `docs/SMOKE.md` (0.1.x, Chrome only) and `docs/SMOKE-shared.md` (0.2.0, Chrome and Firefox with the server). Design and plans are in `docs/superpowers/`.

## Security

The server is the only thing that can read or write the history, so access to it is guarded:

- It listens on `127.0.0.1` only, never on other interfaces. There is no TLS because traffic never leaves the machine.
- The token is the real gate. Every request needs it: 32 random bytes (64 hex characters) generated on first start and stored in `config.json` with mode 0600, compared in constant time.
- Requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` are refused (DNS rebinding). Requests that carry an `Origin` header are refused unless it is a `chrome-extension://` or `moz-extension://` origin, which keeps web pages out. Requests without an `Origin` (local programs such as `curl`) are accepted when they carry the token.
- There is no SQL over HTTP: the server accepts a fixed list of typed operations with validated arguments and a 1 MiB body limit.
- The extension can reach only `http://127.0.0.1:27183` unless you grant another local port in Settings.
- The files are private to your user: `serve` runs with umask 077, the data directory is created with mode 0700, and the database and its `-wal`/`-shm` files are set to 0600.

What this does not protect against: any program running as your user can read `config.json` (and the database file) and so use the server. A database file created by an older build may have looser permissions until the server opens it again. Treat the token like a password. To change it, stop the server, replace `token` in `config.json` with 64 new hex characters (for example from `openssl rand -hex 32`), start the server again and paste the new token into each browser.

## Architecture

- `src/background`: the service worker. Listens to tabs, windows, idle and alarms, feeds the tracker and reminder state machines (`src/core`), and raises desktop notifications. A 30 s heartbeat alarm persists progress; a 1 min alarm ticks reminders.
- `server/`: the local Lisbon server (Node, native Turso `@tursodatabase/database`), the single writer of the database file, reached over HTTP RPC on 127.0.0.1 with a token.
- `src/ui`: the popup, dashboard and settings pages (Preact, uPlot). They read from the server and send messages to the background; they never write the offline buffer.
- `src/core/store`: the RPC client with its offline buffer, settings, and the one-time import of the Lisbon 0.1 in-browser database (`import.ts`, read with the small SQLite-format reader in `legacy-sqlite.ts`; Chrome only, from the settings page).
- `src/core/db`: schema and queries, used by the server.

## Privacy

History is stored only in the database file on your machine (see "Change the database file"). The extension talks only to the Lisbon server on `127.0.0.1`; neither the extension nor the server sends anything anywhere else, and there is no telemetry.

## Known limitations

- A cancelled reminder is shown as "Not achieved" in history (no separate cancelled state yet).
- The dashboard has no previous-period navigation; ranges are always relative to now.
- If the service worker is killed, up to about 30 s of tracked time can be lost (sessions are closed at the last heartbeat).
- The dashboard merges all browsers; there is no per-browser filter.
- When a page's title changes while you are on it (for example a title that arrives after the page is shown), the time is split into two visits of the same link. Totals are unaffected.
- Reminders run per browser: a reminder started in Chrome does not see time spent in Firefox.
- After the database file is switched, each browser notices within about a minute (its next write or status check). Time on the current page in between is not counted in either file.
- Rare races: switching while writes are buffered offline, or switching twice in quick succession, can leave a spurious "Not achieved" reminder or count a few seconds twice.
- The server checks for another application's database only when you switch from Settings; a `dbPath` edited by hand in `config.json` is opened as is at startup.
- Not verified: real desktop notifications, idle/lock transitions, private windows, branded Google Chrome, a permanent (signed) Firefox install, the macOS launchd service, Windows, and keyboard/contrast accessibility audits.
