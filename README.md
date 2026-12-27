# DirectLock

DirectLock — an unofficial local/P2P lobby and network utility for StarCraft II. Not affiliated with or endorsed by Blizzard Entertainment.

**Play StarCraft II 1v1 with a friend, on your own network or over the internet, without logging in to Battle.net.** Create a lobby, let your friend join, click Ready and play. Friends can watch live in their own StarCraft II, and a match that broke off can go on from its saved replay.

`Windows x64` · `StarCraft II build 98745` · `Node.js 22.2+` · `zero npm dependencies` · `MIT license`

### What makes it special

- **LAN first.** Your lobby, map and match stay on your network. The internet is an option, not a requirement ([what it needs once](#playing-without-internet)).
- **The real game.** Two normal copies of StarCraft II, started through Blizzard's own `s2clientprotocol` API, with your graphics settings and hotkeys.
- **Nobody waits for a spectator.** They watch in their own StarCraft II and can join late, crash or leave while the match goes on.
- **Matches can be resumed.** Pick a replay and a moment, and both players take over from there (called a *Rehost*).
- **Built for distance.** The app looks for the best path between two PCs and fits the game's turn length to your ping.

**Jump to:** [Features](#features) · [Quick start](#quick-start) · [Host](#host-a-match) · [Join](#join-a-match) · [Watch](#watch-a-match) · [Resume](#resume-a-match-from-a-replay) · [After the match](#after-the-match) · [Performance](#performance-and-networking) · [Fair play](#fair-play) · [Troubleshooting](#troubleshooting) · [Limitations](#known-limitations) · [Contributing](#contributors)

> The current interface is temporary. A redesign is planned before the public release.

## Features

| Status | Meaning |
|---|---|
| ✅ **Available** | Built and working with the real StarCraft II. The details say where a test is still missing |
| 🧪 **Experimental** | Built and usable, but tested on one PC only, with simulated ping or automated tests. Between real PCs it may still surprise you |
| 📌 **Planned** | Not built yet |

### Playing

| Feature | Status | Details |
|---|---|---|
| 1v1 between two PCs | ✅ | Played over the internet between two countries. A match between two PCs on one home network has no recorded test yet |
| Practice against the AI | ✅ | Choose the AI's race and difficulty |
| Mouse control for the joining player | ✅ | SC2 normally ignores unit clicks, drag selection and building placement for the player who joins this way. The app turns them on and keeps checking |
| Automatic host swap | 🧪 | If the helper for that cannot run on one PC, that PC creates the match instead, which does not need it |
| Your own graphics, sound, gameplay settings and hotkeys | ✅ | Copied from Battle.net at the first launch, then kept separately. Battle.net's files are only read |
| Hotkey profiles and display mode | ✅ | Choose a `.SC2Hotkeys` profile, and fullscreen, windowed fullscreen or windowed |
| Victory and Defeat screens stay open | 🧪 | Up to 10 minutes. Everyone leaves on their own; nobody waits for anybody ([details](#after-the-match)). Originally contributed by [Nish07](https://github.com/Nish07) in [PR #1](https://github.com/mirma-glitch/sc2-lan-client/pull/1) |
| StarCraft II's own *Waiting for players* window | 🧪 | When the other player goes silent. A short interruption can heal by itself ([details](#if-the-match-stands-still)) |
| Automatic replay saving | ✅ | In the app's `replays` folder, with a match history in the app. No replay overwrites another. Not for resumed matches |
| Rematches | 🧪 | In the same lobby, with other races, maps or roles, or as a Rehost, even while the last result is still open |
| A crash ends the match cleanly | 🧪 | The other player gets StarCraft II's own Victory after its timeout, and the lobby is ready for the next match. [This is not a reconnect](#if-starcraft-ii-crashes) |
| Automatic turn length | 🧪 | Keeps the game near full speed at high ping ([details](#turn-length-speed-against-input-delay)) |
| Resuming a match from a replay | 🧪 | Both PCs are checked for the same game state before play goes on ([guide](#resume-a-match-from-a-replay)) |

### Lobbies

| Feature | Status | Details |
|---|---|---|
| Lobby list for LAN and internet | ✅ | LAN lobbies are found by broadcast. Only Global lobbies are published |
| Join by address, optional password | ✅ | For VPNs and forwarded ports |
| Slots, races, ready check, chat, ping | ✅ | The host can add, close and move slots and remove people. The launch waits until both players are Ready and have the right map |
| Ready is cleared after a match between two people | 🧪 | So no rematch starts while somebody is not looking. A launch that failed keeps it |
| `STILL ON RESULT` and `STILL WATCHING` | 🧪 | Labels for people who still have the last match open. They only inform |
| Map check by content | ✅ | LAN lobbies send the map to whoever needs it; Global lobbies only compare ([rules](#maps-and-observer-mods)) |
| Spectator roles | ✅ | Observer, Caster, Referee; up to 6 spectators ([who may do what](#who-is-in-charge)) |
| Organizing without playing | 🧪 | Put two others in Player 1 and 2: when Player 1 clicks Ready, the lobby moves to that PC, so that the players are connected directly. You stay in charge as Referee. In a Global lobby Player 1 is asked first. Not yet played between real PCs |
| Clean exit | ✅ | Closing the app leaves or unlists a waiting lobby. You cannot join your own lobby by mistake |
| Discord login for the hosted relay | 📌 | Against abuse. LAN and direct play will not need a login |
| Bo3 / Bo5 / Bo7 series and referee tools | 📌 | |

### Watching

| Feature | Status | Details |
|---|---|---|
| Live view in your own SC2 | 🧪 | With sound, free camera and SC2's observer panels |
| Virtual Observer | 🧪 | A stand-in inside the host's app joins the match in place of the spectators |
| Joining late | 🧪 | You see the match from its first turn, and stay that far behind |
| Following the Caster's camera | 🧪 | Position, zoom and rotation, through the `LeadObs` player (the Lead Observer) in SC2 |
| Watching a resumed match | 🧪 | Same live view; needs the replay on your PC |
| In step after the 3-2-1 | 🧪 | A spectator's game leaves the countdown in the same turn as the players' |
| Even motion for spectators who are behind | 🧪 | Turns are timed on the spectator's PC only |
| The match end for spectators | 🧪 | They see the winner in StarCraft II and leave whenever they like, also after a player's crash. Without an official result the app says `Match interrupted` |
| Replays for spectators | 🧪 | Saved when they leave StarCraft II themselves ([when not](#after-the-match)) |

### Connecting

| Feature | Status | Details |
|---|---|---|
| Direct connection without port forwarding | ✅ | Hole punching between home routers |
| Lobby messages through a relay | ✅ | When the host cannot be reached directly. The game itself never goes through it |
| Packet loss recovery | ✅ | Packets carry copies of the ones before, so a single loss needs no resend |
| IPv6, automatic router ports (UPnP / NAT-PMP) | 🧪 | IPv4 and IPv6 are tried at the same time |
| TURN fallback | 🧪 | If no direct path works in a relay lobby |
| Reliable choice of ports | 🧪 | Ports that are taken, or that Node.js refuses to connect to, are skipped, so a launch no longer fails on them |
| Timing report | 🧪 | For testers, off by default. Only reports ([details](#one-timing-controller)) |
| Automatic reconnect | 📌 | After a crash you can [resume from the replay](#resume-a-match-from-a-replay) by hand, if a replay was saved |

## Quick start

### What you need

| | |
|---|---|
| **Windows x64** and **StarCraft II** | Free through Battle.net. Every special feature needs build `5.0.17.98745` (`Base98745`): mouse control for the joining player, longer turns, live view and resuming |
| **Node.js 22.2 or later** | From [nodejs.org](https://nodejs.org/). With an older one the app offers to update it |
| **A map** | To host, add your own [melee map](maps/README.md) to the app’s `maps` folder. No maps are bundled. |

### Install and start

1. On this project's GitHub page, choose **Code > Download ZIP** and extract it to a folder of your own.
2. Double-click `Launch-DirectLock.bat`. The app opens in its own window and looks for StarCraft II.
3. Open **Settings**: check the StarCraft II folder and version, and under **Local LAN / VPN Adapter IP** choose the network you play on. Both players need the same version.

On the first start the app downloads a small, signed copy of Python (about 12 MB) for its helper ([why](#the-helper)).

**Quit App** in the sidebar, or closing the window, stops the app and leaves your lobby. If you close it during a match, it waits for the end of the match first.

### Playing without internet

The app itself needs no internet for a LAN match once these are in place on both PCs:

- StarCraft II is installed and updated.
- Node.js is installed.
- The helper's Python is there: start the app once online, or download [python-3.14.11-embed-amd64.zip](https://www.python.org/ftp/python/3.14.11/python-3.14.11-embed-amd64.zip) elsewhere and put the zip in the app's `data\python\` folder before starting it.

**Local LAN / VPN** is the default for new installations. In this mode the app looks up no public IP address and no Global lobby list, and a match in a LAN lobby asks no server on the internet. The same holds with internet, until you click **Show Global Games**, host or join a Global lobby, or test the relay in Settings.

Other programs are not under the app's control: StarCraft II was seen opening connections of its own, Windows may check a certificate online, and the app's window is an Edge or Chrome window (its background services are switched off as far as its options allow).

A match with both PCs fully offline has no recorded test yet.

## Host a match

1. Open **Host Game**.
2. Choose the **Network Mode**. It is preset to LAN; you can change that in **Settings > Default Host Mode**. An older installation keeps the mode it had.
   - **Local LAN / VPN:** same network, or a VPN such as Tailscale or ZeroTier. Never published.
   - **Global Internet:** listed for everyone. This **publishes your public IP address**.
3. Choose a map and, if you like, a password and an observer mod. Click **Create LAN Lobby** or **Create Global Lobby**.
4. Wait for your friend, choose races, and both click **Ready**. After a match, both click it again for a rematch.
5. Click **Launch Match**. If the button is grey, the text beside it says what is missing. If there is a Referee, only the Referee has this button.

Lobbies can have up to 8 slots, but a match starts with two human players at most. Move others to the spectators. Start positions cannot be chosen in the app.

### Who is in charge

| | Launch | Map, replay, observer mod, slots | Move and remove people |
|---|---|---|---|
| **Host**, no Referee in the lobby | ✅ | ✅ | ✅ |
| **Host**, with a Referee | - | ✅ | ✅ |
| **Referee** | ✅ | ✅ | ✅ |
| **Player 1 after the lobby moved to them** | Only if no Referee is left | Only if no Referee is left | Only if no Referee is left |
| Other players, Observers, Casters | - | - | - |

**To organize a match without playing,** put two others in Player 1 and Player 2. When Player 1 clicks **Ready**, the lobby moves to Player 1's PC, because the match runs there, and you become its Referee.

- Everyone has to reach Player 1's PC. If somebody cannot, nothing changes, and the lobby chat says who.
- In a **Global** lobby, Player 1 is asked first, because their public IP address then appears in the lobby list. Without their yes the lobby does not move.
- In a LAN lobby the Referee's map is sent to the others. In a Global one everybody needs the file.

## Join a match

1. Start the app and pick the lobby from the list. For a Global lobby, first click **Show Global Games** (not needed if your default mode is Global). If it is not there, use **Direct IP Connect** with the host's address (port 7780).
2. In a **Global** lobby you need the host's exact map file. If it is missing or different, the lobby says so; add it and click **Check again**.
3. Choose your race and click **Ready**. StarCraft II starts by itself.

| Badge | Meaning |
|---|---|
| `Direct IPv4`, `Direct IPv6` | From PC to PC. Always tried first; both are equally good |
| `Relayed (TURN)` | No direct path was possible, so the match goes through a relay, with some extra delay. If a direct path opens later, the match moves to it |

## Watch a match

1. In the lobby list click **Obs**, or let the host move you to the spectators. To watch a lobby of your own, [let two others play](#who-is-in-charge).
2. Your row shows whether you can watch: `WAITING`, `LIVE`, `UNAVAILABLE` with the reason, or `ENDED`.
3. When the match starts, your own StarCraft II opens. Close it whenever you like.

- **Delay:** usually about a second if you were there before the launch. It never shrinks: every hitch on your PC adds to it, and if you join late you stay that far behind.
- **Follow the Caster:** press **`3`** in SC2 to follow `LeadObs`; **`C`** stops and starts it again. A Caster should be in the lobby before the launch.
- **Observer mods:** the host can choose an `.SC2Interface`. Whether the live view shows it has not been tested.

More: [Observer and referee guide](docs/OBSERVER_AND_REFEREE_GUIDE.md)

## Resume a match from a replay

For a match that was interrupted, or a position you want to play out.

1. The host creates a lobby with **the replay's map**. The replay has to be in the app's `replays` folder.
2. Under **Resume from replay**, choose the replay, enter the game time as `m:ss`, and choose whether SC2 counts down 3-2-1. Click **Use replay**.
3. **Player 1 takes over the replay's first player, Player 2 the second.** The lobby shows who that is.
4. Both click **Ready**, and the host launches. Both PCs play the replay up to that moment, compare their game state and hand over control.

| Rule | |
|---|---|
| Replay | 1v1, recorded with build 98745 |
| Moment | At least 20 seconds after the start and 5 seconds before the end |
| Players | Two people, with a working helper on both PCs |
| Files | In a LAN lobby the replay is sent to the others. In a Global lobby everyone needs the same file |
| If the PCs do not match | Both games close and it tries again, three times at most. It never goes on out of step |
| Afterwards | SC2 cannot save a replay of a resumed match, so if it breaks off too, only the original replay is left |

Spectators can watch a resumed match too.

## If the match stands still

After about 4 seconds without a sign of the other player, StarCraft II shows its own **Waiting for players** window. If the connection returns in time, the match goes on by itself with nothing lost; a cut of 14 seconds healed that way in a test. If a game or an app was closed, or the lobby connection itself broke in a LAN lobby, the match ends.

- **The name in it is the player this PC is waiting for, not who is to blame.** In a cut connection both players see each other's name. After a Rehost it is the name from the replay.
- If your own PC has lost its network, a line above the window says so.
- When the countdown reaches 0, you can press **Drop!**. That ends the match as your victory. Nothing happens if you do not press it.
- If the window cannot be opened, the app shows a short text in the game instead.

## After the match

- **The result stays open** until you leave it, press **Stop**, or the next match starts; 10 minutes at most. **Return to Game** lets you look around: the match is already decided, and its replay is saved without waiting for you.
- **The lobby opens again as soon as the match is decided** on the host's PC. Players and spectators leave whenever they like.
- **For a rematch** both click **Ready** again. The next match closes any StarCraft II that is still open, also a spectator's. The labels `STILL ON RESULT` and `STILL WATCHING` show whom that would hit.
- **Replays:** the players' are saved when the match is decided, also after a surrender. A spectator's is saved when they leave StarCraft II themselves. It is not saved after a Rehost, if Stop or a new match closed their game, if automatic saving is off, or if StarCraft II has to use Battle.net's settings folder.

### If StarCraft II crashes

| | |
|---|---|
| **The other player** | StarCraft II waits for its own timeout (14 to 32 seconds in tests), then shows Victory. The replay is saved, except in a resumed match |
| **The player who crashed** | The match history says `Closed`, and there is no replay |
| **Spectators** | Get the same Victory. If there is no official result, for example because both players crashed, they read `Match interrupted` and the view closes |
| **The lobby** | Opens again, and both click **Ready** for the next match |

**This handles a crash; it does not undo it.** The app does not reconnect anyone, and nobody can get back into the match. If the other player has a replay, you can [resume from it](#resume-a-match-from-a-replay) by hand. But the resumed match has no replay of its own, so a second crash loses what was played since. Automatic reconnect and repeated recovery are [planned](docs/ROADMAP.md#milestone-f-unified-match-lifecycle-and-history).

## Maps and observer mods

Who needs the map depends on the lobby:

| Lobby | Who needs the map |
|---|---|
| **LAN / VPN** | **Only the Host.** The others download it directly from the Host if they do not have an identical copy |
| **Global** | **Everyone.** No files are sent. Each PC checks its own files |

In a Global lobby the file must be exactly the Host's: the app compares the content, not the name. The easiest way is for the Host to send the `.SC2Map` to the others beforehand. If a file is missing or different, the launch is blocked and the lobby names the person and the file. That person sees where to put it and clicks **Check again**.

The same rules apply to an observer mod (`.SC2Interface`), which only spectators need. Its folders are `<this app>\interfaces\` and `Documents\StarCraft II\Interfaces\`. A spectator who cannot watch live needs no files and never blocks the launch.

### Where to put the files

Put `.SC2Map` files in either folder. Subfolders are scanned too.

| Folder | Notes |
|---|---|
| `<StarCraft II>\Maps\` | Usually `C:\Program Files (x86)\StarCraft II\Maps\`. Uses the SC2 folder chosen in **Settings**. |
| `<this app>\maps\` | Next to `Launch-DirectLock.bat`. |

Create the folder if it does not exist. If two files have the same name, only one is listed for hosting, and the app's `maps\` folder wins. When joining, the app checks all of them. The app keeps its own working copies in `<StarCraft II>\Maps\SC2LAN\`.

The **Maps** tab lists what was found and has a **Host This Map** button. It has no import or refresh button: after adding files, press **F5** in the app window or restart the app.

### Where to get maps

- **Current ladder maps:** in the **StarCraft II Editor**, choose **File → Open → Battle.net**, search for the map name, then use **Save As** to save it as a `.SC2Map` in one of the folders above.
- **Blizzard's map packs:** [s2client-proto map packs](https://github.com/Blizzard/s2client-proto#map-packs) has ladder maps from 2017 to 2019 Season 3. The zips are password protected; the password is on that page, and entering it accepts Blizzard's AI and Machine Learning License.

Extract zip files first; the app does not read maps inside a zip.

## Performance and networking

### Turn length: speed against input delay

SC2 runs a LAN match in turns. If a turn is too short for the connection, the whole game slows down; if it is longer than needed, your commands take longer. So before each launch both PCs measure the connection and agree on one length for both players.

| Ping between the players | Turn, new match |
|---|---|
| Up to 70 ms, or unknown | 62 ms (SC2's default) |
| 71 to 165 ms | 100 ms |
| Above 165 ms | 150 ms |

An unsteady connection moves up one step. Resumed matches have their own lengths: 65, 78, 91 or 143 ms. The length does not change during a match.

**Your choice as host:** **Settings > Online Match Timing**. *Smoother* is the default; *Lower Input Delay* keeps the short turns up to 100 ms ping, where the game may run slightly slow.

### Measured results

Everything here was measured with the real StarCraft II **on one PC**. The ping was simulated by delaying the packets between the players; it is not a test over the internet. Runs were short (about 20 seconds) unless noted, and your PC and connection will differ. No comparison with Battle.net was made.

**A. Players at 250 ms ping**

| | StarCraft II's own 62 ms turns | Earlier version: 150 ms turns, no smoothing | **Today:** 150 ms turns, smoothed |
|---|---|---|---|
| Game speed | 46.8% | 101% | 100.9% |
| Motion standing still | - | 12% of the time | 0.5% |
| Typical time from command to action | - | 196 ms | 239 ms |

**Smoothing is a trade:** the motion is even, but commands take a little longer. In these runs the typical delay was 43 ms higher; compared with all runs without smoothing, about 15 ms.

**With a bad connection** (earlier version, not repeated since): three minutes with ±25 ms of jitter each way and 2% of the packets lost ran at 98.85% speed on average and 97% in the slowest 15 seconds. All 503 commands arrived.

Without any delay, StarCraft II's default turns take about 121 ms from command to action.

**B. Spectators who are behind** (how much of the time the motion stands still)

| Match | Turns | Earlier version | Today |
|---|---|---|---|
| Normal | 62 ms | 0.8-2.3% | 0% |
| Normal | 100 ms | 14-17% | 0% (0.1% in the first 2 seconds) |
| Normal | 150 ms | 30.5% | 10.7-12% |
| Resumed | 78 ms | 6.6-7.2% | up to 0.12% |
| Resumed | 143 ms | 12.3-13% | 0.17% |

At 150 ms turns a normal match still looks uneven to spectators, also to one who is on time (about 11%). Watching costs the players nothing: their longest wait between turns was 94 ms with a spectator and 93 ms after that spectator's StarCraft II was killed.

**C. Research, not in the app:** see [below](#timing-research-not-in-the-app).

Conditions, sources and limits: [Latency notes](docs/LATENCY_OPTIMIZATION_NOTES.md#performance-summary).

### One timing controller

New matches, resumed matches and spectators share one controller for the agreed turn length, the match phase and the timing of turns, with separate rules:

- **Players:** every turn is passed on at once. Nothing is held back, and nothing from a spectator can reach this decision.
- **Spectators:** a turn may be held for part of its length, on the spectator's PC only, so that motion stays even.
- **Adaptive timing for players is not active.** **Settings > Record a timing report** (off by default) works out what it would do, and why turns came late, and adds that to the debug bundle. The match is not changed.

### Timing research (not in the app)

Separate experiments look for a timing that holds exactly 100% speed at every frame rate, with even motion and the lowest input delay that is fair to both players. **None of it is active when you play.** Results from single test matches on one PC:

- **Speed:** 100.0% on average over 60 seconds of a real battle, while both players' frame rates changed on their own.
- **Short stops:** 2 instead of 13 on the host's PC in comparable 60-second battle runs, once turns were delivered to fit the frame rate. Not zero.
- **Start of the match:** measuring during the 3-2-1 brought both players into step, at 100% speed from the first second instead of 106%.
- **Changing the timing during a match** worked and kept both games identical, but the slower setting itself caused short stops.

It has not been tried between two PCs, and some steady frame rates (about 77 to 92 FPS) still have no solution. Details: [Latency notes](docs/LATENCY_OPTIMIZATION_NOTES.md#4-experimental-timing-research-not-in-the-app).

### How your match travels

```mermaid
flowchart LR
  A["Player 1: SC2 + app"] <-->|"direct connection, or TURN if none works"| B["Player 2: SC2 + app"]
  A -->|"match history"| S["Spectators: SC2 + app"]
  A <-.->|"Global lobby: messages only"| R["Lobby relay"]
  B <-.-> R
```

| How the other player joined | Path of the match |
|---|---|
| Directly (LAN, VPN, forwarded port) | From PC to PC |
| Through the lobby relay | From PC to PC over IPv4 or IPv6, whichever answers first. If neither works within about 5 seconds: TURN |

The lobby relay carries messages only: never maps, replays or the game. During a match it is not used, apart from single events such as a chat line, and the lobby is off the global list. If its connection breaks, the match goes on.

TURN needs a Global lobby that the other player joined through the relay, and the project's relay gives out a limited number of TURN sessions. If you always see `Relayed (TURN)`, forward the ports below on the host's router or use a VPN.

You can run your own lobby relay on Cloudflare: [Relay deployment](cloudflare-relay/README.md). Without one, set the relay address empty to use `ntfy.sh`, which has no TURN.

## Major improvements and fixes

| Problem | Now |
|---|---|
| After a surrender, the loser sometimes got no result and no replay | The app notices the end in a quarter of a second or less, and asks again until the replay is whole |
| When the other player went silent, the game just froze | StarCraft II's own *Waiting for players* window, with the reason in the app |
| An organizer who does not play could not run the lobby | The lobby moves to Player 1, and the organizer stays in charge |
| The joining player could not click units on some PCs | All 16 variants SC2 uses to store the setting are handled (two confirmed in live matches), and it is checked again during the first minutes of a match |
| The game ran at half speed at high ping | Turn length fits the connection |
| Motion rushed and froze within each turn at 150 ms | Even motion for the players |
| A spectator's crash stopped both players for 15 seconds or more | Spectators are no longer part of the players' match |
| StarCraft II closed about a second after the match | The result stays open, and the lobby does not wait for it (from [Nish07](https://github.com/Nish07)'s contribution) |
| After a crash in a resumed match, spectators waited for players who were gone | They get the real result, or `Match interrupted` |
| A match could pick a port that cannot be connected to | Such ports are skipped |
| After a hitch in the 3-2-1, a spectator could run ahead of the real match | The countdown ends in the players' turn |
| Spectators who were behind saw stop-and-go motion | Their turns are timed; at 150 ms turns some of it remains |
| LAN games and Battle.net overwrote each other's settings | LAN games have their own copy |
| A match depended on the lobby relay | A running match no longer needs it |

## Troubleshooting

| Problem | Try this |
|---|---|
| Another PC cannot see or join your lobby | Check that both chose the right network adapter in **Settings**, then add the [firewall rules](#ports-and-windows-firewall) |
| **Launch Match** stays grey | The lobby names the person and what is missing |
| Map is `missing` or `different` | Get the exact file from the host, then **Check again** |
| You joined and cannot click units | Click **Re-apply Unlock**, and check that SC2 is build 98745 |
| The helper cannot run | Go online and restart the app, or add the [Python zip](#playing-without-internet) yourself. In a 1v1 the app swaps the host automatically |
| The game feels slow or your commands late | Hover over the turn badge to see the turn length and why it was chosen |
| Your SC2 settings do not appear | **Settings > Re-import from Battle.net**, with SC2 closed |

**Reporting a problem:** **Copy Debug Bundle** copies versions, connection type, turn length and recent logs. Nothing is sent; you paste it yourself. Your Windows user folder and public IP addresses are left out, but player names and local addresses can be in it.

To see the log live, start the app from a terminal:

```powershell
.\Launch-DirectLock.bat --console
```

With a match running, this checks the SC2 build and the mouse control of the joining player:

```powershell
node scripts\unlock-diag.js
```

### Ports and Windows Firewall

| Port | Use |
|---|---|
| TCP 7777 | The app's own window, this PC only |
| TCP 7780 | Lobby and LAN file transfer (the next free port if it is taken) |
| UDP 41234 | Finding LAN lobbies |
| TCP/UDP 5677-5695 | Match; UDP 5685-5687 carry it between PCs |

If another PC cannot see or join your lobby, run these once in an **administrator** PowerShell:

```powershell
netsh advfirewall firewall add rule name="DirectLock" dir=in action=allow protocol=TCP localport=5677-7900
```

```powershell
netsh advfirewall firewall add rule name="DirectLock Match UDP" dir=in action=allow protocol=UDP localport=5677-5695
```

```powershell
netsh advfirewall firewall add rule name="DirectLock Discovery" dir=in action=allow protocol=UDP localport=41234
```

## Security and privacy

- **No analytics or telemetry, and no Battle.net login.** The app never reads your Battle.net credentials.
- **Nothing is encrypted by the app.** On TURN, Cloudflare could read the match traffic.
- **People you play with learn your IP address.** The two players see each other's, and so do a spectator and the host. In a relay lobby that includes local addresses.
- **LAN lobbies are never published.** Global ones are, with the host's public IP address.

| Service | When | Why |
|---|---|---|
| Lobby relay (the project's own on Cloudflare, or the one you set) or `ntfy.sh` | Global mode: from app start. LAN mode: only after **Show Global Games**, or in a Global lobby | Lobby list, and messages of relay lobbies |
| `api.ipify.org`, then `ifconfig.me` | Same, unless you entered the address yourself. Also the **Refresh** button in Settings | Your public IP address |
| `python.org` | First start, in both modes, unless the zip is there | The helper's Python |
| STUN servers of Google and Cloudflare | Match launch in a Global lobby; watching through a relay lobby | Direct connections |
| Your router (UPnP, NAT-PMP) | Global lobbies | Opens ports, and closes them afterwards |
| `turn.cloudflare.com` | Only if no direct path works | Relays the match or live view |

### The helper

StarCraft II has no setting for some of this, so a small helper changes a few values in the memory of the running game.

- It only touches a StarCraft II that was started for offline play through the API, and only the exact build it knows. On any other build it does nothing.
- It changes no program code, adds no files to the game and leaves fog of war, units and resources alone.
- It is readable Python in `src/sc2/helper/`, run by the official signed Python. Each of Python's files is checked at every start. It works with Windows Smart App Control on.

Details: [Architecture and safety](docs/ARCHITECTURE_AND_SAFETY.md)

> This project is not affiliated with or endorsed by Blizzard Entertainment.

## Fair play

- **Typed cheat codes did nothing between two people.** The codes tested were treated as chat, in a normal match and in a resumed one. Against the AI they work, as usual.
- **Both players get the same turn length,** so it delays both equally.
- **Fog of war is on for both players.** Spectators see everything, so agree on what they may tell you.
- **There is no comprehensive anti-cheat.** The app cannot detect a modified game or app on the other PC. Play with people you trust.

Protection is [planned](docs/ROADMAP.md#milestone-g-competitive-integrity).

## Known limitations

- **1v1 only.** SC2's API allows two human players at most.
- **One StarCraft II build.** After a game update, the features that need the helper stop until the app supports the new build.
- **Little testing between real PCs.** One pair of players in two countries played both ways, at about 90 and 150 ms ping; which kind of connection they had was not recorded. Live view, resuming, the result screen, crash handling, the *Waiting for players* window, moving the lobby, IPv6, router port mapping and TURN have no recorded match between separate PCs.
- **No reconnect.** Only a short interruption can heal by itself; a crash or a longer loss ends the match. If the connection between the players breaks while both games go on, each side may record a Victory.
- **Long matches** with spectators or after resuming have not been tested, and neither has a match with both PCs fully offline.
- **Speed is close to 100%, not exact:** with 62 ms turns the game runs about 2% fast.
- **Uneven motion can remain:** for a spectator who is behind at 150 ms turns (10-12% standing still in tests), and from slow frames on any PC.
- **Above 275 ms ping** the lobby warns that the game may run slowly.
- **An unsteady connection is judged from about a second of measuring** before the match. Later trouble does not change the turn length.
- **If the host's PC or app stops,** the lobby is gone, and so is the live view.
- **An older app version on the other PC** limits some of this: for example, spectators may read `Match interrupted` instead of the result after a crash in a resumed match.
- **If Windows keeps your Documents folder elsewhere** (OneDrive, another drive), LAN games cannot have separate settings. Settings then says so.

Planned work: [Roadmap](docs/ROADMAP.md)

## For developers

Node.js without any `npm` package, plain HTML, CSS and JavaScript for the interface, and Python only for the helper. Along the way the project got its own reader and writer for SC2's LAN messages, a reliable connection over UDP with loss recovery, a TURN client and a replay converter.

```powershell
node --test test\*.test.js
```

| Document | About |
|---|---|
| [Architecture and safety](docs/ARCHITECTURE_AND_SAFETY.md) | Modules, course of a match, traffic paths, safety model |
| [Latency notes](docs/LATENCY_OPTIMIZATION_NOTES.md) | Turn length, measurements, timing controller, timing research, tunnel |
| [Observer and referee guide](docs/OBSERVER_AND_REFEREE_GUIDE.md) | Live view, roles, findings about the engine |
| [Virtual Observer](docs/VIRTUAL_OBSERVER_PLAN.md) | Design and tests of the stand-in |
| [Passive recording](docs/PASSIVE_RECORDING_STUDY.md) | A study for one recorder for every match; not built |
| [Mouse control for the joining player](docs/GUEST_NATIVE_INPUT_SPEC.md) | Cause and solution |
| [Relay deployment](cloudflare-relay/README.md) | Your own lobby relay |
| [Roadmap](docs/ROADMAP.md) | What is not built yet |

## Contributors

| | |
|---|---|
| [Nish07](https://github.com/Nish07) | **The original idea and code for the result screen that stays open after a match**, with the detection of its end by the game clock and the handling of rematches ([PR #1](https://github.com/mirma-glitch/sc2-lan-client/pull/1)). Today's version for resumed matches and spectators is built on it. Thank you! |

**You are welcome to join in.** Bug reports, feature ideas and pull requests all help, and so does a report from a match between two real PCs. For a bug, add the text from **Copy Debug Bundle** and check it for names you do not want to share. For a larger change, open an issue first; the [roadmap](docs/ROADMAP.md) shows where the project is going. Code changes need no npm packages and should come with a test.
