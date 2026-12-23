# SC2 LAN Client — Custom Lobby, Observers/Referees & Latency Optimization Roadmap

**Project:** SC2 LAN Client (`e:\sc2 lan`, `SC2_x64.exe` `Base98745` + `s2clientprotocol`)  
**Completed Foundation:**
- Native 1v1 LAN/WAN multiplayer with 100% native Guest 3D world-space input (`docs/GUEST_NATIVE_INPUT_SPEC.md`).
- **Zero-Port-Forwarding WAN Hosting** (`src/net/relayLobby.js`, `src/net/stun.js`, `src/net/sc2Tunnel.js`): automatic Relay Lobby fallback + STUN Bidirectional UDP Hole-Punching + 3x FEC (`SC2R`) + Reliable TCP-over-UDP (`SC2T`/`SC2K`) + relay map sync — **verified live cross-country (Netherlands ↔ Lithuania behind NAT, ~1s punch, low ping, zero port forwarding)**.
- **Smart App Control Resilience** (`src/sc2/guestInputUnlock.js`, `src/net/lobbyHost.js`, `src/server.js`): startup `probeGuestInputHelper()` pre-flight check, **Automatic SC2 Match-Host Swap** in 1v1 when one player has Windows 11 Smart App Control ON, plus in-app warning banners when both players have SAC ON.
- Clean local SC2 WebSocket shutdown handling (eliminated false `SC2 WebSocket error` status banner on exit).
- **Milestone 0 — Smart Auto SC2 Installation Folder Detection (`✅ Complete`):** Multi-layer auto-detection (Windows Registry → Battle.net config & `product.db` → all fixed drives `C:`–`Z:`), `Versions\Base*\SC2_x64.exe` validation, automatic `Base98745` preference + config persistence, and `SC2 Detected` UI status with native Windows `Change Folder` / `Auto-Detect` controls.
- **Pre-Milestone 1 Note — Both-SAC Evaluation & Authenticode Signing Pipeline (`✅ Pipeline Ready / SignPath Applied`):**
  - Empirically disproved Path B (Dual-Host Node.js lockstep bridge) via live localhost `Base98745` MITM capture (`8` UDP + `241` TCP packets: strictly asymmetric Client–Server handshake + unbridgeable Player-1 slot/unit-tag collision) and ruled out Path C (PowerShell CLM / UMCI blocks unsigned runtime code; `s2clientprotocol` fallbacks non-native). See `docs/GUEST_NATIVE_INPUT_SPEC.md` §9.
  - Implemented Path A: PE VersionInfo metadata in `GuestInputUnlock.cs`, `scripts/build-and-sign-helper.ps1`, signature-preserving `ensureHelperExe()` + CLM-safe `getHelperSignatureStatus()` in `src/sc2/guestInputUnlock.js`, unit tests (`18/18` passing across `test/*.test.js`), public MIT GitHub repo (`https://github.com/mirma-glitch/sc2-lan-client`), and `.github/workflows/sign-helper.yml` submitted to **SignPath Foundation** (`docs/SIGNPATH_SETUP.md`).
  - **Milestone 1 — SC2 Custom Tab Lobby Experience (`✅ Complete & Live-Verified`):** Optional salted SHA-256 lobby passwords (`🔒` badge + join prompt), `.SC2Interface` Observer/Caster mod discovery + HTTP `/interface` & NAT-relay fallback auto-sync + Observer-only `Variables.txt` apply, dedicated Players + Spectators (`Caster` / `Observer` / `Referee`) roster with Host & Referee role assignment, live pre-game & in-game color-coded ping pills, and safe 1v1 SC2 launch isolation.
  - **Milestone 1.5 — Live In-Engine GOTV Observer, Follow-Observer Camera, Pro Caster HUD & WAN Robustness (`✅ Complete & Live-Verified on Base98745`):** Empirically proved on `Base98745` that `RequestCreateGame` rejects `[Participant, Participant, Observer]` and `[Participant, Computer, Observer]` (`"Only 1v1 is supported when using multiple agents"`), while **mid-game `RequestSaveReplay()` works live while `Status.in_game` in 31–41 ms on SC2 Host and 32–37 ms on SC2 Guest** (confirming Lobby Host still captures `/live-replay` snapshots cleanly even when swapped to `SC2 GUEST` under Auto-Swap). Host captures mid-game `.SC2Replay` snapshots (at `6s`, then every `10s`, only when spectators are present) and serves them via HTTP `/live-replay` (with NAT-relay fallback). Spectators watch with **DX11-safe seamless dual-buffering (`seamlessDualBuffer: true` default)**: `displayMode: 0` (Windowed) + borderless Win32 `WS_POPUP` styling (`applyBorderlessPopupWindow`), strictly serialized Standby spawn (after Active passes `RequestPing` + `in_replay`), configurable `30s` GOTV buffer (`15s`/`30s`/`45s`) that only preloads/reloads when remaining buffered loops drop below `max(12s, 1.5 * lastCatchupMs)` (never spam-reloading on every 10s snapshot), `RequestStep(2000)` fast-forward catch-up, drift-compensated `hrtime` pacing, per-PID hotkey tracking (`Ctrl+Shift+T` / `Ctrl+W`), clean single-SC2 fallback, and **strict 0 Hz default `ObservationRaw` gating** (1–2 Hz only when `/caster-hud` is connected; 3–4 Hz camera only when another Spectator is in `Follow: <ThisObserver>` mode). Also hardened Guest input unlock (`HELPER OK` vs live `UNLOCK APPLIED`/`UNLOCK FAILED`, SHA-256 pinning on `Base98745`, `data/guest-unlock.log`, `+1s/+3s/+10s/+30s`/10s-for-3m post-`JoinGame` watchdog, manual `Re-apply Unlock` button, `scripts/unlock-diag.js`), `GlobalRelay` (`30s`/`90s` cadence, HTTP `429` + `Retry-After` backoff & Host UI status pill, private-IP filter, strict validation, public-IP privacy notice), and Ready launch gating (server + client, resets on map/race/slot change).
  - **Next up:** Milestone 2 (Referee/Caster Match Admin & Rehost from Replay) or Milestone 2.5 (UI Overhaul).

