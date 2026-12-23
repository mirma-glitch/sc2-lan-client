# SC2 LAN Client

A standalone, zero-dependency LAN multiplayer client for **StarCraft II** (inspired by ShieldBattery for Brood War), powered by Blizzard's official `s2clientprotocol` (`SC2_x64.exe` local API).

## Features

- **True Local LAN Multiplayer (No Battle.net Required)**: Coordinates multiple `SC2_x64.exe` instances directly over your LAN using Blizzard's official `RequestCreateGame` / `RequestJoinGame` + `PortSet` (`host_ip`, `server_ports`, `client_ports`) protocol.
- **Zero External Dependencies**: Pure Node.js (v22+) — works completely offline on air-gapped LANs with no `npm install` needed.
- **Auto LAN Lobby Discovery**: Broadcasts & discovers lobbies automatically on your subnet via UDP port `41234`, plus **Direct IP Connect** for ZeroTier, Tailscale, Hamachi, or cross-subnet LANs.
- **Automatic Map Sync**: Guests who don't have the host's `.SC2Map` file automatically download it from the host over LAN into `StarCraft II\Maps\SC2LAN\`.
- **Full Lobby Experience**: ShieldBattery-inspired dark desktop UI with player slots (Human / AI / Open / Closed), race selection, ready states, live lobby chat, match history, and automatic `.SC2Replay` saving.

## Quick Start

1. **Requirements**:
   - Windows with **StarCraft II** installed (free to play via Battle.net).
   - **Node.js v22+** (`node -v`).
   - At least one `.SC2Map` file in `C:\Program Files (x86)\StarCraft II\Maps\` (Blizzard's official Melee map packs are free to download from [Blizzard s2client-proto](https://github.com/Blizzard/s2client-proto#map-packs)).
2. **Launch**:
   - Double-click **`Launch-SC2-LAN.bat`** (opens as a standalone desktop app window), or run:
     ```powershell
     node src/server.js
     ```
     and open `http://127.0.0.1:7777`.
3. **Play on LAN**:
   - **Both players**: Open **Settings**, verify your **SC2 Installation Folder**, pick the same **SC2 Base Version** (important for multiplayer sync!), and select your **LAN Network Adapter / IP** (e.g., `192.168.1.x`).
   - **Host**: Go to **Host Game**, pick a map, and click **Create LAN Lobby**.
   - **Guest**: The lobby appears automatically under **LAN Lobbies** (or enter the Host's IP & port in **Direct IP Connect**).
   - Pick races, click **Ready Up**, and the Host clicks **Launch Match**. Both PCs launch `SC2_x64.exe` and connect directly over LAN!

## Windows Firewall

If another PC on your LAN cannot see or connect to your hosted lobby, run these two commands once in an **Administrator** Command Prompt / PowerShell:

```bat
netsh advfirewall firewall add rule name="SC2 LAN Client" dir=in action=allow protocol=TCP localport=5677-7900
netsh advfirewall firewall add rule name="SC2 LAN Discovery" dir=in action=allow protocol=UDP localport=41234
```

## Testing

```powershell
node --test test/sc2proto.test.js test/guestInputUnlock.test.js
```

## Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- **Signed Binary:** `src/sc2/native/GuestInputUnlock.exe` (built from auditable source in [GuestInputUnlock.cs](src/sc2/native/GuestInputUnlock.cs) via GitHub Actions in [.github/workflows/sign-helper.yml](.github/workflows/sign-helper.yml)).
- **Team Roles:** Repository maintainers act as Committers, Reviewers, and Approvers for release signing requests.
- **Privacy Policy:** This program will not transfer any information to other networked systems unless specifically requested by the user (e.g., connecting to a peer's LAN/relay lobby or STUN server during multiplayer matchmaking). `GuestInputUnlock.exe` performs strictly local offline memory verification/unlock on the spawned `SC2_x64.exe -listen` child process and makes zero network connections.
