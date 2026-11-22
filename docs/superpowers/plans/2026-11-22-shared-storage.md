# Shared Storage (Local Server) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Chrome and Firefox extensions share one Turso database file, owned by a local Node server whose database path is set from the extension settings.

**Architecture:** `server/` (Node, `@tursodatabase/database` 0.8.4 native) owns the file and exposes a token-protected, whitelisted RPC over `127.0.0.1:27183`. The extension replaces its in-browser DB (offscreen + WASM + raw-SQL messages) with an RPC `Store` client that has an offline buffer. Rows carry a `client_id` so each browser recovers only its own open rows.

**Tech Stack:** TypeScript, Node 22+, `node:http`, esbuild (server bundle), Vitest, existing Vite/Preact extension.

**Spec:** `docs/superpowers/specs/2026-11-22-shared-storage-design.md`

## Global Constraints

- Server binds `127.0.0.1` only, default port `27183`, port configurable.
- Every request needs `Authorization: Bearer <token>` (32 random bytes, hex), constant-time compare; token file `~/.config/lisbon/config.json` mode `0600`.
- Reject `Host` not in `127.0.0.1:<port>` / `localhost:<port>`; reject any `Origin` that does not start with `chrome-extension://` or `moz-extension://`; CORS answered only for those origins.
- No raw SQL over HTTP: whitelisted methods only; request body limit 1 MiB.
- DB path change: absolute path, parent exists and is writable, name ends `.db`, never overwrites a non-Turso file, leaves the old file untouched.
- `@tursodatabase/database` exact-pinned `0.8.4`; remove `@tursodatabase/database-wasm` from the extension once Task 7 ships.
- Manifests: `host_permissions` only `http://127.0.0.1:27183/*`; no `offscreen`, no `wasm-unsafe-eval` (after Task 7); Firefox must load and work.
- Tracker, reminders and stats logic unchanged; all existing tests that still apply keep passing.
- No telemetry; the only network calls are to the configured local server.

## Review Focus

- DNS rebinding / hostile web page: wrong `Host`, web `Origin`, missing or wrong token, oversized body must all be refused, with tests.
- Two browsers at once: Chrome starting must not close Firefox's open sessions or reminders (per-`client_id` recovery), with a test using two client ids.
- Server down at startup, mid-session, or restarted: events buffered, flushed in order exactly once, temp ids resolved to real ids, buffer capped; nothing thrown into the tracker.
- Database path switch: invalid, relative, unwritable, non-Turso file, and a request arriving during the switch must fail safely or wait, never corrupt.
- Wrong or missing token in the extension: clear error state in popup and dashboard, no endless retry loop.

## File Structure

- `server/config.ts`, `server/db.ts`, `server/store.ts`, `server/http.ts`, `server/main.ts`, `server/service.ts`; tests in `tests/server/`.
- `src/core/store/types.ts`, `rpc-client.ts`, `buffer.ts`, `settings.ts`; tests in `tests/store/`.
- Modified: `src/background/index.ts`, `src/ui/data.ts`, `src/ui/dashboard/App.tsx`, `src/ui/popup/App.tsx`, `src/core/db/queries.ts`, `src/core/db/schema.ts`, `src/core/types.ts`, `manifests/*.json`, `vite.config.ts`, `package.json`.
- New: `src/pages/settings.html`, `src/ui/settings/*`.
- Deleted in Task 7: `src/offscreen/*`, `src/pages/offscreen.html`, `src/background/db-access.ts`, `firefox-owner.ts`, `src/core/db/{client,owner,messages,db-worker}.ts`.

---

### Task 1: Server store, config, Node database

**Files:** Create `src/core/store/types.ts` (the single `Store` interface), `server/config.ts`, `server/db.ts`, `server/store.ts`, `tests/server/store.test.ts`, `tests/server/config.test.ts`; Modify `src/core/db/queries.ts`, `src/core/db/schema.ts`, `src/core/types.ts`, `package.json` (add `@tursodatabase/database` as a dependency, exact).