---

## Primary Goal
Replicate the **StarCraft II Custom Games Tab** experience end-to-end — **Zero-Config Auto SC2 Folder Detection → Select Map → Optional Lobby Password → Select Observer/Extension Mod (e.g., Observer++) → Players, Casters, Observers & Referees Join → Assign Roles → Start Game → Rehost/Resume from Replay if Anyone Disconnects** — followed by our **ranked zero-server ping & latency optimizations**.

---

## Milestone 0 — Smart Auto SC2 Installation Folder Detection (`✅ Complete`)

**Goal:** Automatically find StarCraft II on **any Windows drive or custom directory** on first launch so testers and players never have to manually hunt for their `StarCraft II` folder in Settings.

### Technical Scope (`src/sc2/detector.js`, `src/store/config.js`, `src/server.js`, `public/`)
1. **Windows Registry Lookup (Primary — Instant & Exact on Any Drive):** ✅
   - Queries `HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\StarCraft II` (`InstallLocation` / `DisplayIcon`), `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\StarCraft II`, and `HKCU\SOFTWARE\Blizzard Entertainment\StarCraft II`.
2. **Battle.net Agent Config Fallback:** ✅
   - Parses `%APPDATA%\Battle.net\Battle.net.config` (`DefaultInstallPath` + recursive `InstallPath` scan) and `%PROGRAMDATA%\Battle.net\Agent\product.db` for custom install paths.
3. **All-Drive Common-Root Scan (`C:`–`Z:`):** ✅
   - Enumerates all ready fixed Windows drives and checks `<Drive>:\StarCraft II`, `<Drive>:\Games\StarCraft II`, `<Drive>:\Blizzard\StarCraft II`, `<Drive>:\Battle.net\StarCraft II`, `<Drive>:\Program Files (x86)\StarCraft II`, `<Drive>:\Program Files\StarCraft II`.
4. **Validation, Auto-Persist & UI Override:** ✅
   - Validates `<dir>\Versions\Base*\SC2_x64.exe`, auto-selects the highest supported `BaseXXXXX` (`Base98745`), auto-persists to `data/config.json`, and displays a green **`SC2 Detected`** status pill + native Windows **`Change Folder`** (`/api/sc2/browse`) and **`Auto-Detect`** (`/api/sc2/detect`) controls in Settings.

---

## Milestone 1 — SC2 Custom Tab Lobby Experience (`✅ Complete`)

**Goal:** Give hosts, players, casters, observers, and referees a familiar, full-featured SC2 Custom Game lobby before launching into a native match.

### 1.1 Lobby Creation & Security (`src/net/lobbyHost.js`, `public/`)
- **Map Picker:** Pick any `.SC2Map` (with existing automatic `/map` HTTP download sync to all peers before launch).
- **Optional Lobby Password:**
  - Host can set a password when creating a lobby (stored as salted SHA-256 hash; never broadcast in plaintext in lobby discovery beacons).
  - Locked lobbies show a 🔒 badge in LAN / Global Lobby Browser and prompt guests for the password before joining WebSocket slots.
