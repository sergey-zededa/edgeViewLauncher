# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Critical Rules

- **NEVER DELETE KEYCHAIN ITEMS** unless explicitly and unambiguously instructed for a specific item.
- **NEVER create git tags** or trigger release builds unless explicitly instructed.
- **NEVER commit directly to `main`**. Always work on a feature branch and use PRs.
- **Do not modify `eve/`** — it contains reference implementations.
- **Do NOT include `Co-Authored-By`** attribution in commit messages.
- **Always run tests and build** after modifying code to verify changes.

## Architecture

EdgeView Launcher is a **Tauri v2 desktop app** with three layers:

```
Tauri Core (Rust) — src-tauri/
  Spawns Go backend as sidecar, creates windows, tray, and IPC commands.
  All frontend API calls go through the generic api_call IPC command,
  which proxies HTTP requests to the Go backend on a dynamic port.

Frontend (React + Vite) — frontend/
  src/App.jsx: main UI — clusters, devices, tunnels, settings
  src/tauriAPI.js: wraps all Tauri invoke() calls
  src/components/TerminalView.jsx: xterm.js terminal over WebSocket
  vnc.html: standalone VNC window — the only VNC viewer in use (separate
     Vite entry point, NOT in src/). Its pure helpers live in src/vnc/
     (viewport sizing/scaling, local-clipboard paste as keystrokes,
     tunnel-gone check) with Vitest tests; keep logic there, not inline.
  src/components/VncViewer.jsx: unused — imported nowhere (it is not an
     overlay in the main window). It imports noVNC on its own, so if it is
     ever revived, keep its noVNC usage in sync with vnc.html.

Go Backend (sidecar) — cmd/edgeview-backend/
  http-server.go: HTTP routes and WebSocket SSH terminal handler
  app.go: business logic, ZEDEDA API integration, session management
  internal/config/: cluster config persistence (~/.edgeview-config.json)
  internal/session/: EdgeView session cache, TCP tunnel management
  internal/ssh/: SSH key generation (~/.ssh/edgeview_rsa)
  internal/zededa/: ZEDEDA Cloud API client
```

**Data flow**: React → `tauriAPI.js` (invoke) → Rust `api_call` command → HTTP to Go backend on `localhost:<dynamic-port>`. The port is discovered at startup by parsing the Go backend's stdout log line `"HTTP Server starting on :<PORT>"`.

