# Observer and Referee Guide

How spectators watch a match today, what was measured, and the engine findings behind it (`SC2_x64.exe` `Base98745`). Planned referee features are in [ROADMAP.md](ROADMAP.md).

> **Test status:** everything measured here ran on one PC. The live view has not been tried on several real PCs, with real latency, or in a long match.

## 1. Roles

Up to 6 spectators can join a lobby. They take no player slot and need no Ready, but launch waits until those who can watch live have the map and any observer mod. In a Global lobby they need their own copies ([rules](ARCHITECTURE_AND_SAFETY.md#maps-and-observer-mods)).

| Role | Watching | Lobby rights |
|---|---|---|
| Observer | Live view, or `UNAVAILABLE` with the reason | None |
| Caster | Same, and shares their camera ([below](#following-the-casters-camera)) | None |
| Referee | Same | Starts the match; the host cannot while there is a Referee. Same control as the host over map, replay to resume, observer mod, slots, roles and kicking. After the lobby has moved, the only one with this control |

- The lobby host can take a spectator role. The match needs a player as host, so the lobby [moves to Player 1's PC](ARCHITECTURE_AND_SAFETY.md#moving-the-lobby-to-player-1), and the former host watches from there.
- Every member's ping is shown in the lobby and during the match.
- The host can pick an `.SC2Interface` observer mod; spectators download it in LAN lobbies and need their own copy in Global ones. It is set in their `Variables.txt`. SC2 ignores that setting for API replays. Whether the live view shows it was not tested.

## 2. Live view

Each spectator watches in their own SC2: with sound, full frame rate, free camera and SC2's own observer panels. Any number of the 6 spectators can do so.

Their SC2 is not connected to the players. A [Virtual Observer](VIRTUAL_OBSERVER_PLAN.md) in the lobby host's app takes the match's observer slot and records every turn. It sends that record to each viewer's app, which plays it into the viewer's SC2. In a match resumed from a replay there is no Virtual Observer; the players' link is recorded instead ([how](ARCHITECTURE_AND_SAFETY.md#resuming-a-replay)).

### Who gets it
- The match is the lobby host against one other human player, no earlier launch with an observer failed in this lobby, and both players run a compatible app version.
- The helper works on the SC2 match host's PC and on the spectator's PC.
- The spectator runs a compatible app version and has a connection to the **lobby host**: the lobby connection itself or, for someone who joined through the relay, UDP, directly or through a TURN relay. Match data never goes through the lobby relay. In the second case the two see each other's IP address; the lobby chat says so.

The lobby shows one of these for each spectator, with the reason. There is no fallback view.

| State | Meaning |
|---|---|
| `WAITING` | Getting ready: a second player, the map or the connection to the lobby host is still missing |
| `LIVE` | Can watch, or is watching |
| `UNAVAILABLE` | Cannot watch this match. It does not block the launch |
| `ENDED` | The view stopped: the connection was lost, SC2 failed, or the viewer closed it. It does not start again in the same match |

### Delay
- Viewers who are in the lobby before the launch are usually within about a second. The app shows the current number.
- **It never shrinks.** SC2 plays the record at normal speed only, so every hitch adds to it.
- **The turns of a spectator who is behind are timed for even motion**, in normal and resumed matches ([details](LATENCY_OPTIMIZATION_NOTES.md#spectator-pacing-built)). That adds no growing delay.
- **Joining during a match works, from the first turn.** That viewer stays behind by the time already played plus loading: 24 s when joining about 3 s into play.

### Following the Caster's camera
- In SC2, press **`3`** to select `LeadObs` and follow it. **`C`** stops following and starts it again. Do not press `C` right after `3`, because that turns it off.
- Position, zoom and rotation are shared. The camera trails the match by the Caster's own delay plus the viewer's.
- The lobby marks the person who steers with `CAMERA`. With several Casters it is the first; when they leave, the next one takes over.
- If the Caster drops out, the camera rests where it was. The match and everyone's view go on.
- A Caster more than 10 s behind the match does not share their camera. So a Caster should be in the lobby before the launch.
- Everyone in the match needs an app version with this feature; otherwise the chat says why it is off.

### Leaving
Viewers can close SC2, crash or lose the network at any time. Turn gaps at the players' side, 62 ms turns, everything on one PC:

| Phase | Longest gap, Host / Guest |
|---|---|
| No viewer yet | 93 / 65 ms |
| Viewer's SC2 starts, loads and joins mid-match (20 s) | 104 / 100 ms |
| Viewer watches | 94 / 68 ms |
| After the viewer's SC2 was killed | 93 / 65 ms |

A viewer whose connection takes no data for 30 s is dropped and shown as `ENDED`.

### Match end
The viewer sees the end as SC2 shows it, up to the "VICTORY!" screen with the winner's name, and closes SC2 whenever they like. Viewers who are behind still get the rest after the players have finished, unless a new match closes their SC2. When they leave SC2 themselves, a replay is saved, except after a Rehost ([rules](ARCHITECTURE_AND_SAFETY.md#after-the-match)).

If a player's SC2 crashes, the view waits with the other player and then shows the same Victory, in normal and resumed matches. Without an official result, for example if both players crash or the lobby host's app disappears, the view plays what it has, the app says `Match interrupted: ...`, and SC2 closes 5 s later.

### The earlier native Observer
Until the Virtual Observer, one spectator's SC2 joined the match itself. It was part of the lockstep: a crash or lost network on that PC stopped both players for 15-17 s. Leaving through F10 cost nothing. Its network code was removed 2026-12-25 in Phase 4b of the plan and is in git at `d6e3ead`. The launch path and the helper stay, because a viewer's SC2 starts the same way (section 4).

### Observer orders
Measured with the earlier native Observer; a viewer's input reaches no player. The input unlock shows command cards on the Observer, but **no order landed** in 4 runs. Tried on both players' units: move, attack, stop, train, rally, cancel and build, by hotkey, right-click and button. The same inputs on the match host worked. Only Terran workers and a Command Center were tested, and no modified client.

Both flag bits are needed: with Bit 10 alone, SC2 froze about 2 s into the match (2 of 2 runs).

## 3. Delayed replay (removed)

Removed 2026-12-25 in Phase 4a of the plan: replay snapshots of the running match, played in SC2 some seconds behind. The code is in git at `273f1ce`; an older version with two SC2 windows and a browser caster HUD is at `16033cb`. Finished matches are still saved to `replays/`.

## 4. How an SC2 observes natively

SC2's API refuses a third agent, but the LAN lobby underneath has 14 observer slots. The game is created for two players; an observing SC2 joins like a player, and its helper marks it as an observer before the join is sent. Today that is a viewer's SC2, which joins the lobby that `viewerFeed.js` imitates on its own PC. In the players' match the observer is the Virtual Observer, which needs only writes 1, 3 and 4.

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
The three members form a mesh over TCP: Guest -> Host, Observer -> Host and **Guest -> Observer**. UDP carries only discovery.

| Role | UDP `gamePort` | TCP `basePort` |
|---|---|---|
| SC2 match host | 5678 | 5679 |
| Guest | 5680 | 5681 |
| Virtual Observer | not used | 5683 (with a Caster: `LeadObs` 5683, `Observer` 5685) |

- Each player's tunnel impersonates the other player's SC2 on `127.0.0.1` with the same port numbers, so no packet needs rewriting.
- The Virtual Observer runs on the lobby host's PC. If the Guest is on another PC, its link to the observer is one more link in the players' tunnel (`extraTcp`), one per observer.
- If both players are on one PC there is no tunnel, so `LocalPlayerRelay` passes their traffic through local ports of its own.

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
- **Join ports:** joiners encode their port in the `0x07` frame as `port >> 7, port & 0x7f`. The Guest dials the port the Observer names there.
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
- `RequestStartReplay` with `realtime: true` does not advance by itself; it needs `RequestStep`.
- `gameDurationLoops` can be 0 for very early snapshots.