**Interfaces:**
- Produces `Session.clientId?: string`, `Reminder.clientId?: string`; table columns `client_id TEXT` on `sessions` and `reminders` (in CREATE; plus guarded `ALTER TABLE ... ADD COLUMN` when an older file lacks it).
- `openSessions(db, clientId: string): Promise<{id:number;startTs:number}[]>` (own rows only); `openReminders(db, clientId: string): Promise<Reminder[]>` (own rows with `ended_ts IS NULL`).
- `defaultConfigDir(platform, home): string`, `defaultDbPath(platform, home): string` (Linux `~/.local/share/lisbon/lisbon.db`, macOS `~/Library/Application Support/Lisbon/lisbon.db`), `loadConfig(dir): Promise<Config>` creating token and defaults on first run, file mode `0600`; `Config = {token:string; port:number; dbPath:string}`.
- `openNodeDb(path: string): Promise<Db & {close():Promise<void>}>`, `createStore(opts:{configDir:string}): Promise<Store>` where `Store` is defined in `src/core/store/types.ts`: `insertSession(s)`, `closeSession(id,endTs)`, `sessionsInRange(from,to)`, `insertReminder(r)`, `completeReminder(id,achieved,focusedMs,endedTs?)`, `listReminders()`, `openSessions(clientId)`, `openReminders(clientId)`, plus server-only `getDbPath()`, `setDbPath(path)`.

- [ ] Step 1: Failing tests: queries respect `clientId` (two clients; `openSessions('a')` never returns client `b` rows); `loadConfig` creates a 64-hex token with mode 0600 and reuses it on the second call; `setDbPath` rejects relative paths, missing parent, non-`.db` names and an existing non-Turso file, and switching leaves the old file intact and data in the new file; writes through `store` are serialized (50 concurrent `insertSession` return distinct ids).
- [ ] Step 2: Run `npx vitest run tests/server` → FAIL.
- [ ] Step 3: Implement `openNodeDb` (native `connect` from `@tursodatabase/database`, same `Db` shape and statement-closing as the wasm wrapper), `createStore` with a single promise queue and path-switch lock, config and path helpers; update schema/queries/types.
- [ ] Step 4: Run full suite, `npx tsc --noEmit` → PASS.
- [ ] Step 5: Commit.

### Task 2: HTTP server, security, RPC, CLI entry

**Files:** Create `server/http.ts`, `server/main.ts`, `tests/server/http.test.ts`

**Interfaces:**
- Consumes `Store`, `Config` from Task 1.
- Produces `createHttpServer(store: Store, cfg: {token:string; port:number}): http.Server`; routes `GET /health` → `{ok:true, version:string, dbPath:string}`, `POST /rpc` `{method:string,args:unknown[]}` → `{ok:true,result:unknown} | {ok:false,error:string}` with whitelist `insertSession, closeSession, sessionsInRange, insertReminder, completeReminder, listReminders, openSessions, openReminders`, `GET /config` → `{dbPath}`, `POST /config` `{dbPath}`; `OPTIONS` preflight for extension origins. CLI in `server/main.ts`: `lisbon-server serve [--port N]`, `token` (prints token), `path` (prints db path).

- [ ] Step 1: Failing tests (real server on port 0 with `fetch`): missing/wrong token → 401; right token → 200; `Host: evil.com` → 403; `Origin: https://evil.com` → 403; `Origin: chrome-extension://abc` accepted and preflight returns CORS headers only for it; unknown RPC method → 400; body over 1 MiB → 413; argument validation errors → `{ok:false}` never a stack trace; `/config` POST with a bad path → 400 and the DB keeps working.
- [ ] Step 2: Run `npx vitest run tests/server/http.test.ts` → FAIL.
- [ ] Step 3: Implement with `node:http`, constant-time token compare (`crypto.timingSafeEqual`), explicit argument validators per method, bind `127.0.0.1`.
- [ ] Step 4: Run the full suite → PASS; manual: start the server in the repo with a temp config dir and `curl` health with and without token.
- [ ] Step 5: Commit.

