# Observer, Caster & Referee Architecture & Specification

> **Living Document** — Documents both **how Observer, Caster, and Referee features work today** (live-verified on `SC2_x64.exe` `Base98745`) and **how upcoming Referee / Tournament Admin features should work** (Milestone 2).  
> **Safety Guarantee:** 100% offline `s2clientprotocol` (`-listen`), zero Battle.net interaction, zero DLL injection / `.text` patching, **100% Windows 11 Smart App Control (SAC) safe**, zero `npm` dependencies, and **zero impact on P1 ↔ P2 lockstep**.

---

## 1. Roles & Permissions Matrix

| Role | Roster Section | In-Engine 3D View | Role Assignment / Kick | Mod & Map Sync | Lockstep Impact |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Host** | Players (or Spectators) | Native 1v1 Player (or GOTV if moved) | Yes (Full Admin) | Authoritative Source | Runs SC2 Match Host (or Guest if SAC Auto-Swap) |
| **Player 1 / 2** | Players (Slots 1–2) | Native 1v1 Player (`CreateGame` / `JoinGame`) | No | Map auto-sync | Direct P1 ↔ P2 lockstep (`SC2Tunnel` UDP+FEC) |
| **Observer** | Spectators (up to 6) | Live GOTV 3D (`StartReplay`, all-vision) | No | Map + `.SC2Interface` | **Zero** (isolated; broadcasts camera at ~6 Hz) |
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
   - **`realtime: true` on `RequestStartReplay` does not auto-advance loops on `Base98745`:** Playback is driven by a drift-compensated paced `RequestStep` loop (`22.4` loops/sec at `1x` Faster speed; `RequestStep(500)` fast-forwards at ~39x speed in ~573 ms).
   - **`replayInfo.gameDurationLoops` can report `0` on very early snapshots:** The observer loop checks `ResponseStep.simulationLoop` and `Status.ended` so reaching the end of any snapshot always triggers a clean reload instead of stalling.
   - **DirectX 11 GPU contention on 2 local SC2 instances:** Running two `SC2_x64.exe` windows simultaneously in Windowed Fullscreen (`displayMode: 2`) can trigger `"Graphics device is not available at this time"`. Single-SC2 in-place reload (`seamlessDualBuffer: false` in both `src/sc2/launcher.js` and `src/server.js`) is therefore the active safe default, while dual-buffer Standby SC2 swapping is opt-in/experimental.
   - **`-listen` `RequestStartReplay` ignores `Variables.txt` `observerinterface=`:** SC2's offline API always renders the Default Observer/Replay HUD in `-listen` mode. To give casters true `Observer++` / `WCS 3.0` / `Minimal` layouts with **zero replay controls**, SC2 LAN Client includes a built-in transparent **Pro Caster HUD** (`/caster-hud`) powered by live 2 Hz `ObservationRaw` telemetry.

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
    • Auto-launches via launchLiveObserver() on first snapshot (~6s)
    • RequestStartReplay(observedPlayerId=0, options={ raw: true, score: true }, disableFog=true)
    • Paced RequestStep loop (Pause / 1x / 2x / 4x / Sync Live)
    • Seamless in-place RequestStartReplay + chunked RequestStep(500) catch-up on new snapshots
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
| **`Sync Live`** | Immediately fetches the newest Host snapshot, reloads in-place, and fast-forwards to ~2 seconds before the live edge. |
| **`Watch Live in SC2`** | Shown if a Spectator joins mid-match or closes SC2 and wants to reopen the live stream. |
| **`Camera: Free` / `Follow: <Name>`** | Locks the Caster's 3D SC2 camera onto another Spectator/Observer's live view (see §5). |
| **`Hide Bar`** | Sends `Ctrl+Shift+T` to SC2 (auto-applied on launch), collapsing the replay timeline scrubber (`0:02 / 16:47` → `0:02`). |
| **`Pure 3D`** | Sends `Ctrl+W` to SC2, hiding SC2's entire bottom console so OBS captures pure edge-to-edge 3D gameplay with **zero replay controls**. |
| **`Caster HUD`** | Opens `http://127.0.0.1:7777/caster-hud` (and copies the URL to clipboard for an **OBS Browser Source**). |

