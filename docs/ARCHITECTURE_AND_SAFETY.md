# Architecture and Safety

App `v2.2.1` | SC2 `Base98745` (`5.0.17.98745`) | Node.js 22.2+, Windows x64, zero `npm` dependencies, plus signed portable Python 3.14.11 for the memory helper.

## 1. Overview

```text
 Browser UI (public/)
      | HTTP + WebSocket, 127.0.0.1:7777
 src/server.js ---- ConfigStore (data/config.json, data/history.json)
      |
      |-- LobbyHost          lobby, Ready gating, file sync     0.0.0.0:7780
      |-- LanDiscovery       UDP 41234
      |-- GlobalRelay        public lobby list                  Cloudflare Worker or ntfy.sh
      |-- RelayLobby         lobby messages and files only      Cloudflare Worker or ntfy.sh
      |-- SC2Tunnel          match traffic between two PCs      UDP 5685-5687, IPv4 and IPv6
      |     '-- TurnClient   only if no direct path works       turn.cloudflare.com
      '-- SC2MatchRunner     starts SC2_x64.exe -listen 127.0.0.1
              |-- s2clientprotocol over a local WebSocket
              '-- memory helper: python.exe src/sc2/helper/main.py
```

For match traffic, every SC2 talks only to `127.0.0.1`. The tunnel on each PC impersonates the other SC2 there and carries the packets to the other PC.

## 2. Module map