**Key concepts**:
- **Clusters**: Multiple ZEDEDA cloud endpoints (baseUrl + apiToken), stored in `~/.edgeview-config.json`
- **EdgeView Sessions**: Authenticated WebSocket tunnels to edge devices, cached ~5 hours. Cache entries store `ExpiresAt` with the monotonic clock reading stripped (`expiresAt.Round(0)` in `internal/session/manager.go` `StoreCachedSession`) so expiry is judged by **wall-clock** time — the macOS monotonic clock pauses during sleep, which would otherwise let the backend treat a session that expired overnight as still valid while the frontend (wall-clock) shows it expired. `ResetEdgeView` (`app.go`) recycles the cloud session **and** calls `InvalidateSession(nodeID)` so a reset forces a fresh mint instead of resurrecting the stale cache entry. The **controller is the source of truth**: `GetSSHStatus` classifies its session (`cloudSessionState`: ended = empty token or past `expireSec`, live, or unknown = unparseable expiry). Ended drops the device's tunnels and cache (`dropDeviceSession`) and reports expiry `"0"`; live calls `session.Manager.AlignCachedSession`, which under `m.mu` adopts the controller's expiry or drops the entry if the controller re-minted the token (EdgeView config changes, e.g. External Policy, issue a new JWT); unknown leaves the cache alone. The classification is shipped to the frontend as `SSHStatus.cloudSession` (`live`/`ended`/`indeterminate`), which drives the Connect/Disconnect toggle. While `ResetEdgeView` runs (tracked in `App.resettingNodes`), an ended reading is reported but does not drop tunnels — the controller briefly shows no token between the reset's stop and start. `StartEdgeViewSession` (Connect) polls the controller briefly until the new session is live, so the toggle flips on the first click. Never read-modify-write a `CachedSession` outside the manager lock.
- **Dispatcher token hash**: the dispatcher pairs client and device by `X-Session-Token`, a base64url SHA-256 of the EdgeView JWT (`.<inst>` suffix in multi-instance mode). EVE before 17.3 (incl. 14.5/16.0 LTS) registers the first 16 bytes, EVE 17.3+ all 32. `internal/session/tokenhash.go` `sessionTokenHash` discovers the form with the dispatcher's probe request (`X-Session-Probe: true`; answers "server is connected" / "can't have more than 2 peers" / "no device online" without a websocket), caches it per token for 2 minutes, and falls back to the 16-byte form when the probe can't tell. Every websocket dial must take its token hash from there — never hash inline.
- **Tunnels**: Persistent TCP tunnels (SSH port 2222, VNC port 5900, custom) tracked in `session.Manager`. Each tunnel's dispatcher websocket holds one EdgeView **instance slot** (`1..MaxInst` in multi-instance mode — rotate with `rotateInst`, never `% MaxInst`; single-instance mode is slot 0). `finalizeTunnel` records the slot the probe won (`Tunnel.InstID()`), and `attemptTunnelReconnect` redials that slot (moving to the next on busy) rather than the shared config's InstID. `CloseTunnel` / `FailTunnel` cancel the tunnel context, and a watcher in `tunnelWSReader` then ends the websocket immediately (`closeTunnelWS`, under `wsMu`), so the slot is released at once. Every websocket whose `tcp/<target>` the device accepted (tunnels, race losers, abandoned reconnects) is ended with `closeWithTCPDone`: `+++tcpDone+++` first, because the dispatcher (`zededa/zdispatcher`) frees the slot on the close frame but never tells the device its client left, and EVE keeps that slot's TCP server running (up to 30 min idle) and swallows the next client's tcp command tearing it down; then the close frame; the reconnect path watches the same context and closes a websocket dialled after the close. The accept loop closes its listener on cancel so the local port is freed at once; a failed tunnel stays listed (`closeUnlessFailed`).
  - *Ownership*: `finalizeTunnel` also records the session token the slot was won under (`Tunnel.token`, immutable). `ProbeSlots` (`slots.go`) lists per slot the launcher's active tunnels holding it as `holders` (`slotHolders`: matched on InstID **and** token, so a tunnel from a re-minted token never claims a current slot); `ours` = holders non-empty, and the summary's `ours` counts those slots. Single-instance mode is slot 0.
  - *Clients*: each tunnel counts its attached local clients (`ActiveClients()`, in `Tunnel.life` under `lifeMu`). Both accept paths (`tunnelAcceptLoop`, `handleWSClient`) call `clientAttached` synchronously before starting the handler, and `handleSharedTunnelConnection` calls `clientDetached` when it ends. `/api/ssh/term` dials the tunnel's local port, so the in-app terminal is counted by the accept loop. The count drives auto-close and the idle timeout (`internal/session/lifecycle.go`).
  - *Reuse*: `App.StartTunnelOpts` (`POST /api/start-tunnel`) and `App.ConnectToNodeOpts` (`POST /api/connect`) return an active tunnel with the same node + target host + port + protocol under the current session token instead of opening another (`reused: true`) — `vnc` (websocket) and `vnc-tcp` (raw TCP) are **not** interchangeable, a tunnel from a re-minted token is never reused, and a tunnel that is closing is skipped (`session.Manager.ReuseTunnel`, under `tunnelMu` → `lifeMu`). Starts are serialized per target by `App.tunnelStarts` (a keyed mutex), so two quick clicks end with one tunnel. ConnectToNode's native-terminal cached-port path also claims its tunnel through `ReuseTunnel` (by ID) and opens a fresh proxy when the claim fails. The frontend (`App.jsx` `addTunnel`) never adds a second row for a reused id and logs "Reusing open tunnel …".
  - *Auto-close* (safety net, window-owned tunnels only): the frontend passes `autoClose: true` only where it opens a launcher window on the tunnel — the built-in VNC window, the built-in terminal window, the container shell window (`/api/container-shell`) — and an in-app `/api/connect` terminal (`useInApp`) is auto-close on the backend. Such a tunnel closes via `CloseTunnel` 15 s after its last client disconnects, or 2 min after creation/reuse if no client ever connects. This covers a window closed from the OS title bar (child windows have native decorations) or a crash; the window's two buttons are the explicit controls: **"Stop Tunnel & Close Window"** closes the tunnel, **"Close Window (Leave Tunnel Open)"** calls `POST /api/tunnel/{id}/auto-close` `{autoClose:false}` (best effort) and closes the window (`TerminalView.jsx` `handleClose`, `vnc.html` `btn-close`). Don't add more keep/close controls, toggles, countdowns or auto-close indicators to the UI. Reuse with `autoClose:true` never switches an existing `false` on (`false` switches it off); reuse restarts the never-connected window and cancels a pending grace.
  - *Idle timeout*: any tunnel (auto-close or not) with no client for 30 minutes closes (`session.DefaultIdleTimeout`, fixed; `SetIdleTimeout` / `SetAutoCloseTimings` exist for tests only — no setting, no config field).
  - *Lifecycle locking*: state is in `Tunnel.life` under `Tunnel.lifeMu`; lock order is `tunnelMu` → `lifeMu`, and never call `CloseTunnel` while holding `lifeMu` (`lifeTimerFired` marks the tunnel closed, unlocks, then closes). `CloseTunnel` / `FailTunnel` stop the timer for good (`disarmLifecycle`); every reschedule stops the previous timer and bumps a generation so a stale timer does nothing.
  - *UI* (`frontend/src/utils/edgeViewSlots.js`): the SESSIONS counter reads "X / N in use · Y yours" (yours only when Y > 0) and its tooltip says per slot what holds ours ("yours — VNC ip:port, 1 client"), busy-not-ours ("in use by another client"), free or offline, plus that every open tunnel holds a slot even with no client. Active Tunnels / All Active Tunnels rows show "Slot N · K clients" (slot omitted for slot 0). Reset EdgeView confirms first (same `Modal` pattern as Disconnect): it drops **all** the device's EdgeView sessions, other users' and the web console's included; the launcher can't reset one VM's session or disconnect another user.
