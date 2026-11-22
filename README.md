# Lisbon

A browser extension that tracks how long you spend on each tab and domain, and nudges you with attention reminders. All data stays on your machine.

Status: Chrome (Chromium, Manifest V3) works. Firefox is blocked, see below.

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

## Install (Chrome)

```
npm ci
npm run build:chrome
```

Then open `chrome://extensions`, enable Developer mode, choose "Load unpacked" and select `dist/chrome`. Incognito windows are never tracked.

## Development

| Command | What it does |
|---|---|
| `npm ci` | Install exact dependencies |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build:chrome` | Build to `dist/chrome` |
| `npm run build:server` | Bundle the local server to `dist/server/lisbon-server.mjs` |
| `npm run build:firefox` | Build to `dist/firefox` (non-functional, see below) |

Smoke-test notes and results are in `docs/SMOKE.md`; design and plan are in `docs/superpowers/`.

## Server

An optional local server that stores Lisbon data in a Turso database file on your machine, so it can be shared outside a single browser profile. It is a plain Node.js program (Node 22 or newer) that listens on loopback only. Wiring the extension to it, including a settings page, is coming in 0.2.0; until then the server runs on its own.

```sh
npm ci
npm run build:server                          # bundles to dist/server/lisbon-server.mjs
node dist/server/lisbon-server.mjs serve      # or: npm run server (builds, then serves)
node dist/server/lisbon-server.mjs token      # print the access token
node dist/server/lisbon-server.mjs path       # print the database file path
```

The bundle keeps `@tursodatabase/database` and its native platform packages external, so the repo's `node_modules` must stay present next to `dist/`.

Options for `serve`: `--port N` (1024-65535) and `--config-dir DIR`. Settings live in `config.json` inside the config directory (default `~/.config/lisbon`).

- Default port: 27183, chosen as a high, unprivileged port that is unlikely to clash with common services. Change it with `--port N` or by editing `port` in `config.json`; the extension must use the same port.
- Default database path: `~/.local/share/lisbon/lisbon.db` on Linux, `~/Library/Application Support/Lisbon/lisbon.db` on macOS. Change it with `dbPath` (absolute path) in `config.json`.
- Security: the server binds to `127.0.0.1` only and every request needs the secret token (a 64-hex string generated on first start, stored in `config.json` with mode 0600). Anything that can read that file or reach the loopback port as your user can use the data; there is no TLS because traffic never leaves the machine.

### Run as a service

```sh
node dist/server/lisbon-server.mjs install-service [--enable] [--port N] [--config-dir DIR]
node dist/server/lisbon-server.mjs uninstall-service [--apply]
```

`install-service` writes `~/.config/systemd/user/lisbon.service` (Linux) or `~/Library/LaunchAgents/ch.lisbon.server.plist` (macOS), keeps any previous file as `.bak`, and prints the exact commands to enable it (`systemctl --user daemon-reload && systemctl --user enable --now lisbon.service`, or `launchctl bootstrap gui/$UID <plist>`). It only runs them when you pass `--enable`. `uninstall-service` without `--apply` is a dry run: it changes nothing and prints the ordered commands (stop and disable, remove the file, reload). With `--apply` it runs them. Other platforms are not supported by these commands: start the server manually.

A systemd user service runs only while you are logged in unless lingering is on: `loginctl enable-linger $USER`. Read its logs with `journalctl --user -u lisbon` (on macOS see the `logs` folder in the config directory). Re-running `install-service` with unchanged settings changes nothing; if the file changes, the old one is kept as `<file>.bak.<UTC timestamp>`.

The service records the absolute path of the built file and of the Node binary. If you move the repository, rebuild, or switch Node versions, re-run `install-service`.

## Architecture

- `src/background`: the service worker. Listens to tabs, windows, idle and alarms, feeds the tracker and reminder state machines (`src/core`), and raises desktop notifications. A 30 s heartbeat alarm persists progress; a 1 min alarm ticks reminders.
- `src/offscreen`: an offscreen document that is the single owner of the database. The database is Turso (`@tursodatabase/database-wasm` 0.8.4) on OPFS.
- `src/ui`: the popup and dashboard (Preact, uPlot). They never open the database; they send messages.
- `src/core/db`: a queueing client plus an owner-side handler. Requests are messages (`target: 'lisbon-db'`); the client queues until the owner is ready and retries.

Why a single DB owner: the WASM database holds an exclusive OPFS file and a service worker is killed after ~30 s idle, while pages open and close at will. One long-lived document owning the database, reached by message passing, avoids concurrent writers and lets the worker die and wake without losing the connection.

## Privacy

Everything is stored locally in the browser's origin-private file system. Nothing is sent anywhere; the extension makes no network requests.

## Firefox status: blocked

`npm run build:firefox` emits an extension, but it cannot store data. Turso's WASM build needs shared WebAssembly memory (`SharedArrayBuffer`), which requires cross-origin isolation (COOP/COEP). Firefox extension pages cannot be isolated (the manifest keys are ignored), so opening the database fails with `DataCloneError: The WebAssembly.Memory object cannot be serialized`. The same bundle works in Firefox when served from `localhost` with COOP/COEP headers, so the library is fine; the extension environment is the problem.

Decision: ship Chrome first, keep Turso only, no database swap.

What would unblock it: a Turso WASM build that does not need shared memory (upstream), Firefox allowing cross-origin isolation for extension pages, or a different storage backend for Firefox (a deliberate change to the design).

## Known limitations

- A cancelled reminder is shown as "Not achieved" in history (no separate cancelled state yet).
- The dashboard has no previous-period navigation; ranges are always relative to now.
- If the service worker is killed, up to about 30 s of tracked time can be lost (sessions are closed at the last heartbeat).
- Not verified: real desktop notifications, idle/lock transitions, private windows, branded Google Chrome, and keyboard/contrast accessibility audits.
