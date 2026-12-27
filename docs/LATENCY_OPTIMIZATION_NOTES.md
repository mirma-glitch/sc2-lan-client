# Latency Notes

What limits speed and responsiveness at high ping, what is built, and which ideas are still open. SC2 `Base98745`.

> **Test status:** measurements are from one PC with simulated ping, unless noted. Two real PCs are still open.

## Performance summary

| Kind | Meaning | Where |
|---|---|---|
| **Production** | Measured with the values and rules the app uses today | A (bold row), B (paced), [end of the match](#asking-sc2-for-the-end-of-the-match) |
| **Historical** | An earlier version of the app, or SC2 without it, for comparison | A (other rows), B (unpaced) |
| **Experimental** | A real SC2 with test programs that are not in the app | [Section 4](#4-experimental-timing-research-not-in-the-app), *measured* |
| **Model** | Calculated, not measured | Section 4, *model*; marked where it is used elsewhere |
| **Not built** | No result at all | [Section 5](#5-ideas-not-built), [roadmap](ROADMAP.md) |

No number here says that the game always runs at 100%, that it never stops, or that it is better than Battle.net, which was never measured.

### A. Players, as built

250 ms simulated RTT, build 98745. Recomputed on 2026-12-27 from the original logs and recordings; all agree.

| Turns, `ClientTurnBuffer` | Test | Speed | Frozen motion | Input delay p50 | Commands |
|---|---|---|---|---|---|
| 62 ms, 0 (SC2 without the app's turn length) | 20 s | 46.83% | - | - | - |
| 150 ms, 0 (first version) | 20 s | 101.07% | - | - | - |
| 150 ms, 0 | 3 runs | 101.0% | 12.0% | 196 ms | 42 |
| **150 ms, 1024 (today)** | 3 runs | **100.9%** | **0.5%** | **239 ms** | 41 |
| 150 ms, 0, +/-25 ms jitter each way, 2% loss | 3 min | 98.85%, slowest 15 s 96.7% | - | 229 / 241 ms (Host / Guest) | 503 sent, none lost |

- The stress test was run with the **earlier** buffer of 0. It has not been repeated with 1024.
- **The smoothing costs input delay.** 196 against 239 ms are medians of about 40 commands each. Against all runs with 0 the difference is smaller: [+15 ms, -3 to +49](#even-motion-at-150-ms-built).
- **A few commands took about 2 s:** two of the 41 with 1024, both in one run, and two in a separate run at 150 ms turns with 0. The cause is not known. The two with 1024 are included in the medians and p90 here.
- In the stress test 2% of the UDP packets between the tunnels were dropped on purpose. The tunnel recovered them; "none lost" means commands.

### B. Spectators, as built

A spectator who is behind, pacing off and on. Full tables: [Spectator pacing](#spectator-pacing-built).

| Match | Turns | Frozen, unpaced | Frozen, paced |
|---|---|---|---|
| Normal | 62 ms | 0.8-2.3% | 0% |
| Normal | 100 ms | 14-17% | 0% (0.12% in the first 2 s) |
| Normal | 150 ms | 30.5% | **10.7-12.0%** |
| Resumed | 78 ms | 6.6-7.2% | up to 0.12% |
| Resumed | 143 ms | 12.3-13.0% | 0.17% |

**Still open at 150 ms turns:** about 11% also for a spectator who is on time. Timing alone cannot remove it.

### C. Research, not in the app

[Section 4](#4-experimental-timing-research-not-in-the-app): exact speed, frame-aware delivery, calibration in the 3-2-1, changing the timing during a match.

### How ping was simulated, and which tests count

Simulated ping delays packets between two programs on one PC. It has no real routers, Wi-Fi, bandwidth limits, changing routes or second PC, and three StarCraft IIs share one processor. It shows how SC2 and the tunnel react to delay; it does not show how a match over the internet feels.

| Test | How the delay was made | Valid? |
|---|---|---|
| Turn length and stress test (2026-12-24), motion study (2026-12-25) | A UDP proxy between the two tunnels, which carried all match traffic, turn frames included. The tunnels measured 239-274 ms RTT during the runs | Yes |
| Runs through the finished app at 250, 130 and 165 ms (2026-12-25) | Same idea, but SC2's TCP turn frames probably went around it | Weak; marked in [Results](#results) |
| First timing runs of resumed matches (2026-12-26) | Only UDP was delayed, but in a LAN lobby the turns travel over the lobby connection. The players really had about 0.2 ms | **No** for any player figure. Not used here |
| All later runs | The lobby connection itself was delayed, both ways, and every run checked the delay at the sockets | Yes |

## 1. How SC2 behaves in LAN mode

- Each player sends one turn frame per turn over TCP (`basePort`). A turn is 62 ms, about 16 per second.
- A player sends turn n+1 when it takes turn n, so a turn must outlast the one-way delay. **If 2 turns do not cover the RTT, the whole game slows down** instead of only adding input delay: about 0.47x speed at 250 ms RTT.
- Both players get the same delay, whoever hosts.
- **No dynamic turn buffer was found for LAN.** The turn length is a constant in the LAN setup code. The adaptive buffer names in the binary belong to Battle.net code or have no reference in the network code. `ClientTurnBuffer` only changes the local catch-up: it does not fix the slowdown, but it [evens out motion at 150 ms](#even-motion-at-150-ms-built).

### Asking SC2 for the end of the match

Does a more frequent `RequestPing` cost the player anything? One running match through a tunnel, 2026-12-27, 62 ms turns, 12 blocks of 11 s in mixed order, 4 per interval; 50 ms is far more than the app uses while playing. Brackets: lowest and highest block.

| Player | Ping every | FPS, frame time SD / p99, ms | Frozen, % | Speed, % | Click to command turn: median / mean +- SE, ms | SC2 CPU, % of a core | App CPU, % |
|---|---|---|---|---|---|---|---|
| 60 FPS cap | 750 ms | 62.5, 0.53 / 17.0 | 0.00 | 102.05 [101.98-102.11] | not measured | 116.0 [115.3-117.4] | 0.9 |
| | 250 ms | 62.5, 0.52 / 16.9 | 0.00 | 102.05 [102.01-102.09] | not measured | 115.8 [115.5-116.4] | 0.9 |
| | 50 ms | 62.5, 0.52 / 16.9 | 0.00 | 102.03 [101.96-102.08] | not measured | 115.7 [114.1-116.8] | 1.1 |
| 120 FPS cap | 750 ms | 124.9, 0.49 / 9.1 | 0.11 [0.00-0.15] | 102.07 [102.03-102.14] | 26 / 29.2 +- 2.1 (69 clicks) | 133.1 [132.3-134.4] | 0.6 |
| | 250 ms | 124.9, 0.48 / 9.1 | 0.11 [0.08-0.16] | 102.01 [101.95-102.06] | 25 / 27.6 +- 2.3 (68 clicks) | 132.3 [131.2-134.1] | 0.9 |
| | 50 ms | 124.8, 0.50 / 9.2 | 0.10 [0.00-0.16] | 102.09 [102.05-102.11] | 30 / 29.7 +- 2.1 (68 clicks) | 134.4 [132.1-136.3] | 1.2 |

No difference beyond the spread between blocks. SC2 answers a ping with its next frame. "Click to command turn" runs from the click reaching SC2 to the turn with the order leaving it; the fixed turn delay comes on top and does not depend on pings. The 60 FPS player's clicks gave no orders, because nothing was selected. One match on one PC, early game. [How the app uses this](ARCHITECTURE_AND_SAFETY.md#after-the-match).

## 2. Turn length scaled to RTT (built)

Code: `src/sc2/turnSettings.js` (limits and values, also for resumed matches), `src/sc2/turnInterval.js` (agreement), `src/sc2/helper/turn_interval.py`.

| Median RTT between the players | Turn | Derived `136B0` |
|---|---|---|
| Up to 70 ms (host's choice "Lower input delay": 100), same PC, AI, or unknown | 62 ms (default) | 258 |
| Above that, up to 165 ms | 100 ms | 413 |
| Above 165 ms | 150 ms | 618 |

- The higher value of both PCs counts. The next tier is used if p90 RTT is above 95 ms (62 ms turns; 124 with "Lower input delay") or 200 ms (100 ms turns).
- **The host's choice:** Settings > Online Match Timing (`turnPolicy` in the config: `smooth`, the default, or `responsive`, the limits used before 2026-12-27). It only moves the 62 ms limits, is read at launch, and results in one length for both PCs. The guest needs no new version. Rehost has its own table.
- **Jitter is only roughly known:** 12 pings in 1.1 s. With 10 to 12 answers one slow ping is ignored and two decide; with 6 to 9 answers the p90 is the slowest one, so a single one decides. Fewer than 6: no measurement, 62 ms. Spikes that come seconds apart, or start later, are missed. The length does not change during a match.
- **Why 70 ms (was 100 until 2026-12-27):** 62 ms turns run at about 102% when nothing holds them up. Recorded matches (one PC, simulated ping, 60-125 FPS): 101-102% at up to 50 ms RTT, also with +/-25 ms jitter each way (100.4-101.3% with 5% loss on top), but 98.8-99.5% at 80 ms and 97.7% at 100 ms with jitter. 100 ms turns gave 100.6-100.8% at 130 ms. Between 50 and 80 ms nothing was measured, and 95 ms p90 was not tested as a limit; 70 is an estimate: a turn then takes about half the RTT plus 25 ms, and more than 63 ms is too slow.
- **Price:** between 71 and 100 ms RTT, input delay rises by roughly 50-75 ms (medians of separate runs: 121-138 ms at 62 ms turns, 195 ms at 100).
- **Where to see it:** the match badge (hover) gives the turn length, the host's choice and what decided it, and the lobby chat does for 100 and 150 ms; Copy Debug Bundle and `data/server.log` also show the p90.
- **Rollback:** choose "Lower input delay". In code: `DEFAULT_TURN_POLICY` and `TURN_POLICIES`. Only the lobby host's version decides, so an older app on the other PC still works.
- **One-step 22 ms turns are not built.** Their 182 units per turn cannot come from the turn length (22 ms gives 94), so they need a write after match init (Rehost does this only while both PCs stand still at the takeover), a negative `ClientTurnBuffer` and another turn timer, none of which a normal match uses. They also still had one unexplained stop in the last live test.
- **Above 275 ms RTT the lobby warns that the game may still run slowly.** Testing covered 250 ms with +/-25 ms jitter.
- **Only the two players pick the tier.** Viewers have no influence on it ([live view](OBSERVER_AND_REFEREE_GUIDE.md#2-live-view)).
- **Measuring:** after `launch_prepare` each PC waits up to 6 s for the game path (12 s where TURN can step in), then sends 12 pings 100 ms apart. Relay lobbies measure the UDP path, direct or TURN, others the lobby WebSocket, because that is where the turn frames travel.
- **Agreeing:** `turn_rtt` -> `turn_propose` -> `turn_accept` -> `turn_commit` / `launch_join`. An older client, a blocked helper, a refusal or a timeout means 62 ms on both.
- **Applying:** the helper writes `g_netSession+0x12608` once (4 bytes, SC2 suspended) before match init, and waits until the engine has derived `136B0` from it. Writing it later makes things worse (0.424x), because `136B0` stays at its old value.
- **Failing:** unless both PCs confirm the same value, `launch_abort` closes both SC2s, and that lobby uses 62 ms from then on.

### Results

| Test | Speed | Notes |
|---|---|---|
| 62 ms turns, 250 ms RTT | 0.47x | The original problem |
| 150 ms turns, 250 ms RTT, 20 s | 1.01x | Harness with the UDP proxy |
| 150 ms turns, 250 ms RTT, 20 s | 1.01x | Through the app; delay partly in doubt, see below |
| 100 ms turns, 130 and 165 ms RTT, 20 s | 1.01x | Through the app; one run forced to 100 ms at 165; delay partly in doubt |
| 150 ms turns, 250 ms RTT +/-25 ms, 2% loss, 3 min | 0.989x | Harness, buffer 0; 503 commands, none lost, no desync seen |
| Same, plus `0x05686024 = 4096` | 0.958x | 503 commands, none lost. Not used; 1024 is, see below |

The runs through the app probably bypassed the delayed path for TCP. The later 150 ms runs with an Observer (about 260 ms ping) did go through it and held 1.01x. The 100 ms tier was not repeated that way.

### Even motion at 150 ms (built)
At 150 ms turns the motion used to rush and then freeze within every turn. At 250 ms RTT it stood still 12% of the time, at any FPS. Neither the test setup nor the tunnel caused it.

**Cause: SC2's own catch-up.** At 150 ms each turn brings 3.4 game loops. SC2 plays a fresh turn too fast (steps of about 19, 31, then 44 ms), runs out of loops, and may only take the next turn 150 ms after the last. The wait before each loop is

`44.4 ms / max(1, budget + buffered turns - 1 - loops per turn x [0x05686024] / 4096)`

**Fix:** `smooth_pacing` in `turn_interval.py` writes `0x05686024 = 1024` (`ClientTurnBuffer`, default 0; 4096 = one turn) once the turn length is verified.
- **150 ms only.** 62 and 100 ms turns are even without it, and the pacing model predicts a slower game at 100 ms from 512 up.
- **Local and optional.** It changes only when this SC2 plays its loops, not what they contain, so nothing is agreed with the other PC. If the value is not 0 or the write fails, the app logs a warning and the match goes on without it.
- **Players only.** An Observer's SC2 does not get it (not tested there).

**Why not 4096:** from about 1700 up the catch-up is off. SC2 rounds each frame's time down, so its clock runs slow (0.977x at 214 FPS), and only the catch-up hides that. 1024 keeps enough of it.

| 250 ms RTT, 150 ms turns; one PC, three runs per row | Speed | Loop step p50 / p95 / p99 / max, ms | Steps >70 ms | Frozen | Input delay p50 / p90, ms |
|---|---|---|---|---|---|
| Before (0) | 1.010x | 44 / 79 / 81 / 94 | 14.4% | 12.0% | 196 / 279 |
| **1024 (built)** | **1.009x** | **45 / 49 / 52 / 75** | **0%** | **0.5%** | 239 / 337 |
| 1366 | 0.989x | 46 / 48 / 50 / 60 | 0% | 0.1% | 246 / 336 |
| 4096 | 0.980x | 46 / 49 / 50 / 64 | 0% | 0.1% | 245 / 338 |
| For comparison: 62 ms turns, no delay | 1.018x | 45 / 48 / 50 / 59 | 0% | 0% | 121 / 182 |
| For comparison: 100 ms turns, 164 ms RTT, 0 (two runs) | 1.000x | 46 / 48 / 50 / 57 | 0% | 0% | 195 / 265 |

- **Cost:** about +15 ms median input delay against all runs with 0 (95% interval -3 to +49 ms); 4096 costs about +41 ms.
- **With +/-12.5 ms jitter each way:** 1.009x, 0.1% of steps over 70 ms.
- **No desync:** Host and Guest state hashes were equal in 411 of 411 turns with 1024 on both PCs.
- **Only one player has it** (older app or failed write): equal in 171 of 171 turns (one run, 26 s, new helper against the previous one). Both ran at 1.010x. The player without it had the old choppy motion (14.5% of steps over 70 ms), the other none.
- **Not saved by SC2:** after a clean quit with 1024 set, SC2 had rewritten `Variables.txt` without it, so later matches start from 0.
- **Not tested:** two real PCs, packet loss, other frame rates, long matches, and a native Observer in the match.

### Spectator pacing (built)

`viewerPacer.js`, used by `viewerFeed.js` through its `TimingController` on the spectator's PC. It only changes when a turn is delivered: no memory access, nothing sent to the players.

**Why:** SC2 runs its loops faster while its next turn is already there. A spectator who is behind always has it, so SC2 runs ahead of its own turn timer and then stands still until the next turn is due: 7-14% of the time at 78 and 143 ms. Without the next turn SC2 runs at about 98% and gains slack again.

**How:** it estimates that slack from the times of SC2's own turn frames. Below 35% of a turn it holds the next turn for 0.55 turn; above 65% it delivers at once.
- **On** when the next turn is already here as SC2 asks for it, and for 8 turns after the last time it was. Where SC2's catch-up uses up less than 5% of a turn per turn (62 ms, and 65 and 91 ms in resumed matches), two turns must be waiting: SC2 is even or nearly even there by itself, and pacing would only add delay. A spectator who keeps up is therefore not held.
- **Fallback:** a hold covers one turn and is over after two turn lengths whatever happens. An error or bad value turns pacing off for that match. Without valid values it never starts.
- **Start values:** turn length, what a turn is worth, `ClientTurnBuffer` and the first turn that counts. Nothing else depends on the turn length, so any length works.
  - Normal match (`normalValues()`): the turn is worth `floor((turnMs + 1) * 4096 / 1000)`, as SC2 works it out; the buffer is 0, because only the players' SC2s get another value; the first turn is the one after both players had loaded, which `countdownLock` finds. No helper involved.
  - Resumed match: from the live mark on, with the values in the helper's reply to `live`.

**Results, resumed matches** (one PC, three SC2s, 2026-12-26; about 10 s per run, 137-144 FPS; the spectator was stopped for 2 s to make it fall behind, except where noted):

| Turn, one-way delay | Frozen, unpaced (earlier runs) | Frozen, paced | After the first 1.5 s | Turns held before / after falling behind |
|---|---|---|---|---|
| 65 ms, 15 ms | 0% | 0.09-0.11%, longest 14 ms | 0% | 0% / 66% |
| 78 ms, 25 ms | 6.6-7.2% | 0.12%, longest 15 ms | 0% | 0% / 95% |
| 78 ms, behind from the 3-2-1 on | 7.2% | 0% | 0% | - / 98% |
| 91 ms, 45 ms | 0% | 0.16%, longest 7 ms | 0% | 0% / 66% |
| 143 ms, 75 ms | 12.3-13.0% | 0.17%, longest 8 ms | 0.09%, longest 6 ms | 0% / 100% |
| 91 ms, on time, countdown off | - | 0.05%, longest 6 ms | - | 0% / - |

**Limits:** 143 ms keeps a small rest, because its buffer value (1024) loses slack even while a turn is held.

**Results, normal matches** (one PC, two players and a spectator, 2026-12-26; delay checked at the sockets; same loop and loop budget as the players in every turn; no added delay for the players):

| Turn, one-way delay | Spectator | Frozen, unpaced | Frozen, paced | Turns held |
|---|---|---|---|---|
| 62 ms, 15 ms | 0.8 to 1.7 s behind | 0.8-2.3%, longest 25 ms | 0% | 53-100% |
| 100 ms, 65 ms | on time | 0% | 0% | 0% |
| 100 ms, 65 ms | 0.8 s behind | 14-17%, longest 34 ms | 0% (0.12% in the first 2 s) | 100% |
| 150 ms, 95 ms | on time | 11.3% | same, not held | 0% (recorded timings) |
| 150 ms, 95 ms | 0.6 to 1.3 s behind | 30.5%, longest 74 ms | 10.7-12.0%, longest 40 ms | 100% |

- The model in `test/viewerPacer.test.js` gives the measured unpaced values within 1 point.
- **150 ms cannot reach 0% by timing alone.** Without a `ClientTurnBuffer` value SC2 rushes through each turn even when no other is waiting. The players' value (1024) would leave 0.3-1.8% (model), but writing it into a spectator's SC2 is a new use of that address and not approved.
- At 62 ms a spectator with exactly one turn waiting keeps up to 2% of short stops. Pacing from one turn on would remove them, but also hold many who keep up.

### Timing controller and report (built)

`src/net/timingController.js` holds the agreed turn, the phase and the delivery rules of a match ([overview](ARCHITECTURE_AND_SAFETY.md#match-timing)). For players it changes nothing: every turn is passed on at once. **Settings > Record a timing report** (off by default) adds `src/net/playerShadow.js`, which works out what adaptive timing would do. The result is in Copy Debug Bundle and, after the match, in `data/server.log`.

| Reported | How |
|---|---|
| Turns it would hold, and by how much SC2 would be slowed | An even grid of turns. Once SC2 is more than 2.5 ms ahead of it, the next turn would be handed over one frame time before its place, at most 1/8 turn later than SC2 would have taken it |
| Frame time | Gaps between SC2's answers to pings, weighted mean (time constant 1 s). No FPS steps or limits |
| Turns where it would do nothing | Frame time unknown for 3 s, a stall of this PC in the last second, far behind, or an unknown turn length |
| Late turns and why | Arrived late (connection or other PC), a stall of the app on this PC, or there in time but taken late by SC2 |
| Shift in the 3-2-1 | Mean wait for the other player's turn over 15 turns, less half the RTT. Only the player ahead would move. Wrong if the two directions differ in delay |
| Turn length that would fit now | RTT during the match, without samples from a stall of this PC. Never applied |

**Why report only:** the hand-over rule ran live only with turn values that the app does not use, and not without stops. With 62 ms turns, holding back the 2% that SC2 runs fast is expected to cost some input delay. The report is an estimate: the rule cannot see how SC2 would react to a held turn.

**Tests:** `test/timingController.test.js`, two simulated SC2s in lockstep. No live match yet.

### Plan: adaptive timing for players (not active)

Active means one thing: a player's own PC hands an arrived turn to its SC2 a little later, one frame time before an even grid. Turn length, turn content and game memory stay as they are. No frame-rate limit.

| | Built | Missing |
|---|---|---|
| Normal match | Turn agreement, phase, rule, report | The hold itself; any live run at 62, 100 and 150 ms turns |
| Rehost | Same, with the values the helper reports back | Same at 65-143 ms turns; the hold may start only after `go` and the 3-2-1, when `turnBarrier` is done |
| Spectators | Pacing is active on their own PC | Nothing to switch on. Check only that they stay even while the players' turns are held. They never decide anything for the players |

**Steps.** Each needs the one before it to pass.

| # | Work | Needs approval |
|---|---|---|
| 1 | Reports from real matches on two PCs: one normal and one resumed, then one with a spectator. Report on, delivery unchanged | Starting SC2, and the second player's time |
| 2 | Compare the reports with the match: how many turns would be held, at which frame rates, how many late turns the hold would have caused. Stop here if there is nothing to gain | - |
| 3 | Build the hold where `SC2Tunnel` writes to its own SC2: one timer, order kept, at most 1/8 turn slower per turn. Any error, stall, lost connection or unknown value passes everything on at once, for the rest of the match. New setting, off by default, separate from the report. Both PCs state in the lobby that they have it, else it stays off for both | Changing how players' turns are delivered |
| 4 | Simulated matches: 50 to 500+ FPS and uneven frames, all turn lengths, packet loss, one PC stalling, one side switched off | - |
| 5 | Live on one PC, with and without the hold | Starting SC2 with the hold on |
| 6 | Live on two PCs: normal, Rehost, with a spectator, one full-length match | The same on both PCs |
| 7 | Offer it as an experimental setting; on by default only after that | Each separately |

**Switch it off again** if one of these shows up against the same match without it (proposed limits, to be confirmed before step 5):
- a stop that a held turn caused
- game speed under 99.5% over any 10 s
- median input delay up by more than one frame
- a desync, or a difference between the two players' turns

**Order since 2026-12-27:** steps 1 and 2 can be done at any time. The rest belongs to [Milestone E](ROADMAP.md#milestone-e-adapting-to-frame-rate-and-network) and waits for the simulator and for good fixed values.

**Known risk:** 62 ms turns run about 2% fast. Holding that back should cost input delay, so at low ping the right answer may be to leave it off.

**Not part of this plan:** other turn values, writes to game memory, and moving a player during the 3-2-1. The last would be a decision of its own after step 6.

### Engine details
- `0x12608 = 1000 / session[+0xB0]`; `+0xB0` = 16 turns/s, set as a constant in the LAN config builder at `0x0157F160`.
- The `136xx` fields belong to a static object at `0x05686370`: `136A4` = game-loop length, `136B0` = turn length, `136AC` = loop budget (fixed-point, `0x1000` = 1.0).
- `136B0 = (turnMs + 1) * 4096 / 1000`, set in match init at `0x01541B84`, about 4.5 s after the session appears.
- Speed model: `(136B0 / 136A4) * 1000 / turnMs / 22.4`. It predicted 22.86 loops/s; 22.85 was measured.
- Changing `136B0` during a match risks a desync: both clients would have to switch on the same turn.

## 3. Tunnel (built)

Code: `src/net/sc2Tunnel.js`. Which lobby uses which path: [Match traffic](ARCHITECTURE_AND_SAFETY.md#match-traffic).

- **UDP:** STUN, two-way hole punching, and each packet bundled with the previous two (`SC2R`), so a single loss needs no resend.
- **Reliable TCP-over-UDP** for relay lobbies and Observer connections: 64-frame window, 3x FEC (`SC2F`), 32-bit SACK, fast retransmit after 2 later packets, retransmit timeout `max(40 ms, 1.25 x srtt)` (350 ms before the first sample).
- `TCP_NODELAY` on every local socket; bundles stay below 1200 bytes.
- A fixed 80 ms retransmit timeout used to cause resend storms at 250 ms RTT.
- `test/sc2Tunnel.test.js` holds 16+ frames/s in order at 250 ms RTT with 5% loss.
- One earlier version was checked on a real link between two countries: about 1 s to punch, low ping.

## 4. Experimental timing research (not in the app)

Test programs only, 2026-12-26 and 27. **Nothing in this section runs in a match today**; the app passes every turn to a player's SC2 at once. The goal is exactly 100% simulation speed at every frame rate, even motion, and the lowest input delay that is fair to both players.

Everything ran on one PC, mostly in resumed matches, with turn values the app does not use (one game step per turn of about 45 ms). Each result is one or two launches, so read it as a sign, not as a rate. *Measured* means a real SC2; *model* means calculated.

| Subject | Result | Kind |
|---|---|---|
| **Speed** | 100.00-100.03% on average over two 60-second battles; 99.88-100.16% over any 10 s | Measured |
| **Frame-aware delivery**: a turn is handed over one estimated frame before it is needed | Host 13 short stops without it, 2 with it (186 against 28 ms standing still in 60 s); Guest 0 and 0 | Measured, one run each |
| **Real battle, independent frame rates** | About 65 FPS on the Host's SC2 and 101 on the Guest's, both changing by themselves, no cap. Both games identical in all 1459 and 1457 compared turns | Measured |
| **Calibration in the 3-2-1** | In 3 of 3 launches the players started within 4 ms of each other instead of 7-34. Speed in the first second 100% instead of 106% (the timing starts earlier) | Measured, 62-111 FPS |
| **Input delay and fairness** | A new delivery rule cut the 111 FPS player's median from 118 to 105 ms. The mean gap to the 77 FPS player went from 9.5 to 0.1 ms (95% interval -6 to +7) | Measured, two launches; the model does not fully explain it |
| **Changing the timing during a match** | One launch: from one to two game steps per turn and back. Both games stayed identical, and neither change caused a stop | Measured |
| **A smoother frame-time estimate** | In three recorded battles 0-0.1 stops per minute instead of 0.5-1.2 for five of six players, no gain for the sixth; 2 to 10 ms more delay. One of the battles was used to choose the rule | Model |

**About the two battles:** the same scene of a resumed match, 60 s each, 20 ms RTT, extra memory load. The first ran with frame-aware delivery switched off by mistake, which made the comparison possible. The recorder counted 3 stops in the second; one turned out to be a reading error. Of the 2 real ones, one was a turn released too late and one is unexplained.

**Limits**
- **Not zero stops.** An average of 100% says nothing about even motion: the game makes up for a stop by running slightly fast.
- **Steady frame rates of about 77 to 92 FPS** cannot have both 100% speed and no stops with these turn values (model; in earlier runs at a steady 91 FPS 10 to 25 stops per minute and player). The battles, whose frames vary naturally, did not show this.
- **Changing the timing:** while the match ran at two steps per turn, each player had 4 stops of about 31 ms in 7 s, and commands took about 50 ms longer. The moment was chosen by one program on one PC, not agreed over a network. Repeated changes, lost messages, spectators and other pings were not tried.
- **Only low ping.** One step per turn is expected to work up to about 60-70 ms RTT.
- **No comparison with Battle.net** was made, and no test ran on two PCs.

Next steps: a [simulator](ROADMAP.md#milestone-c-timing-and-networking-simulator) that runs the production code, then [fixed timing](ROADMAP.md#milestone-d-fixed-timing-for-full-speed-and-even-motion), then [adaptation](ROADMAP.md#milestone-e-adapting-to-frame-rate-and-network).

## 5. Ideas, not built

No gain below has been measured in this app. Earlier versions of this file listed large savings from shrinking an adaptive SC2 buffer; section 1 shows no such buffer in LAN mode, so those numbers were dropped.

| Idea | Why it might help | Caveat |
|---|---|---|
| Skip the tunnel on a real LAN | Removes a hop through Node.js | Needs reliable LAN detection |
| Race IPv4 and IPv6, or a second interface such as a VPN | Some routes are shorter; duplicates are already dropped | Doubles traffic |
| Several UDP port pairs | Avoids a congested parallel route | Benefit unknown |
| Adaptive FEC depth | Less traffic without loss, more with loss | Needs live loss data |
| Path MTU probe | Avoids drops on PPPoE or VPN links | 1200 bytes is already cautious |
| Observer or VPS as a second route | Better path, or a way in when punching fails | See below |
| Native UDP bridge process | Avoids Node.js timer and GC jitter | Must be signed, or SAC blocks it |
| QoS tagging, Wi-Fi keep-alive | Less router or radio jitter | Many routers ignore tags |
| Network check in the UI | Points out Wi-Fi, adapter settings and bufferbloat | Advice only |
| Exclusive fullscreen, VSync off, driver low-latency mode | Less display delay | Player's own settings |

**Rules for any peer or server relay**
- Always keep sending on the direct path; drop duplicates by sequence number. The relay then cannot make ping worse.
- One hop only, and only packets with the lobby's session ID, so that nobody can bounce traffic off a peer.
- Let the relaying player switch it off, and stop by itself if their own jitter rises.

**Full rollback is not feasible.** SC2's live state is about 1.15 GB in 1.3 million heap blocks and heavily multithreaded, so it cannot be saved and re-simulated within a frame from outside.