- **Compose app nesting**: `APP_TYPE_DOCKER_COMPOSE` instances render indented under the docker runtime hosting them. The ZEDEDA app-instance API has no child→runtime reference, so the backend derives it in `resolveComposeParents` (`app.go`) and ships it as `parentAppId`; the frontend groups on that field. **Never correlate nesting by IP alone** — that is the bug fixed in `compose_parent_test.go`. Only instances declaring `DEPLOYMENT_TYPE_DOCKER_RUNTIME` are candidate parents (a K3s/standalone VM cannot host a compose app), and a compose app inherits its runtime's IP for display *only after* its parent is resolved — giving every IP-less app a runtime's IPs fabricates the very overlap the grouping reads as evidence. Ambiguous cases stay unparented on purpose; top-level is better than wrong-parent.
- **Cloud-config vs live-session operations**: Device operations split into two classes with very different UI gating requirements.
  - *Cloud-config* (Enable SSH/VGA/USB/Console/External Policy, the EdgeView **Connect/Disconnect** toggle, etc.) are ZEDEDA Cloud PUTs via `internal/zededa/client.go` `UpdateDevice()`. The device reconciles asynchronously on reconnect, so these **must NOT be gated on device-online status** — users should be able to queue them while the device is down.
  - *Live-session* (SSH Terminal, VNC, TCP tunnels, Collect Info) require an active EdgeView WebSocket tunnel from `internal/session/` and **must be gated on `isSessionConnected`** (which implies online).
  - When adding a new device-detail control, classify it before wiring gating. Regression test pattern: `frontend/src/App.test.jsx` → "config chips (VGA/USB/Console/SSH/Ext Policy) work on offline devices".
