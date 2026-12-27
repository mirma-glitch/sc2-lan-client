# Roadmap

Only work that is **not built yet**. What exists today is in the [README](../README.md). The longer original plan, with full UI and relay details, is in git: `git show 50fcf2e:docs/OBSERVER_REFEREE_UI_ROADMAP.md`.

## Next

### 1. Real-PC verification
One pair of players has played over the internet with the current networking (about 90 and 150 ms ping; connection type and turn length not recorded). Everything else since turn scaling was tested on one PC only.
- **Two PCs on one network, both without internet:** find the lobby, map transfer, a full match. Never tested.
- **Two PCs over the internet:** connect, Guest 3D input, turn agreement at medium and high ping, a full-length match, replay saved on both.
- **Three PCs:** live view in a LAN lobby and, with real hole punching to the lobby host, in a relay lobby; a full-length match, a viewer who drops out, a Caster whose camera another viewer follows, and the match end.
- **Result screen** (checked live on one PC: AI, two players, Rehost, spectators, immediate rematches): still to do on two PCs ([rules](ARCHITECTURE_AND_SAFETY.md#after-the-match)).
- **A crash during a match** (checked live on one PC by ending SC2: Host, Guest and both, normal and resumed, with a live spectator; [rules](ARCHITECTURE_AND_SAFETY.md#after-the-match)): on two PCs still to do, also a PC that loses power, an app that is closed, and a network that breaks between the players, where each side may record a Victory.
- Also cover packet loss, a relay lobby whose hole punch fails (`Relayed (TURN)`, also with UDP blocked), IPv6, port mapping on both routers, and a relay connection cut during a match.

### 2. Turn pacing at 150 ms
The smoothing write (`0x05686024 = 1024`) is built and measured on one PC ([data](LATENCY_OPTIMIZATION_NOTES.md#even-motion-at-150-ms-built)). Left: check motion, speed and input delay by hand on two real PCs at 170-275 ms RTT. SC2 does not save the value when it closes (checked).

### 3. PR 4: clean-up
The Virtual Observer, the live view for all spectators and the shared Caster camera are built. Left, in [the plan](VIRTUAL_OBSERVER_PLAN.md):
- [x] **Phase 1:** SC2 wire codec and test fixtures (`30919fd`).
- [x] **Phase 2:** Virtual Observer in matches with spectators (`0f1f0a9`).
- [x] **Phase 3:** live view for up to 6 spectators (`4d972e9`).
- [x] **Phase 3B:** viewers can follow the Caster's camera (`ae0aa7e`).
- [ ] **Phase 3 exit list:** a 20-minute match, on real PCs in Phase 5. (Two viewers at once passed with 4 SC2s on localhost.)
- [x] **Phase 4 (4a–4f):** built. The account-wide limits for TURN credentials (200 a day, 10 an hour per public IP, two members on different IPs) are live on `sc2-lan-relay` (`9b8971f`).

## After Phase 5

### Major UI overhaul (milestone, before the public release)
The current UI is experimental and temporary.
- Dense desktop layout that works down to 960x640: lobby table, two-column lobby view, short status strip.
- Replays view with Watch, Rehost and Open Folder; keyboard shortcuts.
- Plain HTML, CSS and JS; no frameworks.

### Discord login for the Global relay / TURN
- Discord OAuth login, required only for using the hosted Global relay / TURN servers. It helps prevent abuse.
- **LAN and direct P2P do not require logging in.**
- The player's Discord nickname is used by default, with an option to set a custom nickname.
- Once signed in, the login persists across app launches.

## Later

### Hide host IPs in the public lobby list (option, after Phase 5)
The public `/api/lobbies` list shows each host's public IP to anyone. Option: leave it out of the list and reveal it only inside the room, once a player joins.

### Referee tools and disconnect recovery
- Bo1 / Bo3 / Bo5 / Bo7 series score, map changes between games, and replays grouped by series.
- Referee announcements in the game chat, coordinated abort, and pause if a clean method exists.
- **Late joining:** join a running match as a spectator without delaying anybody, and let a spectator who is behind finish the last match before the next view opens.
- **Auto-Reconnect:** heal short network drops without restarting SC2; after a crash, resume from the saved replay by itself. Not started.

### Connection quality
- **Adaptive timing for players:** today only a [report](LATENCY_OPTIMIZATION_NOTES.md#timing-controller-and-report-built). The way from there, with approvals: [plan](LATENCY_OPTIMIZATION_NOTES.md#plan-adaptive-timing-for-players-not-active).
- **LAN direct mode:** skip the tunnel when both PCs are on the same physical network.
- Other ideas and their caveats: [latency notes](LATENCY_OPTIMIZATION_NOTES.md#4-ideas-not-built).

### Maintenance
- A script that finds the addresses for a new SC2 build. New values still need review before they go into `profiles.json`.

### Integrity and fair play
- Warn both players when a debug command is in the match traffic. SC2 allows them between two people ([tested](ARCHITECTURE_AND_SAFETY.md#fair-play)).
- Signed release manifest, checked at startup; lobby members compare app versions by hash.
- Automated check for global input hooks, new dependencies and unexpected network calls.
- Replay analysis that flags possible maphack or automation signs, as advice for a human reviewer.
- Opt-in tournament check of the app's own SC2 process: file hash, unexpected DLLs, fog-of-war flag.

### Experimental
- Instant local feedback (selection, move markers) before the lockstep turn runs.
- Measure `RequestQuickSave` / `RequestQuickLoad` for fast recovery after a disconnect; single-player only today.