| File | Responsibility |
|---|---|
| [src/server.js](../src/server.js) | Local HTTP API and UI WebSocket; connects lobby, tunnels and match runner |
| [src/net/lobbyHost.js](../src/net/lobbyHost.js) | Lobby state, roles, Ready gating, SC2 host assignment, launch, Virtual Observer and viewers; serves `/info` and, in LAN lobbies only, `/map`, `/interface` and `/replay` |
| [src/net/relayLobby.js](../src/net/relayLobby.js) | Lobby messages over the relay; reconnects with the same ID; asks the Worker for TURN credentials |
| [src/net/lobbyMove.js](../src/net/lobbyMove.js) | Moves the lobby to Player 1's PC when its owner does not play ([below](#moving-the-lobby-to-player-1)) |
| [src/net/globalRelay.js](../src/net/globalRelay.js) | Global lobby list: publish, refresh, back off on HTTP 429 |
| [src/net/sc2Tunnel.js](../src/net/sc2Tunnel.js) | IPv4 / IPv6 hole punching, choice of the path, TURN fallback, 3x FEC, reliable TCP-over-UDP, WebSocket fallback, ping measurement |
| [src/net/turnClient.js](../src/net/turnClient.js) | TURN client (RFC 8656 subset): UDP or TLS to the server, relayed IPv4 UDP, permissions, channels, refresh |
| [src/net/portMapper.js](../src/net/portMapper.js) | Opens a tunnel's UDP port on the router by NAT-PMP or UPnP, on the host's and the guests' PCs in Global lobbies |
| [src/debugBundle.js](../src/debugBundle.js) | Text for **Copy Debug Bundle**: versions, state and log ends, without user name and public addresses |
| [src/net/nativeMesh.js](../src/net/nativeMesh.js) | Port sets for a match with an observer, and the relay for two players on one PC |
| [src/net/sc2Wire.js](../src/net/sc2Wire.js) | Codec for SC2's own LAN frames |
| [src/net/virtualObserver.js](../src/net/virtualObserver.js) | Virtual Observer: joins a match with spectators as its third member without an SC2 and answers every turn; keeps the match history for viewers. A second one, `LeadObs`, carries the Caster's camera ([plan](VIRTUAL_OBSERVER_PLAN.md)) |
| [src/net/observerStream.js](../src/net/observerStream.js) | Sends that history to each viewer: record format, one bounded stream per viewer, UDP path for relay lobbies |
| [src/net/viewerFeed.js](../src/net/viewerFeed.js) | On the viewer's PC: imitates both players and `LeadObs` towards the viewer's SC2, on ports from 5740 up; reads the Caster's camera |
| [src/net/countdownLock.js](../src/net/countdownLock.js) | Makes a spectator's SC2 leave the 3-2-1 in the same turn as the players |
| [src/net/timingController.js](../src/net/timingController.js) | The timing of one match on one PC, for a player or a spectator: agreed turn, phase, delivery rules ([below](#match-timing)) |
| [src/net/connectionHealth.js](../src/net/connectionHealth.js) | On each player's PC: why the match stands still, and which notice the player gets ([below](#when-a-match-stands-still)) |
| [src/net/playerShadow.js](../src/net/playerShadow.js) | Optional report on what adaptive timing would do for a player; changes nothing |
| [src/net/viewerPacer.js](../src/net/viewerPacer.js) | Decides when a spectator's SC2 gets its next turn, for even motion, in normal and resumed matches |
| [src/liveViewer.js](../src/liveViewer.js) | One live view on the viewer's PC: stream, feed and SC2 together |
| [src/net/stun.js](../src/net/stun.js), [upnp.js](../src/net/upnp.js), [discovery.js](../src/net/discovery.js) | Public UDP address, router port mapping, LAN discovery |
| [src/net/directoryClient.js](../src/net/directoryClient.js) | Client for the optional [master-server](../master-server/server.js) |
| [src/sc2/launcher.js](../src/sc2/launcher.js) | Starts SC2, creates and joins the match, native observing, saves replays |
| [src/sc2/resultScreen.js](../src/sc2/resultScreen.js) | When a player has left the result screen, and whose game clock that is |
| [src/sc2/turnSettings.js](../src/sc2/turnSettings.js) | Every turn length: limits, what a turn is worth, turn buffer |
| [src/sc2/turnInterval.js](../src/sc2/turnInterval.js) | `TurnCoordinator` (launch agreement between the two players' PCs), start of the long-running helpers |
| [src/sc2/resumeCoordinator.js](../src/sc2/resumeCoordinator.js) | On the lobby host: leads both players from a replay to the live match; gates, retries, countdown |
| [src/sc2/resumePlayer.js](../src/sc2/resumePlayer.js), [resumeHelper.js](../src/sc2/resumeHelper.js) | One player's SC2 in that sequence, and its resident memory helper |
| [src/sc2/resumeViewer.js](../src/sc2/resumeViewer.js), [src/net/resumeRecorder.js](../src/net/resumeRecorder.js) | A spectator's SC2 in a resumed match; records the players' link for it |
| [src/nodeGuard.js](../src/nodeGuard.js) | Checks the Node.js version before anything else loads; offers the update |
| [src/net/turnBarrier.js](../src/net/turnBarrier.js), [resumeLink.js](../src/net/resumeLink.js) | Holds back SC2's turns in a tunnel and compares their hashes; carries the steps over the lobby connection |
| [src/replay/replayFile.js](../src/replay/replayFile.js) | Reads map, players and length of an `.SC2Replay`; makes the copy SC2 can be stepped through |
| [src/sc2/guestInputUnlock.js](../src/sc2/guestInputUnlock.js) | Guest unlock, its watchdog and log, startup helper probe |
| [src/sc2/matchEnd.js](../src/sc2/matchEnd.js) | Notices the end of a player's match, normal or resumed |
| [src/sc2/waitingWindow.js](../src/sc2/waitingWindow.js) | Opens SC2's own waiting window through its helper; makes sure that the value is put back |
| [src/sc2/pythonRuntime.js](../src/sc2/pythonRuntime.js) | Installs and verifies portable Python |
| [src/sc2/helperRunner.js](../src/sc2/helperRunner.js) | Runs one helper subcommand: JSON lines, timeout, abort |
| [src/sc2/helper/](../src/sc2/helper/main.py) | Python `ctypes` helper; `profiles.json` holds the SHA-256 and all addresses |
| [src/sc2/detector.js](../src/sc2/detector.js) | Finds SC2, maps, hotkeys, observer interfaces and network adapters |
| [src/sc2/settingsProfile.js](../src/sc2/settingsProfile.js) | The app's own SC2 settings folder; copies the Battle.net settings into it |
| [src/sc2/sc2Client.js](../src/sc2/sc2Client.js), [src/proto/sc2proto.js](../src/proto/sc2proto.js) | API WebSocket client and protobuf codec |
| [src/store/config.js](../src/store/config.js) | Settings, history, default relay URL |
| [cloudflare-relay/src/index.js](../cloudflare-relay/src/index.js) | Relay Worker with Durable Objects; deployed separately |
| [scripts/unlock-diag.js](../scripts/unlock-diag.js) | Checks the SC2 build and Guest input flags of running `-listen` processes |

Helper subcommands:

| Subcommand | Runs on | Purpose |
|---|---|---|
| `probe` | Every PC, at app start | Can the helper run here? |
| `guest-unlock` | SC2 Guest | 3D input; `--dry-run` only reads |
| `turn-interval` | Both players, scaled turns only | Set the turn length |
| `resume-match` | Both players, resumed match only | Playback speed, turn length and start of the live match; takes commands until then |
| `resume-view` | Spectator, resumed match only | Observer role, playback up to each mark, end of the replay, view, input and turn length; stays until that SC2 exits |
| `waiting-window` | Player, while the match stands still | Lets SC2's own *Waiting for players* window open ([how](#when-a-match-stands-still)); `--restore` only puts the value back |
| `observer-gate` | SC2 match host, with a Virtual Observer only | Hold the start until all three are ready |
| `observer-attach` | Observer | Observer role, view, sound and input; stays until that SC2 exits |

Turn scaling is built into `observer-gate` and `observer-attach`, so only one helper touches an SC2 at a time.

## 3. Match lifecycle

1. **Startup.** `Launch-DirectLock.bat` starts the server hidden through the inbox `powershell.exe` (no wrapper executable or script host, for Smart App Control); `scripts/launch.js` checks the port, rotates `data/server.log` and opens the UI as an Edge or Chrome `--app` window with its own profile. `src/appWindow.js` finds that browser process by its profile path, closes it on quitting (never by force) and, if the user closes it, leaves the lobby and stops the server. That waits until no match runs on this PC and no page has been connected for 2.5 s, so a reload never does it. A normal browser tab is not watched, but keeps the server alive while open. The app finds SC2 (registry, Battle.net config, then fixed drives) and probes the helper. The first probe installs portable Python. In Global mode it also connects to the lobby list and looks up the public IP ([when](#internet-use)).
2. **Lobby.** The host creates a lobby. Guests connect to TCP 7780 directly, and for Global lobbies fall back to the relay after 3 s. Everyone needs the host's exact map, and viewers also its observer mod ([below](#maps-and-observer-mods)). Launch stays blocked until every human player is Ready and has the map, and every spectator who can watch live has the map and any observer mod; changing map, race or slot clears Ready.
3. **Roles.** Player 1 normally becomes the SC2 match host (`CreateGame`), whoever owns the lobby. If the helper cannot run on one player's PC, that PC becomes the match host, because only the Guest needs the unlock. This is a fallback: the helper works with Smart App Control on.
4. **Agreement.** `launch_prepare` opens the tunnels. The players' PCs measure their connection and agree on the turn length and on whether the match gets a Virtual Observer. SC2 starts only after that.
5. **Start.** The helpers are armed before `CreateGame` or `JoinGame`. Once the Guest is in the match, the unlock runs, is re-checked after 1, 3, 10 and 30 s, then every 10 s for 3 minutes.
6. **Match.** Viewers' SC2s start with the players' and play the match history; they are not connected to the players. Players' SC2s get only a small ping every 750 ms, or 250 ms without a tunnel ([why](#after-the-match)).
7. **End.** The result goes into the match history and the lobby is open again at once, then the replay is saved to `replays/`. SC2 stays on the result screen until the player leaves it, presses Stop, or a new match starts ([details](#after-the-match)).

If either PC cannot confirm a scaled turn length or an observed start, `launch_abort` closes SC2 on both. The next launch in that lobby then uses 62 ms turns or no Virtual Observer.

### After the match

Five things end separately, so that none of them holds up another (`SC2MatchRunner` events in brackets):

| What | When |
|---|---|
| Result, match history (`decided`) | At once. Written before the replay, and completed by it |
| Lobby | Open again as soon as the match is decided on the lobby host's PC, whoever still looks at the result |
| Replay (`replay`) | Up to 10 s. SC2 can answer without a replay at first and have it 0.1 s later, so it is asked again every 0.1 s, 30 times at most; only a whole file counts (`checkReplay`: archive structure and checksums, more than 0 loops); after Stop, a new launch or quitting up to 3 s more. A failure is shown and logged; a half-written file never gets the replay's name, and no replay replaces another (`_2`, `_3`, ...) |
| SC2 (`ended`) | Below. Once the player has left or pressed Stop: `RequestQuit`, and ended by force. Never more than 5 s, saving included |
| Players' connection, Virtual Observer | Stay until both SC2s are closed (the guest's app sends `sc2_closed`), because an SC2 that loses them stops, also on the result screen. A new launch, an abort or closing the lobby ends them at once; without news, 11 minutes |

**How the end is noticed** ([matchEnd.js](../src/sc2/matchEnd.js), one implementation for normal and resumed matches). After a surrender the loser's SC2 leaves the match by itself within about 0.7 s, and the result and the replay go with it. So it must be asked in time, and the API tells nothing unasked.

| Match | How | Asked while playing |
|---|---|---|
| Through a tunnel, normal or Rehost | SC2 sends the other player a leave frame (`12`) with the surrender; the winner's SC2 sends one too. The tunnel reads it in passing (`ConnectionHealth.onLeave`) and passes it on unchanged. From then on SC2 is asked every 50 ms for 3 s | `RequestPing` every 750 ms, for an end without a leave frame |
| Without a tunnel (AI, two players on one PC), or the tunnel's stream could not be read | No frame to see | `RequestPing` every 250 ms |
| Spectator | Their SC2 answers no API request during a match. Its resident helper reports the end when that SC2 closes ([after the match](#after-the-match)) | Nothing |

- The frame is only a hint. What counts is SC2's own status, so a frame alone ends nothing.
- One ping at a time, never two at once; the end is handled once; Stop ends the watch. The timing report's extra pings keep their own 750 ms and wait while the end is near.
- **Why the replay is asked for again so quickly:** asked right after the end, the loser's SC2 mostly had no replay yet (4 of 6 live surrenders, all 4 through a tunnel, two empty answers each) and had it about 0.33 s after the surrender. Noticing the end sooner without asking again would have lost more replays, not fewer.
- **Measured live, 2026-12-27:** result 72 to 95 ms after the leave frame, the loser's replay saved after 348 to 372 ms. Before, with a question every 750 ms: 2 of 4 losers got "Completed" and no replay. Simulated over the whole cycle: 6 of 39 lost before, 20 of 39 if SC2 also answered once without a replay; now 0 of 39 with and without a tunnel.
- **Cost of asking more often:** none that could be measured ([numbers](LATENCY_OPTIMIZATION_NOTES.md#asking-sc2-for-the-end-of-the-match)). The slower question stays where a frame tells us, because it needs no more.

**When a player's SC2 crashes.** This ends the match in order; it is no reconnect. The players can Rehost by hand from a saved replay, but a Rehost leaves no replay for a second try ([planned](ROADMAP.md#milestone-f-unified-match-lifecycle-and-history)). Checked live on one PC, 2026-12-27, by ending SC2:

| Who | What happens |
|---|---|
| Survivor | SC2 shows `PLAYER DISCONNECTED`, waits for the lost player until its own timeout (14 to 32 s measured on one PC), then shows its own Victory. Match history: Victory. Replay saved, except in a resumed match, which never has one |
| Crashed player | Match history: Closed, no replay |
| Spectators | Play to the last turn, wait with the survivor, then get the same Victory in SC2 |
| Lobby | Open again at once if the lobby host's SC2 crashed, else with the survivor's result. Everybody has to click Ready again |

In a normal match the survivor's SC2 tells the Virtual Observer whom it dropped. In a resumed match it has nobody left to tell, so the apps pass it on: `ResumeRecorder` adds that message once the lost player's SC2 is closed **and** the survivor's SC2 reports Victory (`sc2_won` from the guest's app).

Without an official result (both SC2s gone, the survivor quits first, the lobby host is lost, or a broken connection in a resumed match after which both SC2s claim the victory) none is made up: the spectator reads "Match interrupted: ..." and the view closes 5 s later.

**When has the player left?** SC2's API status says `ended` before and after, and started through the API SC2 has no menus: what remains is a black screen. [resultScreen.js](../src/sc2/resultScreen.js) looks every half second:

- **Asking for the replay** (`RequestSaveReplay`) tells, on build 98745:

  | The player | SC2 answers |
  |---|---|
  | Looks at the result, plays on ("Return to game"), paused, opened the menu | The replay, in about 30 ms |
  | Rewound the match | `SaveReplay not supported for replays` |
  | Left (Score Screen, or Quit Replay) | `Game not initialized.`, from about 1.2 s after the click |

  A resumed match answers with an empty replay while it is open, without an error. Restart in the menu (against the AI) ends the match for the API: SC2 closes after about 5 s.

  0.25 s of the last answer close SC2; from the first one on, it is asked every 125 ms. It counts only after another answer from the same SC2. Never ask for the game info or an observation at that point: `RequestGameInfo` crashed an SC2 that had left.
- **Game clock** (SC2's local status page, `127.0.0.1:6119`): while it runs, nothing is asked. It stops when the player leaves, and in a pause, a rewound match or, against the AI, the open menu. The page is read only while Windows (`netstat`) names our own SC2 process as the only listener; checked every 5 s and at once when the clock does not simply go on, and never for a process that has ended.
- **Two SC2s on one PC:** if the usual port is taken, SC2 is started with `-clientapi 127.0.0.1:<port>` and has a status page of its own. An SC2 that started without a port does not take a free one later.
- **No clear answer** (not seen on build 98745): it closes 3 s after the clock and the match connection have stopped; 5 s after the clock alone if there is no tunnel; 15 s after the end without a clock; after 60 s of a standing clock while SC2 still sends turns.
- In any case it closes when SC2 has not answered for 10 s, and after 10 minutes.

Measured on one PC, 2026-12-27: from the click until the process is gone 3.1 to 3.7 s, for both players, against the AI and after a Rehost (6.5 s before the replay question; once 4.5 s). About 1.4 s is SC2's own exit, in which it writes its settings, so it is not cut short. Stop on the result: 1.5 to 1.6 s. A replay request took 24 to 66 ms from 1.5 to 14 minutes of game time.

**What each screen offers** (build 98745):

| | Buttons | Afterwards |
|---|---|---|
| Against the AI | Score Screen, Rewind, Return to Game | |
| Player, won | Score Screen (after a Rehost: Quit), Return to Game | No Rewind with two players |
| Player, lost | Options, Score Screen (after a Rehost: Quit) | |
| Spectator, Lead Observer too | Score Screen, Return to Game | The result comes when the first player leaves, not when the match is decided. In a normal match the game runs on after both players have left; after a Rehost the picture stands still. Pause does nothing. SC2 closes itself about 2 s after Score Screen |

**A spectator's replay:** their SC2 answers no replay request, but saves the match by itself when they leave it (`Replays\Multiplayer` in its settings folder), also if they leave early. [viewerReplay.js](../src/sc2/viewerReplay.js) compares that folder before SC2 starts and after it has gone, and copies the one new file into the app's `replays` folder if it is complete and not there yet. Nothing is copied after a Rehost, when SC2 was closed by a new match or by Stop, when automatic saving is off, or while SC2 uses Battle.net's own folder.

**The end of a Rehost, for a spectator:** the picture stands still only after both players have gone, when no more turns come; SC2's reason was not looked for. Everything up to the result is shown. Checked with a spectator who began after both players had closed SC2.

**Still open:** the lobby shows `STILL ON RESULT` next to a player and `STILL WATCHING` next to a spectator (`stillOpen` in the lobby state; players with an older app, which sends no `tellsClosed`, get no label). It only informs. A launch waits for nobody, so a spectator who is behind loses the end of the match.

**Ready** is cleared when a match between two people was played, also if the host stopped it. A launch that failed keeps it. Against the AI it stays: nobody else would be pulled off a result.

**The same ports again:** the last match's Guest SC2 dials the observer's port once more when its observer is gone. A Virtual Observer that has not begun yet therefore forgets a Guest connection that closes, and takes the next one.

**A new match** first closes an SC2 that is still open on this PC (`_closeOldSc2` in `server.js`) and waits for it; so does a live view. What an older match still reports only reaches the history: its events count only while its runner is the current one, and in the lobby only with the current `launchId`. Closing the console or Ctrl+C on the result screen saves the replay and closes SC2 first.

### When a match stands still

SC2 runs in lockstep: if one side is silent, the other stands still until SC2's own timeout, or for good if that SC2 is only frozen (99 s seen). Until 2026-12-27 the waiting player saw nothing of that.

**Why SC2's own window does not appear by itself.** SC2 opens *Waiting for players* for a player too, 4 s after the last turn, and hides it within about 2 ms: its routine for showing any dialog ends with "started with `-listen`? then hide it" (value at RVA `0x3A07B80`, build 98745). A player's SC2 needs `-listen` for the API. No setting avoids this (the API's address and the value that hides dialogs are the same variable), and no packet can.

**How the app lets it open.** SC2 asks for the value only at the moment of opening, and tries again and again while the match stands still. So `waiting-window` clears it, waits until the window is open and stays open, and puts it back: 23 to 28 ms in the live tests. The window then stays, counts down, offers `Drop!` at 0 and closes by itself when turns come again. All of that is SC2's own.

- **Trigger:** the health monitor below, never SC2 itself. Per stall one try, and one more after 5 s if the window did not open.
- **Checked first:** build and SHA-256, a player's match (API state 5), the expected kind of value, the window object, and 150 ms without a game loop. Otherwise nothing is written.
- **Put back** when the window is open, when the match moves or ends, on any error, and after 1 s at the latest. If the helper is killed in between, the app starts a second one that only restores (up to 3 tries); it knows the value because the helper announces it before the write.
- **Leaving, result, replay, Stop and Quit App wait** until the value is back (`WaitingWindow.settle`). If the app itself dies, the helper still finishes.
- **Never leave it cleared:** then the API is not told that the match has ended (no result, no replay), after a surrender SC2 goes on to its Battle.net login, and it crashed once on the result screen.

**What the window means.** It names whoever is missing. In a cut connection each side therefore reads the other's name, which blames nobody in particular; after a Rehost it is the name from the replay. SC2 has no "you are losing the connection" for such a match, so the app adds its own line for that. The window lists no spectators and no Virtual Observer. Its countdown starts at about 45 s and goes on over several interruptions. **`Drop!` is a real choice for the player:** it ends the match as a Victory, also one that could still have recovered.

**What the app does.** [connectionHealth.js](../src/net/connectionHealth.js) runs on each player's PC, in normal and resumed matches alike. It has SC2's window opened as above. **Only if that fails** it draws a few lines into its own SC2 through the API (`RequestDebug`, text only), never both. One exception: if this PC itself is cut off, "This PC has lost its network. Check your cable or Wi-Fi." stands above the window. Both are part of SC2's picture, so they show in exclusive full screen. The browser always shows the full text:

| Shown | From what this PC sees |
|---|---|
| `CONNECTION LOST`, "No signal from X. It may be either connection." | No turns, and nothing at all from the other PC for 5 s |
| `CONNECTION LOST`, "This PC has lost its network." | The same, and this PC's own way to the other one is gone or has changed |
| `WAITING FOR PLAYERS`, "Waiting for X" | No turns, but X's app still answers, and X's SC2 owes a turn |
| `PLAYER DISCONNECTED` | X's app reports that its SC2 closed the match link (a crash, or ended by hand) |
| `WAITING FOR PLAYERS`, "The match is waiting." | None of these is certain |
| `NOT RESPONDING` (browser only) | This PC's SC2 does not answer. A frozen game cannot draw |

- This PC's own network counts as lost only if its address towards the other PC was known before the cut and is now gone or another one. It is looked up every 10 s; a look-up made after the cut does not count.
- Shown after 4 s without turns, with the time that has passed; gone within a second once turns come again. It asks nobody, sends nothing to the other PC and works without internet.
- It ends no match and gives nobody the victory. SC2 still decides that.
- No false alarm from: loading and the start (both sides must have played for a second first), a pause and the 3-2-1 (turns go on), spikes below 4 s, this app itself standing still (it counts anew), and a normal end or surrender.
- **Not covered:** two players on one PC in a normal match (no tunnel, so nothing to look at), and a PC that is frozen as a whole. While this PC's own SC2 does not answer, no window is tried.
- **How long a cut may last:** a cut of 14 s was healed with nothing lost, on one PC. If the lobby connection breaks too, the app ends the tunnel and SC2 the match ([why](ROADMAP.md#what-a-running-match-needs-from-the-lobby)).

Checked live on one PC through real tunnels, 2026-12-27, in a normal and a resumed match: connection cut with both games responsive, one game frozen, one game ended by force. The lost network was simulated.

The window, same day, real app code: normal match, rematch and Rehost; cut and frozen opponent, several in a row; with a live spectator (normal match: window opened by hand, because two players on one PC have no tunnel then); input of host and Guest, Guest unlock, surrender, results and replays afterwards; helper killed while the value was cleared, also together with Stop and with Quit App: SC2 was told to leave only after the value was back. **Not tested:** two PCs, a real cable, sound.

### Moving the lobby to Player 1

For an owner who organizes but does not play: once Player 1 clicks Ready, the lobby moves to Player 1's PC, which has to host the match anyway. The owner becomes the Referee there and keeps control, the map included. [lobbyMove.js](../src/net/lobbyMove.js), in LAN and Global lobbies.

1. Player 1's app opens the new lobby, closed to others. Everybody connects to it **next to** the old one, with a ticket each.
2. Only when all are connected does the old host tell Player 1 to open it. That is the one moment that decides. Before it, any failure leaves the old lobby as it was, with the reason in the chat.
3. The new lobby tells everybody itself, over the connection they hold to it; the old host passes it on too. Either is enough. The old host repeats the order there every second until it knows.

- **One lobby at any time.** Until it knows, the old lobby cannot launch. It comes back only after Player 1 has given up, or is out of reach on both connections. Player 1 does not open after its time limit, so a late order does nothing. A second lobby or connection that nobody mentions again closes by itself.
- Messages of another move, or repeated ones, change nothing.
- **Remaining gap:** if the old host loses Player 1 on *both* connections in the very moment of opening, it keeps an empty lobby while the others are in the new one. Neither can start twice: a match needs both players, and each is in one lobby only.
- **Global:** Player 1 is asked first (the match then runs over their connection, and their public IP is listed). Player 1's own app checks that; the consent ends with that lobby. Needs the Cloudflare relay.
- An app version that cannot follow, or a missing or different map, stops the move with the reason.

### Resuming a replay

The host chooses a replay and a moment. Player 1 takes over the replay's player 1, Player 2 the other. Needed: two people (the lobby host is one of them), the replay's map in the lobby, the same replay file on both PCs (LAN lobbies send it, Global ones do not), a working helper on both, and a replay of build 98745. The moment is at least 20 s into the replay and 5 s before its end.

1. Both PCs start SC2 and load a copy of the replay with its realtime flag off. The original is not changed. `resume-match` sets one loop per turn before the first loop.
2. **Playback:** 8 single loops, then turns of 128 loops, the rest, and 8 single loops. Before SC2 is changed, both tunnels hold back every turn after an agreed one (`stopTurn`). They let them go only after both SC2s are back to normal.
3. **Gate 1:** same loop, nothing left over, at least 4 turns compared, all hashes equal. Turns up to loop 8 are not compared: the one before loop 0 differs in every match.
4. Both must have sent the same number of turns; then `TakeOver` and 8 loops. **Gate 2** compares again.
5. The input unlock runs and its watchdog starts on both PCs, then the turn length is set (65, 78, 91 or 143 ms by ping). Both SC2s then go live. If the countdown is on (`resumeCountdownSeconds` above 0, the default), the tunnels add the event `0f 0f 10 0f` to the second live turn, the same one on both PCs: SC2 shows its own 3-2-1 and holds the game for about 4.4 s. Viewers get the event with the recorded turn.
6. Both start; the lobby host waits one way of the ping so that they start together. From here on it is a normal match.

Before step 6, any mismatch, failed check or write closes both SC2s and starts again, 3 tries at most. It never goes on. SC2 cannot save a replay of a resumed match.

**Watching a resumed match.** Spectators are in no match with the players, who never wait for them.

1. The lobby host's tunnel records the players' link into the usual match history (`resumeRecorder`). The third member that SC2 expects is made up there, with the lobby seed calculated.
2. The history does not say what a turn is worth. The coordinator sends that separately as marks (`resume_mark`): bulk start and end, takeover, live. Each names a turn and the loop it starts at.
3. The spectator's PC needs the same replay and map. Its SC2 loads the replay as `player_id` 0, which shows both players' vision from the first frame.
4. It is fed turns only up to the next mark. Once it stands on that loop, `resume-view` makes the change, after the same 8 checks. One loop after the takeover it ends SC2's playback of the replay; at the live mark it opens the observer view and sets the live turn length.
5. From then on it is a normal live view. Someone who comes late or loads slowly stays that far behind, and `viewerPacer` times that spectator's turns for even motion ([how](LATENCY_OPTIMIZATION_NOTES.md#spectator-pacing-built)).

**The 3-2-1 on a spectator's PC (`countdownLock`).** SC2 goes on at the first "countdown done" event (`100d`) of any member. A spectator's SC2 also counts its own, which the players never get. SC2 sends it by the clock (about 4.35 s) while turns can hitch, so it could come turns before the players', and that spectator was then ahead of the real match for good. A fixed delay would not cure this: SC2 takes turns no faster than it needs them, so any hitch during the 3-2-1 still brings the event too early.
- The spectator's feed therefore locks the game with player state 0 (`0f00`) in the turn after the 3-2-1 starts, and unlocks it (`1000`) in the very turn of the players' first `100d`. Turns decide, not time. The 3-2-1 looks the same.
- This holds for normal and resumed matches. In a normal match SC2 starts the 3-2-1 by itself once both players have sent "loaded" (`04`); in a resumed one it was put into a turn (`0f0f100f`).
- Only what the spectator's own SC2 receives is changed: not the history, not the players' turns.
- `100d` counts only at the start of a payload or behind events of known length. Anywhere else the two bytes may be part of something else, and nothing that comes later settles it: a player sends `100d` again after someone leaves. It is never guessed: without a clear `100d` in the same turn, the live view closes with "the end of the countdown was unclear in the match data" before that turn is passed on.
- Only the two players count. A Lead Observer also sends "loaded" and `100d`, as repeats of theirs; both are passed on but neither start nor end the lock.
- If a player leaves, it unlocks, because only the result is still to come. If no `100d` comes within 15 s of turns (pauses not counted), it never unlocks by itself: the live view closes with "the end of the countdown was not found in the match data". Only that spectator is affected.

If the players start again, the viewers do too. An app without this feature shows its spectator the reason and does not block the launch.

### Match timing

There is one `TimingController` per player (made with the `SC2Tunnel`) and one per spectator (made with the `ViewerFeed`), the same for normal and resumed matches.

| | Player | Spectator |
|---|---|---|
| Turn settings | Agreed before the match by the two players' PCs; in a resumed match, the values the helper reports back | Told by the lobby host; in a resumed match, what its own helper reports |
| Phase (`loading`, `countdown`, `live`, `ended`, `unclear`) | Known only with the timing report on | From the turns, so the same however late it is |
| Delivery | Every turn at once. The tunnel never asks the controller | `viewerPacer` may hold a turn for part of its length |
| Countdown | SC2's own | `countdownLock` ends it in the players' turn |

- **Timing report** (Settings, `timingShadow`, off by default): the tunnel shows the controller each piece of data after passing it on. An error ends the report, not the match or its clean-up. SC2 gets three more pings each 750 ms, to measure its frame time. What it works out: [latency notes](LATENCY_OPTIMIZATION_NOTES.md#timing-controller-and-report-built).
- Matches against the AI and between two players on one PC have no tunnel, so no player controller. (A resumed match on one PC has one.)
- `turnBarrier` holds turns only while a replay is being resumed, before live play.

### SC2 settings

SC2 finds its settings in `<Documents>\StarCraft II`, and Windows stores `<Documents>` as `%USERPROFILE%\Documents`. The launcher gives SC2 its own `USERPROFILE`, `data/sc2-profile`, so LAN games and Battle.net keep separate settings. SC2's own screenshots, autosaved replays and logs of LAN games go there too.

- **First launch** (no `Variables.txt` there yet): graphics from the root `Variables.txt`, then sound, gameplay and the hotkey profile from the account whose settings changed last, merged into one file, because SC2 without a login reads only that one. All `.SC2Hotkeys` files are copied. The account's e-mail address (`LastAccountName`) is left out.
- **Later launches** keep everything. **Settings > Re-import from Battle.net** (`POST /api/sc2-settings/import`) replaces it, but not while SC2 runs, because SC2 writes its settings on exit.
- The app's own choices still apply at every launch: display mode and window size (command line), hotkey profile and observer mod (`Variables.txt`). A hotkey file edited inside SC2 is replaced only by a newer one from `hotkeys/`.
- Battle.net's settings are only read. Nothing here can stop a launch.
- **Fallback:** if SC2 cannot get its own folder, it starts with its normal one, which is Battle.net's. The app then writes nothing there and never links or moves it, so the hotkey profile and observer mod chosen in the app do not apply, and nothing is imported. SC2 itself still saves its settings there. `fallbackReason` is shown in Settings, at launch (also in `data/server.log`) and in the debug bundle:

| `fallbackReason` | Meaning |
|---|---|
| `known-folder-override` | Documents has a fixed path (another drive, OneDrive backup, policy), so `USERPROFILE` does not move it |
| `missing` | Windows has no path for Documents under `User Shell Folders` |
| `error` | `reg.exe` failed, or `data/sc2-profile` could not be created; asked again at the next launch |

### Maps and observer mods

| Lobby | Rule |
|---|---|
| LAN (`lanOnly`, includes VPN) | A guest without an identical copy downloads it from the host over HTTP (`/map`, `/interface`) |
| Global, direct or relayed | No file is sent; both paths answer 403. Each PC checks its own files and reports `files_checked { map, mod }`: `ok`, `missing` or `different` |

- Files are compared by hash across **all** local copies, so two files with one name are not a problem. A name alone is never trusted. Hashes are cached by path, size and time.
- `different` means a local file has the right name but not the right content. The launch blocker names the person and the file, and that person gets a **Check again** button.
- If the host cannot read its own file, there is no hash and the launch is blocked.
- The map in use is copied to `<SC2>\Maps\SC2LAN\`.

### Match traffic

| Lobby connection | SC2 UDP | SC2 TCP (turn frames) |
|---|---|---|
| Direct | Direct UDP with FEC (`SC2R`); lobby WebSocket if UDP is blocked | Lobby WebSocket |
| Relay | UDP with FEC, direct or through TURN | Reliable TCP-over-UDP (`SC2T` / `SC2F` / `SC2K`) on the same UDP path |
| Live viewer, from the lobby host | None | Match history over the lobby WebSocket, or over UDP, direct or through TURN (`SC2T`, with a random token on every packet), in a relay lobby |

**The lobby relay (the Worker or `ntfy.sh`) never carries match traffic, maps or observer mods.** If neither a direct path nor TURN works in a relay lobby, the match cannot connect, and a spectator's view is `UNAVAILABLE`.

### How two PCs connect

Players' tunnels and viewers' paths work the same way (`sc2Tunnel.js`):

1. **Direct, from the start.** Both PCs send hellos every 200 ms to all addresses they know of each other: STUN address, public IPv6 addresses, a port opened on the router (UPnP or NAT-PMP, both sides, Global lobbies only) and, in relay lobbies, LAN addresses. IPv4 and IPv6 race; the first path that answers is used. Packets carry sequence numbers, so one that arrives twice counts once.
2. **After 1.8 s: punch fan,** for up to 6 s. 32 extra sockets say hello to the peer, and the main socket to 32 ports of the peer's address per round: first those next to the known one, then random ones. This helps when one side's NAT uses a new port for each destination. With random ports it is only a chance (roughly one in five for the whole fan, calculated), so TURN remains necessary.
3. **After 5 s: TURN,** in relay lobbies on a Cloudflare Worker. If no STUN server answers, UDP counts as blocked and TURN starts at once. The guest goes first and one relay serves both; the host gets its own 3.5 s later if there is still no path, or if its own UDP is blocked. TLS on 443 and 5349 starts 1 s after UDP, or at once if UDP is blocked.

| Rule | Detail |
|---|---|
| Direct is preferred | TURN credentials are never requested while a direct path works. On TURN, direct hellos go on every 3 s, and a direct path proven both ways takes over |
| No flapping | A working path stays. Another family, or the relay, takes over only after 4 s of silence |
| Credentials | `request_turn_credentials` on the room WebSocket, top level. An answer counts only if this PC asked, it is addressed to this PC and **it has no `from` field**; everything other members send has one. The username is opaque, at most 126 characters. Reused while 30 minutes are left, never logged |
| Over an hour on TURN | A relay ends with its credentials, so 5 minutes before that the tunnel gets new ones and moves to a second relay |
| Who gets in | The TURN server passes on only packets from IP addresses the client has permitted. Peers' addresses are IPv4 or global IPv6 literals; names are refused |
| Label | `Direct IPv4`, `Direct IPv6` or `Relayed (TURN)`: status line, badge, player and spectator rows, debug bundle |

New lobby message: `tunnel_relay { ip, port }`. IPv6 addresses are extra entries in `tunnel_candidates`, which older versions skip.

### Relay use during a match

From launch until the lobby waits again (`status` is not `waiting`):

| What | Rule |
|---|---|
| Pings | Relayed guests send no `lobby_ping` and no `ping_report`. Both ends read the RTT from the UDP tunnel, or from the viewer's UDP path. The host shows changes in its own UI and to direct guests, never through the relay |
| Global lists | The host's lobby is taken off and listed again afterwards (`_syncMatchTraffic` in `server.js`). Every PC in the lobby also stops polling a directory server and does not reopen a lost list connection. LAN discovery goes on |
| Lost relay connection | Ends nothing. The guest reconnects with the same ID (after 1 s, then up to every 30 s) and sends `resume`; the host answers with the lobby state. Slot, tunnel and viewer path stay. Other messages wait on both sides |

- One exception to the silence: a match on a TURN relay asks once for new credentials about every 55 minutes.
- The Worker sends the same `bye` for a lost connection and for someone who leaves. So the app marks a real goodbye with `left: true`, and answers an unmarked one with a question (`resume_check` or `resume`), because it may be about an old connection.
- After the match, a relayed guest who is silent for 60 s is removed, and a relayed guest leaves after 60 s without the host. A guest lost during the launch itself stops it after 10 s.
- This starts with a lobby's first launch. Before it, a lost connection still means leaving at once. Guests with an older app version (no `relayResume` in `hello`) are always treated that way.

### Lobby list timing

| Provider | Refresh | Expires |
|---|---|---|
| Cloudflare Worker (default) | 45 s | 120 s |
| `ntfy.sh` (no relay URL set) | 30 s | 90 s |

Only while the lobby is waiting.

A private IP is not published in Global mode unless the lobby uses the relay. A LAN-mode lobby (`lanOnly`) is announced only by UDP broadcast: it is not sent to the relay list or a directory server, and it opens no relay room.

### Internet use

`hostMode` is `lan` for new installations. A `config.json` from before that default which has no entry keeps `public`; an unknown value counts as `lan`.

`_syncOnline()` in `server.js` alone starts and stops what the app asks of the internet by itself: the relay's lobby list, the directory server and the public IP lookup. They run while one of these holds:
- the saved `hostMode` is `public`
- the user clicked **Show Global Games** (until the app stops)
- this PC hosts a Global lobby. In LAN mode the public IP is looked up first, before the lobby is listed

| Still possible in LAN mode | When |
|---|---|
| `python.org` | Only if the helper's Python and its zip are both missing |
| Lobby relay, STUN, TURN | The user joins a Global lobby, or tests the relay in Settings |
| Public IP lookup | The **Refresh** button in Settings |

In a `lanOnly` lobby neither player's tunnel asks a STUN server. Outside the app's control: SC2's own connections, Windows certificate checks (the runtime's signatures are checked at every start) and the browser that shows the window, which `scripts/launch.js` starts without background networking, sync and component updates.

## 4. Safety model

### Code and runtime
- No third-party Node packages and no unsigned or self-built executables.
- The helper is about 1,400 lines of plain Python. At every app start its runtime is checked: pinned SHA-256 for each file, no extra files, and a valid vendor signature on every executable file. System Python is never used.

### Which process may be touched
The helper refuses to open an SC2 unless all of these hold:
1. The process image is `SC2_x64.exe`.
2. Its command line contains `-listen`, so it is an API instance started for offline play.
3. The SHA-256 of its own executable is the pinned `Base98745` one.

Each subcommand also checks the values it is about to replace and stops on anything unknown.

### What it writes
Data only: `.data` and heap. No code patches, no `VirtualProtectEx`, no DLLs, no hooks, no remote threads.

| Subcommand | Writes | SC2 suspended for the write? |
|---|---|---|
| `guest-unlock` | Up to 16 bytes, `.data`; rolled back if it fails partway | Yes |
| `turn-interval` | 4 bytes, heap, once before match init; at 150 ms turns also 4 bytes, `.data`, once after it ([pacing](LATENCY_OPTIMIZATION_NOTES.md#even-motion-at-150-ms-built)) | Yes |
| `resume-match` | Loops per turn, turn buffer, realtime byte; before live play also turn length and turn timer: `.data` and heap, each up to 4 bytes. All 8 state checks of `profiles.json` must pass before every write; old values are checked, new ones read back, a partly failed write is undone, and after a failure it writes nothing more | Yes |
| `resume-view` | The observer role; loops per turn, turn buffer, realtime byte; replay flag off and takeover flag on; API state 6 to 3, `-listen` value (or a render flag), Guest unlock; turn length and turn timer. Same rules as `resume-match` | All but the role |
| `waiting-window` | `-listen` value, `.data`, 4 bytes: to 0 and back within 1 s. Everything else is only read | No: SC2 has to open the window meanwhile |
| `observer-gate` | 3 bytes, `.data` and heap, plus the `turn-interval` writes | Yes |
| `observer-attach` | Role, API state, `-listen` value (or a render flag), then the Guest unlock | Unlock and turn length only: suspending could miss the role window of a few ms |

`observer-attach` and, once live, `resume-view` stay resident and repeat their view and input writes if the engine undoes them. The other subcommands exit when done.

### Fair play
- `waiting-window` shows the player only what SC2 itself would show without `-listen`. It changes nothing in the match.
- The writes do not touch fog of war, vision, units, resources or random numbers.
- Both players must use the same turn length. It changes input delay equally for both.
- A viewer's SC2 has the input unlock, so command buttons are visible. Its turns are dropped on that PC, so no order can reach the players. Only a Caster's camera leaves it, as position, zoom, pitch and rotation. The lobby host decodes it, accepts only plain camera events and builds a new one from the values. SC2 also dropped every order of the earlier native Observer in the tests ([details](OBSERVER_AND_REFEREE_GUIDE.md#observer-orders)). A modified client was not tested.
- Players join with `raw: false`: no bot-style observation data. Fog of war is on in every match; only a resumed match's spectator turns it off, in their own SC2.
- **Typed cheat codes** (four tested on build 98745, 2026-12-27, for resources, vision and damage): they work against the AI. Between two people, also after a Rehost, SC2 treats them as chat: resources did not change on either PC, and fog of war stayed on.
- **Text in the game:** the [notice for a match that stands still](#when-a-match-stands-still) uses SC2's `RequestDebug`, which can also create units or end a match. This app can encode only one part of it: up to 6 short lines of plain text at a place on the screen. No text in the game world, no shapes, no other debug command; a test keeps it so. The text says nothing about the game itself, only the player's own SC2 shows it, and nothing of it enters the match: in a recorded match both PCs had the same hash in all 227 turns, through two notices, and no command was sent. SC2 showed no cheat message.
- **There is no comprehensive anti-cheat.** SC2 does not stop every unfair command in a match between two people by itself. This app sends none, but it cannot tell whether the other PC runs a modified app or game. A warning is [planned](ROADMAP.md#milestone-g-competitive-integrity).
- SC2 takes one API connection at a time. While the app has it, others are refused, web pages included. SC2 does not check the `Origin`, so in the second or so before the app connects, something else on the PC could take the connection; the match would then not start.

### Network exposure
- The UI (7777), SC2's API and SC2's match ports are bound to `127.0.0.1`.
- `POST /api/shutdown` (**Quit App**) accepts only loopback callers with a local `Host` and, if sent, the app's own `Origin`. It ends SC2, then the lobby, listings, port mappings and tunnels, each with a time limit, and exits.
- Ctrl+C, Ctrl+Break, SIGTERM and closing the `--console` window (`exitOnSignal` in `server.js`) leave or close the lobby and unlist it, within 1.5 s. If SC2 is running on this PC, the process exits at once instead, and a relayed guest sends no `left: true`: the host sees a lost connection.
- The lobby server (TCP 7780) and the tunnel UDP ports accept connections from other PCs.
- `GET /api/debug-bundle` answers only the app's own page or a local tool, like `/api/shutdown`. It reads local files and sends nothing.
- The tunnel does not encrypt. On TURN, Cloudflare could read the match traffic.
- File names from other PCs are reduced to their base name before saving.
- The app never signs in to Battle.net or reads its credentials. SC2 itself was seen opening outside connections on ports 80 and 443 during tests; these were not investigated.
- Contacted services are listed in the [README](../README.md#security-and-privacy).

## 5. Where the architecture is going

**A goal, not a description of today.** Sections 1 to 4 say what exists. The way there is in the [roadmap](ROADMAP.md), milestones A to F, in small steps and without rewriting what works.

Two systems work together under one match controller, the same for normal matches and Rehost, players and spectators:

```mermaid
flowchart TB
  C["Match controller"]
  C --> L["Match lifecycle"]
  C --> H["Match history"]
  C --> T["Timing controller"]
  L -. "phases and events" .-> H
  L -. "phases" .-> T
  T -. "timing values used" .-> H
```

Lifecycle and history belong together but stay separate modules. **A failed recording, or a spectator, never blocks the players.** This rule holds between all of them: what serves spectators or the record only listens.

### Match lifecycle and history

| Part | Today | Goal |
|---|---|---|
| Start, loading, countdown | Normal: `launcher`, `TurnCoordinator`. Rehost: `ResumeCoordinator`, `ResumePlayer`. Spectators end the 3-2-1 in the players' turn (`countdownLock`) | One course with a step that differs: a new match or a rebuilt one |
| State, roles, permissions | `LobbyHost` and `server.js`; one rule for who is in charge (`_isAdmin`, `mayLaunch`) | One place that everything asks |
| Recorded turns | Only with spectators, in memory, on the lobby host's PC: `VirtualObserver` (normal) or `ResumeRecorder` (Rehost), into the same `MatchHistory` | One recorder on both players' PCs, saved, also without spectators. It keeps confirmed turns and the timing values in use |
| Pause, interruption, disconnect | **Shared by normal and Rehost:** `ConnectionHealth`, `WaitingWindow` | The same, as a phase of the match that reconnect can use |
| Victory, Defeat, results | **Shared:** `MatchEndWatch`, `resultScreen`. Spectators' results come by another way, since their SC2 answers no request | Same, reported to one place |
| Replay | Normal: SC2's own. Rehost: none, SC2 cannot save one | The original replay plus the recorded continuation |
| Rematch, return to the lobby, clean-up | **Shared,** in `server.js` and `LobbyHost` | A part of the lifecycle |
| Recovery | Once, by hand, from an SC2 replay | Repeatedly, from the history |
| Reconnect | None; short interruptions heal by themselves | Automatic, after the players' own rules |
| Late spectators | From the first turn at normal speed; they never catch up | Catch up at higher speed |

### Timing controller

| Part | Today | Goal |
|---|---|---|
| Turn length, what a turn is worth, buffer | **Shared table** (`turnSettings`), with different values for normal and Rehost. The Python helper has a copy, compared by a test | One source, and the same values where possible |
| Speed, input delay, even motion | Normal up to about 2% fast, Rehost made for 100%; 150 ms turns smoothed | Exactly 100% as the aim, first with fixed values |
| Calculation for players and spectators | One `TimingController` class. It decides for spectators; for players it only reports | The same calculation for both |
| Delivery | Players: every turn at once. Spectators: `viewerPacer` may hold a turn | Still separate rules, each with a reason |
| Frame rate and ping during a match | Measured only for the report | Followed by the controller, agreed by both PCs |

## 6. Development principles

1. **Think of every mode.** Each feature and bug fix is checked against normal match, Rehost, Host, Guest and spectators, and against matches without a tunnel (the AI, two players on one PC). Either it works there, or it is written down why not.
2. **Same behaviour, same code.** No second copy for another mode.
3. **A difference needs a reason,** and the reason stands in the code or in this document. Example: [how the end of a match is noticed](#after-the-match).
4. **Common regression tests.** One test runs for every mode it concerns, instead of a copy per mode.
5. **One home for settings and formulas.** Turn values belong in `turnSettings.js`. Where a copy cannot be avoided, a test compares the two.
6. **LAN first.** Everything needed for a match on one network works without a hosted service. Hosted parts are optional and as few as possible.
7. **Merge step by step.** Working systems are not rewritten; each step is small, tested and can be undone.
8. **Players come first.** Recording, reports and spectators never hold up a player's turn.

The coming [architecture review](ROADMAP.md#milestone-a-architecture-review-and-feature-parity-audit) checks the code against these. It has to deliver a feature parity matrix, a list of duplicated logic and stable interfaces for the simulator.

## 7. Related documents
- [Passive recording study](PASSIVE_RECORDING_STUDY.md): one recorder for every match; not built.
- [Guest native input](GUEST_NATIVE_INPUT_SPEC.md): root cause, addresses, helper contract.
- [Observer and referee guide](OBSERVER_AND_REFEREE_GUIDE.md): live view, engine findings.
- [Latency notes](LATENCY_OPTIMIZATION_NOTES.md): turn scaling, tunnel design, measurements.
- [Roadmap](ROADMAP.md): what is not built yet.
