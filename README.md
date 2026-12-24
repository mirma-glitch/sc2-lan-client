# SC2 LAN Client

A standalone, zero-dependency LAN multiplayer client for **StarCraft II** (inspired by ShieldBattery for Brood War), powered by Blizzard's official `s2clientprotocol` (`SC2_x64.exe` local API).

## Features

- **True Local LAN & Zero-Port-Forward WAN Multiplayer (No Battle.net Required)**: Coordinates multiple `SC2_x64.exe` instances using Blizzard's official `s2clientprotocol` (`RequestCreateGame` / `RequestJoinGame` + `PortSet`), with STUN bidirectional UDP hole-punching, 3x FEC (`SC2R`), Reliable TCP-over-UDP (`SC2T`/`SC2K`), and automatic relay fallback for NAT-bound hosts.
- **Zero External Dependencies**: Pure Node.js (v22+) — works completely offline on air-gapped LANs with no `npm install` needed.
- **Zero-Config SC2 Auto-Detection**: Automatically locates StarCraft II across any Windows drive (Registry → Battle.net config → `C:`–`Z:`) and selects the preferred supported build (`Base98745`).
- **Native 3D Guest Input & Smart App Control Resilience**: Restores full Host-identical 3D unit clicking, green drag-box selection, and building placement on Guest peers (`src/sc2/helper/`, plain Python run by a signed portable runtime) with SHA-256 binary pinning (`Base98745`), post-`JoinGame` watchdog, NDJSON logging (`data/guest-unlock.log`), manual in-game `Re-apply Unlock`, diagnostic CLI (`scripts/unlock-diag.js`), and automatic SC2 Match-Host swap when one peer has Windows 11 Smart App Control enabled.
- **Auto LAN & Global Lobby Discovery + Automatic Map Sync**: Broadcasts & discovers lobbies on your subnet via UDP port `41234` and via the built-in Global Lobby Relay (`30s` heartbeat / `90s` TTL, HTTP `429` rate-limit surfacing, private-IP guard, and public-IP privacy notice), plus Direct IP Connect and automatic `.SC2Map` sync into `StarCraft II\Maps\SC2LAN\`.
- **Full Lobby Experience & Live GOTV Observing**: ShieldBattery-inspired dark desktop UI with player slots, enforced Ready launch gating, Spectators (`Caster` / `Observer` / `Referee`), DX11-safe dual-buffer GOTV live observing (configurable `15s`/`30s`/`45s` buffer, 0 Hz default raw telemetry, Pro Caster HUD at `/caster-hud`), live lobby chat, match history, and automatic `.SC2Replay` saving.

## Documentation

- [Architecture & Safety Overview](docs/ARCHITECTURE_AND_SAFETY.md)
- [Guest Native Input Spec & Both-SAC Matrix](docs/GUEST_NATIVE_INPUT_SPEC.md)
- [Custom Lobby, Observers/Referees & Roadmap](docs/OBSERVER_REFEREE_UI_ROADMAP.md)
- [Global WAN & Cross-Region Latency Optimization Notes](docs/LATENCY_OPTIMIZATION_NOTES.md)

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

## Testing & Troubleshooting

Run the full unit test suite:

```powershell
node --test test\*.test.js
```

Diagnose live Guest 3D input unlock state (verifies `SC2_x64.exe` `Base98745` SHA-256 and runs `--dry-run` against running `-listen` processes):

```powershell
node scripts\unlock-diag.js
```

Every helper run is also logged as NDJSON to `data/guest-unlock.log` (gitignored). Note that hosting in **Global Internet (Public IP)** mode broadcasts your public IP address on the public lobby relay so friends can see your game; if the relay is temporarily rate-limited (`HTTP 429`), the Host lobby shows a warning pill so you can share your `IP:Port` directly.

## Signed Runtime & Privacy

- **No unsigned executables:** the Guest unlock helper is readable Python in `src/sc2/helper/`. It runs on the official Python 3.14.11 embeddable package, signed by the Python Software Foundation, so Windows Smart App Control can trust it.
- **First run:** the app downloads that package once from python.org (about 12 MB) into `data/python/`. For an offline PC, download [python-3.14.11-embed-amd64.zip](https://www.python.org/ftp/python/3.14.11/python-3.14.11-embed-amd64.zip) elsewhere and put the zip in `data\python\` before starting the app.
- **Checked at every start:** the app compares each runtime file with a pinned SHA-256, rejects extra files, and checks the vendor signature of every `.exe`, `.dll` and `.pyd`. If a check fails, the helper is not run.
- **Privacy Policy:** This program will not transfer any information to other networked systems unless specifically requested by the user (e.g., connecting to a peer's LAN/relay lobby or STUN server during multiplayer matchmaking), apart from the one-time Python download above. The helper performs strictly local offline memory verification/unlock on the spawned `SC2_x64.exe -listen` child process and makes zero network connections.
