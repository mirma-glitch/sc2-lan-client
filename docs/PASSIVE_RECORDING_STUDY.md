# Study: passive match recording, connection health and one transport

Research, 2026-12-27. **Nothing here is built or decided.** Labels: *measured*, *code* (read in the source), *simulated*, *hypothesis*.

## Answer

- **Passive recording of normal matches looks feasible with the code that exists.** One live test is left to prove it (below).
- **It would mainly improve reliability and architecture, not speed.** The Virtual Observer answers within the same process turn; no delay from it has been measured.
- **Recommended:** B, one passive `MatchRecorder` on both players' PCs, reached step by step, with the Virtual Observer kept until the Caster camera works without it.
- **Transport:** send LAN turns over the existing reliable UDP link too, for independence from the lobby, not for speed.

## Why passive recording works

A spectator's SC2 needs a lobby with itself as third member, the players' turns, and an end. `ResumeRecorder` makes the first from the players' own link. Nothing in that is special to a resumed match:

| Checked with the unchanged code | Result |
|---|---|
| Lobby made from the players' link, against the one SC2 really sent an observer, in 6 recorded **normal** matches | *Measured:* the same in every byte, seed included (1079 or 1100 bytes) |
| The players' turns there, against those the observer got | *Measured:* the same hash and content in every turn, except the one that announces the observer |
| A real match with **two members only**, through `ResumeRecorder` | *Measured:* accepted without error, 457 turns, start record complete |
| Cost | *Measured:* about 5 ms of CPU for that whole match (30 s) and 20 bytes a turn, so about 2 to 3 MB an hour for both players |

Prototype: `probes/passive/` (git-ignored): `check.js`, `two.js`.

| Needed | In a normal match |
|---|---|
| Lobby and random seed | From Host's lobby frame and the Guest's announcement (*measured*) |
| Map | By name and hash, as today |
| Names, races, slots | In the same frames (*measured*) |
| Start of loading, state blob, begin of the match | In the players' turns (*measured*) |
| Turn length | Agreed by the apps, as today |
| Seat of the spectator | Made up, as in a resumed match |
| Result, also after a crash | `ResumeRecorder` has the rules already |
| Two players on one PC | No tunnel today. Resumed matches already use one there; normal ones could too |

## What is still open

1. **Does a spectator's SC2 start from such a record?** *Hypothesis: yes.* In a match with two members SC2 starts when these two are ready, and the spectator's SC2 will be told of a third who never was. That works in resumed matches. Only a live test can prove it for normal ones.
2. **Caster / Lead Observer camera.** It travels through a second member of the players' match (`LeadObs`). Without that, it has to go from app to app and into the viewers' records. This is the only capability that would be lost today.
3. **A long match** played back without falling out of step: spectators' SC2s follow today, but not from such a record.

## Three architectures

| | A. Virtual Observer (today) | B. Passive on both PCs | C. Both |
|---|---|---|---|
| Players wait for | One or two more members, each turn | Nobody else | As A, when somebody watches |
| Fails if | The lobby host's app stalls: both players stand still | A recorder fails: only the record is lost | Either |
| Recorded without spectators | No | Yes, twice, independently | Yes |
| Late joining, reconnect, repeated recovery | Would need it always on | Fits | Fits |
| Caster camera | Yes | Has to be rebuilt | Yes |
| Resumed matches | Another way (`ResumeRecorder`) | The same | Two ways |
| Fair play | As today | As today. A full record on both PCs shows everything, so it must stay closed to the player during the match | As B |
| Effort | None | Medium | Highest in the long run |

B's two records can also be compared: they must be equal turn by turn, which helps match integrity. Either player's PC could serve spectators; the sender (`ViewerStream`) does not care where the record comes from (*code*). Upload per spectator is about 1 KB/s.