- **Auth errors (expired/invalid token)**: ZEDEDA 401s are mapped to the `zededa.ErrUnauthorized` sentinel in `internal/zededa/client.go`; `sendError` (`http-server.go`) detects it via `errors.Is` and returns a `code: "UNAUTHORIZED"` response. `tauriAPI.js` copies that code onto the thrown error, and `App.jsx` (`isAuthError`/`handleAuthError`) shows an actionable "Update Token" prompt that deep-links to the active cluster's token field — instead of dumping the raw ZEDEDA error envelope. The transient cold-start 401 ("Session Cache miss") is still absorbed by `GetEnterprise`'s retry loop before the sentinel surfaces. The device list is served from the disk cache, so a dead token never fails `GET /api/device-cache` itself: `cache.Manager` records its last refresh failure for the current cluster (`LastRefreshError`, reset on switch/token change, ignores cancelled refreshes) and the endpoint reports `refreshFailed` / `authFailed`. The list poll raises the banner on `authFailed`; `loadUserInfo` raises it on a 401 from `GetEnterprise` (the immediate check after startup, a cluster switch or a save — `activateCluster` clears `authError` at the start of the switch, not the end). The error clears on a cluster switch, a save that changes the active cluster's credentials (which must `await InjectSecureConfig` before re-checking), or any list refresh newer than the error. While stale, the list shows a "Cached list, updated …" note and mutes its status column. 403s (valid token, role lacks a permission such as `PermissionAccessUpdate`) go through the same helper, `authStatusError`, as a `*zededa.ForbiddenError` (matches `zededa.ErrForbidden`) carrying the permission; `sendError` returns `code: "FORBIDDEN"` with a readable message, and `App.jsx` (`isPermissionError`/`handlePermissionError`) shows a "Permission denied" error toast for the failed action — not the token banner, since re-pasting the token can't fix a role. New ZEDEDA calls should check `authStatusError(resp)` on non-2xx.
- **External Connection Policy denials**: a tunnel to a non-internal IP on a device with External Policy off fails with `session.ErrExternalPolicyDenied`; `sendError` returns it as HTTP 409 `code: "EXT_POLICY_DENIED"`. `App.jsx` `handleTunnelError` shows an error toast with an **Enable Ext. Policy** action and flags the Ext. Policy chip (`needs-attention`). The action calls `setExternalPolicy(nodeId, true)` — always an explicit enable, never the chip's toggle, because the toast outlives the render that created it.
- The Go binary is named `edgeview-backend` and placed in `src-tauri/binaries/` with a platform triple suffix (e.g., `edgeview-backend-aarch64-apple-darwin`)

## Development Commands

All commands run from the **project root** unless noted. The root `Makefile` wraps these (`make help` lists targets; `make dev` rebuilds the Go backend then starts the app, `make check` vets, tests and builds).

```bash
# Start full dev environment (spawns Vite + Tauri; Go backend must be pre-built)
npm run dev

# Build Go backend (required before `npm run dev` if Go code changed)
go build -o src-tauri/binaries/edgeview-backend-aarch64-apple-darwin ./cmd/edgeview-backend

# Build frontend only
npm run build:frontend          # or: cd frontend && npm run build

# Run frontend tests (Vitest + React Testing Library)
cd frontend && npm test
cd frontend && npm test -- --run   # non-watch mode (used in CI)

# Run Go tests
go test ./...

# Run Rust tests
cd src-tauri && cargo test

# Go vet
go vet ./...

# Production builds
npm run build           # macOS ARM64
npm run build:windows   # Windows x64
npm run build:linux     # Linux x64
```

