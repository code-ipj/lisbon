# Changelog

All notable changes to Lisbon are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-11-22

First Chrome release.

### Added
- Popup (start and cancel an attention reminder) and dashboard (day/week/month ranges, per-domain table with filter and sort, top-domain and timeline charts, reminder history) with light, dark and system themes.
- `npm run build:chrome` and `npm run build:firefox`; smoke-test record in `docs/SMOKE.md`; README with install and architecture notes.

### Known issues
- Firefox build is emitted but non-functional (database cannot open; see Unreleased known issues and README). Chrome ships first.
- A cancelled reminder is shown as "Missed".
- No previous-period navigation on the dashboard.
- Up to about 30 s of tracked time can be lost when the service worker is killed.

## [Unreleased]

### Added
- Design doc (`docs/superpowers/specs/2026-11-22-lisbon-design.md`) and implementation plan (`docs/superpowers/plans/2026-11-22-lisbon.md`).
- Project scaffold (TypeScript, Vitest, uPlot for charts) and an `openDb` wrapper around Turso `@tursodatabase/database-wasm` 0.8.4.
- Database schema with queries for sessions and reminders, using atomic `INSERT ... RETURNING` ids and half-open time ranges.
- Tracker state machine that counts time only for the focused tab while the user is not idle, with gap handling and crash recovery.

### Planned
- Attention reminders with goals and desktop notifications.
- Per-domain stats with day, week and month ranges, filter and sort.
- Background and offscreen-document wiring so one worker owns the database.
- Dashboard with charts, reminder history and a popup; light and dark themes.
- Chrome and Firefox builds.
- Wiring: Chrome service worker (`src/background`) handles tabs, windows, idle, alarms (30 s heartbeat, 1 min reminder tick) and notifications; the Turso database is owned solely by the Chrome offscreen document (`src/offscreen`) and reached through a queueing message client (`src/core/db/client.ts`, `owner.ts`, `messages.ts`).
- Crash/restart recovery: sessions left open (`end_ts IS NULL`, new `openSessions` query) are closed at the last persisted heartbeat; the active reminder is persisted and restored.
- `npm run build:chrome` and `npm run build:firefox` emit loadable extensions to `dist/chrome` and `dist/firefox` (popup/dashboard are stubs until Task 7).
- Reminders accept `accumulatedMs` to resume after a background restart.

### Known issues
- Firefox: `@tursodatabase/database-wasm` 0.8.4 needs cross-origin isolation (shared WebAssembly memory); Firefox extension pages cannot be isolated, so the database fails to open in the Firefox build (`DataCloneError: The WebAssembly.Memory object cannot be serialized`).
