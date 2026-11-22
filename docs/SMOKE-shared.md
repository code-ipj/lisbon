# Smoke test: shared storage (0.2.0)

Run on 2026-11-22 on Linux against the `feat/shared-storage` tree (HEAD 7e551e6 plus the 0.2.0 version bump).

- Server: `node dist/server/lisbon-server.mjs serve --config-dir <temp>` with Node 26.7.0. `config.json` was written by hand with an explicit `dbPath` in the temp directory. `~/.config/lisbon` and `~/.local/share/lisbon` were checked afterwards and do not exist.
- Chromium: snap Chromium 156.0.8078.47, fresh profiles, `--load-extension=dist/chrome`, driven over the Chrome DevTools Protocol (clicks are real `Input.dispatchMouseEvent`s). Tracking steps ran headless (`--headless=new`). Steps that needed a permission prompt ran headed under `Xvfb :99`, with the prompt answered by XTEST key presses.
- Firefox: snap Firefox 159.0, fresh profile created by the snap's own `firefox.geckodriver`. `dist/firefox` was installed as a temporary add-on through WebDriver (`/moz/addon/install`, `temporary: true`), headless. Extension pages were opened from the chrome context because WebDriver may not navigate to `moz-extension://`. The custom-port permission doorhanger was accepted by clicking its "Allow" button from the chrome context.
- A local `python3 -m http.server` on `127.0.0.1:8765` served trackable pages (`chrome-a.html`, `firefox-a.html`, …), so each browser's rows can be told apart by URL.

## Static checks

| Check | Result |
|---|---|
| `npm ci` | pass, 0 vulnerabilities |
| `npm test` | pass: 22 files, 412 passed, 1 skipped (pre-existing placeholder) |
| `npm run typecheck` | pass |
| `npm run build:chrome`, `build:firefox`, `build:server` | pass |
| Server `/health` after the bump | `{"ok":true,"version":"0.2.0",…}` |

## Checklist

| # | Step | Result |
|---|---|---|
| 1 | Server starts on 127.0.0.1:27183 with the temp config and explicit `dbPath`; `token` and `path` print the configured values; `/health` returns 200 with the token and 401 with a wrong one | pass |
| 2 | Chromium: paste the token in Settings, Save: "Connected to Lisbon server", current database shown | pass |
| 3 | Firefox: same; the temporary add-on had `http://127.0.0.1:27183/*` granted at install (`permissions.getAll`) | pass |
| 4 | Both track a tab: a focused page for about 12 s gives a closed session row with the browser's own `client_id`, and the next tab opens a new one | pass (both) |
| 5 | Dashboard "By link" in Chromium lists the Chromium and Firefox pages, and so does the Firefox dashboard | pass (both) |
| 6 | Stop the server, browse in both: dashboards show "Cannot reach the Lisbon server", and writes go to `lisbon.buffer` (insert with temp id -1, close of -1). Restart the server: within 40 s both buffers are empty (`idMap` -1→10 in Chromium, -1..-3→11..13 in Firefox), the rows are on the server with the right times, and the banner is gone | pass (both) |
| 7 | Wrong token saved in Settings: settings shows "The server rejected this token". The dashboard (both browsers) and the Chromium popup show "The Lisbon server rejected the token". Restoring the token reconnects | pass (both) |
| 8 | Change the database path in Settings (Chromium) to `<temp>/b.db`. The confirmation names both files. After "Switch database", `config.json` has the new `dbPath`, `b.db` is created, and new sessions from both browsers land there (ids restart at 1, the dashboard shows only new rows). `a.db` is untouched and still readable with native Turso (16 sessions from 2 clients) | pass |
| 9 | Firefox has an open session (`firefox-d`, id 8) and Chromium has one (`chrome-d`, id 9). Close Chromium and start it again with the same profile: its own row 9 is closed by recovery, and Firefox's row 8 stays open (`openSessions` for Firefox's client still returns id 8) | pass |
| 10 | Custom port: the server restarted with `--port 27190`. Chromium Settings URL `http://127.0.0.1:27190`, Save: permission prompt. Denied: "Settings not saved … did not allow Lisbon to reach …", nothing saved. Accepted: `http://127.0.0.1:27190/*` granted, connected, and a tracked page lands on the server | pass |
| 11 | Custom port in Firefox: the prompt "Access your data for sites in 127.0.0.1 domains" (pattern `http://127.0.0.1/*`). After Allow, Settings is connected and the buffered writes from while it pointed at the old port were flushed | pass |
| 12 | Legacy import (below) | pass, with the notes below |

## Legacy import from 0.1.1 (Chromium)

