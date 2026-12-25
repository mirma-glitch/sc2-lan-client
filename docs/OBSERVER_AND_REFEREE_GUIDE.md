# Observer and Referee Guide

How spectators watch a match today, what was measured, and the engine findings behind it (`SC2_x64.exe` `Base98745`). Planned referee features are in [ROADMAP.md](ROADMAP.md).

> **Test status:** everything measured here ran on one PC, partly with simulated ping. The native Observer passed with Smart App Control on and off. A match on three real PCs is still open.

> **In transition (PR 4):** the lobby no longer starts the native Observer of section 2. A [Virtual Observer](VIRTUAL_OBSERVER_PLAN.md) takes the lobby's observer slot instead. Until its viewer side (Phase 3) is built, every spectator gets the delayed replay.

## 1. Roles

Up to 6 spectators can join a lobby. They take no player slot and need no Ready, but launch waits until they have the map and any observer mod.

| Role | Watching | Lobby rights |
|---|---|---|
| Observer, Caster | Native view for one, delayed replay for the rest | None |
| Referee | Same | Same role controls as the host: move peers between slots and roles, kick |

- The lobby host can take a spectator role but cannot watch their own lobby.
- Every member's ping is shown in the lobby and during the match.
- The host can pick an `.SC2Interface` observer mod; it syncs to spectators and is set in their `Variables.txt`. SC2 ignores that setting for API replays. Whether the native Observer shows it was not tested.

## 2. Native Observer

One spectator joins the match as a real SC2 observer: live, with sound, full frame rate, free camera and SC2's own observer panels.

### Who gets it
The first spectator for whom all of these hold:
- The match is the lobby host against one other human player, and no earlier native launch failed in this lobby.
- The other player and the spectator run a compatible app version.
- The helper works on the SC2 match host's PC and on the spectator's PC.
- All three games run on one PC, or on three different PCs. Two on one PC is refused.
- The spectator has a direct UDP connection to **both** players.
- Both connections fit the match's turn length.

**Only the players' connection picks the turn length.** An Observer never makes it longer. Limits for the Observer's slower connection:

| Turn | Highest median RTT | Highest p90 RTT |
|---|---|---|
| 62 ms | 100 ms | 124 ms |
| 100 ms | 165 ms | 200 ms |
| 150 ms | 275 ms | 300 ms |

The lobby shows `NATIVE`, `CHECKING`, `DELAYED REPLAY` or `ENDED` for each spectator. Everyone who is refused gets the replay, with the reason.

### Leaving
An Observer is part of SC2's lockstep, so how they leave matters. Measured on localhost with 62 ms turns, 1-3 runs each:

| Event | Both players' game stops for |
|---|---|
| Observer leaves through F10 | 0 s |
| App's Stop button or Alt+F4, then Yes in SC2 | 0 s |
| Observer's SC2 crashes or is killed | 14.7-15.0 s |
| Observer loses the network | 16.6 s |

- After a stall the match resumes by itself with "Observer has left the game!".
- After a lost connection or a failed view, the spectator falls back to the delayed replay.
- **Use F10 or Stop to leave.** A second Stop within 20 s forces SC2 closed and causes the stall.
- A slow Observer can slow both players. Changing display mode or fullscreen on the Observer's PC cost about 2 s once or twice in tests.
- The app closes a silent connection after 5 s (`EDGE_SILENCE_MS`). Waiting 16 s instead gave a 27.8 s stall.

### Performance
Observer frame rate was 170-240 FPS with its window in front and about 30 FPS in the background. In 12-15 s runs through the app, the three game loops stayed within 1 of each other at 62 ms turns, and at 150 ms turns with about 260 ms ping. An earlier 5-minute harness session had a 286 FPS median and loops within 3.

### Observer orders
The input unlock shows command cards on the Observer, but **no order landed** in 4 runs. Tried on both players' units: move, attack, stop, train, rally, cancel and build, by hotkey, right-click and button. The same inputs on the match host worked. Only Terran workers and a Command Center were tested, and no modified client.

Both flag bits are needed: with Bit 10 alone, SC2 froze about 2 s into the match (2 of 2 runs).

## 3. Delayed replay (fallback)

One SC2 window plays replay snapshots of the running match.

1. The SC2 on the lobby host's PC saves a snapshot after 6 s and then every 10 s (about 35 ms each), only while someone needs it.
2. Spectators fetch it from `/live-replay`, or through the relay.
3. SC2 opens once the buffer is full: 20, 35 (default) or 50 s. **Watch now** skips the wait, but playback then pauses often.
4. Playback is paced by `RequestStep` at 22.4 loops/s, with Pause, 1x, 2x, 4x and **Sync Live**.
5. A newer snapshot loads when less than `max(15 s, 1.5 x last load time)` is left and it adds at least 25 s.

Loading replays from the start and fast-forwards, so there is a visible pause that grows in long games. It has no effect on the players' lockstep.

*Retired 2026-12-25:* dual-buffer GOTV with two SC2 windows, the browser caster HUD, camera follow and the replay-bar hotkeys. The code is in git at `16033cb`.

## 4. How the native Observer works

SC2's API refuses a third agent, but the LAN lobby underneath has 14 observer slots. The game is created for two players; the third SC2 joins like a player, and its helper marks it as an observer before the join is sent.

All addresses are in `src/sc2/helper/profiles.json`. Order matters, and each old value is checked first.

