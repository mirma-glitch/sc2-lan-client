# SC2 LAN Client

**Play StarCraft II 1v1 with a friend, on your own network or over the internet, without logging in to Battle.net.** Create a lobby, let your friend join, click Ready and play. Friends can watch live in their own StarCraft II, and an interrupted match can go on from its replay.

`Windows x64` · `StarCraft II build 98745` · `Node.js 22.2+` · `zero npm dependencies` · `MIT license`

### What makes it special

- **LAN first.** Your lobby, map and match stay on your network. The internet is an option, not a requirement ([what it needs once](#playing-without-internet)).
- **The real game.** Two normal copies of StarCraft II, started through Blizzard's own `s2clientprotocol` API, with your graphics settings and hotkeys.
- **Spectators cannot slow the players down.** They watch in their own StarCraft II and can join late, crash or leave: the players never wait for them.
- **Matches can be resumed.** Pick a replay and a moment, and both players take over from there.
- **Built for distance.** The app looks for the best path between two PCs and fits the game's turn length to your ping.

**Jump to:** [Features](#features) · [Quick start](#quick-start) · [Host](#host-a-match) · [Join](#join-a-match) · [Watch](#watch-a-match) · [Resume](#resume-a-match-from-a-replay) · [Performance](#performance-and-networking) · [Troubleshooting](#troubleshooting) · [Limitations](#known-limitations)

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
| Result screen stays open | 🧪 | Look at Victory or Defeat as long as you like (up to 10 minutes); the lobby is open again meanwhile. SC2 closes when you leave, press Stop, or the next match starts. First contributed by [Nish07](https://github.com/Nish07) |
| Automatic replay saving | ✅ | In the app's `replays` folder, with a match history in the app. Spectators get one too when they leave StarCraft II. Not for resumed matches |
| Automatic turn length | 🧪 | Keeps the game near full speed at high ping ([details](#turn-length-speed-against-input-delay)) |
| Resuming a match from a replay | 🧪 | Both PCs are checked for the same game state before play goes on ([guide](#resume-a-match-from-a-replay)) |

### Lobbies

| Feature | Status | Details |
|---|---|---|
| Lobby list for LAN and internet | ✅ | LAN lobbies are found by broadcast. Only Global lobbies are published |
| Join by address, optional password | ✅ | For VPNs and forwarded ports |
| Slots, races, ready check, chat, ping | ✅ | The host can add, close and move slots and remove people. The launch waits until both players are Ready and have the right map |
| Map check by content | ✅ | LAN lobbies send the map to whoever needs it; Global lobbies only compare ([rules](#maps-and-observer-mods)) |
| Spectator roles | ✅ | Observer, Caster, Referee; up to 6 spectators. A Referee can also move and remove people |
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

### Connecting

| Feature | Status | Details |
|---|---|---|
| Direct connection without port forwarding | ✅ | Hole punching between home routers |
| Lobby messages through a relay | ✅ | When the host cannot be reached directly. The game itself never goes through it |
| Packet loss recovery | ✅ | Packets carry copies of the ones before, so a single loss needs no resend |
| IPv6, automatic router ports (UPnP / NAT-PMP) | 🧪 | IPv4 and IPv6 are tried at the same time |
| TURN fallback | 🧪 | If no direct path works in a relay lobby |
| Timing report | 🧪 | For testers, off by default. Only reports ([details](#one-timing-controller)) |
| Automatic reconnect after a crash | 📌 | Today you can [resume from the replay](#resume-a-match-from-a-replay), if one was saved |

## Quick start

### What you need

| | |
|---|---|
| **Windows x64** and **StarCraft II** | Free through Battle.net. Every special feature needs build `5.0.17.98745` (`Base98745`): mouse control for the joining player, longer turns, live view and resuming |
| **Node.js 22.2 or later** | From [nodejs.org](https://nodejs.org/). With an older one the app offers to update it |
| **A map** | One is included: **At Eternity's Edge LE** by **depressed1** ([credits](maps/README.md)). [Add more](#maps-and-observer-mods) |

### Install and start

1. On this project's GitHub page, choose **Code > Download ZIP** and extract it to a folder of your own.
2. Double-click `Launch-SC2-LAN.bat`. The app opens in its own window and looks for StarCraft II.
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
4. Wait for your friend, choose races, and both click **Ready**.
   After a match, both click **Ready** again for a rematch.
5. Click **Launch Match**. If the button is grey, the text beside it says what is missing.

Lobbies can have up to 8 slots, but a match starts with two human players at most. Move others to the spectators. Start positions cannot be chosen in the app.

## Join a match

1. Start the app and pick the lobby from the list. For a Global lobby, first click **Show Global Games** (not needed if your default mode is Global). If it is not there, use **Direct IP Connect** with the host's address (port 7780).
2. In a **Global** lobby you need the host's exact map file. If it is missing or different, the lobby says so; add it and click **Check again**.
3. Choose your race and click **Ready**. StarCraft II starts by itself.

| Badge | Meaning |
|---|---|
| `Direct IPv4`, `Direct IPv6` | From PC to PC. Always tried first; both are equally good |
| `Relayed (TURN)` | No direct path was possible, so the match goes through a relay, with some extra delay. If a direct path opens later, the match moves to it |

## Watch a match

1. In the lobby list click **Obs**, or let the host move you to the spectators. The host has to be one of the two players and cannot watch their own lobby.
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
| Players | Two people, one of them the host, with a working helper on both PCs |
| Files | In a LAN lobby the replay is sent to the others. In a Global lobby everyone needs the same file |
| If the PCs do not match | Both games close and it tries again, three times at most. It never goes on out of step |
| Afterwards | SC2 cannot save a replay of a resumed match |

Spectators can watch a resumed match too.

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
| `<this app>\maps\` | Next to `Launch-SC2-LAN.bat`. |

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

One PC, real StarCraft II, simulated ping. Your connection and PC will differ.

| Situation | Result |
|---|---|
| 250 ms ping, SC2's default turns | 47% game speed |
| 250 ms ping, the app's 150 ms turns | 101% game speed |
| Same, with unsteady ping and 2% packet loss, 3 minutes | 99% game speed |
| 150 ms turns: motion standing still, before and after the app's fix | 12% → 0.5% of the time |
| Typical time from command to action: 62 ms turns without delay / 100 ms at 164 ms ping / 150 ms at 250 ms ping | 121 / 195 / 239 ms |
| Spectator 0.8 s behind, 100 ms turns: motion standing still, before and after | 14-17% → 0% (0.1% in the first 2 seconds) |
| Longest wait between turns for the players, before / after a spectator's SC2 was killed | 94 / 93 ms |

SC2 runs its default turns slightly fast, at about 101-102%. How these were measured, and where the limits are: [Latency notes](docs/LATENCY_OPTIMIZATION_NOTES.md).

### One timing controller

New matches, resumed matches and spectators share one controller for the agreed turn length, the match phase and the timing of turns, with separate rules:

- **Players:** every turn is passed on at once. Nothing is held back, and nothing from a spectator can reach this decision.
- **Spectators:** a turn may be held for part of its length, on the spectator's PC only, so that motion stays even.
- **Adaptive timing for players is not active.** **Settings > Record a timing report** works out what it would do, and why turns came late, and adds that to the debug bundle. The match is not changed.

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
| The joining player could not click units on some PCs | All 16 variants SC2 uses to store the setting are handled (two confirmed in live matches), and it is checked again during the first minutes of a match |
| The game ran at half speed at high ping | Turn length fits the connection |
| Motion rushed and froze within each turn at 150 ms | Even motion for the players |
| A spectator's crash stopped both players for 15 seconds or more | Spectators are no longer part of the players' match |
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
.\Launch-SC2-LAN.bat --console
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
netsh advfirewall firewall add rule name="SC2 LAN Client" dir=in action=allow protocol=TCP localport=5677-7900
```

```powershell
netsh advfirewall firewall add rule name="SC2 LAN Match UDP" dir=in action=allow protocol=UDP localport=5677-5695
```

```powershell
netsh advfirewall firewall add rule name="SC2 LAN Discovery" dir=in action=allow protocol=UDP localport=41234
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

> This project is not affiliated with or endorsed by Blizzard Entertainment. It is meant for matches between people who know each other: it has no anti-cheat.

## Known limitations

- **1v1 only.** SC2's API allows two human players at most.
- **One StarCraft II build.** After a game update, the features that need the helper stop until the app supports the new build.
- **Little testing between real PCs.** One pair of players in two countries played both ways, at about 90 and 150 ms ping; which kind of connection they had was not recorded. Live view, resuming, IPv6, router port mapping and TURN have no recorded match between separate PCs.
- **Long matches** with spectators or after resuming have not been tested.
- **Uneven motion can remain:** for a spectator who is behind at 150 ms turns (10-12% standing still in tests), and from slow frames on any PC.
- **Above 275 ms ping** the lobby warns that the game may run slowly.
- **An unsteady connection is judged from about a second of measuring** before the match. Later trouble does not change the turn length.
- **If the host's PC or app stops,** the lobby is gone, and so is the live view.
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
| [Latency notes](docs/LATENCY_OPTIMIZATION_NOTES.md) | Turn length, measurements, timing controller, tunnel |
| [Observer and referee guide](docs/OBSERVER_AND_REFEREE_GUIDE.md) | Live view, roles, findings about the engine |
| [Virtual Observer](docs/VIRTUAL_OBSERVER_PLAN.md) | Design and tests of the stand-in |
| [Mouse control for the joining player](docs/GUEST_NATIVE_INPUT_SPEC.md) | Cause and solution |
| [Relay deployment](cloudflare-relay/README.md) | Your own lobby relay |
| [Roadmap](docs/ROADMAP.md) | What is not built yet |