### Pro Caster HUD (`/caster-hud`) Layouts
Powered by live 2 Hz `ObservationRaw` unit/production/army telemetry from the Observer's `SC2_x64.exe` (zero replay controls anywhere; hover top-right corner to switch live or pass `?layout=observerpp|wcs|minimal`):
- **`Observer++` (Default):** Top VS scoreboard (player names, race pills, workers, army supply, bases, live `MM:SS` clock & map) + Left **Production Queue** (live buildings/units with % progress bars) + Right **Army Composition** chips.
- **`WCS 3.0`:** Esports bottom-edge broadcast bar (side-by-side P1 vs P2 army & production) + compact top VS clock.
- **`Minimal`:** Clean top VS scoreboard + live clock only.

---

## 5. Follow-Observer 3D Camera Sync (Implemented)

In tournament casts, a dedicated **Observer** controls the camera while one or more **Casters** focus purely on commentary:

1. **Broadcast (~6 Hz, Delta-Filtered):** Any Spectator in `Camera: Free` mode polls `ObservationRaw.camera { x, y }` every ~160 ms. Only when the camera moves by `≥ 0.25` world units does it emit `{ type: 'observer_camera', x, y, gameLoop }` to `LobbyHost`.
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

### Known GOTV Limitations & Planned Robustness Pass

The current single-SC2 GOTV implementation is live-verified and safe for short-to-medium games, with the following known limitations slated for a future robustness pass:

1. **Late-Game O(N) Catch-Up Scaling:** On single-SC2 in-place reloads, `RequestStep(500)` fast-forward (~873 loops/sec on `Base98745`) grows linearly with match time (~15s at 10:00, ~30s+ at 20:00), which will outgrow short reload intervals in long macro games.
2. **DX11-Safe Dual-Buffering Path:** Re-enabling seamless Standby SC2 swapping requires forcing Observer instances to `displayMode: 0` (Windowed) with borderless Win32 styling (`WS_POPUP` + monitor rect) and serializing startup (do not spawn Standby until Active passes `RequestPing` and renders its first frame) to avoid DX11 `"Graphics device is not available"` errors.
3. **Adaptive GOTV Chunk Preloading:** Keep Host snapshot saves frequent (~10–15s), but trigger Standby preloads adaptively based on remaining playback buffer (`max(15s, 1.5 * lastCatchupMs)`) rather than reloading on every snapshot.
4. **Catch-Up Throughput & Hotkey Idempotency:** Benchmark larger catch-up steps (`RequestStep(2000–4000)`) with telemetry polling paused during catch-up, and track `Ctrl+Shift+T` / `Ctrl+W` toggle state per `SC2_x64.exe` PID so reloads never invert UI visibility.

---

## 7. Referee Functions — Working Today vs. Milestone 2 Spec

### Working Today (Milestone 1 + 1.5)
- **Full Roster Admin:** Referees share Host-level role assignment controls (`assign_role`): move any peer into `Player 1`, `Player 2`, `Caster`, `Observer`, `Referee`, or `Kick`.
- **Live Match Oversight:** Referees see live pre-game & in-game ping pills for every participant, use lobby chat, and watch the match live in-engine via GOTV + Pro Caster HUD.
- **Smart App Control Auto-Swap & Pre-Launch Visibility:** Two-signal fail-closed SAC detection (`GuestInputUnlock.exe --probe` + `VerifiedAndReputablePolicyState` registry check) is awaited before hosting/joining and synced via `unlock_status`. `LobbyHost.computeSc2MatchHost()` cleanly decouples `sc2MatchHostPeerId` from Lobby Host ownership, displaying pre-launch **`UNLOCK OK` / `SAC BLOCKED` / `PROBING...`** and **`SC2 HOST` / `SC2 GUEST`** badges on every player row plus an **Auto-Swap Active** banner when SAC Auto-Swap is engaged.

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
