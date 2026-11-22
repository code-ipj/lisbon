# Changelog

All notable changes to Lisbon are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-11-22

Shared storage through a local server; Firefox works.

### Added
- `lisbon-server`, a local Node.js (22+) server that owns the database file (native Turso `@tursodatabase/database` 0.8.4) and is the single writer for every browser. Commands: `serve`, `token`, `path`, `install-service` (systemd user unit on Linux, launchd agent on macOS; prints the commands and runs them only with `--enable`; keeps timestamped backups) and `uninstall-service` (dry run unless `--apply`). Built with `npm run build:server`.
- Security for the server: binds `127.0.0.1` only; bearer token (32 random bytes, `config.json` mode 0600, constant-time compare); `Host` and `Origin` checks (extension origins only); a fixed list of typed RPC methods with validated arguments instead of SQL; body size and request time limits.
- Extension settings page: server URL and token, connection test, current database file, and changing the database file (the old file is never moved or deleted). A custom port asks for the host permission at runtime.
- Connection banners in the popup, dashboard and settings pages for "server not running", "token rejected" and server errors.
- Offline buffer: while the server is unreachable, writes are kept in `chrome.storage.local` (capped at 5000 entries and about 4 MB, oldest dropped) and replayed when it returns. Inserts carry a request id, so a replay after a lost response never creates a duplicate.
- A per-browser `client_id` on sessions and reminders. Crash recovery and orphan-reminder cleanup only touch the starting browser's own rows, so starting Chrome no longer closes Firefox's live session (and the reverse).
- One-time import of the Lisbon 0.1 in-browser database (Chrome, from Settings), with an explicit, separate option to delete the old copy afterwards. Reads the old OPFS files (`lisbon.db` and `lisbon.db-wal`) with a small read-only SQLite reader, including data that was never checkpointed out of the WAL; importing twice adds nothing.
- `docs/SMOKE-shared.md`: Chrome and Firefox smoke test against the server.
- Database switches are safe for live rows: the server ends every open visit and reminder in the old file at the switch; closes carry the browser's `client_id` (only that client's row is touched) and the database id their ids came from (a stale one is refused with 409); each file has a stable id, reported by `/health` and every RPC answer; the extension then forgets ids from the old file and re-opens its current visit and reminder in the new one.
- `lisbon-server` as a package `bin` (`npm link`), and `engines.node >= 22`.

### Changed
- Both extensions store data only through the server. The Chrome offscreen document, the in-browser Turso WASM engine (`@tursodatabase/database-wasm`) and the `offscreen` permission and `wasm-unsafe-eval` CSP are gone.
- Host permissions are limited to `http://127.0.0.1:27183/*`; other local ports are optional permissions.
- Version 0.2.0 for the server and both extensions (the Firefox manifest still said 0.1.0).
- Database files are private: umask 077 for `serve`, data directory 0700, database and WAL files 0600.
- Switching to an existing `.db` that holds another application's tables is refused.
- url, domain and target URL are clipped to 4096 characters in the extension (as titles were), and a 413 answer drops the write instead of retrying it forever. The heartbeat flushes the offline buffer directly.

### Fixed
- Upgrading from 0.1 with a reminder running: its stored id named a row of the old in-browser database; it now gets a new server row instead of completing an unrelated one.
- Firefox: the extension now works. It could not open the in-browser database (no shared WebAssembly memory in extension pages); it now uses the same server code path as Chrome.

### Known issues
- The dashboard merges all browsers; there is no per-browser filter.
- A page whose title changes while it is focused is counted as two visits of the same link (time is unaffected).
- Firefox builds are unsigned: install as a temporary add-on, or use an edition that accepts unsigned add-ons.
- After a database switch each browser notices within about a minute; time on the current page in between is not counted.
- Switching while writes are buffered, or twice in quick succession, can rarely leave a spurious failed reminder or a few seconds counted twice.
- Server startup does not re-check a hand-edited `dbPath` for another application's database (only switches from Settings are checked).
- On filesystems without Unix permissions (vfat, exFAT, CIFS) the database files cannot be made private; the server logs a warning and continues.

## [0.1.1] - 2026-11-22

### Fixed
- Switching to an already-loaded tab did not start or resume its timer. `tabs.onActivated` was compared with a cached "focused window id" that `windows.onFocusChanged` maintains; a spurious `WINDOW_ID_NONE` (reproduced in Chromium) left the cache stale and every later switch was silently dropped. The worker now asks the browser (`windows.get`, `getLastFocused`) whether the window is focused, treats a `NONE` the browser contradicts as spurious, re-checks idle state on activation, and reconciles cached focus and idle state every 20 s so missed events self-heal.
- Short views were hidden: a session that opened and closed within a millisecond was skipped, and durations under one second read "0s". Such sessions now count as visits, and show as "<1s".
- The dashboard loaded once on open, so new sessions only appeared after a reload. It now refreshes every 5 s while visible and when the page becomes visible or focused, without resetting filter, sort or scroll, and without redrawing the charts unless their data changed.

### Added
- "By link" dashboard view next to "By domain": one row per distinct link (URL without `#fragment`) with title, shortened URL (clickable, http/https only), time, visits and last visited; sortable and filterable; the bar chart shows top links. The chosen view is remembered.
- Open (still running) sessions are measured up to now in every table and chart.

### Changed
- Version 0.1.1 for the Chrome build.

## [0.1.0] - 2026-11-22

First Chrome release.

### Added
- Design doc (`docs/superpowers/specs/2026-11-22-lisbon-design.md`) and implementation plan (`docs/superpowers/plans/2026-11-22-lisbon.md`).
- Project scaffold (TypeScript, Vitest, Vite, uPlot) and an `openDb` wrapper around Turso `@tursodatabase/database-wasm` 0.8.4.
- Database schema with queries for sessions and reminders, using atomic `INSERT ... RETURNING` ids and half-open time ranges.
- Tracker state machine that counts time only for the focused tab while the user is not idle, with gap handling, crash recovery and a `seed` for startup state.
- Attention reminders with goals, away notifications and completion on goal or target close; restorable after a background restart.
- Per-domain stats with day, week and month ranges, filter and sort (DST-correct buckets).
- Wiring: Chrome service worker (`src/background`) handles tabs, windows, idle, alarms (30 s heartbeat, 1 min reminder tick) and notifications; the Turso database is owned solely by the Chrome offscreen document (`src/offscreen`) and reached through a queueing message client (`src/core/db/client.ts`) that gives up with a clear error after about 5 s.
- Crash/restart recovery: sessions left open are closed at the last persisted heartbeat; the active reminder is persisted and restored; orphaned open reminder rows are closed as not achieved.
- Popup (start and cancel an attention reminder) and dashboard (day/week/month ranges, per-domain table with filter and sort, top-domain and timeline charts, reminder history) with light, dark and system themes.
- `npm run build:chrome` and `npm run build:firefox`; smoke-test record in `docs/SMOKE.md`; README with install and architecture notes.

### Known issues
- Firefox build is emitted but non-functional: `@tursodatabase/database-wasm` 0.8.4 needs cross-origin isolation (shared WebAssembly memory) which Firefox extension pages cannot have (`DataCloneError: The WebAssembly.Memory object cannot be serialized`). Chrome ships first.
- A cancelled reminder is shown as "Not achieved".
- No previous-period navigation on the dashboard.
- Up to about 30 s of tracked time can be lost when the service worker is killed.