- **Observer / Extension Mod Selector (e.g., Observer++, WCS 3.0, GameHeart, AhliObs):**
  - Scan `Documents\StarCraft II\Interfaces\*.SC2Interface`, `<SC2_ROOT>\Interfaces\*.SC2Interface` (`WCS_3.0`, `Pro_2020`, `Streamlined`, `Split_1v1`), and bundled `e:\sc2 lan\interfaces\`.
  - Serve the host's selected `.SC2Interface` over `/interface` HTTP (just like `/map`) so all Observers/Casters/Referees automatically sync.
  - Apply via `Variables.txt` (`observerinterface=<Name>`) in `src/sc2/detector.js` **only** for Observer/Caster/Referee launches (never altering Player 1/2's HUD). *(Note: `-listen` `RequestStartReplay` ignores `Variables.txt` `observerinterface=`, so live GOTV casting uses the built-in transparent **Pro Caster HUD** at `/caster-hud` for `Observer++` / `WCS 3.0` / `Minimal` layouts.)*
  - *(Also evaluate `.SC2Mod` extension mods if a custom map/mod requires loading an extension mod alongside a melee map.)*

### 1.2 Players, Casters, Observers & Referees Roster (`src/net/lobbyHost.js`, `public/`)
- **Dedicated Roster Sections (SC2 Custom Tab layout):**
  - **Players (Slots 1–2):** Human / AI / Open / Closed, Race, Color, Ready status.
  - **Spectators (Casters, Observers, Referees):** Separate list (`MAX_SPECTATORS = 6`) so spectators never steal player slots or block player ready states.
- **Role Assignment Controls (Host & Referee):**
  - Any peer joins into an open slot or spectator list; Host (or promoted Referee) can **assign anyone to any role**: `Player 1`, `Player 2`, `Caster`, `Observer`, `Referee`, or `Kick`.
  - All roles (`Player`, `Caster`, `Observer`, `Referee`) show live `Map Synced` & `Mod Synced` badges before **Start Game** unlocks.
- **Live Lobby & In-Game Ping Visibility (Everyone Sees Everyone's Ping):**
  - **In Lobby (Pre-Game):** Every connected peer runs a lightweight 2-second RTT ping to Host; `LobbyHost` broadcasts each peer's smoothed `pingMs` to everyone in the lobby roster (color-coded: Emerald `<50 ms`, Amber `50–150 ms`, Crimson `>150 ms`) so everyone can spot Wi-Fi/routing issues *before* launching.
  - **In-Game (Live Match):** Once SC2 launches and `SC2Tunnel.directUdpReady` is active, live UDP `MAGIC_PING`/`MAGIC_PONG` RTT replaces the lobby WS ping for bridged players, while Spectators and non-Direct-UDP peers continue live `lobby_ping` updates throughout the match.

### 1.3 Multi-Client Engine Launch & Live GOTV Observer (`✅ Live-Verified on Base98745`)
- Empirically verified on `Base98745` that `SC2_x64.exe` rejects `>2` agents in `RequestCreateGame` (both `[Participant, Participant, Observer]` and `[Participant, Computer, Observer]` fail with `InvalidPlayerSetup: Only 1v1 is supported when using multiple agents`).
- Implemented **Path 1 — GOTV-Style Live Mid-Game Replay Streaming** (`src/proto/sc2proto.js`, `src/sc2/sc2Client.js`, `src/sc2/launcher.js`, `src/sc2/casterTelemetry.js`, `src/net/lobbyHost.js`, `src/server.js`, `public/`):
  - Host captures mid-game `.SC2Replay` snapshots via `RequestSaveReplay()` (`31–41 ms`, at `6s` after `in_game` then every `10s`, zero P1 ↔ P2 lockstep impact, only active when spectators are present) and serves them via `GET /live-replay` (with NAT-relay fallback).
  - Spectators (`Observer` / `Caster` / `Referee`) auto-launch via `RequestStartReplay(observedPlayerId=0)` with **DX11-safe seamless dual-buffering (`seamlessDualBuffer: true` default, `displayMode: 0` + borderless `WS_POPUP`, serialized Standby spawn, single-SC2 fallback)**, `hrtime`-paced `RequestStep` (`Pause` / `1x` / `2x` / `4x` / `Buffer: 15s-30s-45s` / `Sync Live`), adaptive reload gating (`max(12s, 1.5 * lastCatchupMs)`), `RequestStep(2000)` catch-up, **0 Hz default `ObservationRaw` gating** (1–2 Hz only with `/caster-hud` open; 3–4 Hz camera only when followed via `observer_follow` + `observer_camera` + `ActionObserverCameraMove`), per-PID hotkey tracking (`Ctrl+Shift+T` / `Ctrl+W`), and the transparent **Pro Caster HUD** (`/caster-hud`: `Observer++` / `WCS 3.0` / `Minimal` layouts). See [OBSERVER_AND_REFEREE_GUIDE.md](file:///e:/sc2%20lan/docs/OBSERVER_AND_REFEREE_GUIDE.md) for full details.
  - **100% Smart App Control safe** (no `GuestInputUnlock.exe` needed on Spectators), supports up to **6 concurrent Spectators**, and disconnecting a Spectator mid-match has zero effect on P1 ↔ P2 lockstep.

---

## Milestone 2 — Referee/Caster Match Admin & Rehost from Replay (Disconnect Recovery)

**Goal:** Make tournament & clan-war matches resilient to crashes/disconnects and easy to run for Bo3/Bo5/Bo7 series.

### 2.1 Referee & Caster Controls (Built into Existing Lobby UI)
- **Bo1 / Bo3 / Bo5 / Bo7 Series Tracker:** Track live series score (`Player 1: 1 — Player 2: 0`), swap maps between games, and auto-archive replays grouped by series (`replays/<Date>_<P1>_vs_<P2>_Bo3/Game1_<Map>.SC2Replay`).
- **In-Game Admin Actions (Coordinated via `LobbyHost` WebSocket):**
  - Official **Referee Announcements** injected via `s2clientprotocol` `ActionChat` (`Broadcast`).
  - **Coordinated Pause / Resume** & **Abort / Return to Lobby** (`RequestLeaveGame` broadcast with series score preserved).

### 2.2 Rehost / Resume from Replay (Disconnect Recovery)
- **Workflow:**
  1. If a player disconnects or crashes mid-match, Host or Referee clicks **"Rehost from Replay"** in the lobby UI.
  2. Client automatically locates the most recent replay (either saved `.SC2Replay` or SC2's live temp replay in `%LOCALAPPDATA%\Temp\StarCraft II\TempWriteReplay*`).
  3. Host opens a **Rehost Lobby** with the replay attached and serves it to all peers via HTTP (`/replay`).
  4. Host/Referee selects the **Resume Timestamp / GameLoop** (e.g., 5 seconds before the disconnect) and verifies Player 1 / Player 2 / Caster / Observer role assignments.
  5. All peers launch into the replay and resume live control via `RequestStartReplay` + `Humanstart takeover` (`0x02D730E8` discovered in `SC2_x64.exe` during Phase 1).
- *(Phase 2.2 Engineering Check: First verify `RequestStartReplay` + `Humanstart takeover` behavior in 2-player `PortSet` multiplayer on `Base98745` to confirm whether takeover works natively over `s2clientprotocol` or needs any `.data` flag handling.)*

---

## Milestone 2.5 — UI Overhaul: Modern, Sharp, Zero-Bloat Desktop Experience

**Goal:** Redesign `public/index.html`, `public/styles.css`, and `public/app.js` into a razor-sharp, high-density competitive desktop client — **zero bloat, zero filler, zero external frameworks** — where every control directly serves hosting, joining, assigning roles, and launching matches.

### 2.5.1 Design Philosophy ("Tactical Utility — No Bloat")
- **Purpose-built only:** Remove decorative fluff, redundant info cards, verbose helper paragraphs, and nested menus. Every screen should be scannable in `<2 seconds` and reachable in `≤2 clicks`.
- **Zero-dependency speed:** Keep pure vanilla HTML/CSS/JS (instant load, offline-safe, works seamlessly in `Launch-SC2-LAN.bat` app-window mode).
- **Compact desktop ergonomics:** Layout stays crisp and usable down to `960×640` so casters/referees can keep it open alongside a windowed SC2 instance without clipping or horizontal scrollbars.

### 2.5.2 Visual System & Typography
- **Sharp dark surface hierarchy:**
  - Deep obsidian canvas (`#0B0E14`), subtle elevated surfaces (`#111622` / `#161D2C`), crisp `1px` hairline dividers (`rgba(255,255,255,0.08)`) instead of heavy shadows or chunky rounded boxes.
