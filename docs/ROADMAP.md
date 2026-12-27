# Roadmap

Only work that is **not built yet**, unless a line says otherwise. What exists today is in the [README](../README.md). The longer original plan, with full UI and relay details, is in git: `git show 50fcf2e:docs/OBSERVER_REFEREE_UI_ROADMAP.md`.

| | Milestone | Goal | Status |
|---|---|---|---|
| | [Checks on real PCs](#checks-on-real-pcs) | Confirm on two and three PCs what was tested on one | Open |
| **A** | [Dedicated timing simulator](#milestone-a-dedicated-timing-simulator) | Test timing without starting StarCraft II | Planned; loose models and recordings exist |
| **B** | [Active adaptive timing controller](#milestone-b-active-adaptive-timing-controller) | Exact speed, even motion, low and fair input delay | Planned; today a report only |
| **C** | [Unified Match History System](#milestone-c-unified-match-history-system) | Repeated recovery, faster spectator joining, automatic reconnect | Planned; builds on existing parts |
| **D** | [Competitive integrity](#milestone-d-competitive-integrity) | Fair-play protection | Planned |
| **E** | [True Native FPVOD](#milestone-e-true-native-fpvod) | Watch a match exactly as one player saw it | Planned, nothing built |
| | [Other planned work](#other-planned-work) | Interface, login, series, connection | Planned |

A comes before B, because B needs a way to test timing rules. C, D and E do not depend on them.

## Checks on real PCs
One pair of players has played over the internet with the current networking (about 90 and 150 ms ping; connection type and turn length not recorded). Everything else since turn scaling was tested on one PC only.
- **Two PCs on one network, both without internet:** find the lobby, map transfer, a full match. Never tested.
- **Two PCs over the internet:** connect, Guest 3D input, turn agreement at medium and high ping, a full-length match, replay saved on both.
- **Three PCs:** live view in a LAN lobby and, with real hole punching to the lobby host, in a relay lobby; a full-length match, a viewer who drops out, a Caster whose camera another viewer follows, and the match end.
- **Result screen** (checked live on one PC: AI, two players, Rehost, spectators, immediate rematches): still to do on two PCs ([rules](ARCHITECTURE_AND_SAFETY.md#after-the-match)).
- **A crash during a match** (checked live on one PC by ending SC2: Host, Guest and both, normal and resumed, with a live spectator; [rules](ARCHITECTURE_AND_SAFETY.md#after-the-match)): on two PCs still to do, also a PC that loses power, an app that is closed, and a network that breaks between the players, where each side may record a Victory.
- Also cover packet loss, a relay lobby whose hole punch fails (`Relayed (TURN)`, also with UDP blocked), IPv6, port mapping on both routers, and a relay connection cut during a match.
- **A connection that breaks** ([notice](ARCHITECTURE_AND_SAFETY.md#when-a-match-stands-still)): pull the cable or turn off the Wi-Fi on one PC, for 5, 15 and 60 s. Does the right side read that its own network is gone, does play go on, and when does the lobby connection give up?
- **Moving the lobby to Player 1:** between real PCs, with Windows Firewall on Player 1's, and over the internet.
- **Even motion at 150 ms turns:** built and measured on one PC ([data](LATENCY_OPTIMIZATION_NOTES.md#even-motion-at-150-ms-built)). Left: motion, speed and input delay by hand at 170-275 ms RTT.
- **Timing reports** from one normal and one resumed match, then one with a spectator (step 1 of the [plan](LATENCY_OPTIMIZATION_NOTES.md#plan-adaptive-timing-for-players-not-active)).
- **A 20-minute match with spectators:** the last open point of the [Virtual Observer plan](VIRTUAL_OBSERVER_PLAN.md), whose phases 1 to 4 are built.

## Milestone A: Dedicated timing simulator

A permanent test framework in the repository that runs on virtual time: the same input always gives the same result, and minutes of play take seconds.

- **Reuse what exists:** the simulated players and spectators in the tests, the mathematical models of SC2's clock, saved measurements and earlier experiments.
- **Run the real code:** the production `TimingController` with its rules, not a copy of it.
- **Changing conditions:** frame rates that vary continuously and independently for each player, together with ping, jitter, packet loss and short stalls.
- **Search and guard:** find good parameters automatically, and turn known results into regression tests.
- **Check against reality:** compare its predictions with SC2 recordings that were not used to build or tune it. Without that, it only shows what the model believes.
- **Later:** CPU load and performance in the late game.

**Uncertain:** SC2 is not open source, so its clock and catch-up are modelled from measurements. The present models are good for comparing rules, but poor at predicting how many stops a real match has.

## Milestone B: Active adaptive timing controller

One timing architecture for normal matches, Rehost and spectators. The [shared controller](ARCHITECTURE_AND_SAFETY.md#match-timing) exists; for players it only reports. The way to switching it on, with approvals and stop rules, is in the [plan](LATENCY_OPTIMIZATION_NOTES.md#plan-adaptive-timing-for-players-not-active).

- **Follow frame time and network continuously,** without fixed FPS or ping steps.
- **Calibrate during the 3-2-1,** so that play starts in step.
- **Exactly 100% simulation speed** as the engineering goal.
- **No avoidable microfreezes.** Hitches of the PC itself remain.
- **The lowest input delay that can be kept up,** and the same for both players.
- **Change the timing during a match** only when both PCs switch on the same turn, with a safe way back.
- **No FPS caps** as a solution for players.

**Uncertain:** no solution is known yet for some steady frame rates, about 77 to 92 FPS with the turn values tested. The best experimental values are not in the app. An agreement to change timing has not been made over a network yet. [What the experiments showed](LATENCY_OPTIMIZATION_NOTES.md#4-experimental-timing-research-not-in-the-app).

## Milestone C: Unified Match History System

One way of recording and rebuilding a match for three features:

1. **Repeatable recovery:** resume again after every crash, also after a crash in a resumed match.
2. **Faster joining for spectators,** and watching with a delay.
3. **Automatic reconnect** after a network interruption or a crash.

**Today:** a crash ends the match cleanly, and one can resume by hand from a saved replay. A resumed match leaves no replay, spectators start at the first turn and never catch up, and nothing reconnects.

### Existing parts to build on

| Part | Today |
|---|---|
| `MatchHistory`, `VirtualObserver` | Record every turn of a normal match, in memory on the lobby host's PC, only if there are spectators |
| `ResumeRecorder` | The same for a resumed match |
| `ViewerStream`, `ViewerFeed` | Send the record to spectators and play it into their SC2 at normal speed |
| `ResumeCoordinator`, `TurnBarrier` | Bring both players' SC2s from a replay to the same moment, compare them and hand over control |
| `ResumeViewer` | The same for a spectator |

### Planned

**Recording**
- Saved on both players' PCs during the match, also without spectators.
- The original replay stays as it is; the continuation is linked to it.
- Verified synchronization points, and the timing values that applied to each part.
- Recording and spectators never block the players.

**Recovery**
- Rebuild the match from the record faster than it was played.
- Works for several crashes in a row.

**Spectators**
- Join a running match by catching up at higher speed.
- Adjustable delay, at first about 10 seconds.
- Someone who is behind can finish the last match before joining the next.

**Reconnect**
- A short network interruption (both games still running) is handled separately from a crash (one game has to be rebuilt).
- The player who is still there decides: wait, or end the match.
- *Auto-hold*, waiting without being asked, is each player's own choice and off by default.
- Adjustable time limit and, if wanted, a limit on the number of reconnects.

**Everywhere**
- Fully local. No hosted service is needed.
- To be examined: use the same records in the [timing simulator](#milestone-a-dedicated-timing-simulator).

### One recorder for every match

Studied 2026-12-27, offline; nothing built. Today a normal match is recorded only while somebody watches, by the Virtual Observer, a silent extra member that both players wait for. Three ways were compared: that one always on, a passive recorder on both players' PCs that reads the players' own link, or both.

- **Recommended:** the passive recorder. It adds no member, records on both PCs independently, and works the same in normal and resumed matches. The gain is reliability and one way instead of two, not speed.
- **Shown so far:** the lobby data made from the players' link alone equals the real one byte for byte in 6 recorded normal matches, and the recorder of resumed matches took a normal match of two members unchanged. About 2 to 3 MB an hour.
- **Not shown:** that a spectator's SC2 plays such a record of a normal match to the end. That needs one live test with three SC2s.
- **Would be lost without a replacement:** the Caster's camera, which travels through the Virtual Observer. It stays until that is solved.
- **Connection health** does not need the Virtual Observer: each player's PC [works it out itself](ARCHITECTURE_AND_SAFETY.md#when-a-match-stands-still).

### What a running match needs from the lobby

For automatic reconnect: today the tunnel lives and dies with the lobby connection.

| | LAN / direct lobby | Global lobby |
|---|---|---|
| SC2's turns travel | over the **lobby's WebSocket** (TCP) | over the tunnel's own reliable UDP link |
| Lobby connection lost during a match | Both apps end the tunnel; SC2 then ends the match | The connection comes back by itself while the match runs, and the match goes on |

So a direct game connection could survive the loss of the lobby in principle, and in Global lobbies it already does for a while. In LAN lobbies it cannot, because it *is* the lobby connection. What is in the way there: the turns would need the reliable UDP link (or a TCP link of their own), the lobby would have to keep a lost player's seat during a match instead of freeing it, and the player would have to come back to it with a ticket. The lobby is really needed only for: a new address of a player, results of a resumed match (`sc2_won`, `sc2_closed`), and spectators.

### Technical uncertainties

| Question | Why it is open |
|---|---|
| Does a recorded continuation play back exactly the same? | SC2 cannot save a replay of a resumed match. Spectators' games follow the recorded turns today, but nobody has rebuilt a *player's* game from them |
| Can control be taken over more than once? | Today's takeover starts from an SC2 replay file. A second one would start from replay plus recorded turns, which has not been tried |
| Are both PCs in step after rebuilding? | It has to be proven at every synchronization point before play goes on. Today a mismatch closes both games and tries again |
| How fast can a match be rebuilt? | Playback at higher speed works for replays before a takeover. Late-game speed was not measured |
| How long can the surviving SC2 wait? | It drops the lost player after its own timeout, 14 to 32 seconds in the tests. Holding it longer without freezing or ending the match is not solved |

## Milestone D: Competitive integrity

Today there is no comprehensive anti-cheat ([what was tested](ARCHITECTURE_AND_SAFETY.md#fair-play)).

- **Defensive improvements:** warn both players when a command that has no place in a match shows up in the match traffic.
- **Match integrity:** a signed release manifest, checked at startup; lobby members compare app versions by hash; both PCs' game states compared during a match.
- **Protect information spectators have:** a delay for them (Milestone C), and control over who may watch.
- **Detect and report unauthorized changes where feasible:** an opt-in tournament check of the app's own SC2 process, and an automated check of the app for input hooks, new dependencies and unexpected network calls.
- **Replay analysis** that flags possible signs of maphack or automation, as advice for a human reviewer.

**Uncertain:** the app is open source and runs on the player's own PC. It can make cheating harder and easier to notice; it cannot rule it out.

## Milestone E: True Native FPVOD

**Planned only; nothing is built or tested.** Watch a match as one player really saw it: their view, cursor, clicks and keys.

- **Real input only.** The player's PC records its real mouse and keyboard (Raw Input, 60 to 120 times a second): cursor movement, clicks and key presses. Nothing is guessed from the replay.
- **Opt-in for each player,** off by default, and visible while it runs. Only while SC2 is in front; never chat text.
- **Bound to the game, not the clock:** every sample carries the game loop that the player's SC2 was **showing** at that moment, so playback fits at any speed.
- **Its own file:** `.fpvod` next to the `.SC2Replay`. The replay stays as it is and works without it.
- **Its own optional channel,** if sent live. It never delays a turn and is not part of the match history, so apps without it see the normal view.
- **Native view:** SC2 itself shows the player's perspective and console, with a key back to the normal observer view.

**Open:** showing the player's own interface in an observer's SC2 may need a change to SC2 that goes beyond today's memory writes. That would need a decision of its own.

## Other planned work

### Moving the host after Player 1 disappears
**Planned only.** The [lobby move](ARCHITECTURE_AND_SAFETY.md#moving-the-lobby-to-player-1) needs everybody present. If the PC that hosts the lobby is lost, everybody loses the lobby today.
- The others agree on a new host among themselves, without the lost PC, and keep the Referee, map, seats and chat.
- Only one new lobby may come out of it, also if the lost PC comes back or the group is split.
- In a Global lobby the new host has to agree first.
- A match that was running is a matter for automatic reconnect (Milestone C), which decides who still has the game.

### Major UI overhaul (before the public release)
The current UI is experimental and temporary.
- Dense desktop layout that works down to 960x640: lobby table, two-column lobby view, short status strip.
- Replays view with Watch, Rehost and Open Folder; keyboard shortcuts.
- Plain HTML, CSS and JS; no frameworks.

### Discord login for the Global relay / TURN
- Discord OAuth login, required only for using the hosted Global relay / TURN servers. It helps prevent abuse.
- **LAN and direct P2P do not require logging in.**
- The player's Discord nickname is used by default, with an option to set a custom nickname.
- Once signed in, the login persists across app launches.

### Hide host IPs in the public lobby list (option)
The public `/api/lobbies` list shows each host's public IP to anyone. Option: leave it out of the list and reveal it only inside the room, once a player joins.

### Referee tools
- Bo1 / Bo3 / Bo5 / Bo7 series score, map changes between games, and replays grouped by series.
- Referee announcements in the game chat, coordinated abort, and pause if a clean method exists.

### Connection quality
- **LAN direct mode:** skip the tunnel when both PCs are on the same physical network.
- Other ideas and their caveats: [latency notes](LATENCY_OPTIMIZATION_NOTES.md#5-ideas-not-built).

### Maintenance
- A script that finds the addresses for a new SC2 build. New values still need review before they go into `profiles.json`.

### Experimental
- Instant local feedback (selection, move markers) before the lockstep turn runs.
- Measure `RequestQuickSave` / `RequestQuickLoad` for fast recovery after a disconnect; single-player only today.
