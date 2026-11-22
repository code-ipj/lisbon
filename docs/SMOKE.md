# Smoke test: dist/chrome

Run on 2026-11-22 against `npm run build:chrome` output (commit-time tree), in snap Chromium 156.0.8078.47
(`/snap/bin/chromium --headless=new --load-extension=dist/chrome`, fresh profile directory, driven over the
Chrome DevTools Protocol; branded google-chrome ignores `--load-extension`). A local HTTP server on
`localhost:8765` provided a trackable page.

## Static checks (from a clean `rm -rf node_modules dist`)

| Check | Result |
|---|---|
| `npm ci` | pass, 0 vulnerabilities |
| `npm test` | pass: 133 passed, 1 skipped (pre-existing Sao_Paulo placeholder) |
| `npm run typecheck` | pass |
| `npm run build:chrome` / `build:firefox` | pass |
| Every path in `dist/chrome/manifest.json` exists (background.js, popup.html, dashboard.html, icons 48/128) | pass |
| Same for `dist/firefox/manifest.json` | pass |
| Every script/stylesheet/modulepreload referenced by the built HTML pages exists in `dist/chrome` | pass |
| `offscreen.html` (created at runtime, not in the manifest) is present | pass |

## Browser checklist (Chrome)

| # | Step | Result |
|---|---|---|
| 1 | Extension loads from `dist/chrome`; service worker and offscreen document appear as targets; no uncaught exceptions in the popup/dashboard pages | pass |
| 2 | Open a real http tab (`localhost:8765`) and keep it focused ~45 s: a session is recorded | pass |
| 3 | Dashboard shows it (`localhost`, 44 s, 1 visit, total 44 s) | pass |
| 4 | Popup: pick "A link", enter the URL and a 5 min goal, Start: "Reminder running" card shows `0s of 5m` | pass |
| 5 | Popup: Cancel reminder: form returns | pass |
| 6 | Close the browser, relaunch with the same profile: dashboard still shows the `localhost` session (44 s) and the cancelled reminder | pass |
| 7 | Cancelled reminder appears in history as "Not achieved" | observed; known limitation (see README) |

## Not verified

- Real desktop notifications (headless), idle/lock transitions, window blur/refocus, private windows, branded Google Chrome, a long (hours) run.
- Visit count after restart was 2 for the same domain with an unchanged time total. Root cause: `seedFromBrowser` opened a session via `onTabActivated` before applying blur/idle state, creating a few-ms fake visit on every service-worker start. Fixed by `tracker.seed(tab, {focused, idle})`, which sets state without opening a session (unit-tested); not re-run in the browser.
- Firefox: the build is emitted but the database cannot open there (see README); not smoke-tested beyond the static checks.

## Notes

- Snap Chromium has a private `/tmp`: a profile path reused across runs may silently contain old data. Use a new directory name for a truly fresh profile.
- After the run, one earlier Chromium process tree (from a first, discarded run whose profile held stale data) could not be signalled (`kill: Permission denied`, snap confinement). Later runs exited cleanly via `Browser.close`.

## 0.1.1 re-check (2026-11-22, snap Chromium 156, CDP, same method)

- Tab-switch drop reproduced on the 0.1.0 build: after opening and closing a second window, `windows.onFocusChanged` delivered `-1` while `windows.getAll()` still reported the window as focused; the next three `tabs.update(active)` switches produced no new session rows. With the fix, the same sequence records a session per switch (4 of 4 fresh-profile runs).
- A 340 ms focus of a tab produced a stored session and appeared in the open dashboard without a reload.
- Dashboard: filter text, scroll position and chart elements survived two automatic refreshes.
- Not verified: real window-manager focus behaviour on Linux desktops (headless/Xvfb only), idle/lock transitions.