- **Purposeful color coding (only where it carries meaning):**
  - **Cyan / Electric Blue** → primary CTA (`Create Lobby`, `Start Game`, active tab).
  - **Emerald** → `Ready`, `Map/Mod Synced`, `Direct UDP`.
  - **Amber** → `Syncing`, `Relay Active`, `Paused`, `Password Required`.
  - **Crimson** → `Kick`, `Abort`, `Error`, `Disconnected`.
  - **Subtle Race Pills** → Terran (steel blue), Zerg (violet), Protoss (gold), Random (slate).
- **Precision typography:**
  - Clean geometric sans-serif for labels + **tabular monospace (`font-variant-numeric: tabular-nums`)** for all pings (`ms`), IPs, ports, packet-loss `%`, map sizes, and Bo3/Bo5 scores so live telemetry never shifts or flickers.

### 2.5.3 Streamlined Information Architecture
1. **Minimal Shell:**
   - Slim left navigation rail (`Lobbies`, `Host`, `Replays`, `Settings`) + thin `36px` top status strip showing only: **Player Name**, **SC2 Build (`Base98745`)**, **Connection / Ping Pill**, and **Active Match State**.
2. **Lobby Browser (Default View):**
   - High-density, scannable table (no bloated cards): `Lock 🔒` | `Lobby Name` | `Map` | `Mod` | `Slots (P + Obs)` | `Ping` | `Join`.
   - Inline **Quick Connect (IP:Port)** bar at the top — no extra tabs or modals for direct connect.
