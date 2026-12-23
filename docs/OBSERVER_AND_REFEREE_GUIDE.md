# Observer, Caster & Referee Architecture & Specification

> **Living Document** — Documents both **how Observer, Caster, and Referee features work today** (live-verified on `SC2_x64.exe` `Base98745`) and **how upcoming Referee / Tournament Admin features should work** (Milestone 2).  
> **Safety Guarantee:** 100% offline `s2clientprotocol` (`-listen`), zero Battle.net interaction, zero DLL injection / `.text` patching, **100% Windows 11 Smart App Control (SAC) safe**, zero `npm` dependencies, and **zero impact on P1 ↔ P2 lockstep**.

---

## 1. Roles & Permissions Matrix

| Role | Roster Section | In-Engine 3D View | Role Assignment / Kick | Mod & Map Sync | Lockstep Impact |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Host** | Players (or Spectators) | Native 1v1 Player (or GOTV if moved) | Yes (Full Admin) | Authoritative Source | Runs SC2 Match Host (or Guest if SAC Auto-Swap) |
| **Player 1 / 2** | Players (Slots 1–2) | Native 1v1 Player (`CreateGame` / `JoinGame`) | No | Map auto-sync | Direct P1 ↔ P2 lockstep (`SC2Tunnel` UDP+FEC) |
| **Observer** | Spectators (up to 6) | Live GOTV 3D (`StartReplay`, all-vision) | No | Map + `.SC2Interface` | **Zero** (isolated; broadcasts camera at 3–4 Hz only when followed) |
| **Caster** | Spectators (up to 6) | Live GOTV 3D + **Follow-Observer Camera** + **Pro Caster HUD** | No | Map + `.SC2Interface` | **Zero** (isolated; can lock onto any Observer's camera) |
| **Referee** | Spectators (up to 6) | Live GOTV 3D + Live Ping Telemetry | **Yes** (Move slots, assign roles, Kick) | Map + `.SC2Interface` | **Zero** (isolated; Milestone 2 adds match admin controls) |

- **Up to 6 concurrent Spectators** (`MAX_SPECTATORS = 6`) can join any lobby without taking player slots or blocking player Ready states.
- **Disconnect Isolation:** If any Observer, Caster, or Referee joins mid-match, closes SC2, or loses internet, P1 ↔ P2 lockstep continues with **0 ms interruption**.

---

## 2. Empirical `SC2_x64.exe` (`Base98745`) Engine Findings

All design decisions are backed by live multi-instance tests on `SC2_x64.exe` `5.0.17.98745`:

1. **Why Native 3-Agent Multiplayer Is Impossible in `s2clientprotocol`:**
   - `RequestCreateGame` with `[Participant, Participant, Observer]` **and** `[Participant, Computer, Observer]` both fail with:
     `InvalidPlayerSetup: "Only 1v1 is supported when using multiple agents"`.
   - Adding extra `clientPorts` still caps live lockstep at 1 remote peer (a 3rd peer steals Player ID 2 and hangs P2).
2. **Why GOTV Mid-Game Replay Streaming (`RequestSaveReplay` → `RequestStartReplay`) Is the Winner:**
   - Calling `RequestSaveReplay()` while `Status.in_game` succeeds in **31–41 ms** on SC2 Host **and** **32–37 ms** on SC2 Guest (live-verified on `Base98745`), producing valid growing MPQ `.SC2Replay` snapshots while both P1 and P2 remain smoothly `Status.in_game`. This guarantees Lobby Host continues capturing `/live-replay` snapshots cleanly even when swapped to **`SC2 GUEST`** during SAC Auto-Swap or Player 1 slot swaps.
   - `TempWriteReplayP1/P2` stay 0 bytes on disk during play, so `RequestSaveReplay()` is the reliable live producer.
   - `RequestStartReplay(observedPlayerId = 0)` opens snapshots in full all-vision Observer mode with **no `GuestInputUnlock.exe` required** (100% SAC-safe).
3. **Engine Quirks Handled Automatically:**
   - **`realtime: true` on `RequestStartReplay` does not auto-advance loops on `Base98745`:** Playback is driven by a drift-compensated `process.hrtime.bigint()` paced `RequestStep` loop (`22.4` loops/sec at `1x` Faster speed; `RequestStep(2000)` fast-forward chunks stepping down cleanly near the target loop).
   - **`replayInfo.gameDurationLoops` can report `0` on very early snapshots:** The observer loop checks `ResponseStep.simulationLoop` and `Status.ended` so reaching the end of any snapshot always triggers a clean swap/reload instead of stalling.
   - **DirectX 11 GPU contention & DPI-Aware Borderless Maximization:** Running two `SC2_x64.exe` windows simultaneously in Windowed Fullscreen (`displayMode: 2`) can trigger `"Graphics device is not available at this time"`. Observer instances therefore always launch in **`-displaymode 0` (Windowed)** with explicit physical monitor resolution (`-width <W> -height <H> -windowwidth <W> -windowheight <H>`, queried via Per-Monitor V2 DPI-aware `getPrimaryMonitorRect()`), and apply DPI-aware borderless full-monitor Win32 styling (`SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)` + `SetWindowLongPtr` `WS_POPUP | WS_VISIBLE` + `SetWindowPos` verified against `GetWindowRect === rcMonitor` in `applyBorderlessPopupWindow()`) with **strictly serialized spawning** (Standby Instance B is never spawned until Active Instance A passes `RequestPing` and enters `in_replay`). This prevents both DX11 contention and high-DPI viewport cropping.
   - **Enforced Initial GOTV Buffer (Eliminates 10s Restart Loop):** Launching Active SC2 on the initial 6s snapshot traps Active permanently 6–10s behind live, hitting `Replay Complete` every 10 seconds. Spectators now **hold spawning Active SC2** until the match has accumulated at least `initialBufferSec` (default **`35s`**, matching selectable `20s` / `35s` / `50s`) while displaying a live countdown (`Buffering live GOTV stream... 18s / 35s`) and a **`Watch Immediately (10s chunks)`** override button. Once Active launches at `0:00` with a `>= 35s` replay, Standby preloads when remaining buffer drops below `max(15s, 1.5 * lastCatchupMs)` and swaps BEFORE Active reaches EOF (with `<= 2s` safety margin and structured `[GOTV Swap]` logging of `activeLoop`, `snapshotMaxLoop`, `standbyCatchupMs`, `swapSuccess`, and `fallbackReason`). If single-SC2 fallback ever runs, it waits for a snapshot with **`>= 25s`** of new runway instead of reloading every 10s.
   - **Verified Focus Replay-Bar Hotkey (`Ctrl+Shift+T`) & Zero-Choke Telemetry:** `Ctrl+Shift+T` / `Ctrl+W` are sent only AFTER `in_replay` renders its first `>= 20` stepped loops (never during the loading screen) and only after verifying `GetForegroundWindow() === hwnd` (`ForceForeground` + `AttachThreadInput` fallback), with structured `[GOTV Hotkey]` logging and automatic single retry if unfocused. Raw `RequestObservation` polling remains strictly gated to **0 Hz by default** (1–2 Hz ONLY while `/caster-hud` has an active client; 3–4 Hz camera polling ONLY while another Spectator is in `Follow: <ThisObserver>` mode).
   - **`-listen` `RequestStartReplay` ignores `Variables.txt` `observerinterface=`:** SC2's offline API always renders the Default Observer/Replay HUD in `-listen` mode. To give casters true `Observer++` / `WCS 3.0` / `Minimal` layouts with **zero replay controls**, SC2 LAN Client includes a built-in transparent **Pro Caster HUD** (`/caster-hud`) powered by gated 1–2 Hz `ObservationRaw` telemetry.

---

## 3. How Live GOTV Observing Works End-to-End (Implemented)

```text
  [P1 Host SC2] <=== Direct UDP + 3x FEC Lockstep ===> [P2 Guest SC2]
        │
        │  RequestSaveReplay() (~35 ms, at t=6s then every 10s;
        │  ONLY when spectators.length > 0 — zero overhead in pure 1v1)
        ▼
  [LobbyHost]
    • Stores latest Buffer in memory (seq, size, updatedAt, matchEnded)
    • Serves GET /live-replay (with X-Replay-Seq & X-Match-Ended headers)
    • NAT-Relay fallback: request_live_replay_relay -> uploadMapToRelay()
    • Broadcasts { type: 'live_replay_ready' } to Spectators ONLY
        │
        ▼
  [Observer / Caster / Referee SC2_x64.exe]
    • Auto-launches via launchLiveObserver() on first snapshot (~6s) in displayMode=0 + WS_POPUP borderless
    • Strictly serialized Standby SC2 spawn (after Active passes RequestPing + in_replay)
    • Paced hrtime RequestStep loop (Pause / 1x / 2x / 4x / Buffer 15s-30s-45s / Sync Live)
    • Preloads Standby ONLY when remaining buffer < max(12s, 1.5 * lastCatchupMs), fast-forwards via RequestStep(2000),
      copies camera (x,y) via ActionObserverCameraMove, and swaps windows seamlessly (single-SC2 fallback obeys same buffer)
    • 0 Hz default ObservationRaw polling (1-2 Hz only with /caster-hud open; 3-4 Hz camera only when followed)
    • Per-PID hotkey tracking (Ctrl+Shift+T / Ctrl+W) so swaps/reloads never invert UI state
    • Final matchEnded=true snapshot preserved after match ends so delayed spectators see the GG
```

### Key Implementation Files
- **Protobuf & SC2 Client:** [src/proto/sc2proto.js](file:///e:/sc2%20lan/src/proto/sc2proto.js), [src/sc2/sc2Client.js](file:///e:/sc2%20lan/src/sc2/sc2Client.js) (`RequestStartReplay`, `RequestStep`, `RequestReplayInfo`, `RequestGameInfo`, `RequestObserverAction` / `ActionObserverCameraMove`, `ObservationRaw` decoding).
- **Observer Runner & Telemetry:** [src/sc2/launcher.js](file:///e:/sc2%20lan/src/sc2/launcher.js), [src/sc2/casterTelemetry.js](file:///e:/sc2%20lan/src/sc2/casterTelemetry.js).
- **Lobby Signaling & Snapshot Serving:** [src/net/lobbyHost.js](file:///e:/sc2%20lan/src/net/lobbyHost.js), [src/server.js](file:///e:/sc2%20lan/src/server.js).
- **UI & Pro Caster Overlay:** [public/index.html](file:///e:/sc2%20lan/public/index.html), [public/app.js](file:///e:/sc2%20lan/public/app.js), [public/caster-hud.html](file:///e:/sc2%20lan/public/caster-hud.html).

---

## 4. Caster Controls, Hiding Replay UI & Pro Caster HUD (Implemented)

When a Spectator is in an active match, the **GOTV Live Observer Bar** appears in the Active Lobby with:

| Control | Behavior |
| :--- | :--- |
| **`Pause` / `1x` / `2x` / `4x`** | Adjusts paced `RequestStep` playback speed (`0` / `22.4` / `44.8` / `89.6` loops/sec). |
| **`Sync Live`** | Immediately fetches the newest Host snapshot, reloads in-place, and fast-forwards to the configured buffer behind the live edge. |
| **`Buffer: 20s / 35s / 50s`** | Selects the initial & playback GOTV buffer behind live (default **`35s`**); holds initial launch until buffered (with `Watch Immediately` override) so Active never hits `Replay Complete` every 10s. |
| **`Watch Live in SC2`** | Shown if a Spectator joins mid-match or closes SC2 and wants to reopen the live stream. |
| **`Camera: Free` / `Follow: <Name>`** | Locks the Caster's 3D SC2 camera onto another Spectator/Observer's live view (notifies `LobbyHost` via `observer_follow` so the followed Observer activates 3–4 Hz camera polling). |
| **`Hide Bar`** | Sends `Ctrl+Shift+T` to SC2 (tracked per `SC2_x64.exe` PID so reloads/swaps never invert state), collapsing the replay timeline scrubber. |
| **`Pure 3D`** | Sends `Ctrl+W` to SC2 (tracked per PID), hiding SC2's entire bottom console so OBS captures pure edge-to-edge 3D gameplay with **zero replay controls**. |
| **`Caster HUD`** | Opens `http://127.0.0.1:7777/caster-hud` (and copies the URL to clipboard for an **OBS Browser Source**); registers over `/ws` (`register_caster_hud`) to activate 1–2 Hz `ObservationRaw` telemetry. |

### Pro Caster HUD (`/caster-hud`) Layouts
Powered by gated 1–2 Hz `ObservationRaw` unit/production/army telemetry (only polled while `/caster-hud` has an active client; 0 Hz otherwise; zero replay controls anywhere; hover top-right corner to switch live or pass `?layout=observerpp|wcs|minimal`):
- **`Observer++` (Default):** Top VS scoreboard (player names, race pills, workers, army supply, bases, live `MM:SS` clock & map) + Left **Production Queue** (live buildings/units with % progress bars) + Right **Army Composition** chips.
- **`WCS 3.0`:** Esports bottom-edge broadcast bar (side-by-side P1 vs P2 army & production) + compact top VS clock.
- **`Minimal`:** Clean top VS scoreboard + live clock only.

---

## 5. Follow-Observer 3D Camera Sync (Implemented)

In tournament casts, a dedicated **Observer** controls the camera while one or more **Casters** focus purely on commentary:

1. **Gated Broadcast (3–4 Hz, Delta-Filtered, Follower-Triggered):** When a Caster selects `Follow: <ObserverName>`, `LobbyHost` records `followingPeerId` (`observer_follow`) and broadcasts state so the followed Observer enables 3–4 Hz (`280 ms`) `ObservationRaw.camera { x, y }` polling. When nobody is following that Observer, camera polling drops to **0 Hz**. Only when the camera moves by `≥ 0.25` world units does it emit `{ type: 'observer_camera', x, y, gameLoop }` to `LobbyHost`.
2. **Spectator-Only Relay:** `LobbyHost` relays `observer_camera` **exclusively to other connected Spectators** — Player 1 and Player 2 never receive camera packets.
3. **Smooth Camera Lock:** Any Caster who selects `Follow: <ObserverName>` in the GOTV bar applies incoming `(x, y)` coordinates via `RequestObserverAction` → `ActionObserverCameraMove`.
4. **Fail-Safe Reset:** If the followed Observer leaves the lobby, the Caster automatically reverts to `Camera: Free`. Switching back to `Camera: Free` immediately restores manual panning/minimap control.

---

## 6. Live In-Game Ping & Telemetry (Implemented)

- **Pre-Game Lobby:** Every connected Player and Spectator runs a 2-second WebSocket `lobby_ping` → `lobby_pong` RTT check and reports smoothed `pingMs` to `LobbyHost` (displayed as Emerald `<50 ms`, Amber `50–150 ms`, Crimson `>150 ms`).
- **In-Game:**
  - Players with an active `SC2Tunnel` Direct UDP link automatically switch to true peer-to-peer UDP RTT (`MAGIC_PING`/`MAGIC_PONG`), shown in both the Lobby Roster and Top Status Bar (`In-Game • Direct UDP+FEC (XXms)`).
  - Spectators and non-tunnel peers continue lightweight `lobby_ping` updates during `in_game` so their ping stays live.
  - *(Note: SC2's own in-game `Ctrl+Alt+F` only displays Battle.net server ping, so in offline `-listen` LAN mode SC2's built-in overlay only shows FPS — the real P2P ping is always in SC2 LAN Client.)*

---

### Completed GOTV Robustness Pass & Remaining Constraints

The GOTV robustness pass is now **implemented** (`src/sc2/launcher.js`, `src/sc2/casterTelemetry.js`, `src/net/lobbyHost.js`, `src/server.js`):
- **DX11-Safe Seamless Dual-Buffering (`seamlessDualBuffer: true` default):** Observer SC2 instances launch in `displayMode: 0` (Windowed) with borderless Win32 `WS_POPUP` + monitor-rect styling (`applyBorderlessPopupWindow`) and strictly serialized spawning (Standby waits until Active passes `RequestPing` + `in_replay`), with clean single-SC2 fallback if Standby fails to spawn.
- **Real GOTV Buffer & Adaptive Preloading:** Default `30s` buffer (selectable `15s`/`30s`/`45s`); never reloads on every 10s snapshot and only preloads/reloads when Active's remaining buffered loops drop below `max(12s, 1.5 * lastCatchupMs)` (or manual `Sync Live`).
- **High-Throughput Catch-Up & Zero-Choke Telemetry:** `RequestStep(2000)` catch-up chunks (stepping down near `targetSwapLoop`) with Standby telemetry paused, `0 Hz` default `ObservationRaw` polling (1–2 Hz only with `/caster-hud` connected; 3–4 Hz camera only when followed), drift-compensated `process.hrtime.bigint()` pacing, and per-PID `Ctrl+Shift+T` / `Ctrl+W` hotkey tracking.

**Remaining Constraints:**
1. **Late-Game `O(N)` Catch-Up in Very Long Macro Games (Single-SC2 Fallback):** While `RequestStep(2000)` and dual-buffer preloading hide catch-up completely behind the 30s buffer, if Standby cannot spawn on a low-VRAM machine and falls back to single-SC2 mode, 25+ minute macro games will still experience a brief catch-up pause on reload.
2. **Offline `-listen` Interface Override:** SC2's `-listen` `RequestStartReplay` ignores `Variables.txt` `observerinterface=`, so custom pro broadcast layouts remain served via `/caster-hud` + `Pure 3D` (`Ctrl+W`).

---

## 7. Referee Functions — Working Today vs. Milestone 2 Spec

### Working Today (Milestone 1 + 1.5)
- **Full Roster Admin:** Referees share Host-level role assignment controls (`assign_role`): move any peer into `Player 1`, `Player 2`, `Caster`, `Observer`, `Referee`, or `Kick`.
- **Live Match Oversight:** Referees see live pre-game & in-game ping pills for every participant, use lobby chat, and watch the match live in-engine via GOTV + Pro Caster HUD.
- **Smart App Control Auto-Swap & Pre-Launch Visibility:** Two-signal fail-closed SAC detection (`GuestInputUnlock.exe --probe` + `VerifiedAndReputablePolicyState` registry check) is awaited before hosting/joining and synced via `unlock_status`. `LobbyHost.computeSc2MatchHost()` cleanly decouples `sc2MatchHostPeerId` from Lobby Host ownership, displaying pre-launch **`HELPER OK` / `SAC BLOCKED` / `HELPER BLOCKED` / `PROBING...`** and **`SC2 HOST` / `SC2 GUEST`** badges (plus live in-game **`UNLOCK APPLIED` / `UNLOCK FAILED (code N)` / `UNLOCK PENDING`** badges) on every player row and an **Auto-Swap Active** banner when SAC Auto-Swap is engaged.

### Planned Specification — How Referee Admin Should Work Next (Milestone 2)
1. **Series Tracker (`Bo1` / `Bo3` / `Bo5` / `Bo7`):**
   - Host or Referee sets series format in lobby; scores (`P1: 1 — P2: 0`) persist across map changes and auto-archive replays into `replays/<Date>_<P1>_vs_<P2>_Bo3/Game1_<Map>.SC2Replay`.
   - Series score automatically displays on the **Pro Caster HUD** (`/caster-hud`) scoreboard.
2. **In-Game Referee Broadcasts (`ActionChat`):**
   - Referee types an announcement in the lobby admin bar → `LobbyHost` relays `{ type: 'ref_announcement', text }` to P1/P2 → their `SC2MatchRunner` injects an official in-game chat broadcast via `s2clientprotocol` `ActionChat(Channel.Broadcast)`.
3. **Coordinated Pause / Resume & Abort:**
   - **Coordinated Abort / Return to Lobby:** Referee clicks *Abort Match* → `LobbyHost` broadcasts `match_abort` → both P1 and P2 call `RequestLeaveGame`, save the partial `.SC2Replay`, and return to the lobby with series score preserved.
   - **Coordinated Pause:** Evaluate `RequestStep` / in-game pause hotkey coordination so Referees can pause a tournament game cleanly on tech issues.
4. **Rehost / Resume from Replay (Disconnect Recovery):**
   - If a player crashes/disconnects mid-match, Host or Referee clicks **Rehost from Replay**, attaches the most recent `.SC2Replay` (auto-located from Host's final/latest GOTV snapshot!), serves it over `GET /replay`, picks the **Resume GameLoop / Timestamp** (e.g. 5s before disconnect), confirms Player/Spectator slots, and resumes live control via `RequestStartReplay` + `Humanstart takeover` (pending live `Base98745` takeover verification).