1. Built 0.1.1 from `c1fb084` in a scratch worktree and copied `dist/chrome` to a fixed folder, so the unpacked extension id (derived from the path) stays the same across the upgrade. Loaded it in a fresh profile and recorded 3 closed sessions, 1 session that was open when Chromium quit, and 1 cancelled reminder.
2. Real OPFS layout written by Turso WASM 0.8.4, read from the extension's origin with `navigator.storage.getDirectory()`: two plain files at the OPFS root, `lisbon.db` (4096 bytes) and `lisbon.db-wal` (115392 bytes). The main file held only the header page and **all data was in the WAL, never checkpointed**: the case the review asked to check. Native Turso 0.8.4 opening a byte copy of the pair returned 4 sessions and 1 reminder. Session 4 had already been closed by 0.1.1's own recovery, so there was no open legacy row to skip.
3. Replaced the folder with the 0.2.0 build and started Chromium again. The import card appeared ("Old data in this browser"). "Import this browser's old data" reported "Imported 5 rows … Read 5 rows from the old database". The server rows matched the native Turso read exactly (urls, start/end times, reminder goal/away/created/ended/achieved).
4. Reopening Settings and importing again: "Nothing new to import … 5 rows were already on the server and were skipped". The server still had 4 legacy sessions.
5. "Delete old data from this browser…": the confirmation names `lisbon.db` and `lisbon.db-wal` and "(5 rows read)", and says it cannot be undone. After confirming, the OPFS root is empty.

The assumption in `src/core/store/import.ts` (file names `lisbon.db` and `lisbon.db-wal` at the OPFS root, standard SQLite/WAL format) holds for real Turso WASM 0.8.4 data.

Upgrade path caveat found here (harness-specific, documented in the README): Chromium 156 kept running the cached 0.1.1 service worker after the folder was replaced and the browser restarted with `--load-extension`. This happened even with the manifest version changed to 0.2.0: the old `background.js` and chunks that no longer existed on disk were still executing. The new settings page then got no answer from the background ("no response from background"). `chrome.runtime.reload()` on a command-line-loaded extension disables it (`unsupportedDeveloperExtension`). Loading the folder through CDP `Extensions.loadUnpacked` and enabling it registered the new worker. OPFS data survived all of this. A real user upgrades with "Reload" in `chrome://extensions`, which re-registers the worker; that exact click was not exercised.

Behaviour changed after this run (review fix wave, not re-smoked in a browser): a database switch now ends rows still open in the old file at the switch, and closes are scoped to the client and to the database id. Step 8's "a.db untouched" now means "not moved, copied or deleted"; its open rows are ended. Covered by unit tests (`tests/server/switch.test.ts`, `tests/store/rpc-client.test.ts`).

## Observations (not fixed)

- A page whose title arrives after the tab is shown is recorded as two sessions of the same link. Seen in Firefox: an untitled session of about 12 s, then a few-ms "Page firefox-a" session. This is the tracker's pre-existing title-change handling (unchanged by this branch). The By-link view merges them, but the visit count goes up. Listed in README known limitations.
- After a Chromium restart, recovery closed its open row at the last heartbeat, which can be before the session started (`end = max(heartbeat, start)`), so up to 30 s are lost. This is the known limitation.
- When the server switches database files, the old file is not checkpointed: `a.db` stayed 4096 bytes with everything in `a.db-wal`. Native Turso reads the pair correctly. Copying only the `.db` file elsewhere would lose data. Worth a note for people who back up the file.
- The extension's texts say `lisbon-server token`, but no `lisbon-server` command was installed. Fixed afterwards: package.json declares it as a `bin` (`npm link`), and the README explains both ways.

## Not verified

- Real desktop notifications, idle/lock transitions, and window-manager focus behaviour. Headless and Xvfb were used; under Xvfb without a window manager, 0.1.1 recorded no sessions, so its legacy history was recorded headless.
- The upgrade through the "Reload" button in `chrome://extensions`, and branded Google Chrome.
- A permanent or signed Firefox install. Whether a permanently installed Firefox build gets the default host permission at install (the temporary add-on did).
- `install-service` with a real systemd/launchd run, macOS, Windows.
- Long runs, the buffer caps (5000 entries / 4 MB) in a browser, two browsers writing at high rate.

## Environment notes

- Snap Chromium and Firefox have private `/tmp` directories. The browser profiles under `/tmp` lived in the snaps' private tmp and were removed afterwards with `snap run --shell <snap> -c 'rm -rf …'`.
- Other geckodriver instances were already listening on 4444/4445 and an earlier Chromium was listening on `[::1]:9333`. The Firefox run used a geckodriver on 4461 and the Chromium runs used 9333/9334/9335 on `127.0.0.1`.
