# Lisbon: design

## Intent
A Chrome and Firefox extension that tracks time spent per tab and link, with an attention reminder: the user picks a tab or link to focus on, sets a goal duration, and is notified on the desktop when away from it longer than a chosen limit.

## Goals
- Track active time per tab, URL and domain (focused tab, user not idle).
- Attention reminder: choose a tab or link, a goal duration, and an away threshold (presets 10 and 30 min, or custom). Desktop notification when away past the threshold.
- Dashboard: past reminders with achieved or not; activity per domain; filter, sort; daily, weekly, monthly ranges; charts.
- Light and dark themes (follows system, manual override).
- Storage in Turso (`@tursodatabase/database-wasm`, pinned to 0.8.4, verify on install).

## Non-goals
- Cloud sync, accounts, telemetry. All data stays local.

## Constraints
- Turso WASM runs in a Web Worker on OPFS and locks the file to one worker, so exactly one worker owns the database.
- Chrome MV3 service workers cannot host it: use an offscreen document that spawns the worker. Firefox uses the background page.
- v0.8.4 is unverified and the package is beta; fall back is to report back rather than silently swap databases.

## Approach (chosen)
Single DB owner with message passing. Background script records focus and idle events and sends writes to the owner; dashboard and popup query via messages. Rejected: per-context DB access (blocked by the lock) and chrome.storage as primary store (not what was asked).

## Decisions
- TypeScript, Vite, Preact, a small chart library; shared core with thin Chrome and Firefox builds.
- Time counts only while the tab is focused and the user is not idle.
- Reminder logic runs in the background using alarms and notifications.

## Left to the builder
Schema details, chart library choice, UI layout, build tooling specifics.