| # | PC | Address | Write | When |
|---|---|---|---|---|
| 1 | SC2 match host | `0x04056056` (1 byte, start latch) | 0 -> 1 | `0x04056055` becomes 1, before anyone joins |
| 2 | Observer | `peer+0x194` (4 bytes, role) | 0 -> 1 | Local peer exists with state 0; the window is 3-4 ms |
| 3 | SC2 match host | Observer's ready byte, `[[0x04056060]+0x10] + 2*slot + 1` | 1 -> 0 | All three are ready |
| 4 | SC2 match host | `0x04056056` | 1 -> 0 | Together with 3 |
| 5 | Observer | `0x04055FCC` (4 bytes, API state) | 5 -> 3 | First time it reads 5 |
| 6 | Observer | `0x03A07B80` (4 bytes, `-listen` value) | `0x39` -> 0 | Directly after 5 |
| 7 | Observer | Guest input unlock | Bit 10 -> 0, Bit 6 -> 1 | About 1.5 s after 5 |

`peer` is the pointer at `[0x0572C890] + 0x9980`.

**Why each write is needed**
- **1, 3, 4:** SC2 starts when *exactly* two members are ready, and observers count. Without the hold, an Observer who is ready first would start the match without the second player.
- **2:** `JoinGame` always asks for a player slot; `observed_player_id` is not used in multiplayer.
- **5:** in API states 5-7 a per-frame tracker (`0x00B42BB0`) reads the local player object. An observer (player 16) has none, so SC2 crashes. State 3 skips it and does not limit the frame rate; states 1 and 8 cap it at about 20 FPS.
- **6:** outside states 5-7, sound is off and rendering is limited while `-listen` is set. Clearing it restores both. If it cannot be cleared, the helper sets `0x043C5661` = 1 instead: full frame rate, no sound.

**Consequences**
- In state 3 SC2 answers no API requests. The app watches the process and closes it by PID.
- Leaving through the menu keeps state 3. The signal is the lobby phase at `0x05690118` going to 0.
- The helper stays resident and repeats writes 5-7 if the engine undoes them.

### Network layout
The three SC2s form a mesh: Guest -> Host, Observer -> Host and **Observer -> Guest**, all TCP plus UDP.

| Role | UDP `gamePort` | TCP `basePort` |
|---|---|---|
| SC2 match host | 5678 | 5679 |
| Guest | 5680 | 5681 |
| Observer | 5682 | 5683 |

- Each PC's tunnels impersonate the other two SC2s on `127.0.0.1` with the same port numbers, so no packet needs rewriting.
- The SC2 host announces its lobby only to the Guest's port. `LobbyAnnouncer` copies that packet to the Observer until it answers.
- The Observer and the other player exchange addresses through the lobby host, then connect directly.
- If all three run on one PC, `LocalMeshRelay` copies the announcement on separate local ports.

## 5. Engine findings

Useful for future work. "Code" means read from disassembly only.

### Ruled out
| Idea | Result |
|---|---|
| Observer or third player in `CreateGame` | `InvalidPlayerSetup: Only 1v1 is supported when using multiple agents` |
| `[Participant, Observer]` | Accepted, but the "observer" joins as a normal Player 2 |
| Third client with extra port sets | Becomes Player 2 or never finishes joining |
| Raw replay of recorded host frames to a spectator SC2 | Fails: it answers the handshake but sends no `0x0b` turn frame |
| Holding or reordering the ready message in the tunnel | Not recommended (code): it shares an ordered stream with all lobby traffic |
| Changing a peer's sync flags (`peer+0x18`) | They are not a role; a desync risk (code) |
| Appending turns to a running replay | No decoded turn list was found to append to (code) |
| `mpsc2`-style bridge | Needs DLL injection, and has no observers or `Base98745` profile |
| Starting SC2 under a debugger | SC2 exits by itself with code 1 (2 of 2 runs) |

### LAN wire format
From localhost captures; relevant to the planned wire-side virtual observer.

- **UDP discovery:** Host `0x01` -> joiner `0x02` -> Host `0x04`. The last one holds Host's TCP port (offset 42, big-endian in the PR 3 captures), host name, map path and game description.
- **TCP handshake:** joiner `0x00` -> Host `0x01` -> joiner `0x07` (join) -> Host `0x09` (lobby, slots, seed) -> initial state blobs in both directions -> about 16 `0x0b` turn frames per second.
- **Role on the wire:** one byte differs in the join frame of an observer: `0x00` -> `0x04`, 8th from the end. Only one name length was captured. Setting it in the tunnel was not tested.
- **Join ports:** joiners encode their port in the `0x07` frame as `port >> 7, port & 0x7f`. The Observer dials the port the Guest names there.
- **`0x09` nonce echo** (offset 26, u32 LE): `(guestNonce & ~7) | hostToken`. `guestNonce` is at offset 30 of the joiner's `0x00`; `hostToken` is the low 3 bits of byte 10 of Host's `0x01`. Held in 8 of 8 captures.
- **`0x0b` field** (offset 10): `(value16 << 3) | senderToken`. Both sides carry the same `value16` for a sequence number (751 of 751 frames). **How it is derived is unknown**, and is the main suspect for the failed raw replay.
- **Ready message:** a 19-byte `0x0B` frame ending `00 00 2S 01 00`, S = slot, about 125 ms after the join. Most likely meaning, not proven.

### Lobby and start state
- Lobby state `0x05690118`: `+0` phase, `+4` max users (2), `+5` max observers (14), `+8` slot count, `+0x10` slots of `0x988` bytes (`+0` control, `+2` user, `+0x10` role: 0 player, 1 spectator, 2 referee).
- Ready list `[[0x04056060]+0x10]`: 16 pairs of bytes, one pair per slot; `01 01` is ready.
- The start check `0x00F47AD0` compares the count with exactly 2 and runs only on the SC2 host (code).
- The referee role value (2) was not tested.

### Replays
- `RequestSaveReplay` works during a match on both players' SC2s in 31-41 ms.
- `RequestStartReplay` with `realtime: true` does not advance by itself; the app steps it.
- `gameDurationLoops` can be 0 for very early snapshots.