A lost Virtual Observer is not the cause of the hidden waiting window ([why](ARCHITECTURE_AND_SAFETY.md#when-a-match-stands-still)).

## Connection health

Built and separate from recording: [when a match stands still](ARCHITECTURE_AND_SAFETY.md#when-a-match-stands-still). What two PCs can tell apart, without asking anybody else:

| Certain | Only probable | Not possible |
|---|---|---|
| Own SC2 does not answer; own network address gone; the other SC2 closed; surrender or leave | The other SC2 is frozen (its app answers, a turn is owed) | Which side's connection, or the route between, has failed, while both PCs still have a network |

- The Virtual Observer adds nothing here: it runs on the lobby host's PC and sees the same connection.
- A crashed app, a frozen PC and a pulled cable on the other side look the same: silence. In a Global lobby the relay could say who is still there; that would be optional.
- **Technical host lost:** the same as the other player lost, because Player 1's PC hosts both.
- For reconnect it already gives the two starting points: "silent, wait" and "closed, rebuild".

## Does `-listen` cost performance?

Question: could the value that hides SC2's dialogs also cause the clock rounding, the 101-102 % speed, the short freezes at 75-90 FPS, or input delay? **No, in every point that was measured.** Input delay was not measured.

**Clock, measured in old recordings** (`probes/passive/clock.py`; 58 spectator and 106 player files, resumed and normal matches, one-second windows). Spectators run with the value cleared, players with it set:

| FPS | Spectators, cleared | Players, set |
|---|---|---|
| 70-79 | 0.996 (37 s) | 0.988 (1 s only) |
| 80-89 | 0.996 (38 s) | none |
| 120-129 | 0.9771 (151 s) | 0.9802 (88 s) |
| 140-149 | 0.9772 (425 s) | 0.9779 (251 s) |
| 210-219 | 0.9769 (10 s) | 0.9768 (72 s) |

- The 97.66 % clock is there with the value cleared too, up to 930 FPS. So it comes from the length of the frames, not from `-listen`.
- 75 spectator seconds lie at 75-95 FPS, 64 of them with steady frames. They show the same fast clock that the model expects there. For players there is almost no data in that band, so a direct comparison there is missing.
- Limits: spectators also have another API state (3 instead of 5), and FPS differ. Whether each of these runs really cleared the value was not logged; the helper does it in every run unless it reports "no sound".

**Speed** (*code*): the 101-102 % come from two fixed roundings, `turnMs + 1` and 182 units a loop. The code that credits a turn and the turn timer do not ask for the value.

**Main loop** (*code*, `0x015485A0`): it does ask, twice. The first branch leads to the stepped mode, which a player in normal play does not enter. The second calls a routine of the API after each round. Its cost was not measured. The picture's interpolation (`0x0153F030`) asks too, but changes only in special API states.

**Spectator and player freezes** have a shared part and a separate one:

| | Players | Spectators |
|---|---|---|
| Clock rounding by frame length | Yes | Yes, the same |
| Loops rushed while a turn waits | Seldom: turns arrive just in time | Mostly, if behind: the main cause, 7 to 30 % frozen, solved by pacing at most turn lengths |
| Turn buffer 1024 at 150 ms | Yes | No, so 11 % stay |

Both kinds of freezes appear with the value cleared, so clearing it is no cure.

**Live test, 2026-12-27** (probe only; two players on one PC through the tunnel, 62 ms turns, 1 ms RTT; within one match: set, cleared, cleared, set, 11 to 12 s each, both PCs at once; three matches):

| FPS reached (cap) | Frozen, set | Frozen, cleared | Speed, set / cleared | SC2's clock, both |
|---|---|---|---|---|
| 62.5 (60) | 0.46, 0 % | 0, 0 % | 102.0 / 102.0 % | 0.992 |
| 76.9 (75) | 0, 0 % | 0, 0 % | 102.0 / 102.1 % | 0.995 |
| 83.3 (80) | 0.23, 0.58 % | 0.35, 0.46 % | 102.0 / 102.0 % | 0.997 |
| 90.9 (85) | 0.60, 0.20 % | 0.67, 0.49 % | 102.0 / 102.1 % | 0.999 |
| 90.9 (90) | 0.10, 0 % | 0, 0 % | 102.1 / 102.1 % | 0.999 |
| 124.9 (120+) | 0, 0 % | 0, 0 % | 102.1 / 102.1 % | 0.977 |

All 12 blocks each: 0.18 % frozen and 8.5 stops a minute with the value set, 0.16 % and 8.8 cleared; the same frame times. **No effect.** SC2's cap works in whole milliseconds, so 85 and 90 gave the same rate. FPS is taken from SC2's own frame clock, not from the screen. Not measured: command delay, longer turns, more ping, a busy battle.

**For the timing simulator:** the clock model by frame length needs no `-listen` setting. Store the value and the API state with every new recording, so that this can be checked.

## One transport for LAN and internet

**Why LAN is different today** (*code*): the reliable UDP link was made for relay lobbies, so that SC2's TCP data does not run into the relay's limits. LAN kept the lobby WebSocket. No other reason is recorded.

| | LAN today (WebSocket, TCP) | Reliable UDP link |
|---|---|---|
| Delay, no loss | 0.1 ms median, 0.4 max (*simulated*, plain TCP) | 0.1 ms median, 0.5 max (*simulated*) |
| Delay at 2 / 5 / 10 % loss | Not measured. *Hypothesis:* a lost packet waits for TCP's own timer, about 200 ms or more at 16 packets a second | 99 % within 26 / 33 / 34 ms, worst 66 (*simulated*, 50 packets a second) |
| CPU | About the same (*simulated*) | About the same |
| Bytes a turn | About 55 | About 115. Under 4 KB/s: no matter |
| UDP blocked | Works | Needs a fallback |
| Lobby lost | Match lost | Can go on |

**Recommendation:** use the UDP link in LAN too, with a TCP link of its own as fallback, and end the match's connection with the match, not with the lobby. No STUN, TURN or other server is involved: both PCs know each other's address. Do not expect it to feel faster on a wired LAN. The main reasons are Wi-Fi loss and reconnect. Recording, health and timing look at the turns above the transport, so they do not change.

**What a running match uses the lobby for** (*code*):

| Needed | Only coupled |
|---|---|
| Agreement on the turn length and, in a Rehost, the steps **until it is live** | Turns over the lobby socket (LAN) |
| New addresses of a player (`tunnel_*`) | The tunnel's end when the lobby closes |
| `sc2_won` / `sc2_closed` for a resumed match's result | The player's seat, freed at once |
| Spectators' stream in LAN lobbies | Ping display, chat, Ready |

## Order

1. Timing simulator (Milestone C of the [roadmap](ROADMAP.md)), with the recorded turns as input.
2. **Live test of a passive record** (needs approval): one normal match of two players, one spectator fed from `MatchRecorder`; compare the hashes to the end. About 5 minutes, three SC2s.
3. Match connection independent of the lobby, LAN over UDP, behind a switch; then a pulled cable on two PCs.
4. `MatchRecorder` on both PCs, saved to disk, for normal and resumed matches; the Virtual Observer still serves spectators.
5. Spectators from the recorder; then the Caster camera from app to app; only then remove the Virtual Observer.
6. Late joining, repeated recovery, reconnect.
