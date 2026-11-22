# Lisbon: shared storage via a local server

Supersedes the storage parts of `2026-11-22-lisbon-design.md` (in-browser Turso WASM in an offscreen document).

## Intent
One database shared by the Chrome and Firefox extensions, stored in a file whose path the user chooses from the extension settings. Firefox must become functional (it could not open Turso WASM: no SharedArrayBuffer in extension pages).

## Goals
- A local server (`server/`) owns the Turso database file (`@tursodatabase/database` 0.8.4, native, in Node). Both extensions talk to it over HTTP on `127.0.0.1`.
- Default port **27183** (user-configurable). Chosen because it is a User Port outside Linux's ephemeral range (32768-60999), absent from `/etc/services`, and nothing listened on it when checked. Not verified against the full IANA registry.
- Extension settings (options page): server URL, token, connection test, current database path, change database path.
- Both browsers can run at once and write the same file safely (single server process, serialized writes).
- Firefox and Chrome share one code path for storage: no offscreen document, no WASM in the browser.
- The server runs as a user service (systemd user unit on Linux, launchd agent on macOS), installed by `lisbon-server install-service`.

## Non-goals
- Windows service installer (best-effort docs only), remote or multi-machine access, cloud sync, accounts, telemetry.

## Security (the main risk of this approach)
- Bind `127.0.0.1` only (never `0.0.0.0`).
- Bearer token required on every request: 32 random bytes, generated on first run, stored in `~/.config/lisbon/config.json` (mode 0600), printed by `lisbon-server token`. The user pastes it into the extension settings once per browser.
- Reject requests whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding).
- Reject requests carrying an `Origin` that is not `chrome-extension://` or `moz-extension://` (blocks web pages). CORS preflight answered only for those origins.
- No raw SQL over HTTP: a fixed whitelist of typed methods (`POST /rpc {method,args}`) mapped to the existing query functions. Request body size limited. Constant-time token compare.
- Database path changes validated: absolute path, parent directory exists and is writable, file name ends `.db`; refuses to overwrite a non-Turso file.

## Architecture
- `server/` (Node, TypeScript, own build output `dist/server`): HTTP server, RPC whitelist, config file, DB open/switch, single serialized write queue.
- Extension: the existing `Db`/queries seam is replaced by an RPC client with the same functions. The `{type:'query'|'write'}` raw-SQL message API and the offscreen document are removed.
- Offline handling: if the server is unreachable, events are buffered in `chrome.storage.local` (bounded, oldest dropped after a cap) and flushed when it returns; popup and dashboard show a clear "helper not running / wrong token" state with setup instructions.

## Cross-cutting correctness (two browsers, one database)
- Add a `client_id` (random id per browser profile) to `sessions` and `reminders`. Crash recovery and orphan-reminder cleanup (currently "close every row with end_ts IS NULL") must only touch the starting client's own rows, otherwise Chrome starting would close Firefox's live sessions.
- Dashboard totals merge both browsers; per-browser filtering is not in scope.
- Reminder runtime state stays per browser.

## Database path setting
- Stored in the server config, changed through the extension (`config.setDbPath`). Switching opens (or creates) the new file and leaves the old file untouched; nothing is moved or deleted. Default `~/.local/share/lisbon/lisbon.db` (macOS: `~/Library/Application Support/Lisbon/lisbon.db`).

## Migration
- One-time import of existing data from the Chrome in-browser database, kept as a final task; the offscreen code is deleted after the import ships. Skipped if no old data exists.

## Constraints
- Chrome and Firefox manifests: `host_permissions` limited to `http://127.0.0.1:27183/*` (port is configurable, so the options page requests the permission for a custom port at runtime); remove `offscreen` and `wasm-unsafe-eval`.
- Turso exact-pinned `@tursodatabase/database` 0.8.4 in the server; the `-wasm` package is removed from the extension.
- Node 22+ required for the server.
- All existing tests keep passing; the tracker, reminders and stats logic are unchanged.

## Approaches considered
1. Native messaging helper: no open port, but one helper process per browser (two writers on one file) and snap/Flatpak browsers often block it. The user's Firefox is a snap.
2. **Local server (chosen):** single writer, works with snap browsers, costs an always-running service and token security work.
3. Export/import between separate databases: not a single live store.

## Left to the builder
Exact RPC method names (derive from the existing query functions), buffer size cap, token UX wording, service unit details, how the dashboard shows connection state.
