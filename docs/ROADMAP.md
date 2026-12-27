# Roadmap

Only work that is **not built yet**, unless a line says otherwise. What exists today is in the [README](../README.md). The longer original plan, with full UI and relay details, is in git: `git show 50fcf2e:docs/OBSERVER_REFEREE_UI_ROADMAP.md`.

| | Milestone | Goal | Status |
|---|---|---|---|
| | [Checks on real PCs](#checks-on-real-pcs) | Confirm on two and three PCs what was tested on one | Open; at any time, needs a second player |
| **A** | [Architecture review](#milestone-a-architecture-review-and-feature-parity-audit) | Know what is shared, what is double and what is missing where | **Next** |
| **B** | [Step-by-step consolidation](#milestone-b-step-by-step-consolidation) | One implementation for shared behaviour | Planned; partly done |
| **C** | [Timing and networking simulator](#milestone-c-timing-and-networking-simulator) | Test timing and connections without starting StarCraft II | Planned; loose models and recordings exist |
| **D** | [Fixed timing](#milestone-d-fixed-timing-for-full-speed-and-even-motion) | 100% speed and even motion with fixed values | Planned; experiments exist |
| **E** | [Dynamic adaptation](#milestone-e-adapting-to-frame-rate-and-network) | Follow frame rate and ping during a match | Planned; today a report only |
| **F** | [Unified match lifecycle and history](#milestone-f-unified-match-lifecycle-and-history) | Repeated recovery, faster spectator joining, automatic reconnect | Planned; builds on existing parts |
| **G** | [Competitive integrity](#milestone-g-competitive-integrity) | Fair-play protection | Planned |
| **H** | [True Native FPVOD](#milestone-h-true-native-fpvod) | Watch a match exactly as one player saw it | Planned, nothing built |
| | [Other planned work](#other-planned-work) | Interface, login, series, connection | Planned |

**Why this order:** A finds what B has to merge. B gives the simulator (C) one piece of code to run instead of several. C tests timing rules before a player meets them, first with fixed values (D), then with changing ones (E). F needs one recorder and one lifecycle, which A and B prepare. G and H do not depend on the others, and neither do small fixes.

What A to F lead to is drawn in [Where the architecture is going](ARCHITECTURE_AND_SAFETY.md#5-where-the-architecture-is-going).

## Checks on real PCs
One pair of players has played over the internet with the current networking (about 90 and 150 ms ping; connection type and turn length not recorded). Everything else since turn scaling was tested on one PC only.
- **Two PCs on one network, both without internet:** find the lobby, map transfer, a full match. Never tested.
- **Two PCs over the internet:** connect, Guest 3D input, turn agreement at medium and high ping, a full-length match, replay saved on both.
- **Three PCs:** live view in a LAN lobby and, with real hole punching to the lobby host, in a relay lobby; a full-length match, a viewer who drops out, a Caster whose camera another viewer follows, and the match end.
- **Result screen** (checked live on one PC: AI, two players, Rehost, spectators, immediate rematches): still to do on two PCs ([rules](ARCHITECTURE_AND_SAFETY.md#after-the-match)).
- **A crash during a match** (checked live on one PC by ending SC2: Host, Guest and both, normal and resumed, with a live spectator; [rules](ARCHITECTURE_AND_SAFETY.md#after-the-match)): on two PCs still to do, also a PC that loses power, an app that is closed, and a network that breaks between the players, where each side may record a Victory.
- Also cover packet loss, a relay lobby whose hole punch fails (`Relayed (TURN)`, also with UDP blocked), IPv6, port mapping on both routers, and a relay connection cut during a match.
- **A connection that breaks** ([notice](ARCHITECTURE_AND_SAFETY.md#when-a-match-stands-still)): pull the cable or turn off the Wi-Fi on one PC, for 5, 15 and 60 s. Does the right side read that its own network is gone, does play go on, and when does the lobby connection give up?
- **Moving the lobby to Player 1:** between real PCs, with Windows Firewall on Player 1's, and over the internet. The move in a Global lobby has only met a simulated relay so far.
- **The end of a match:** surrender and base destroyed on two PCs, result and replay on both; a surrender against the AI has only been simulated.
- **Even motion at 150 ms turns:** built and measured on one PC ([data](LATENCY_OPTIMIZATION_NOTES.md#even-motion-at-150-ms-built)). Left: motion, speed and input delay by hand at 170-275 ms RTT.
- **Timing reports** from one normal and one resumed match, then one with a spectator (step 1 of the [plan](LATENCY_OPTIMIZATION_NOTES.md#plan-adaptive-timing-for-players-not-active)).
- **A 20-minute match with spectators:** the last open point of the [Virtual Observer plan](VIRTUAL_OBSERVER_PLAN.md), whose phases 1 to 4 are built.

## Milestone A: Architecture review and feature parity audit

A review with written results. **It changes no production code.**

| Result | Contents |
|---|---|
| **Feature parity matrix** | Every feature and safeguard against normal match, Rehost, match against the AI and two players on one PC; and against Host, Guest, Observer, Lead Observer and Referee. Each cell: same code, own code with a reason, missing, or does not apply. With the test that covers it |
| **List of duplicated logic** | Where, whether the copies can differ in result, and the risk of merging them |
| **Stable interfaces for the simulator** | Which production modules it runs unchanged, and what they get from outside: time, SC2's behaviour, the network |
| **Order for Milestone B** | Small steps, each useful and reversible by itself |

**Known starting points** (not a complete list):
- Two recorders: `VirtualObserver` for normal matches, `ResumeRecorder` for resumed ones.
- Two ways to lead a launch: `TurnCoordinator` and `ResumeCoordinator`. How much they share is open.
- The number of game loops per second stands in `turnSettings.js` and in `replayFile.js`; the Python helper has its own copy of the turn values, compared by a test.
- Different on purpose today: turn lengths of normal and resumed matches, no replay after a Rehost, and spectators whose SC2 answers no API request.
- Two players on one PC have no tunnel in a normal match, but one in a Rehost. So the notice for a match that stands still works only in the Rehost.

## Milestone B: Step-by-step consolidation

- **No rewrite.** One piece at a time, and working code is replaced only when the new path does the same.
- Every step keeps the behaviour, or says what changes and why, and has regression tests that run for each mode it concerns.
- Shared numbers and formulas get one home.
- A difference that has to stay is documented where it is.
- Already shared: end-of-match detection, the notice for a match that stands still, result screen, timing controller, countdown lock and spectator pacing.

## Milestone C: Timing and networking simulator

A permanent test framework in the repository that runs on virtual time: the same input always gives the same result, and minutes of play take seconds.

**What it compares**

| Question | Variants |
|---|---|
| How SC2's turns travel | TCP against the tunnel's reliable UDP |
| Who records a match | Virtual Observer, passive recording, no recording |
| Timing rules | Fixed against adaptive |
| Conditions | Changing frame rates, independent for each player; ping, jitter, single and burst packet loss, short stalls of a PC |
| Kind of match | Normal and Rehost, with and without spectators |

**How**
- **Run the real code** wherever practical: the production `TimingController` with its rules, the tunnel's reliable UDP, the recorders. Not copies of them. Milestone A defines where they connect.
- **Reuse what exists:** the simulated players and spectators in the tests, the mathematical models of SC2's clock, saved measurements and earlier experiments.
- **Search and guard:** find good parameters automatically, and turn known results into regression tests.
- **Later:** CPU load and performance in the late game.

**When its answers count**
1. **Calibrated** against recordings of the real SC2.
2. **Validated** against other recordings, which were used neither to build nor to tune it. How close it has to come is written down before looking.
3. Until both are done, its results are predictions and are labelled so. A rule that passes still needs a test in SC2.

**Uncertain:** SC2 is not open source, so its clock and catch-up are modelled from measurements. The present models are good for comparing rules, but poor at predicting how many stops a real match has.

## Milestone D: Fixed timing for full speed and even motion

Turn values and delivery rules that are fixed before the match, the same in normal matches and Rehost where possible.

- **Exactly 100% simulation speed** as the engineering goal. Today 62 ms turns run at about 102%.
- **No avoidable microfreezes.** Hitches of the PC itself remain.
- **The lowest input delay that can be kept up,** and the same for both players.
- **No FPS caps** as a solution for players.
- Players and spectators calculate with the same numbers; only the delivery rules differ.

**Uncertain:** no solution is known yet for some steady frame rates, about 77 to 92 FPS with the turn values tested. The best experimental values are not in the app, and some need memory writes that a normal match does not use today; those need approval. [What the experiments showed](LATENCY_OPTIMIZATION_NOTES.md#4-experimental-timing-research-not-in-the-app).

## Milestone E: Adapting to frame rate and network

Only after D, because it needs a good fixed state to start from and to fall back to. The [shared controller](ARCHITECTURE_AND_SAFETY.md#match-timing) exists; for players it only reports. The steps to switching it on, with approvals and stop rules, are in the [plan](LATENCY_OPTIMIZATION_NOTES.md#plan-adaptive-timing-for-players-not-active).

- **Follow frame time and network continuously,** without fixed FPS or ping steps.
- **Calibrate during the 3-2-1,** so that play starts in step.
- **Change the timing during a match** only when both PCs switch on the same turn, with a safe way back.

**Uncertain:** an agreement to change timing has not been made over a network yet.

## Milestone F: Unified match lifecycle and history

One course for every match, and one way of recording and rebuilding it, for three features:

1. **Repeatable recovery:** resume again after every crash, also after a crash in a resumed match.
2. **Faster joining for spectators,** and watching with a delay.
3. **Automatic reconnect** after a network interruption or a crash.

**Today:** a short interruption heals by itself as long as the connection between the apps and both games survive; a crash ends the match cleanly, and one can resume by hand from a saved replay. A resumed match leaves no replay, spectators start at the first turn and never catch up, and nothing reconnects.

### Existing parts to build on

| Part | Today |
|---|---|
| `MatchHistory`, `VirtualObserver` | Record every turn of a normal match, in memory on the lobby host's PC, only if there are spectators |
| `ResumeRecorder` | The same for a resumed match |
| `ViewerStream`, `ViewerFeed` | Send the record to spectators and play it into their SC2 at normal speed |
| `ResumeCoordinator`, `TurnBarrier` | Bring both players' SC2s from a replay to the same moment, compare them and hand over control |
| `ResumeViewer` | The same for a spectator |

### Planned

**Lifecycle**
- The same phases for normal matches and Rehost: preparing, loading, countdown, play, pause, interruption, result, replay, rematch or lobby, clean-up.
- Roles and permissions in one place.
- Lifecycle and history stay separate modules. If recording fails, the match goes on.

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
- To be examined: use the same records in the [simulator](#milestone-c-timing-and-networking-simulator).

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

## Milestone G: Competitive integrity

Today there is no comprehensive anti-cheat ([what was tested](ARCHITECTURE_AND_SAFETY.md#fair-play)).

- **Defensive improvements:** warn both players when a command that has no place in a match shows up in the match traffic.
- **Match integrity:** a signed release manifest, checked at startup; lobby members compare app versions by hash; both PCs' game states compared during a match.
- **Protect information spectators have:** a delay for them (Milestone F), and control over who may watch.
- **Detect and report unauthorized changes where feasible:** an opt-in tournament check of the app's own SC2 process, and an automated check of the app for input hooks, new dependencies and unexpected network calls.
- **Replay analysis** that flags possible signs of maphack or automation, as advice for a human reviewer.

**Uncertain:** the app is open source and runs on the player's own PC. It can make cheating harder and easier to notice; it cannot rule it out.

## Milestone H: True Native FPVOD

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
- A match that was running is a matter for automatic reconnect (Milestone F), which decides who still has the game.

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
