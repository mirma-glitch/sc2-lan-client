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
| [src/net/lobbyHost.js](file:///e:/sc2%20lan/src/net/lobbyHost.js) | Authoritative lobby WS/HTTP + Relay server (slots, spectators, races, ready states, chat, `/map`, `/interface`, `/live-replay` GOTV stream, SAC Auto-Swap) |
| [src/net/relayLobby.js](file:///e:/sc2%20lan/src/net/relayLobby.js) | Zero-Port-Forward per-lobby signaling relay (`ntfy.sh`) + relay `.SC2Map` upload fallback for NAT-bound hosts |
| [src/net/stun.js](file:///e:/sc2%20lan/src/net/stun.js) | Pure-Node RFC 5389 STUN client discovering each peer's exact NAT-mapped external UDP `ip:port` |
| [src/net/sc2Tunnel.js](file:///e:/sc2%20lan/src/net/sc2Tunnel.js) | STUN bidirectional UDP hole-punching, 3x FEC bundling, Reliable TCP-over-UDP (`SC2T`/`SC2K`), binary WS TCP bridge, `sc2Role` swap, RTT telemetry |
| [src/net/discovery.js](file:///e:/sc2%20lan/src/net/discovery.js) | Zero-config LAN subnet lobby discovery (UDP `41234`) |
| [src/net/globalRelay.js](file:///e:/sc2%20lan/src/net/globalRelay.js) | Optional global lobby beacon bus so players find open games without typing IPs |
| [src/sc2/launcher.js](file:///e:/sc2%20lan/src/sc2/launcher.js) | Spawns `SC2_x64.exe`, runs `CreateGame`/`JoinGame`, captures mid-game `.SC2Replay` snapshots, runs GOTV `launchLiveObserver()` (`StartReplay` + paced `Step`), saves `.SC2Replay` |
| [src/sc2/sc2Client.js](file:///e:/sc2%20lan/src/sc2/sc2Client.js) | Local WebSocket client for Blizzard's `s2clientprotocol` |
| [src/proto/sc2proto.js](file:///e:/sc2%20lan/src/proto/sc2proto.js) | Pure-JS Protocol Buffers encoder/decoder for `sc2api.proto` |
| [src/sc2/detector.js](file:///e:/sc2%20lan/src/sc2/detector.js) | 4-layer auto SC2 folder detection (Registry → Battle.net config/`product.db` → all fixed drives `C:`–`Z:`), `BaseXXXXX` validation & `Base98745` preference, native folder picker, maps, hotkeys, and network interfaces |
| [src/sc2/casterTelemetry.js](file:///e:/sc2%20lan/src/sc2/casterTelemetry.js) | Live Observer `ObservationRaw` unit/production/army telemetry builder + SAC-safe User32 window swapper & replay-bar hotkey helper |
| [public/caster-hud.html](file:///e:/sc2%20lan/public/caster-hud.html) | Transparent OBS Browser Source & pop-out Pro Caster HUD (`Observer++` / `WCS 3.0` / `Minimal` layouts, zero replay controls) |
| [src/sc2/guestInputUnlock.js](file:///e:/sc2%20lan/src/sc2/guestInputUnlock.js) | Node wrapper, build profile table, two-signal SAC probe (`--probe` + `VerifiedAndReputablePolicyState`), CLM-safe Authenticode signature inspection (`getHelperSignatureStatus`), and `ensureHelperExe()` (preserves signed `.exe`; auto-rebuilds unsigned `.exe` when `.cs` is newer) |
| [src/sc2/native/GuestInputUnlock.cs](file:///e:/sc2%20lan/src/sc2/native/GuestInputUnlock.cs) | One-shot Win32 helper (with PE VersionInfo metadata) unlocking native 3D world clicking & drag-box on Guest (`Base98745`) |
| [scripts/build-and-sign-helper.ps1](file:///e:/sc2%20lan/scripts/build-and-sign-helper.ps1) | Build, Authenticode code-signing (SignPath / Azure Trusted Signing / Certum / PFX), and verification script for `GuestInputUnlock.exe` |
| [docs/OBSERVER_AND_REFEREE_GUIDE.md](file:///e:/sc2%20lan/docs/OBSERVER_AND_REFEREE_GUIDE.md) | Detailed architecture & spec for GOTV Live Observer, Follow-Observer Camera, Pro Caster HUD, and Referee workflows |
| [docs/GUEST_NATIVE_INPUT_SPEC.md](file:///e:/sc2%20lan/docs/GUEST_NATIVE_INPUT_SPEC.md) | Reverse-engineering spec, Both-SAC evaluation matrix, and Authenticode signing workflow for Guest native 3D input |
| [.github/workflows/sign-helper.yml](file:///e:/sc2%20lan/.github/workflows/sign-helper.yml) | GitHub Actions CI pipeline for automated testing, building, and SignPath Foundation OSS signing of `GuestInputUnlock.exe` |

---

## 3. End-to-End Match Lifecycle

1. **Zero-Config Startup & Auto SC2 Detection:** On first launch, `ConfigStore` + `detectSC2Installation()` automatically locates StarCraft II across any Windows drive (Windows Registry → Battle.net `Battle.net.config` / `product.db` → all fixed drives `C:`–`Z:`), verifies `Versions\Base*\SC2_x64.exe`, auto-selects the preferred supported build (`Base98745`), and persists it to `data/config.json` (with a green `SC2 Detected` pill and native `Change Folder` / `Auto-Detect` controls in Settings).
2. **Lobby & Sync (Zero-Port-Forward Capable):** Host creates a lobby (`LobbyHost`) and selects a `.SC2Map`. Guest discovers it (LAN UDP / Global Relay / Direct IP) and joins directly over `ws://hostIp:7780` — or, if Host's router/CGNAT blocks port `7780`, automatically falls back to `RelayLobbyClient` (`ntfy.sh` per-lobby room) with zero port forwarding. Missing `.SC2Map` files sync automatically over HTTP `/map` (or relay upload in NAT mode) into `<SC2_ROOT>\Maps\SC2LAN\`.
3. **Smart App Control Pre-Flight, Auto-Swap & Code-Signing Pipeline:** On startup, each client runs `probeGuestInputHelper()` — a fail-closed two-signal check combining read-only Registry inspection (`HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy\VerifiedAndReputablePolicyState`) with an authoritative `GuestInputUnlock.exe --probe` execution test + CLM-safe `getHelperSignatureStatus()`. Both `_hostLobby()` and `_joinLobby()` await `_ensureGuestHelperProbed()` and transmit explicit `helperState` (`'ok' | 'blocked_sac' | 'blocked_other' | 'probing'`, never defaulting unknown to `'ok'`). `LobbyHost.computeSc2MatchHost()` cleanly decouples `sc2MatchHostPeerId` (`RequestCreateGame`) from Lobby Host ownership: if exactly one player is SAC-blocked, that peer is always assigned `SC2 Host` (`sc2Role: 'host'`); if both can run the helper, Player 1 is `SC2 Host` (including when a Guest is moved into Player 1). For Both-SAC matches, Path A (Authenticode-signed `GuestInputUnlock.exe` via SignPath Foundation / Azure Trusted Signing / Certum) is implemented (`scripts/build-and-sign-helper.ps1` + `.github/workflows/sign-helper.yml`), while Path B (Dual-Host lockstep bridge) was empirically disproven via live localhost TCP/UDP capture — see [GUEST_NATIVE_INPUT_SPEC.md](file:///e:/sc2%20lan/docs/GUEST_NATIVE_INPUT_SPEC.md) §8–§9.
4. **Launch & Direct UDP Punch:** Host allocates a `PortSet` and signals peers. Both sides run STUN (`src/net/stun.js`) on their `SC2Tunnel` UDP sockets, exchange external endpoints, and punch bidirectional Direct UDP (~1 second, verified cross-country NL ↔ LT behind NAT). In relay mode, SC2's TCP control channel runs over Reliable TCP-over-UDP (`SC2T`/`SC2K`) while gameplay uses Direct UDP + 3x FEC (`SC2R`).
5. **Guest Native Input Unlock:** Immediately after the SC2 Guest enters `Status.in_game`, `SC2MatchRunner` runs `GuestInputUnlock.exe` once (`~39 ms`), restoring Host-identical native 3D Probe picking, green drag-box selection, right-click smart commands, and building placement.
6. **Gameplay, Live GOTV Observing & Cleanup:** During gameplay, Node polls only a 2-byte `RequestPing` every `750 ms` (zero FPS impact). If any Spectators (`Caster` / `Observer` / `Referee`) are in the lobby, Host captures mid-game `.SC2Replay` snapshots (`~35 ms` via `RequestSaveReplay()` at `6s` after `in_game`, then every `10s`, in `src/server.js`) and serves them over `/live-replay` (or NAT relay fallback) — live-verified on `Base98745` to work cleanly even when Lobby Host is swapped to `SC2 GUEST` (`32–37 ms`, zero stalling). By default, Spectators watch in a **single `SC2_x64.exe` with in-place snapshot reloads** (`seamlessDualBuffer: false`, avoiding DX11 `"Graphics device is not available"` contention on Windowed Fullscreen; dual-buffer Standby SC2 swapping remains opt-in/experimental in `src/sc2/launcher.js`), with `ResponseStep.simulationLoop` end-of-snapshot detection, **Follow-Observer Camera Lock** (Casters follow a dedicated Observer's 3D camera at ~6 Hz over spectator-only `observer_camera` relay + `ActionObserverCameraMove`), auto-collapsed replay timeline (`Ctrl+Shift+T`), **Pure 3D (`Ctrl+W`)**, and the transparent OBS-ready **Pro Caster HUD** (`/caster-hud`: `Observer++` / `WCS 3.0` / `Minimal` layouts, zero replay controls, 100% SAC-safe, zero impact on P1 ↔ P2 lockstep). On `Status.ended`, the final `.SC2Replay` is published to Spectators (and preserved in `LobbyHost` after `resetToWaiting()` so delayed spectators finish watching), saved to `replays/`, and `SC2_x64.exe` exits cleanly without false WebSocket-error shutdown noise.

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