3. **SC2 Custom Lobby View (2-Column Split):**
   - **Left Column (~65%):**
     - **Players (Slots 1–2):** Clean single-row slots with Name, Race selector, Sync status dot, Ping, Ready pill, and Host/Referee action menu.
     - **Spectators (Casters / Observers / Referees):** Compact list with inline role-assignment dropdown (`Player 1` / `Player 2` / `Caster` / `Observer` / `Referee` / `Kick`) and Sync dot.
     - **Rehost Banner (conditional):** Appears cleanly at top only when resuming from a `.SC2Replay`, showing replay name + resume timestamp picker.
   - **Right Column (~35%):**
     - **Match Header:** Selected Map, Observer Mod badge (e.g. `Observer++`), Password badge, and compact `Bo3/Bo5` score strip (only shown when series mode is active).
     - **Lobby Chat:** Clean, tight message stream with subtle system events (`Player2 synced AcropolisLE`).
     - **Pinned Footer CTA:** Full-width **`Ready Up`** (Guest/Observer) or **`Start Game`** (Host/Referee, with clear inline reason if disabled, e.g., `Waiting for map sync`).
4. **Replays & Match History View:**
   - Compact list of saved `.SC2Replay` files grouped by series, with 1-click **`Watch Replay`**, **`Rehost from Replay`**, **`Fair-Play Check`** badge, and **`Open Folder`** buttons — nothing else.
5. **Settings View:**
   - Tight key-value rows (`SC2 Folder & Base Version`, `Display Mode & Hotkeys`, `Default Observer Interface`, `Network & Relay`) with live green/red validation indicators.

### 2.5.4 Interaction & Micro-Polish
- Fast, crisp `120 ms` transitions; subtle inline progress bars only during `/map`, `/interface`, or `/replay` sync.
- Non-blocking bottom-right toast notifications for joins, kicks, sync completion, and errors.
- Keyboard shortcuts: `Enter` (send chat), `Esc` (close dialog), `Ctrl+Enter` (Ready / Start Game).

---

## Milestone 3 — Ranked Ping & Latency Optimization (Auto LAN Fast-Path + Global Zero-Server WAN)

**Goal:** Automatically detect **True Physical LAN** (PCs on the same router/switch) and give it a **zero-overhead direct fast-path**, while applying our ranked zero-server optimizations whenever peers are remote across any global corridor (primary **NA, EU, KR**, plus **LA/SA, CN, Middle East, Africa, SEA/Other Asia, and AUS/OCE**).

*(Full technical reference in `docs/LATENCY_OPTIMIZATION_NOTES.md`.)*

### Rank #0 (Foundation) — Automatic True Physical LAN Detection & Direct Fast-Path
- **How the App Knows It's Real Physical LAN (3-Signal Check):**
  1. **Layer-2 Broadcast Match:** Peer discovered/replied on the local UDP subnet broadcast (`src/net/discovery.js`, port `41234`).
  2. **Same Subnet & Non-VPN Interface:** Host & Guest IPs share the same private RFC1918 subnet (`192.168.x.x` / `10.x.x.x` / `172.16–31.x.x`) on a physical Ethernet/Wi-Fi adapter (excluding virtual VPN adapters like Tailscale, ZeroTier, Hamachi, WireGuard).
  3. **Live RTT / Jitter Confirmation:** Measured UDP probe shows `RTT < 3 ms`, `jitter < 0.5 ms`, and `0%` loss.
- **Automatic True-LAN Optimizations (`LAN Direct Mode`):**
  - **100% Tunnel Bypass:** `SC2_x64.exe` connects directly to `hostIp:portConfig` with **zero `SC2Tunnel` / `SC2UdpBridge` proxy hop**, **zero FEC redundancy**, **zero NAT hole-punching**, **zero ECMP spraying**, and **zero Mesh Relay** — pure sub-1ms hardware Ethernet latency!
  - **Hybrid LAN + Remote Caster Support:** If Player 1 & Player 2 are next to each other on LAN while a Caster/Observer joins over the internet, P1 ↔ P2 stay on **Direct LAN** while *only* the remote Caster uses the WAN tunnel.
  - **Clear UI Pill:** Shows **`LAN Direct (<1 ms)`** (Emerald) vs **`WAN Direct UDP`** vs **`WAN + Mesh Relay`** in the lobby & top status bar.