## Testing Notes

Frontend tests use **Vitest** + **React Testing Library** with **jsdom**. All Tauri IPC calls must be mocked:

```javascript
vi.mock('./tauriAPI', () => ({
  SearchNodes: vi.fn().mockResolvedValue([]),
  GetSettings: vi.fn().mockResolvedValue({ clusters: [], activeCluster: '' }),
}));
```

## Go Backend API Endpoints

Defined in `cmd/edgeview-backend/http-server.go`:
- `POST /api/search-nodes` — search devices by name/project
- `POST /api/connect` — initialize EdgeView session, start (or reuse) the SSH proxy; returns `{port, tunnelId, reused, autoClose}` (in-app terminals auto-close)
- `POST /api/start-tunnel` — create (or reuse) a TCP tunnel to device IP:port; optional `autoClose` (window-owned tunnels only; absent = off for a new tunnel, unchanged for a reused one); returns `{port, tunnelId, reused, autoClose}`
- `POST /api/container-shell` — SSH tunnel for a container shell window; optional `autoClose` (the frontend sends `true`)
- `DELETE /api/tunnel/{id}` — close a tunnel
- `POST /api/tunnel/{id}/auto-close` — `{autoClose}` → `{tunnelId, autoClose}`; its only UI caller is "Close Window (Leave Tunnel Open)" with `false`
- `GET /api/tunnels?nodeId=` — tunnels (all when `nodeId` is empty); `Type` is `SSH`/`VNC`/`TCP`, `Protocol` the protocol it was started with (`vnc` = WebSocket for the built-in viewer, `vnc-tcp` = raw TCP for an external viewer), incl. `TargetPort`, `AutoClose`, `ActiveClients` (local clients attached now) and `InstID` (EdgeView slot held; 0 in single-instance mode)
- `POST /api/edgeview-sessions` — `{nodeId}`: per-slot dispatcher state (`busy`/`free`/`offline`/`unknown`) from probes, read-only; each slot has `ours` and `holders` (this launcher's tunnels on it: `tunnelId`, `type`, `targetIP`, `targetPort`, `createdAt`, `activeClients`), and the summary counts `inUse`/`free`/`offline`/`unknown`/`ours`
- `POST /api/device-info` — `{nodeId, nodeName?}`: normalized EVE version, uptime/boot time, last reboot, CPU/memory/storage and per-app workloads for the details "Device" panel (`internal/zededa/deviceinfo.go`, `cmd/edgeview-backend/device_info.go`); cloud read, works offline, tolerant of proto field casing (CPU `Utilization` is percent of total capacity, 1-hour average; EVE scales by CPU count)
- `POST /api/remove-ssh-key` — remove one authorized SSH key from the device (`{nodeId, fingerprint}` for a key, `{nodeId, raw}` for an unparseable line); cloud-config, works offline
- `GET /api/ssh/term?port=<port>` — WebSocket endpoint for SSH terminal
- `GET/POST /api/settings` — cluster configuration CRUD

## File Locations

- Config: `~/.edgeview-config.json`
- SSH keys: `~/.ssh/edgeview_rsa` and `~/.ssh/edgeview_rsa.pub`
- Go backend binary (dev, mac): `src-tauri/binaries/edgeview-backend-aarch64-apple-darwin`
- Production build output: `src-tauri/target/`

## Release Process

1. Bump the version in `package.json` (root), `frontend/package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml` (then `cargo check` in `src-tauri/` to refresh `Cargo.lock`). CI's `scripts/check-versions.js` fails unless all four agree.
2. Land the bump through a PR like any other change.
3. After it merges, create a GitHub release with a `v*` tag pointing to the latest commit on `main`:
   ```bash
   gh release create v0.x.y --generate-notes --title "v0.x.y"
   ```
   The CI "Release" workflow builds and uploads artifacts automatically.
