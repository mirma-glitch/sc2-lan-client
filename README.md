# SC2 LAN Client

**Play StarCraft II 1v1 with a friend, at home or over the internet, without logging in to Battle.net.** One of you creates a lobby, the other joins, you both click Ready and play. Friends can watch the match live in their own StarCraft II.

> **The current UI is experimental and temporary.** A major redesign is planned before the public release.

Ready to play? Go to the [Quick start](#quick-start).

### Who is who

- **Host = Player 1.** Creates the lobby and picks the map.
- **Guest = Player 2.** Joins the Host's lobby.
- **Everyone else** can join as a **Spectator** (Observer, Caster or Referee), up to 6 people. A lobby can also have slots for Players 3 and up, but a match only starts with at most two human players, so extra people need to move to Spectators first.

### LAN or Global?

- **LAN:** you are in the same house, on the same router.
- **Global:** you play over the internet, without a VPN.

### What the connection badge means

- **`Direct IPv4` / `Direct IPv6`:** a straight connection between both PCs. This is the best one, and both work the same for you.
- **`Relayed (TURN)`:** a router blocked the straight connection, so a Global match automatically uses a backup relay. You can still play, with a little more delay.

## Project Progress

`[█████████░] ~90%` of the core networking and match features (rough estimate: they are built, but the current version still needs testing between real PCs). The UI redesign and Discord login come after Phase 5 and are not counted here.

**What's done** (built and tested on one PC; matches between real PCs are Phase 5)

- [x] **Helper app foundation.**
  - [x] A desktop launcher that opens the app in its own window and finds your StarCraft II by itself.
  - [x] Host or join a lobby, pick a map, choose races and click Ready.
  - [x] Lobbies on your own network (LAN) show up by themselves. Global lobbies work over the internet without port forwarding.
  - [x] Normal mouse control for the Guest, and full game speed at high ping.
- [x] **Phases 1–3: watching matches live (Virtual Observer).**
  - [x] **Phase 1:** the app learned to read and write SC2's own multiplayer messages.
  - [x] **Phase 2:** a Virtual Observer, a small stand-in inside the app, joins the match in place of the spectators, so the players never have to wait for them.
  - [x] **Phase 3:** up to 6 spectators watch in their own StarCraft II. They can join late, crash or leave without slowing down or desyncing the players.
  - [x] **Phase 3B:** spectators can follow the Caster's camera.
- [x] **Phases 4a–4f: better connections.**
  - [x] Tries IPv4 and IPv6 at the same time and uses whichever connects first.
  - [x] Gets through home routers more often, without port forwarding.
  - [x] Switches to a backup relay (TURN) by itself if a Global match cannot connect directly.
  - [x] A badge shows how you are connected.
  - [x] One-click **Copy Debug Bundle** for bug reports.
- [x] **Safety and privacy.** The backup relay has limits against abuse: 200 credentials a day for everyone together, 10 an hour per public IP address, and only for lobbies with people on at least 2 different IP addresses. Real public IP addresses were removed from the test files.
- [x] **Auto-leave on close.** Closing the app window or its console leaves or unlists a waiting lobby, so old lobbies don't linger in the list.
- [x] **Own-lobby guard.** You can no longer join your own lobby by mistake, which used to close it.

**What's left**

- [ ] **Phase 5: matches on real PCs.** Two players over the internet, then with a spectator, including a full-length game.
- [ ] **After Phase 5: major UI redesign**, before the public release. The current UI is experimental and temporary.
- [ ] **After Phase 5: Discord login**, only for using the hosted Global relay / TURN servers, to help prevent abuse. Your Discord nickname is the default, and you can set your own. You stay signed in between app launches. **LAN and direct P2P will not need a login.**
- [ ] *Optional, after Phase 5:* hide the Host's IP address from the public lobby list (`/api/lobbies`), so only people who join can see it.

More ideas for later are in the [Roadmap](docs/ROADMAP.md).

## Technical overview

A standalone 1v1 LAN and internet multiplayer client for **StarCraft II**, inspired by ShieldBattery for Brood War. It drives `SC2_x64.exe` through Blizzard's official `s2clientprotocol` API, without a Battle.net login.

It is written in Node.js with **zero `npm` dependencies**. A small memory helper runs on the official, signed portable Python, which the app downloads once (see [Portable Python](#portable-python)).

## Features

- **1v1 over LAN or internet.** The app bridges the two SC2s through its own tunnel, with IPv4 and IPv6 hole punching, a TURN relay if no direct connection is possible, forward error correction and reliable TCP-over-UDP.
- **Lobbies without port forwarding.** If a direct connection to the host fails, the lobby itself runs over a relay (a Cloudflare Worker, or `ntfy.sh` if no relay URL is set). See [What the relay does](#what-the-relay-does).
- **Native 3D input for the Guest.** SC2 normally ignores 3D clicks, drag-box selection and building placement for the player who joins. The helper turns them on, checks that they stay on, and logs each run.
- **Full game speed at high ping.** Before launch, both PCs measure their connection and agree on a turn length: 62 ms (SC2's default), 100 ms above 100 ms RTT, or 150 ms above 165 ms RTT. Longer turns add input delay.
- **Live view for spectators.** Up to 6 spectators watch in their own SC2, usually about a second behind, with sound, full frame rate and SC2's observer panels. They cannot slow or freeze the players: they can join late, crash or leave at any time. Someone who joins during a match watches it from the start. Anyone who cannot be connected to the lobby host, directly or through TURN, cannot watch; the lobby shows `UNAVAILABLE` and the reason.
- **Lobby tools.** LAN discovery, a global lobby list, direct IP connect, optional passwords, Observer / Caster / Referee roles, map sync in LAN lobbies, chat, Ready gating, match history and saved replays.
- **SC2 auto-detection.** Finds StarCraft II on any fixed drive and prefers the supported build, `Base98745`.

## What has been tested

| Area | Tested | Still open |
|---|---|---|
| Guest 3D input | Localhost match, Smart App Control (SAC) on and off | One external Guest had no 3D input in an earlier build; the fix is not confirmed on that PC |
| Turn scaling | Localhost with simulated ping up to 250 ms, SAC on and off | Two real PCs; ping above 250 ms |
| Live view | Localhost with three SC2s: joining, killing the viewer, following the Caster's camera, match end | Real PCs; two or more viewers at once; matches over a minute; a relay lobby |
| Internet play | One cross-country match (Netherlands - Lithuania), before turn scaling and the live view | The current version between real PCs; IPv6, router port mapping and the TURN fallback (tested on one PC against a fake server only) |

## Quick start

> **One map is included:** **At Eternity's Edge LE**, created by **depressed1**, is the default starter map, so you can host a match right away. This project is not affiliated with or endorsed by the map's creator or Blizzard ([credits](maps/README.md)).
>
> **Want other maps?** See [Adding maps](#adding-maps). In a LAN lobby only the Host needs the map; in a Global lobby everyone does.

1. **Requirements**
   - Windows x64 with **StarCraft II** installed (free through Battle.net). The Guest unlock, turn scaling and live view work only on build `Base98745` (`5.0.17.98745`).
   - **Node.js 22.2 or later** (`node -v`). With an older one the app offers to update it.
   - A map: the included one works as is. To play another, the **Host** needs its `.SC2Map` file. In a **Global** lobby, the Guest and the spectators need the same file ([Adding maps](#adding-maps)).
2. **Start the app:** double-click `Launch-SC2-LAN.bat`. The server runs hidden. **Quit App** at the bottom of the sidebar, or closing the window, stops it and leaves your lobby (a lobby you host closes for everyone). Reloading the page (F5) does not. If you close the window during a match, the server keeps running until the match is over, then leaves the lobby and stops; start the `.bat` again before that to get the window back.
   - The window is Edge (or Chrome) with its own profile in `data/browser-profile/`, separate from your normal browser. In a normal browser tab only **Quit App** stops the server.
   - The server log is `data/server.log`; the previous run's is `data/server.prev.log`.
   - To see the log live in a terminal, run the line below. `npm start` also works; then open `http://127.0.0.1:7777` yourself.
   ```powershell
   .\Launch-SC2-LAN.bat --console
   ```
3. **Both players:** in **Settings**, check the SC2 folder, pick the same SC2 version, and select your network adapter.
4. **Host:** open **Host Game**, choose a map and create the lobby.
5. **Guest:** pick the lobby from the list, or enter the host's IP and port under Direct IP Connect.
6. Choose races and click **Ready**. The host then clicks **Launch Match**.

## Adding maps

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

## What the relay does

The lobby relay carries **lobby messages only**. It never carries maps, observer mods or the game itself. If two PCs cannot reach each other directly, the game goes through a separate **TURN relay** (Cloudflare).

| How the Guest joined the lobby | Path of the match traffic |
|---|---|
| Directly (LAN, VPN, forwarded port) | Direct UDP for SC2's UDP, with the lobby WebSocket as fallback; SC2's TCP goes over the lobby WebSocket |
| Through the relay | Direct UDP over IPv4 or IPv6, whichever connects first. If neither works within about 5 s: UDP through a TURN relay |

The app shows how a match or live view is connected:

| Label | Meaning |
|---|---|
| `Direct IPv4`, `Direct IPv6` | PC to PC. Always tried first |
| `Relayed (TURN)` | Through Cloudflare, with some extra delay. Works on networks that block UDP too, over TLS on port 443 or 5349. If a direct path opens later, the match moves to it |

TURN needs a lobby that both joined through a Cloudflare relay with TURN set up, as the default one has. It is not available over `ntfy.sh`. The relay hands out a limited number of credentials: 2 per person in 10 minutes, 10 per lobby in an hour, 10 per public IP address in an hour and 200 a day for everyone together; the app reuses them. It gives none while everyone in the lobby has the same public IP address.

**A running match sends nothing through the lobby relay.** From launch until the lobby is waiting again:
- The lobby is off the Global list. It returns after the match. LAN discovery is not affected.
- Pings are measured over the match's own connection on each PC. Someone who joined through the relay sees their own ping live; the other pings may be old.
- If the relay connection is lost, the match goes on and the app reconnects by itself. Someone who does not return is removed from the lobby about a minute after the match.

Only events cause a message, such as a chat line, a spectator joining, a lost connection coming back, or new TURN credentials after about 55 minutes on a TURN relay. Everyone needs a current app version for this.

If you always get `Relayed (TURN)` and want lower ping, forward the ports below on the host's router or use a VPN such as Tailscale or ZeroTier.

## Ports and Windows Firewall

| Port | Use |
|---|---|
| TCP 7777 | App UI, this PC only |
| TCP 7780 | Lobby and file sync (the next free port if it is taken) |
| UDP 41234 | LAN discovery |
| TCP/UDP 5677-5695 | Match ports; UDP 5685-5687 carry the tunnels, over IPv4 and IPv6 |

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

## Portable Python

- The helper is readable Python in `src/sc2/helper/`. It runs on the official Python 3.14.11 embeddable package, signed by the Python Software Foundation, so Smart App Control can allow it.
- **First run:** the app downloads the package from python.org (about 12 MB) into `data/python/`.
- **Offline PC:** download [python-3.14.11-embed-amd64.zip](https://www.python.org/ftp/python/3.14.11/python-3.14.11-embed-amd64.zip) elsewhere and put the zip in `data\python\` before starting the app. After that, LAN play needs no internet.
- **Every start:** each runtime file must match a pinned SHA-256, extra files are refused, and every executable file must carry its vendor's signature. If a check fails, the helper does not run.
- **If the helper cannot run on one PC,** the app makes that PC the SC2 match host, which does not need the Guest unlock. If it cannot run on either PC, the Guest has no 3D input. Turn scaling needs the helper on both players' PCs; the live view needs it on the SC2 match host's and the spectator's PC.

## Network and privacy

There is no analytics or telemetry. The app does contact these services:

| Service | When | Why |
|---|---|---|
| Relay in Settings (default: the project's Cloudflare Worker), or `ntfy.sh` | From app start | Lobby list; also lobby messages for relay lobbies |
| `api.ipify.org`, then `ifconfig.me` | App start and IP refresh | Find your public IP |
| `python.org` | First run | Portable Python |
| Google and Cloudflare STUN servers | Match launch; joining a relay lobby as spectator | Hole punching |
| Your router (UPnP, NAT-PMP) | Hosting or joining a Global lobby | Open ports automatically; closed again afterwards |
| `turn.cloudflare.com` | Only if a direct connection fails in a relay lobby | Relays the match or live view |

Hosting in Global mode **publishes your lobby to the relay, including your public IP address**. A lobby hosted in **LAN mode is never sent to the relay** or a directory server: it is announced only by UDP broadcast (port 41234) and can be joined only by direct connection. The app still reads the global lobby list in both modes, except while your lobby is in a match. The two players, and a spectator and the lobby host, learn each other's public IP addresses (IPv4 and IPv6); in a relay lobby also the addresses in the local network. Through TURN, Cloudflare sees the match traffic, which is not encrypted by the app. The memory helper makes no network connections. SC2 itself was seen opening its own outside connections during tests.

## Testing and troubleshooting

```powershell
node --test test\*.test.js
```

With an SC2 match running, this checks the SC2 build and the Guest input flags:

```powershell
node scripts\unlock-diag.js
```

Helper runs are logged to `data/guest-unlock.log` (not in git). The app's **Copy Unlock Log** button copies it.

**Copy Debug Bundle**, next to it, copies everything needed for a bug report: app version, SC2 build, Smart App Control state, how you were connected, the last 200 lines of `data/server.log` and `data/server.prev.log`, and the last 40 Guest unlock entries. Nothing is sent; you paste it yourself. Your Windows user folder and public IP addresses are left out, but player names and local addresses can be in it.

## Documentation

- [Architecture and safety](docs/ARCHITECTURE_AND_SAFETY.md)
- [Guest native input](docs/GUEST_NATIVE_INPUT_SPEC.md)
- [Observer and referee guide](docs/OBSERVER_AND_REFEREE_GUIDE.md)
- [Latency notes](docs/LATENCY_OPTIMIZATION_NOTES.md)
- [Roadmap](docs/ROADMAP.md)
- [Relay deployment](cloudflare-relay/README.md)