### Ranked WAN Implementation Order (Activated Automatically When Not on Physical LAN)

| Rank | Optimization | Expected Gain | Complexity | Notes |
| :---: | :--- | :--- | :---: | :--- |
| **#1** | **Native High-Priority Zero-GC UDP Bridge (`SC2UdpBridge.exe`)** | **45–135 ms** saved on SC2's adaptive turn buffer | Medium | Compiled via built-in `csc.exe`, `timeBeginPeriod(1)`, `HIGH_PRIORITY_CLASS`, core-pinned hybrid spin-wait, DSCP EF (`0xB8`) QoS. Eliminates Node.js V8 GC & 15.6 ms timer spikes that force SC2 to add +1..3 extra turns. |
| **#2** | **Dual-Stack IPv4 + IPv6 Packet Racing** | **20–60 ms** lower RTT (free) | Low | Race every `SC2R` FEC datagram over both `udp4` and `udp6` simultaneously; `seenSeq` keeps whichever arrives first. Exploits shorter non-CGNAT IPv6 BGP routes. |
| **#3** | **Smart Adaptive FEC (6-byte ACK Bitmask) + PMTUD (`DF` Probe)** | Prevents ISP flood-policing & silent MTU drops | Low–Med | Piggyback `(lastAckSeq, 32-bit ackMask)`; send 1x–2x when loss=0%, instantly burst 3x–4x selective re-bundles on loss. Auto-detect fragmentation-free MTU. |
| **#4** | **Multi-Port UDP Spraying (ECMP Flow-Hash Diversity)** | **5–30 ms** + jitter killer | Low | Open 2–3 UDP port pairs (`5685`/`5687`/`5689`), probe RTT/jitter every 5s, pin or race the cleanest backbone ECMP fiber hash. |
| **#5** | **Peer-Assisted Mesh Relay (Observer/Caster as Dynamic Relay)** | **20–70 ms** when an Observer sits on a better path (or Symmetric NAT fallback) | Medium | See full edge-case design below! |
| **#6** | **Windows/NIC Pre-Flight Diagnostics + Fullscreen Low-Latency** | **25–80 ms** local/jitter savings | Low | UI check for Wi-Fi, NIC Interrupt Moderation/EEE/Flow Control, `NetworkThrottlingIndex`, 2s bufferbloat test, and Exclusive Fullscreen (`displayMode = 1`). |
| **#7** | **`NNet::Game` Manual Fixed Turn-Delay Lock (R&D)** | **45–90 ms** on stable high-RTT links | High | Reverse-engineer SC2's lockstep turn-delay clamp/decay in `Base98745` to optionally lock turn-delay (ShieldBattery-style) instead of letting SC2 oscillate. |

---

### Deep Edge-Case Design: Rank #5 — Peer-Assisted Mesh Relay

Using a connected Observer or Caster as a free secondary UDP relay hop (`P1 → RelayPeer → P2`) is awesome when an Observer is geographically between KR & EU or has a better-peered ISP — **provided we handle every edge case cleanly:**

1. **Edge Case 1: What if the Relay Observer has *bad* lag to Player 1, Player 2, or other Observers?**
   - **Never force traffic exclusively through a relay.** `P1 ↔ P2` **always** sends Direct UDP in parallel with the relay path, and `seenSeq` deduplicates both streams. If the relay is slower, its duplicate packets arrive late and are silently discarded — **it can never make ping worse**.
   - **Active Path Gating (3-second probe loop):** Every 3 seconds, measure `RTT_direct(P1, P2)` and `RTT_via_relay(P1, Obs) + RTT_via_relay(Obs, P2)`. Only activate `Obs` as a relay if `RTT_via_relay < RTT_direct + 15 ms` OR `directPacketLoss > 0.5%`. If an Observer has bad ping to either player, it is automatically excluded from relaying so it wastes zero bandwidth.
   - **Per-Pair Independence (Other Observers):** Other Casters/Observers do *not* have to route through that relay; each peer pair independently uses Direct UDP unless a relay hop is measurably faster for *that specific pair*.

2. **Edge Case 2: What if the Relay Observer disconnects, crashes, or closes SC2 mid-game?**
   - **Zero interruption to the match:** Because Direct `P1 ↔ P2` UDP is already open and carrying packets in parallel, if the Relay stops forwarding (misses 3 keepalives / ~750 ms), `P1` and `P2` keep playing seamlessly on Direct UDP (or auto-promote the next-best qualifying Observer as backup relay) with **0 ms freeze and 0 lost lockstep turns**.
   - **Symmetric-NAT Fallback Edge Case:** If `P1` and `P2` could *only* connect through `Obs` (because both players were behind Symmetric NAT and Direct UDP failed), keep the **Binary WebSocket tunnel (`LobbyHost`)** as a warm standby fallback so if `Obs` drops, traffic fails over immediately to the WS tunnel instead of dropping the match!

