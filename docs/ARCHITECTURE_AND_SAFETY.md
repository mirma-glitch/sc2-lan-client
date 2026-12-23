# SC2 LAN Client — Architecture & Safety Overview

> **Living Document** — Keep updated as milestones ship. Designed for fast onboarding, tester transparency, and clean handoffs.  
> **Current Version:** App `v2.2.1` | `Base98745` (`SC2_x64.exe` `5.0.17.98745`) | **Runtime:** Node.js v22+ (zero `npm` dependencies, Windows x64)

---

## 1. High-Level Schematic

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    Desktop UI (http://127.0.0.1:7777)                   │
│             public/index.html + public/styles.css + public/app.js       │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Local HTTP + WS
┌───────────────────────────────▼─────────────────────────────────────────┐
│                       Node.js Core (src/server.js)                      │
│  ┌──────────────┐  ┌────────────────────┐  ┌─────────────────────────┐  │
│  │ LobbyHost    │  │ Discovery / Relay  │  │ ConfigStore             │  │
│  │ (HTTP + WS   │  │ UDP 41234 (LAN)    │  │ data/config.json        │  │
│  │  /map sync)  │  │ GlobalRelay / Dir  │  │ data/history.json       │  │
│  └──────┬───────┘  └────────────────────┘  └─────────────────────────┘  │
│         │                                                               │
│  ┌──────▼───────────────────────────┐   ┌────────────────────────────┐  │
│  │ SC2Tunnel (src/net/sc2Tunnel.js) │   │ SC2MatchRunner             │  │
│  │ • STUN + Bidirectional UDP punch │   │ (src/sc2/launcher.js)      │  │
│  │ • 3x Sliding-Window FEC (SC2R)   │   │ • Spawns SC2_x64.exe       │  │
│  │ • RUDP (SC2T/SC2K) + Bin WS TCP  │   │ • Protobuf s2client client │  │
│  │ • sc2Role swap + live RTT stats  │   │ • GuestInputUnlock + Auto- │  │
│  └──────────────┬───────────────────┘   │   Swap for Smart App Ctrl  │  │
│                                         └─────────────┬──────────────┘  │
└─────────────────┼─────────────────────────────────────┼─────────────────┘
                  │ Lockstep PortSet                    │ 127.0.0.1 WS
                  │ (UDP gamePort + TCP basePort)       │ (sc2proto.js)
                  ▼                                     ▼
          ┌───────────────────────────────────────────────────────┐
          │         SC2_x64.exe (Offline -listen API Mode)        │
          │  • Host (P1): RequestCreateGame(realtime=true) + Join │
          │  • Guest (P2): RequestJoinGame + 16-byte .data unlock │
          └───────────────────────────────────────────────────────┘
```

---

## 2. Module Map

| File | Responsibility |
| :--- | :--- |
| [src/server.js](file:///e:/sc2%20lan/src/server.js) | Local HTTP/API server (`127.0.0.1:7777`), wires UI, lobby, tunnel, and match runner |
| [src/net/lobbyHost.js](file:///e:/sc2%20lan/src/net/lobbyHost.js) | Authoritative lobby WS/HTTP + Relay server (slots, spectators, races, Ready launch gating, chat, `/map`, `/interface`, `/live-replay` GOTV stream, SAC Auto-Swap, live `unlock_result` & `observer_follow` relay) |
| [src/net/relayLobby.js](file:///e:/sc2%20lan/src/net/relayLobby.js) | Zero-Port-Forward per-lobby signaling relay (Cloudflare Worker `/ws/room/:roomId` + `/api/room/:roomId/blob/:key` when `relayUrl` is configured, with `ntfy.sh` fallback) + relay `.SC2Map`/`.SC2Interface`/`.SC2Replay` upload fallback for NAT-bound hosts |
| [src/net/stun.js](file:///e:/sc2%20lan/src/net/stun.js) | Pure-Node RFC 5389 STUN client discovering each peer's exact NAT-mapped external UDP `ip:port` |
| [src/net/sc2Tunnel.js](file:///e:/sc2%20lan/src/net/sc2Tunnel.js) | STUN bidirectional UDP hole-punching, 3x FEC bundling (`SC2R` UDP + `SC2F` TCP), pipelined 64-frame RUDP (`SC2T`/`SC2K` with SACK bitmask, fast retransmit, SRTT-based RTO), binary WS TCP bridge (`TCP_NODELAY`), `sc2Role` swap, RTT telemetry |
| [src/net/discovery.js](file:///e:/sc2%20lan/src/net/discovery.js) | Zero-config LAN subnet lobby discovery (UDP `41234`) |
| [src/net/globalRelay.js](file:///e:/sc2%20lan/src/net/globalRelay.js) | Global lobby browser bus: self-hosted Cloudflare Worker Relay (`/ws/directory` live push + `hostToken`-authenticated `POST`/`DELETE /api/lobbies` with `45s` heartbeat / `120s` TTL) when `relayUrl` is set, with hardened `ntfy.sh` fallback (`30s`/`90s` TTL, HTTP `429` + `Retry-After` backoff, private-IP public filter, strict validation) |
| [cloudflare-relay/src/index.js](file:///e:/sc2%20lan/cloudflare-relay/src/index.js) | Standalone free-tier Cloudflare Worker using SQLite-backed Durable Objects (`LobbyDirectoryDO` + `RelayRoomDO`) with WebSocket Hibernation API and chunked SQLite binary blob transfer (developer deploys once via `npx wrangler deploy`; zero runtime deps in desktop client) |
| [src/sc2/launcher.js](file:///e:/sc2%20lan/src/sc2/launcher.js) | Spawns `SC2_x64.exe`, runs `CreateGame`/`JoinGame`, Guest unlock watchdog + manual re-apply, captures mid-game `.SC2Replay` snapshots, runs DX11-safe dual-buffer GOTV `launchLiveObserver()` (0 Hz default raw telemetry, `hrtime` pacing, `RequestStep(2000)` catch-up, per-PID hotkeys), saves `.SC2Replay` |
| [src/sc2/sc2Client.js](file:///e:/sc2%20lan/src/sc2/sc2Client.js) | Local WebSocket client for Blizzard's `s2clientprotocol` |
| [src/proto/sc2proto.js](file:///e:/sc2%20lan/src/proto/sc2proto.js) | Pure-JS Protocol Buffers encoder/decoder for `sc2api.proto` |
| [src/sc2/detector.js](file:///e:/sc2%20lan/src/sc2/detector.js) | 4-layer auto SC2 folder detection (Registry → Battle.net config/`product.db` → all fixed drives `C:`–`Z:`), `BaseXXXXX` validation & `Base98745` preference, native folder picker, maps, hotkeys, and network interfaces |
| [src/sc2/casterTelemetry.js](file:///e:/sc2%20lan/src/sc2/casterTelemetry.js) | Live Observer `ObservationRaw` unit/production/army telemetry builder + SAC-safe User32 borderless `WS_POPUP` styling (`applyBorderlessPopupWindow`), window swapper, and replay-bar hotkey helper |
| [public/caster-hud.html](file:///e:/sc2%20lan/public/caster-hud.html) | Transparent OBS Browser Source & pop-out Pro Caster HUD (`Observer++` / `WCS 3.0` / `Minimal` layouts, zero replay controls; registers via `register_caster_hud` to activate gated 1–2 Hz telemetry) |
| [src/sc2/guestInputUnlock.js](file:///e:/sc2%20lan/src/sc2/guestInputUnlock.js) | Node wrapper, SHA-256-pinned build profile table, NDJSON invocation logger (`data/guest-unlock.log`), post-`JoinGame` `GuestUnlockWatchdog`, two-signal SAC probe (`--probe` + `VerifiedAndReputablePolicyState`), CLM-safe Authenticode signature inspection (`getHelperSignatureStatus`), and `ensureHelperExe()` |
| [src/sc2/native/GuestInputUnlock.cs](file:///e:/sc2%20lan/src/sc2/native/GuestInputUnlock.cs) | One-shot Win32 helper (with PE VersionInfo metadata) unlocking native 3D world clicking & drag-box on Guest (`Base98745`) |
| [scripts/unlock-diag.js](file:///e:/sc2%20lan/scripts/unlock-diag.js) | Standalone diagnostic CLI finding running `-listen` `SC2_x64.exe` processes, verifying `Base98745` SHA-256, and printing `--dry-run` decoded Bit 10 / Bit 6 flags |
| [scripts/build-and-sign-helper.ps1](file:///e:/sc2%20lan/scripts/build-and-sign-helper.ps1) | Build, Authenticode code-signing (SignPath / Azure Trusted Signing / Certum / PFX), and verification script for `GuestInputUnlock.exe` |
| [docs/OBSERVER_AND_REFEREE_GUIDE.md](file:///e:/sc2%20lan/docs/OBSERVER_AND_REFEREE_GUIDE.md) | Detailed architecture & spec for GOTV Live Observer, Follow-Observer Camera, Pro Caster HUD, and Referee workflows |
| [docs/GUEST_NATIVE_INPUT_SPEC.md](file:///e:/sc2%20lan/docs/GUEST_NATIVE_INPUT_SPEC.md) | Reverse-engineering spec, Both-SAC evaluation matrix, and Authenticode signing workflow for Guest native 3D input |
| [.github/workflows/sign-helper.yml](file:///e:/sc2%20lan/.github/workflows/sign-helper.yml) | GitHub Actions CI pipeline for automated testing, building, and SignPath Foundation OSS signing of `GuestInputUnlock.exe` |

---

## 3. End-to-End Match Lifecycle

1. **Zero-Config Startup & Auto SC2 Detection:** On first launch, `ConfigStore` + `detectSC2Installation()` automatically locates StarCraft II across any Windows drive (Windows Registry → Battle.net `Battle.net.config` / `product.db` → all fixed drives `C:`–`Z:`), verifies `Versions\Base*\SC2_x64.exe`, auto-selects the preferred supported build (`Base98745`), and persists it to `data/config.json` (with a green `SC2 Detected` pill and native `Change Folder` / `Auto-Detect` controls in Settings).
2. **Lobby, Global Relay & Ready Launch Gating (Zero-Port-Forward Capable):** Host creates a lobby (`LobbyHost`) and selects a `.SC2Map`. Public lobbies advertise on `GlobalRelay` (`30s` heartbeat, `90s` prune TTL, `15s` discover-reply cooldown, initial-connect-only `discover`, strict incoming beacon validation, private/link-local/loopback IP blocking in `public` mode unless relay mode is active, and HTTP `429` + `Retry-After` exponential backoff surfaced live on the Host lobby pill: `Listed on Global Browser ✓` vs `NOT visible on Global list (HTTP 429) — share your IP:Port`, with a public-IP privacy notice on the Host form). Guests join directly over `ws://hostIp:7780` or fall back seamlessly to `RelayLobbyClient` (`ntfy.sh` per-lobby room). Missing `.SC2Map` files sync automatically into `<SC2_ROOT>\Maps\SC2LAN\`. Both `LobbyHost` and the UI enforce strict **Ready launch gating**: `Launch Match` is disabled (with exact inline blocker, e.g. `Waiting for Family to click Ready`) and rejected server-side unless every occupied human Player slot has `ready === true` and `mapSynced === true` (and `ready` resets to `false` whenever map, race, or player slot assignments change).
3. **Smart App Control Pre-Flight, Auto-Swap & Code-Signing Pipeline:** On startup, each client runs `probeGuestInputHelper()` — a fail-closed two-signal check combining read-only Registry inspection (`HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy\VerifiedAndReputablePolicyState`) with an authoritative `GuestInputUnlock.exe --probe` execution test + CLM-safe `getHelperSignatureStatus()`. Pre-game lobby badges show explicit **`SAC: OFF` / `SAC: ON` / `SAC: EVAL` / `SAC: UNKNOWN`** + **`HELPER OK` / `SAC BLOCKED` / `HELPER BLOCKED` / `PROBING...`** pills (with hover tooltips showing exact `sacState`, helper probe, and Authenticode status, strictly separated from the live in-game **`UNLOCK APPLIED` / `UNLOCK FAILED (code N)` / `UNLOCK PENDING`** badge), plus a 1-click **`Copy Unlock Log`** button (`GET /api/unlock-log`) in both the lobby header and in-game bar. Both `_hostLobby()` and `_joinLobby()` await `_ensureGuestHelperProbed()` and transmit explicit `helperState` and `sacState`. `LobbyHost.computeSc2MatchHost()` cleanly decouples `sc2MatchHostPeerId` (`RequestCreateGame`) from Lobby Host ownership: if exactly one player is SAC-blocked, that peer is always assigned `SC2 Host` (`sc2Role: 'host'`); if both can run the helper, Player 1 is `SC2 Host` (including when a Guest is moved into Player 1). For Both-SAC matches, Path A (Authenticode-signed `GuestInputUnlock.exe` via SignPath Foundation / Azure Trusted Signing / Certum) is implemented (`scripts/build-and-sign-helper.ps1` + `.github/workflows/sign-helper.yml`), while Path B (Dual-Host lockstep bridge) was empirically disproven via live localhost TCP/UDP capture — see [GUEST_NATIVE_INPUT_SPEC.md](file:///e:/sc2%20lan/docs/GUEST_NATIVE_INPUT_SPEC.md) §8–§9.
4. **Launch & Direct UDP Punch:** Host allocates a `PortSet` and signals peers. Both sides run STUN (`src/net/stun.js`) on their `SC2Tunnel` UDP sockets, exchange external endpoints, and punch bidirectional Direct UDP (~1 second, verified cross-country NL ↔ LT behind NAT). In relay mode, SC2's ~16 Hz TCP turn channel (`basePort`) runs over a **pipelined 64-frame Reliable TCP-over-UDP layer (`SC2T`/`SC2F`/`SC2K`)** with **3x redundant FEC bundling**, **32-bit SACK bitmask**, **2-OOO fast retransmit**, and **SRTT-based adaptive RTO (`max(40ms, 1.25 * srtt)`)** — eliminating 250 ms RTT spurious retransmit storms and head-of-line stalls — while gameplay UDP uses Direct UDP + 3x FEC (`SC2R`) and every local `127.0.0.1` TCP socket enforces `TCP_NODELAY`.
5. **Guest Native Input Unlock, SHA-256 Pinning, Watchdog & Diagnostics:** Immediately after the SC2 Guest enters `Status.in_game`, `SC2MatchRunner` verifies the launched `SC2_x64.exe` against the pinned `BUILD_PROFILES[98745].sha256` (refusing to patch on `hash_mismatch`), runs `GuestInputUnlock.exe`, logs every invocation as NDJSON to `data/guest-unlock.log` (gitignored), broadcasts the live `unlock_result` payload to `LobbyHost` (visible to both Host and Guest), and runs `GuestUnlockWatchdog` (`--dry-run` checks at `+1s`, `+3s`, `+10s`, `+30s`, then every `10s` for 3 minutes) to automatically heal WAN load-timing races or re-locks. Guests also have a manual **`Re-apply Unlock`** button (`POST /api/match/reapply-unlock`) and **`Copy Unlock Log`** button in the in-game status bar, and testers can inspect live `-listen` processes anytime via `node scripts/unlock-diag.js`.
6. **Gameplay, Live GOTV Observing & Cleanup:** During gameplay, Node polls only a 2-byte `RequestPing` every `750 ms` (zero FPS impact). If any Spectators (`Caster` / `Observer` / `Referee`) are in the lobby, Host captures mid-game `.SC2Replay` snapshots (`~35 ms` via `RequestSaveReplay()` at `6s` after `in_game`, then every `10s`, in `src/server.js`) and serves them over `/live-replay` (with `X-Replay-Duration-Sec` header or NAT relay fallback) — live-verified on `Base98745` to work cleanly even when Lobby Host is swapped to `SC2 GUEST` (`32–37 ms`, zero stalling). Spectators **hold spawning Active SC2 until a true initial GOTV buffer accumulates** (default **`35s`**, selectable `20s`/`35s`/`50s`, showing a live `Buffering live GOTV stream... Xs / 35s` countdown + `Watch Immediately (10s chunks)` override button) so Active starts at `0:00` with 35+ seconds of uninterrupted runway instead of looping every 10s. Both Active and Standby `SC2_x64.exe` instances launch in `displayMode: 0` with explicit physical monitor resolution (`-width <W> -height <H> -windowwidth <W> -windowheight <H>` from Per-Monitor V2 DPI-aware `getPrimaryMonitorRect()`), apply DPI-aware borderless `WS_POPUP | WS_VISIBLE` + `rcMonitor` verification (`applyBorderlessPopupWindow`), and strictly serialize spawning. Standby preloads when remaining buffer drops below `max(15s, 1.5 * lastCatchupMs)` and swaps BEFORE EOF (logging every swap event & fallback reason; single-SC2 fallback requires `>= 25s` new runway). `Ctrl+Shift+T` / `Ctrl+W` hotkeys are applied per-PID ONLY after `in_replay` renders its first `>= 20` stepped loops with verified foreground focus (`GetForegroundWindow() === hwnd`), and `ObservationRaw` polling stays strictly `0 Hz` by default (1–2 Hz only with `/caster-hud` connected; 3–4 Hz camera only when followed). On `Status.ended`, the final `.SC2Replay` is published to Spectators (and preserved in `LobbyHost` after `resetToWaiting()` so delayed spectators finish watching), saved to `replays/`, and `SC2_x64.exe` exits cleanly.

---

## 4. Why This App Is Completely Safe

### A. Zero External Dependencies & 100% Auditable Source
- **Pure Node.js v22+ standard library** — zero `npm install`, zero third-party packages, zero obfuscated binaries, zero analytics/telemetry.
- The single native helper ([GuestInputUnlock.cs](file:///e:/sc2%20lan/src/sc2/native/GuestInputUnlock.cs)) is ~300 lines of plain, readable C# compiled locally with Microsoft's built-in `csc.exe`.

### B. Strict Offline / Battle.net Isolation (Warden-Safe)
- `SC2_x64.exe` is launched **strictly offline** via Blizzard's official `s2clientprotocol` (`-listen 127.0.0.1 -port <wsPort>`) — **no Battle.net login, no Battle.net credentials, no Warden anti-cheat session**.
- `GuestInputUnlock.exe` enforces **multiple fail-closed safety guards** before reading or writing a single byte:
  1. Verifies the target PID's image filename is `SC2_x64.exe`.
  2. Reads the target PEB command line and **refuses to run** unless `-listen` is present (can never attach to a Battle.net SC2 process).
  3. Verifies the runtime slot selector (`0x03B6E648 == 6`) and shadow/primary bit invariants before writing; aborts cleanly on any future/unsupported SC2 build.
- **No Code Patching, No DLL Injection, No Hooks:**
  - Writes only **16 bytes in `.data` (`PAGE_READWRITE`)** inside a `<0.2 ms` `NtSuspendProcess`/`NtResumeProcess` atomic block, then exits immediately.
  - Zero `.text` writes, zero `VirtualProtectEx`, zero injected DLLs, zero persistent threads.

### C. Fair Play & 100% Lockstep Determinism
- `GuestInputUnlock.exe` **only** fixes Blizzard's `0x00B4BEE8` multiplayer-guest bug (clearing Bit 10 world-input lock and setting Bit 6 human-command auth to match Host's exact state).
- Never alters fog-of-war, vision, unit stats, resources, camera limits, RNG, or simulation logic — replays and lockstep checksums remain 100% identical between Host and Guest.
- Both players use `options: { raw: false, score: true }` (no bot observation scraping).

### D. Localhost & Filesystem Security
- SC2's API WebSocket and the desktop UI server bind strictly to `127.0.0.1`.
- Map sync sanitizes filenames (`path.basename`) and writes exclusively to `<SC2_ROOT>\Maps\SC2LAN\`.
- No Battle.net account data, tokens, or unrelated local files are ever accessed or transmitted.