### Task 3: Server build and service installation

**Files:** Create `server/service.ts`, `tests/server/service.test.ts`, `scripts/build-server.mjs`; Modify `package.json` (esbuild exact-pinned devDependency; scripts `build:server`, `server`), `README.md` (server section).

**Interfaces:** Produces `systemdUnit(opts:{nodePath:string;entry:string;configDir:string}): string`, `launchdPlist(opts): string`; CLI `lisbon-server install-service [--enable]` writes `~/.config/systemd/user/lisbon.service` (Linux) or `~/Library/LaunchAgents/ch.lisbon.server.plist` (macOS) and prints the exact enable commands; with `--enable` it runs them. `npm run build:server` bundles `server/main.ts` to `dist/server/lisbon-server.mjs` (native dependency external).

- [ ] Step 1: Failing tests: unit text contains absolute `ExecStart`, `Restart=on-failure`, `WantedBy=default.target`; plist valid XML with `KeepAlive`; no user home hard-coded (all paths injected).
- [ ] Step 2: Run → FAIL. Step 3: Implement and wire scripts. Step 4: `npm run build:server && node dist/server/lisbon-server.mjs path` prints a path; tests PASS.
- [ ] Step 5: Commit. (Do not enable any real service during development.)

### Task 4: Extension store client, offline buffer, settings

**Files:** Create `src/core/store/rpc-client.ts`, `src/core/store/buffer.ts`, `src/core/store/settings.ts`, `tests/store/rpc-client.test.ts`, `tests/store/buffer.test.ts`

**Interfaces:**
- Consumes `Store` from `src/core/store/types.ts`.
- Produces `createRpcStore(opts:{getSettings():Promise<{url:string;token:string}>; fetch?:typeof fetch; buffer:Buffer}): Store & {status(): Promise<ConnectionStatus>}` where `ConnectionStatus = 'ok'|'unreachable'|'unauthorized'|'unconfigured'`; `createBuffer(storage:{get(k):Promise<any>;set(k,v):Promise<void>}, cap=5000)`; `getSettings()/setSettings()` over `chrome.storage.local` with `clientId` generated once (`crypto.randomUUID()`), defaults `url=http://127.0.0.1:27183`, `token=''`.
- Offline rule: only writes buffer (`insertSession` returns a negative temp id, `closeSession`, `insertReminder`, `completeReminder`); reads throw a typed `StoreUnavailableError`. `flush()` replays in order, maps temp ids to real ids in later entries, retries with backoff, never replays an entry twice (entries removed only after server `ok`), drops oldest beyond `cap`.

- [ ] Step 1: Failing tests (fake `fetch`): ok path; 401 → status `unauthorized` and writes not buffered forever? (they are buffered, but no tight retry loop: backoff 1s→60s); network error buffers; reconnect flushes in order with temp-id substitution (`insertSession(tmp -1)` then `closeSession(-1,…)` become real ids); cap drops oldest; buffer survives a new instance (persisted); concurrent flush calls run once.
- [ ] Step 2: Run `npx vitest run tests/store` → FAIL. Step 3: Implement. Step 4: PASS. Step 5: Commit.

### Task 5: Background wiring, manifests, build

**Files:** Modify `src/background/index.ts`, `src/background/api.ts`, `manifests/chrome.json`, `manifests/firefox.json`, `vite.config.ts`; Test `tests/background/*` as needed.

**Interfaces:** Consumes `createRpcStore`; background gets `store` instead of `db` + queries; recovery uses `store.openSessions(clientId)` and orphan cleanup uses `store.openReminders(clientId)`; popup/dashboard reach data through the same RPC client directly (Task 6). Manifests add `host_permissions: ["http://127.0.0.1:27183/*"]`; Chrome and Firefox both use the same background code path (no `__TARGET__` DB branch); offscreen entry removed from the Vite config; keep `wasm-unsafe-eval` and the old files until Task 7 so the import can read the legacy DB.