3. **Edge Case 3: What if the Relay Caster is streaming to Twitch/YouTube (OBS) and has limited upload bandwidth?**
   - SC2 1v1 lockstep traffic is small (~15–30 KB/s per player → ~30–60 KB/s relayed), **but** saturating a streamer's upload causes bufferbloat.
   - **Mitigations:**
     - Add an explicit **"Allow Peer Relay"** toggle in Settings/Lobby (default `ON` for Observers, easy `OFF` for streaming Casters).
     - **Self-Throttle / Auto-Demote:** If the Relay peer detects its own local jitter spiking (`> +25 ms` above baseline) or packet drops, it broadcasts `relay_unavailable` and peers instantly stop routing through it.

4. **Edge Case 4: Routing Loops & Packet Amplification**
   - **Strict 1-Hop Limit:** Every relayed packet carries a `TTL = 1` / `HOP_FLAG` byte. A peer receiving a relayed packet delivers it **only** to its final destination — **never** forwards it to another relay (prevents `Obs1 → Obs2 → Obs1` loops).
   - **Session-Authenticated Forwarding:** Every UDP relay packet includes the lobby's 64-bit random `sessionId` (and optional lightweight HMAC/token) so random internet scanners cannot bounce UDP traffic off a peer's open port.

5. **Edge Case 5: Packet Reordering / Duplicate Flood**
   - Your existing `SC2Tunnel` `seenSeq` sliding-window deduplicator already drops duplicate packets cleanly, and `SC2_x64.exe`'s lockstep UDP protocol tolerates occasional out-of-order delivery as long as sequence deduplication prevents replay floods.

---

## Milestone 4 — Multi-Build Maintenance & Packaging Polish

- **Automated Build-Offset Discovery (`scripts/discover-build-profile.js`):** Automatically extracts the 6 `.data` RVAs whenever Blizzard ships a new `BaseXXXXX` build (`<30 seconds` to support new patches).
- **Optional Future Midpoint VPS Relays (Global Corridors):** Keep the door open to plug lightweight \$4/mo stateless UDP relays into the exact same dual-path racing engine if ever needed — core hubs (**US-West, US-East, Frankfurt, Tokyo/Seoul**) plus extended hubs (**Singapore, Hong Kong, Miami/São Paulo, Dubai/Marseille, Sydney**) for CN, LA/SA, ME, AF, SEA, and AUS players.

---

## Milestone 5 — Client Security, Anti-Keylogger Integrity & Fair-Play Anti-Cheat

**Goal:** Guarantee that players can trust the app has **no keyloggers or tampered code**, and give LAN/online tournament organizers **fair-play maphack & cheat detection** without invasive kernel drivers.

### 5.1 Anti-Keylogger & Supply-Chain Integrity (Protecting Users)
- **Signed Release Manifests (`CHECKSUMS.sha256` + Ed25519 Signature):**
  - Every official release ships with a cryptographically signed manifest covering every file in `src/`, `public/`, and `src/sc2/native/GuestInputUnlock.cs`.
  - On startup, the app verifies its own files against the signed manifest and shows a **`Verified Build ✓`** badge (or a loud warning if any file was altered by a third party).
- **Build-From-Source Native Helper & Trusted Code Signing:**
  - Always keep the plain, auditable ~300-line `GuestInputUnlock.cs` in the repo for transparency and local build-from-source.
  - For public releases where **both** players may have Windows 11 Smart App Control enabled (blocking unsigned `.exe`s), ship a pre-signed, RFC 3161 timestamped `GuestInputUnlock.exe` (since all 6 RVAs are passed via CLI flags, a single signed binary stays valid across future `BaseXXXXX` patches indefinitely):
    - **Fastest Worldwide Indie/OSS Path:** **Certum Open Source Code Signing (SimplySign Cloud)** (€49/yr, €25/yr renewal, individuals worldwide, passes SAC Day 1).
    - **US/Canada Automated CI Path:** **Microsoft Azure Trusted Signing / Artifact Signing** (\$9.99/mo Basic, individuals limited to US & Canada).
    - **Free Long-Term OSS Path:** **SignPath Foundation** (\$0/yr, requires established public OSS releases & manual review).
- **Automated Static Security Guardrails (CI / Pre-Release Check):**
  - Enforce zero global input hooks (`SetWindowsHookEx`, `WH_KEYBOARD_LL`, `WH_MOUSE_LL`, `GetAsyncKeyState` loops), zero external `npm` dependencies, and zero outbound network calls except explicit LAN/lobby/directory endpoints.
- **Lobby Client-Hash Attestation:**
  - Peers send their client build hash on lobby join so Host/Referee can verify everyone is running an unmodified official build.

