# Changelog

All notable changes to Lisbon are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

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
