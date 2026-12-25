# Roadmap

Only work that is **not built yet**. What exists today is in the [README](../README.md). The longer original plan, with full UI and relay details, is in git: `git show 50fcf2e:docs/OBSERVER_REFEREE_UI_ROADMAP.md`.

## Next

### 1. Real-PC verification
Everything since turn scaling was tested on one PC only.
- **Two PCs over the internet:** connect, Guest 3D input, turn agreement at medium and high ping, a full-length match, replay saved on both.
- **Three PCs:** native Observer with real hole punching between Observer and Guest, a match longer than 40 s, clean exit, and a dropped connection.
- Also cover packet loss and a relay lobby whose hole punch fails.

### 2. Turn pacing at 150 ms
Compare motion on two real PCs with and without the smoothing write (`0x05686024 = 4096`). On one PC it evened out motion but cost about 3% speed and 45 ms of input delay ([data](LATENCY_OPTIMIZATION_NOTES.md#known-trade-off-choppy-motion-at-150-ms)). Then decide: off, on, or a setting.

### 3. PR 4 R&D: wire-side virtual observer
**Goal:** observers who cannot slow the players down, and more than one of them.
- **Virtual Observer:** the app takes the observer's place in the lockstep, so a slow or crashed spectator never stalls the match.
- **1-to-N live fan-out:** the app passes the live turn stream on to several spectator SC2s.
- **Lead Observer camera follow:** spectators can follow one lead observer's camera inside their own SC2.

Open questions, to answer before any code in `src/`:
- How the `value16` field in each `0x0b` turn frame is derived. Raw replay of host frames failed, and this is the main suspect ([wire format](OBSERVER_AND_REFEREE_GUIDE.md#lan-wire-format)).
- Whether a spectator SC2 fed this way can take an observer slot instead of a player's.
- How to read and move the camera: a native Observer answers no API requests.

## Later

### Referee tools and disconnect recovery
- Bo1 / Bo3 / Bo5 / Bo7 series score, map changes between games, and replays grouped by series.
- Referee announcements in the game chat, coordinated abort, and pause if a clean method exists.
- **Rehost from replay:** pick a replay and a time, then resume live. First check whether SC2's replay takeover works for two players through the API; that is unproven.

### UI overhaul
- Dense desktop layout that works down to 960x640: lobby table, two-column lobby view, short status strip.
- Replays view with Watch, Rehost and Open Folder; keyboard shortcuts.
- Plain HTML, CSS and JS; no frameworks.

### Connection quality
- **LAN direct mode:** skip the tunnel when both PCs are on the same physical network.
- **A way in when hole punching fails:** today a relay lobby then cannot start its match. Candidates are a UDP relay server or another lobby member as relay.
- Other ideas and their caveats: [latency notes](LATENCY_OPTIMIZATION_NOTES.md#4-ideas-not-built).

### Maintenance
- A script that finds the addresses for a new SC2 build. New values still need review before they go into `profiles.json`.

### Integrity and fair play
- Signed release manifest, checked at startup; lobby members compare app versions by hash.
- Automated check for global input hooks, new dependencies and unexpected network calls.
- Replay analysis that flags possible maphack or automation signs, as advice for a human reviewer.
- Opt-in tournament check of the app's own SC2 process: file hash, unexpected DLLs, fog-of-war flag.

### Experimental
- Instant local feedback (selection, move markers) before the lockstep turn runs.
- Measure `RequestQuickSave` / `RequestQuickLoad` for fast recovery after a disconnect; single-player only today.