- [ ] Step 1: Failing test: extracted pure helper `recoverOwn(store, clientId, lastHeartbeat)` closes only own open sessions and own orphan reminders (two client ids in a fake store).
- [ ] Step 2: Run → FAIL. Step 3: Replace DB usage in `index.ts`; add `clientId` to opened sessions/reminders; background answers `status` for the UI. Step 4: `npm test`, typecheck, `build:chrome`, `build:firefox` pass; manual in Chromium against a temp-config server: a tab produces a row in the server DB.
- [ ] Step 5: Commit.

### Task 6: UI wiring, settings page, connection states

**Files:** Modify `src/ui/data.ts`, `src/ui/dashboard/App.tsx`, `src/ui/popup/App.tsx`, `manifests/*.json` (`options_ui` → `settings.html`); Create `src/pages/settings.html`, `src/ui/settings/App.tsx`, `src/ui/settings/main.tsx`, `src/ui/settings/state.ts`, `tests/ui/settings.test.tsx`

**Interfaces:** Settings page fields: server URL, token (password input, never logged), "Test connection" (calls `/health`, shows version and current database path), "Database path" input with "Change" (confirm dialog text explains the old file is left untouched), and requests `chrome.permissions.request` for a custom origin when the port differs from the default. Dashboard and popup show a banner for `unreachable`/`unauthorized`/`unconfigured` with a link to settings and the exact command (`lisbon-server token`).

- [ ] Step 1: Failing component tests: settings save + test-connection success/failure texts; banner per status; path change calls `POST /config` after confirm and shows server error text on 400; token field is `type=password`.
- [ ] Step 2: Run → FAIL. Step 3: Implement. Step 4: PASS; screenshots of settings (light and dark) and a banner state in Chromium, viewed.
- [ ] Step 5: Commit.

### Task 7: Import legacy Chrome data, remove old storage

**Files:** Modify `src/ui/settings/*`; Create `src/core/store/import.ts`, `tests/store/import.test.ts`; Delete the files listed in File Structure; Modify `package.json`, manifests (drop `offscreen`, `wasm-unsafe-eval`).

**Interfaces:** Server RPC `importRows(rows:{sessions:Session[];reminders:Reminder[]}, clientId:string)` (whitelisted, idempotent per `(client_id,start_ts,url)`); settings page button "Import this browser's old data" (Chrome only, shown only when the legacy OPFS database exists) reads the legacy DB, posts rows tagged with this browser's `clientId`, then offers to delete the legacy file.

- [ ] Step 1: Failing test for `importRows` idempotency (importing twice yields no duplicates). Step 2: FAIL. Step 3: Implement the import path, then delete the legacy modules and the `-wasm` dependency. Step 4: Full suite, typecheck and both builds pass; no `offscreen`/wasm strings remain in `dist`. Step 5: Commit.

### Task 8: Cross-browser smoke and docs

**Files:** Create `docs/SMOKE-shared.md`; Modify `README.md`, `CHANGELOG.md` (`[0.2.0]`), version bump to 0.2.0.

- [ ] Step 1: `npm ci`, `npm test`, typecheck, both extension builds, `build:server` all green.
- [ ] Step 2: Smoke (temp config dir, port 27183 or a free alternative): server started; Chromium extension and Firefox extension (temp profiles under `/tmp`) configured with the token; both track a tab; the dashboard in each shows both browsers' sessions; stop the server, browse, restart it, and the buffered events appear; wrong token shows the banner; change the database path from settings and confirm data lands in the new file; start Chromium while Firefox has an open session and confirm Firefox's session is not closed.
- [ ] Step 3: README (install server, run, token, service, path, Firefox now supported, security notes), changelog, version. Commit.
