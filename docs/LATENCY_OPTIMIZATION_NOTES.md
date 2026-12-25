# Latency Notes

What limits speed and responsiveness at high ping, what is built, and which ideas are still open. SC2 `Base98745`.

> **Test status:** measurements are from one PC with simulated ping, unless noted. Two real PCs are still open.

## 1. How SC2 behaves in LAN mode

- Each player sends one turn frame per turn over TCP (`basePort`). A turn is 62 ms, about 16 per second.
- SC2 keeps about 2 turns of lead. **If 2 turns do not cover the RTT, the whole game slows down** instead of only adding input delay: about 0.47x speed at 250 ms RTT.
- Both players get the same delay, whoever hosts.
- **No dynamic turn buffer was found for LAN.** The turn length is a constant in the LAN setup code. The adaptive buffer names in the binary belong to Battle.net code or have no reference in the network code. `ClientTurnBuffer` in `Variables.txt` only changes the local catch-up threshold and does not fix the slowdown.

## 2. Turn length scaled to RTT (built)

Code: `src/sc2/turnInterval.js`, `src/sc2/helper/turn_interval.py`.

| Median RTT between the players | Turn | Derived `136B0` |
|---|---|---|
| Up to 100 ms, same PC, AI, or unknown | 62 ms (default) | 258 |
| 101-165 ms | 100 ms | 413 |
| Above 165 ms | 150 ms | 618 |

- The higher value of both PCs counts. The next tier is used if p90 RTT is above 2 turns.
- **Above 275 ms RTT the lobby warns that the game may still run slowly.** Testing covered 250 ms with +/-25 ms jitter.
- **Only the two players pick the tier.** A native Observer whose connection does not fit it gets the delayed replay ([limits](OBSERVER_AND_REFEREE_GUIDE.md#who-gets-it)).
- **Measuring:** after `launch_prepare` each PC waits up to 6 s for the game path, then sends 12 pings 100 ms apart. Relay lobbies measure direct UDP, others the lobby WebSocket, because that is where the turn frames travel.
- **Agreeing:** `turn_rtt` -> `turn_propose` -> `turn_accept` -> `turn_commit` / `launch_join`. An older client, a blocked helper, a refusal or a timeout means 62 ms on both.
- **Applying:** the helper writes `g_netSession+0x12608` once (4 bytes, SC2 suspended) before match init, and waits until the engine has derived `136B0` from it. Writing it later makes things worse (0.424x), because `136B0` stays at its old value.
- **Failing:** unless both PCs confirm the same value, `launch_abort` closes both SC2s, and that lobby uses 62 ms from then on.

### Results

| Test | Speed | Notes |
|---|---|---|
| 62 ms turns, 250 ms RTT | 0.47x | The original problem |
| 150 ms turns, 250 ms RTT, 20 s | 1.01x | Through the app |
| 100 ms turns, 130 and 165 ms RTT, 20 s | 1.01x | Through the app; one run forced to 100 ms at 165 |
| 150 ms turns, 250 ms RTT +/-25 ms, 2% loss, 3 min | 0.989x | Harness, about 500 commands, none lost, no desync seen |
| Same, plus `0x05686024 = 4096` | 0.958x | Smoother, see below |

The PR 2 app runs probably bypassed the delayed path for TCP. The later 150 ms runs with an Observer (about 260 ms ping) did go through it and held 1.01x. The 100 ms tier was not repeated that way.

### Known trade-off: choppy motion at 150 ms
At 250 ms RTT with 150 ms turns, speed was right but motion looked noticeably choppy (hands-on, 2026-12-25). The cause is not confirmed. Two candidates: jitter from the one-PC test setup, and the missing smoothing write.

| 3-minute test at 250 ms RTT | Without smoothing (shipped) | `0x05686024 = 4096` |
|---|---|---|
| Speed | 0.989x | 0.958x |
| Input delay, p50 / p90 | 240 / 304 ms | 288 / 352 ms |
| Time between game steps, p10 / p50 / p90 (ideal 45 ms) | 23 / 45 / 77 ms | 44 / 46 / 47 ms |
| Gaps over 70 ms | 13.7% | 1.1% |

Smoothing was left out by user decision. A comparison on two real PCs is on the [roadmap](ROADMAP.md).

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
- One earlier version was checked on a real cross-country link (Netherlands - Lithuania): about 1 s to punch, low ping.

## 4. Ideas, not built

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