### 5.2 Built-In Replay Viewer & Fair-Play Maphack / Cheat Detection
- **A. 1-Click Replay Watching (`Watch Replay`):**
  - Launch any saved `.SC2Replay` directly from the Replays tab (or post-match summary) into `SC2_x64.exe` — automatically applying the user's selected Observer UI (e.g., `Observer++` `.SC2Interface`) so Referees and Players can review games immediately.
- **B. Automated Replay Behavioral Anti-Cheat Analyzer (Flags Possible Hackers):**
  - Automatically (or on-demand) scans saved `.SC2Replay` event streams for classic maphack & automation signatures:
    - **Fog-of-War Violations:** Selecting or targeting enemy units/structures under unexplored fog-of-war (impossible in legitimate SC2).
    - **Suspicious Camera Tracking:** Repeatedly snapping/centering camera directly onto hidden enemy proxies/tech/drops with zero vision.
    - **Automation / Bot Cadence:** Sub-human repeating command intervals (auto-split, auto-blink, production macro bots).
  - **Flagging & Evidence Review:**
    - If detections cross the confidence threshold, automatically flags that player in the Replay / Match History entry with a **`Possible Hacker / Fair-Play Flag` ⚠** badge (clearly marked as advisory pending human review).
    - Lists the **exact match timestamps & violation types** (e.g., `03:42 — Fog-of-War unit selection`, `06:18 — Blind proxy camera lock`) right beside a 1-click **`Watch Replay`** button so Referees/Players can inspect the exact moments in SC2.
- **C. Lightweight User-Mode Match Environment Audit (Opt-In Tournament Lobbies):**
  - When a Host/Referee enables **`Tournament Fair-Play Check`**, each client checks *only* its own spawned `SC2_x64.exe` child process:
    1. **`SC2_x64.exe` Binary Hash Check:** Confirms unmodified official `Base98745` executable.
    2. **Injected DLL Audit (`EnumProcessModulesEx`):** Flags any unexpected or unsigned DLLs injected into `SC2_x64.exe` (catches standard maphack/zoomhack DLL injectors).
    3. **Fog-of-War Flag Sanity Check:** Verifies `g_activeDisableFog` (`0x043C6AF0`) stays `0` throughout the match whenever `disableFog: false`.
  - Strictly **user-mode, transparent, and opt-in** — no kernel drivers, no scanning unrelated user processes.

---

## Milestone X — SC2 Rollback-Lite (Experimental R&D)

**Goal:** Push high-ping cross-region play (e.g., KR ↔ EU at 180–220 ms) as close to **ShieldBattery-like responsiveness** as physically and technically possible inside `SC2_x64.exe` without Blizzard's source code.

> **Why "Rollback-Lite"?** True GGPO/ShieldBattery frame-rollback requires snapshotting and re-simulating the entire game state in `<10 ms`, which isn't feasible externally on SC2's ~1.15 GB multithreaded heap. **Rollback-Lite** targets the *perceived* latency and lockstep-buffer layers instead — staying 100% deterministic and desync-safe.

### X.1 Optimistic Local Feedback (0 ms Click & Selection Feel)
- On 200 ms links, a large share of the "sluggish" feel comes from waiting a full lockstep RTT before seeing **selection highlights, green move-click markers, attack-move cursors, and unit voice/click acknowledgments**.
- Research `CWorldPanel` / `CGameUI` local feedback paths in `SC2_x64.exe` (`Base98745`) to determine whether local selection/click feedback can be triggered optimistically at `0 ms` while the authoritative lockstep command executes normally on the scheduled turn (zero impact on simulation determinism).

### X.2 Aggressive Lockstep Turn-Delay Floor & Fast Decay (`NNet::Game`)
- SC2's default adaptive lockstep buffer conservatively inflates to 8–10+ game loops (`360–450 ms`) on intercontinental links and decays slowly after brief jitter.
- Paired with Milestone 3's zero-GC `SC2UdpBridge.exe` + Adaptive FEC, reverse-engineer `NNet::Game`'s turn-delay estimator in `Base98745` to test a **ShieldBattery-style manual/tight turn-delay lock** (`Low` / `Medium` / `Auto`) — cutting **45–135 ms of baseline input delay** on stable high-RTT links.

### X.3 Engine Snapshot Benchmark (`RequestQuickSave` / `RequestQuickLoad` Feasibility)
- `SC2_x64.exe` contains a built-in in-memory snapshot/restore mechanism (`RequestQuickSave` / `RequestQuickLoad`, currently single-player gated).
- Benchmark its actual save/restore time in milliseconds:
  - Too slow for 16 ms frame-by-frame rollback, **or** fast enough (`<1–2 s`) to power **instant in-session "Micro-Rewind" / disconnect recovery** without relaunching `SC2_x64.exe`!

