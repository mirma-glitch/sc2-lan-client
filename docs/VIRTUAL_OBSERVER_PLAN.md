# Virtual Observer: Wire Spec and PR 4 Plan

Status: **plan only, nothing built.** Written 2026-12-25 from the local probes Gate 0A and 0A-2. Build `Base98745`.

Evidence labels: **[proven]** a real SC2 accepted it. **[captured]** the same in every capture. **[open]** not tested; Phase 0 settles it. All evidence is from one PC, one map, matches of about 30 s, and the names `HostP`, `GuestP`, `ObsP`.

## 1. Goal and decisions

- A **Node Virtual Observer (VO)** joins each match that has spectators as the third lobby member. It answers every turn, so no spectator can slow or stop the players.
- The VO's Node process sends the players' turns to **any number of viewer SC2s**. Each one is fed by Node on the viewer's own PC and never connects to a player.
- **Viewers must be in the lobby before launch.** Late arrivals wait for the next game: a late SC2 starts at loop 0, plays at 1x and never catches up.
- **The delayed replay is removed**, not kept as a fallback.
- **`src/sc2/helper/` stays unchanged for the core (Phases 1-3).** `observer_gate.py` already accepted one VO, and `observer_attach.py` already serves the viewers [proven]. A Lead Observer adds a second slot, which may need a small gate change (Phase 0). No new executables in either case, so nothing changes for Smart App Control.
- **Cloudflare carries signaling only.** Turn frames, maps and observer mods never go through it. A viewer without a direct path is `UNAVAILABLE`; there is no relay fallback.
- **Maps and observer mods are sent only in LAN lobbies**, directly from the lobby host. In Global lobbies everyone must already have the same files.
- **A running match sends nothing to Cloudflare** (2.2).
- **A Lead Observer is optional.** With one, the others can follow that person's camera in their own SC2 (Phase 3B).
- A match without spectators uses today's path and never starts a VO.

## 2. Architecture

```
Lobby host PC                                  Other player's PC
  SC2 A --- player tunnel (existing) ------------- SC2 B
    \                                              /
     VO (Node) ----- same tunnel, 2nd TCP link ----
      |
      +-- direct link --> viewer PC: ViewerFeed (Node) --> viewer SC2 + observer_attach
      +-- direct link --> viewer PC: ...
```

**The VO always runs on the lobby host's PC,** also when Auto-Swap makes the other player create the game. It answers turn `n` as soon as *either* player's turn `n` arrives, because both carry the same hash. Its answer then travels beside the local player's own turn, so it adds no waiting [proven on localhost, **open** over a real link].

**There must be exactly one VO.** Do not run one per player's PC: the start messages in 3.6 can fall on different turns on different PCs, and both players must get the same Observer turns.

| Link | Lobby host's SC2 is Match Host | Other player's SC2 is Match Host |
|---|---|---|
| VO -> Match Host TCP 5679 | Local | Local tunnel port 5679, which already accepts more than one connection |
| Match Guest -> VO TCP 5683 | **New:** the other PC listens on 5683 and forwards through the tunnel | Local |

The Match Guest dials the VO, not the reverse. (`OBSERVER_AND_REFEREE_GUIDE.md` §4 says the opposite; correct it in Phase 4.)

### 2.1 Viewer link
| Viewer's lobby connection | Turn stream | Signaling |
|---|---|---|
| Direct to the lobby host (LAN, VPN or forwarded port) | The same lobby WebSocket. It is a direct TCP connection to the host | None needed |
| Through a relay (Cloudflare or `ntfy.sh`) | **Punched UDP only**, with sequence numbers, acknowledgements and resends | About 5 JSON messages per viewer: STUN addresses, candidates, result |

- `peer.ws.isRelay` picks the row. **Code that sends frames must refuse a relay socket**, and a test must prove it.
- `ntfy.sh` lobbies can stream too, because the stream no longer depends on the relay. Its message limits were not checked.
- Reuse `SC2Tunnel`'s STUN, punching and resend code in a stream-only mode without local TCP or UDP listeners. Do not write a second reliable-UDP layer.
- Punch when the viewer **joins the lobby**, so the result shows before launch. Keep the path open with the tunnel's own UDP pings, and check it again at launch.
- No path: `UNAVAILABLE`, "Your network blocks a direct connection to the host, so live watching is not possible." It never blocks the launch. With no viewer left, launch without a VO.
- Viewer and host learn each other's public IP address, as players do today. Tell viewers in the lobby.

### 2.2 Cloudflare budget
Free plan, per day, from Cloudflare's pricing page (read 2026-12-25): **100,000 Durable Object requests** (20 incoming WebSocket messages count as 1, outgoing ones are free), **100,000 SQLite rows written** (each `setAlarm()` is one row, deletes count) and 13,000 GB-s of active time (idle rooms that can hibernate cost none).

**What a running match still sends today** (from the code, not measured):

| Source | Cost |
|---|---|
| Directory refresh of every Global lobby, every 45 s | 1 request and about 3 rows each time. **A 20-minute match: about 27 requests and 80 rows, so about 1,200 matches use up a day's rows** |
| Tunnel `ping_report`, whenever RTT moves by 2 ms, plus the state broadcast it triggers | Messages through the relay room |
| `lobby_ping` from relayed viewers, every 15 s (relayed players already stop) | 3 messages each time |

**Pausing pings alone does not reach zero: the directory refresh is the biggest cost.** Phase 4d stops all three.

Estimate after Phase 4, for a relayed Global lobby with 2 players and 2 viewers that waits 5 minutes: about 30 requests and 25 rows, all before launch. That allows **about 3,000 games a day**. Waiting time then sets the limit, not match length.

## 3. Wire spec

### 3.1 Bit packing [captured]
Fields are bit-packed. Within a byte, **low bits are used first**; a value's **high bits are written first**. `(byte, bit)` below is where a field starts. Reading one 64-bit field is **not** the same as reading two 32-bit fields, because the split points differ.

This is the reference code. `probes/gate0a/speccheck.js` extracts it from this file and runs it against 13 captures: 34,416 frames split cleanly, and all 32,165 plain turn frames (871 of them past turn 16384) and 26 hellos rebuild byte for byte.

```js
// codec:start
const bitsAt = (b, pos, n) => {
  let v = 0;
  while (n > 0) {
    const o = pos & 7, k = Math.min(8 - o, n);
    v = v * 2 ** k + ((b[pos >> 3] >> o) & ((1 << k) - 1));
    pos += k; n -= k;
  }
  return v;
};
const putBits = (b, pos, n, v) => {
  while (n > 0) {
    const o = pos & 7, k = Math.min(8 - o, n), mask = (1 << k) - 1;
    const part = Math.floor(v / 2 ** (n - k)) & mask;
    b[pos >> 3] = (b[pos >> 3] & ~(mask << o)) | (part << o);
    pos += k; n -= k;
  }
};
const at = (byte, bit) => byte * 8 + bit;
const opcode = (b) => b[0] & 0x3f;
const seqOf = (b) => bitsAt(b, 6, 16);
const ackOf = (b) => bitsAt(b, 22, 16);
const next = (n) => (n + 1) & 0xffff;
const newer = (a, b) => ((a - b) & 0xffff) !== 0 && ((a - b) & 0xffff) < 0x8000;

/** Header of a 0x0b turn frame (needs at least 15 bytes). */
function turnHeader(b) {
  const relayed = bitsAt(b, 38, 1), p = 51 + 4 * relayed;
  return {
    seq: seqOf(b), ack: ackOf(b), relayed: Boolean(relayed),
    sender: bitsAt(b, p, 32), hash: bitsAt(b, p + 32, 16),
    roster: Boolean(bitsAt(b, p + 48, 1)), length: bitsAt(b, p + 51, 11), payloadAt: 15,
  };
}
function buildTurn({ seq, ack, sender, hash, payload = Buffer.alloc(0) }) {
  const h = Buffer.alloc(15);
  putBits(h, 0, 6, 0x0b); putBits(h, 6, 16, seq); putBits(h, 22, 16, ack);
  putBits(h, 51, 32, sender); putBits(h, 83, 16, hash); putBits(h, 102, 11, payload.length);
  return Buffer.concat([h, payload]);
}
/** Length of the frame at the start of `b`; 0: more bytes needed; -1: variable, sized by the caller. */
function frameLength(b) {
  const op = opcode(b);
  const fixed = { 0x00: 37, 0x01: 31, 0x02: 11, 0x03: 11, 0x04: 11, 0x05: 11, 0x06: 11, 0x0e: 17, 0x12: 15 }[op];
  let n = fixed;
  if (op === 0x07) n = b.length > 46 ? 64 + b[46] : 0;
  else if (op === 0x0b) {
    if (b.length < 15) return 0;
    const h = turnHeader(b);
    if (h.relayed) n = 15 + h.length;
    else if (h.roster) n = b.length > 50 ? 71 + b[50] : 0;
    else n = 15 + h.length;
  } else if (op === 0x09 || op === 0x0a) return -1; // the caller sizes these, see 3.3 and 3.5
  if (n === undefined) throw new Error(`unknown opcode ${op}`);
  return n && b.length >= n ? n : 0;
}
// codec:end
```

### 3.2 Header (all TCP frames)

| Field | Starts at bit | Width | Notes |
|---|---|---|---|
| Opcode | 0 | 6 | **Always `byte0 & 0x3f`** |
| Sequence | 6 | 16 | The top 2 bits are bits 6-7 of byte 0 |
| Acknowledgement | 22 | 16 | The top 2 bits are bits 6-7 of byte 2. Means "next number I expect" |
| Relayed flag | 38 | 1 | Set only on another member's turn passed on by Host; the fields below then start 4 bits later |
| Zero | 39 | 12 | |
| Sender ID | 51 = (6,3) | 32 | Random per SC2 session |

There is no checksum, signature or encryption [proven: rewritten and synthetic frames were accepted].

**Wrap [proven].** With one viewer SC2 whose turn numbers were shifted: 16383 is `0b ff 3f ff 3f`, 16384 is `4b 00 40 00 00`, 65535 is `cb ff ff ff 3f`, then 0 is `0b 00 00 00 00`. At 62 ms per turn that is about 17 and 68 minutes. Rules:
- Never compare `byte0` with `0x0b`; mask it first.
- Compare numbers with `newer()`. Never use `<` or `>` on raw values, and never use a raw number as a lifetime key: store turns under an unwrapped counter.

### 3.3 Opcodes

Counters are separate per link and per class.

| Op | Class | Bytes | Meaning |
|---|---|---|---|
| `00` | session | 37 | Joiner's hello |
| `01` | session | 31 | Host's reply |
| `07` | session | 64 + name | Join request |
| `09` | session | 950 + sum(59 + name) | Lobby. 1014 and 1079 bytes captured; the formula is **[open]** for other names |
| `0a` | session | 73 for a 4-letter name | Host tells the Guest that a member joined. The VO never got one |
| `02` | session | 11 | Acknowledges a session frame |
| `05` / `06` | session | 11 | Keepalive request / reply, about every 20 s |
| `12` | session | 15 | "I am leaving". Last turn: 16 bits at (12,4) |
| `0b` | turn | 15 + payload | Turn |
| `03` | turn | 11 | Turn acknowledgement when no turn follows, for example while loading |
| `0e` | load | 17 | Load progress; 6 bytes at offset 11 |
| `04` | load | 11 | Acknowledges load progress |

- **`02`, `03`, `04`:** sequence and acknowledgement are both "next number I expect from you" [captured].
- **Reply to `05` (s, a):** `06` with sequence `a` and acknowledgement `s + 1` [proven].
- **Reply to `12` (s, a):** `02` with both fields `s + 1` [captured]. Without one, SC2 keeps repeating `12`.
- SC2 resends unacknowledged frames, so **drop duplicates by sequence number**.
- TCP chunks can hold several frames or parts of one. Always reassemble.

### 3.4 Discovery (UDP)
- `01` announce, 23 bytes: `01000533020105100100181b0900181b09000000010570` (the last 3 bytes vary; this value works).
- `02` query, 21 bytes: `02000533020105100100181b0900181b0900000001`.
- `04` offer, 1325 bytes on the test map: **session value** 32 bits at (20,4); IPv4 at byte 26; **TCP port at byte 42, 16-bit big-endian**; then host name, map path and description. The length depends on them.
- `03`: lobby closed.

The VO needs no UDP to join [proven], but it needs one `04`, for the session value and for the viewers. Where it gets it:
- Match Host on the same PC: send `02` from a free port to `127.0.0.1:5678`; Host answers the sender's port [captured through `LocalMeshRelay`].
- Match Host behind the tunnel: copy the `04` that the tunnel delivers to the local SC2.

### 3.5 Join

Order: VO `00` -> Host `01` -> VO `07` -> Host `09`, then `0b` turns. The VO connects after the Guest has joined, so the players hold slots 0 and 1, which `observer_gate.py` requires.

**Hello `00`, 37 bytes.** Template, with the three fields still zero:
`0000000000000000000000000a660201051001003037010030370100000001000000000000`

| Field | Start | Width |
|---|---|---|
| Sender ID | (6,3) | 32 |
| Session value from `04` | (30,3) | 32 |
| VO's TCP port | (34,3) | 16 |

**Join `07`.** Template for a 4-letter name, 68 bytes:
`07000100020008d228c40700000009d228c45786d6050144fe0000010000000000000000000000002c3300000000044f62735000a091a70d000000000400000000000002`

| Field | Start | Width | Notes |
|---|---|---|---|
| Sender ID (header) | (6,3) | 32 | |
| **Identity 1** | (14,3) | 32 | Same as the sender ID |
| **Identity 2** | (18,3) | 32 | Any value |
| IPv4 | (23,7) | 32 | `127.0.0.1` |
| **Port** | (39,7) | 16 | In practice byte 40 = `port >> 7`, byte 41 = `port & 0x7f`. The Guest dials this port |
| Name length, name | byte 46, byte 47 | | |
| 5 bytes after the name | | | `00` + 4 unknown bytes; any earlier capture's value works |
| Role | 9 bytes after the name's end (8th byte from the frame's end) | 8 | `04` = observer, `00` = player |

**Lobby `09`.** Store the bytes and pass them to viewers **unchanged**. To find its end, use the formula above, then confirm that a valid `0b` header with Host's sender ID follows. If not, refuse the VO for this launch rather than guess.

**Roster entry.** Host announces a new member inside a `0b` frame with the roster flag set (call its turn `J`). The whole frame is 71 + name bytes [captured for 4 and 6 letters]:

| Field | Start |
|---|---|
| **Identity 1** / **Identity 2** | (18,6) / (22,6), 32 bits each |
| IPv4 / port | (28,2) / (44,2) |
| Name length, name | byte 50, byte 51 |

**Use one fixed ASCII name, `Observer`, for the VO and for every viewer SC2.** Then no viewer-side length ever changes. The app's own UI shows real names.

### 3.6 VO behaviour, step by step [proven unless marked]

1. After `09`, acknowledge with `02` (3, 3).
2. Listen on the port named in `07`. The Guest dials it and sends turns at once; there is no hello on this link.
3. When turn `J` and the Guest's connection are both there, send turn `J + 1` on both links with hash 0 and no payload.
4. Turn `J + 2`: payload `00220100` (ready, lobby slot 2).
5. Every later turn `n` (the blob turn is the one exception, below): when the first of Host's or Guest's turn `n` arrives, send turn `n` to **both**, with that frame's hash. The payload is empty except for these three, copied in the turn where they first appear:
   - the **state blob**, which both players send in the same turn, 2 turns after Host's start command `02`. In the captures it starts `100eb82e`, is 1097 bytes long, and one member (not always a player) puts 5 bytes (`76` + 4) before it. The rule below gives the right bytes in 6 of 6 captures checked. **Do not hardcode the prefix or the length:** they were seen on one map with one set of names. Proposed rule **[open]**: in the first turn after `02` where both players send a payload, wait for both and send the part they share, which is the longest common ending. Waiting is safe, because neither player needs the VO's turn `n` to send its own;
   - `04` (load finished);
   - `100d` (match begins).
   **Copy nothing else.** Pause requests, chat, leave events and commands belong to their sender.
6. **Load progress:** when either player sends a new `0e` value, send the same 6 bytes to both, each value once: `058200000006`, `...000f`, `...0104`, `...0409`, `...040f`, `...0505`, `...050c`, `...0603`. Copy what arrives rather than using this list. Answer every `0e` with `04`.
7. Answer `03` with `03`, `05` with `06`, and `12` with `02`.

Each player passes turn `n` only with the VO's turn `n`: when Node went silent, the game froze at once. **Do no slow synchronous work in this process during a match.**

**The hash** covers game state, member identities and observers' own events. SC2 did not act on wrong values in 6-12 s tests. Always echo the real one, and treat it as opaque.

### 3.7 Camera events [captured]
A camera move is a 6-byte payload in the Observer's own turn: `b1`, x, y (16-bit big-endian, 1/256 map units), `00`. In a raw capture it shows as **`0300b1...`, but `03 00` are the last two header bytes** (the length, 6). Search the parsed payload for `b1`, never the raw frame for `0300b1`. A Node-made move was accepted and saved in the replay as the Observer's [proven]. Zoom and rotation use longer forms that begin with `31`; their layout is **[open]**.

### 3.8 Feeding one viewer [proven]

The viewer's Node imitates Host and Guest on `127.0.0.1`. The viewer SC2 starts through `SC2MatchRunner` with the native role `observer`, so `observer_attach.py` runs as today.

1. Repeat the `01` announce to the viewer's UDP port until it answers `02`. Then send `04` with byte 42 replaced by the feed's own TCP port.
2. On its `00`: send Host's stored `01`. On its `07`: send `09`, Host's turn `J - 1`, any relayed frames, then the turn-`J` frame with **both identity fields replaced by the viewer's own** (3.5), and the 5 bytes after the name copied from its `07`.
3. Dial the port from its `07` as the Guest, and send the Guest's stored turns `J - 1` and `J` (those that exist).
4. From `J + 1`: send Host's and Guest's turn `n` when both are stored **and the viewer has sent turn `n - 1`**.
5. Answer its `0e` on each link with the same value and with `04`; answer `03`, `05` and `12` as above. Drop its turns: nothing goes back to the players.

A viewer with its own identity never matches Host's hash, and that is harmless. With the VO using the viewer's identity and events, 215 of 215 turns matched, so the feed is exact.

## 4. Edge cases

| Case | Rule | Status |
|---|---|---|
| **Pause / resume** | The VO keeps answering turns while they arrive, and never copies the pause. If turns stop, it waits; it has no turn timer of its own | **Open:** what SC2 sends on pause was not captured |
| **Player leaves or surrenders** | `12` names their last turn. Reply `02`, pass the frame on, then use only the other player's turns and hash. Feeds stop waiting for the player who left | A real Observer kept playing with the Guest after Host left [captured]; VO and viewer **open** |
| **Player crashes (no `12`)** | Keep answering the survivor. Close the matching link at each viewer so its SC2 handles the drop itself | **Open** |
| **Match end** | Keep the VO running until both player connections close, not at "match completed" | **Open** |
| **Viewer crashes, quits or lags** | Its feed only. Never touches the VO | Killed twice, no stall [proven] |
| **Viewer's direct path drops** | Punch again and continue from the last turn held; the host keeps the match in memory. After 30 s without a path: `ENDED`. Never moves to a relay | To build |
| **Signaling connection drops during a match** | **It must not end the match.** Today the relay client does not reconnect: the guest leaves the lobby, and the lobby host stops that peer's tunnel. With no pings, an idle connection is more likely to be dropped, so fix this in the same change (4d) | To build |
| **Lead Observer lags, crashes or leaves** | `LeadObs` keeps answering with empty turns. Players and other viewers notice only that the camera stops | To build |
| **Names** | Players' names are free. Test 1, 12 and 32 characters, non-ASCII and clan tags. Never search a frame for a name | **Open** |
| **Other maps, 100/150 ms turns** | No constant may depend on them, including the state blob's prefix and length | **Open** |
| **VO fails before the start** | Nothing within 10 s: cancel, then relaunch without spectators and say why. The start gate would otherwise wait 180 s | To build |
| **VO fails during a match** | Players stall about 15 s, then continue without an Observer | Known limit |
| **Payloads over 511 bytes** | The length is 11 bits; only 0-73 and the 1097/1102-byte blob were seen | Test a mid-size payload |

## 5. Phases

One PR each, in this order. Do not start 2 before Phase 0 has settled pause and leaving.

### Phase 0: close the open points (probe only, `probes/gate0a/`)
Extend `run2sc.js`.

**Match events.** Capture: pause and resume by each player; surrender by Host and by Guest; a killed player; names of 1, 12 and 32 characters and non-ASCII; a second map; 100 and 150 ms turns. Update sections 3 and 4.

**State blob.** On the second map and with each set of names, record its first bytes, its length, the turn it is sent in and which player adds the 5 bytes. Then test the shared-ending rule in 3.6.

**Two observer slots and follow-camera.** Needs 3 SC2s: Host, Guest and one viewer. Node joins as `LeadObs` (lobby slot 2, counted from 0), then as `Observer` (slot 3), whose place the viewer's SC2 takes. The viewer's feed imitates a third member, `LeadObs`. Answer in this order:
1. Does Host accept two observers, and what do `09`, `0a` and the roster entry look like with four members? The slot 3 ready payload should be `00230100`.
2. **Does `observer_gate.py` need a change?** As written it releases at three ready members and requires exactly one observer among them, so it refuses if both are ready.
   - Try first, unchanged: `LeadObs` never sends its ready message. The gate looks only at ready members, so it should see two players and one observer. `Observer` sends ready only after `LeadObs` has joined.
   - If that fails: test a copy in `probes/gate0a/` that expects a given number of observers and takes each out of the ready count (one more data byte). **Changing the shipped helper then needs the user's approval.**
3. Can the viewer's SC2 follow `LeadObs` with its own controls, and which ones? Does the view follow injected moves smoothly at 1, 4 and 16 moves per second? Do zoom and rotation follow?
4. Do Host, Guest and viewer keep playing, with equal hashes on Host and Guest?

**Exit:** no **[open]** item left in 3.5 and 3.6; written rules for pause, leave and crash; a yes or no for Phase 3B with the gate answer. A no there does not hold up Phases 1-3.

### Phase 1: codec and fixtures
- New `src/net/sc2Wire.js`: section 3.1 plus builders for `00`, `07`, acknowledgements and load frames, a stream splitter and the roster rewrite. Pure functions.
- New `test/fixtures/wire/`: short frame sets cut from the captures (test names and loopback addresses only). `probes/` is git-ignored, so copy what is needed.
- New `test/sc2Wire.test.js`: every fixture parses and rebuilds byte for byte; random chunk splits; wrap at 16384 and 65536; every name length; unknown opcode refused. Add it to the list in `package.json`.

### Phase 2: Virtual Observer
- New `src/net/virtualObserver.js`: section 3.6, plus the match history. Name, slot and ready payload are parameters, so Phase 3B can run two. Test it against a fake Host and Guest in plain Node, with blobs of different prefixes and lengths.
- `sc2Tunnel.js`: option `extraTcp { bind, target }` for the second link, with its own connection-ID prefix (IDs today start with `h` or `g`), and a hook that copies the `04` offer.
- `lobbyHost.js`: start the VO in `prepareLaunch()` when there are spectators; replace `_pickNativeObserver()`'s one-viewer rules. `launchPayload.native` still gives the Match Host `{ role: 'host', portConfig }`, so the unchanged gate runs.
- `turnInterval.js`: the Observer no longer takes part in the RTT check. Only the players do.
- Raise `NATIVE_OBSERVER_PROTOCOL` to 2 for players and viewers. A lobby with an older player launches without spectators.
**Exit:** a live match with 2 SC2s and the VO, no turn gap above the no-VO baseline by more than 10 ms, Observer slot cleanly released at the end.

### Phase 3: viewers and fan-out
- New `src/net/viewerFeed.js`: section 3.8, one per viewer PC. The list of imitated members is a parameter (Host and Guest now, `LeadObs` later).
- New `src/net/observerStream.js`: one ordered record stream per viewer over the link in 2.1. Records: start data (offer, `01`, `09`, relayed frames, `J`), turns per member, leave, end. It resumes from the last record held.
- Signaling: reuse `tunnel_stun` and `tunnel_candidates`, and add `observer_path { ok, reason }`. These are the only stream messages a relay may carry.
- UDP packets carry a random per-viewer token sent through signaling. Send no turns to an address until it has returned the token.
- Bounded send queue per viewer. A slow viewer falls behind or ends alone; it never holds up the VO or another viewer.
- One PC with several games: the feed uses free ports, never 5678-5683.
- Viewer states: `WAITING`, `LIVE` (with seconds behind), `ENDED`, `UNAVAILABLE` with a reason. Joining during a match shows "Watching starts with the next game".
- Tests: a relay socket never receives a frame; loss, reordering and duplicates; a blocked path gives `UNAVAILABLE` and the match still starts; an `ntfy.sh`-signaled lobby streams.
**Exit:** 2 viewers at once (needs approval for 4 SC2s, or a second PC); killing either causes no stall; a 20-minute match crosses turn 16384; the relay sees no frames.

### Phase 3B: Lead Observer
Only if Phase 0 proved two slots and following. Without it, Phase 4 goes ahead.
- **Lobby:** the lobby host can mark one viewer as Main Observer. They need a working direct path. Nobody marked: one VO, as in Phase 3.
- **Host:** run two VOs, `LeadObs` (joins first) and `Observer`. Both answer every turn at once. All `LeadObs` turns, with their exact payloads, go into every viewer's stream as a third member.
- **Main Observer's PC:** its feed takes camera events out of its own SC2's turns and sends them to the host over the same direct link. Only the newest matters, so they are not resent.
- **Injection:** the host puts the newest camera event into the next `LeadObs` turn and sends that same payload to both players and all viewers. **`LeadObs` never waits for a camera event:** none ready means an empty turn, so a slow or missing Main Observer adds no delay.
- **Safety:** these bytes enter the players' game, so accept only events that match the exact camera layout, from the marked viewer, at most one per turn. Drop everything else. This keeps a modified client from injecting commands or chat.
- **Limit:** the Main Observer watches slightly behind the match, so the shared camera trails the action by that delay plus the trip to the host.
**Exit:** a viewer follows the Main Observer; killing or freezing the Main Observer's app causes no turn gap above the Phase 3 baseline.

### Phase 4: remove what is replaced, and stop Cloudflare use during matches
Only after Phase 3 passes. One commit per step.

**4a. Delayed replay**
- `src/server.js`: the live-replay producer and timers, `_fetchLiveReplayFromHost`, the buffer countdown, `_guestStartLiveObserver`, `/api/observer/watch`, `/api/observer/control`, and the messages `live_replay_relay_url`, `live_replay_ready`, `observer_match_started`, `observer_buffer_status` and `observer_progress`.
- `src/net/lobbyHost.js`: `liveReplay` state, `/live-replay`, `publishLiveReplay`, `_handleLiveReplayRelayRequest`, `_relayLiveReplayUrlCache`, `replayViewers`, `_announceReplayViewers`, `_sendReplayStart`.
- `src/sc2/launcher.js`: `evaluateInitialGotvBuffer`, `evaluateGotvBufferPolicy`, `saveReplaySnapshot`, `launchLiveObserver`, `_loadObserverSnapshot`, `_startObserverLoop`, `_emitObserverProgress`, speed, buffer and jump controls.
- `src/sc2/sc2Client.js`, `src/proto/sc2proto.js`: `startReplay`, `step` and `replayInfo`, if nothing else uses them.
- `public/`: the `gotv-*` bar in `index.html`, `app.js` and `styles.css`.
- Tests: `test/liveObserver.test.js`, and the fallback cases in `nativeMesh.test.js`.
- **Keep:** `RequestSaveReplay` and auto-save of the finished match, the "Last replay" UI, and `_getFullSnapshot()` (UI state, unrelated).

**4b. Three-SC2 mesh:** `LocalMeshRelay`, the Observer's tunnels, `mesh_signal`, `_startMeshTunnel` and the Observer part of the RTT negotiation. Keep the Observer launch in `launcher.js` and all of `src/sc2/helper/`.

**4c. Maps and observer mods**

| Lobby | Rule |
|---|---|
| **LAN** (`lanOnly`, includes VPN) | As today: direct HTTP from the host (`/map`, `/interface`). No Cloudflare use |
| **Global**, direct or relayed | No upload or download. Each PC checks its own files. The host answers `/map` and `/interface` with 403 |

- Put `lanOnly` in the lobby state, so guests know which rule applies.
- Compare by **hash across all local files**, not by name. `listMaps()` keeps only the first of two files with the same name, so it could miss the right copy. Cache hashes by path, size and time. If the host has no hash, block the launch instead of trusting the name.
- New message `files_checked { map, mod }`, each `ok`, `missing` or `different`. `getLaunchReadiness()` names the person and the file: "Alex is missing AcropolisLE.SC2Map" or "Alex has a different version of AcropolisLE.SC2Map". As today, only viewers need the observer mod.
- Show the affected person where to put the file, with a **Check again** button.
- Remove `uploadMapToRelay`, `_relayUploadUrl`, `_relayMapUrlCache`, `request_map_relay`, `request_interface_relay`, their replies and the tests for them.
- README: "Only the Host needs the map" becomes true for LAN lobbies only.

**4d. No relay traffic during a match**
- From launch until the lobby is waiting again, with a relayed connection: no `lobby_ping`, no `ping_report`, and no state broadcast for a ping change. RTT comes from the UDP tunnel and is shown locally.
- **Take the lobby off the global list at launch and list it again afterwards.** Visible change: running matches no longer appear in the global browser. LAN discovery is not affected.
- A lost signaling connection must not end a running match (section 4). The relay client reconnects with the same ID; the lobby host keeps the slot and tunnel until the match ends.
- Test with fake timers: 20 minutes in a match send no relay message and no directory request.

**4e. Worker cleanup** (needs an authorized `npx wrangler deploy`, after 4a and 4c have shipped)
- Remove the blob routes, both blob tables and the cleanup alarm in `RelayRoomDO`. The constructor must create no tables, so a new room writes no rows. Keep an `alarm()` that calls `deleteAll()`, for alarms that are still pending in old rooms. Keep the class and its migration.
- App versions from before 4c can then no longer download maps through the relay.
- The lobby list still writes rows while a lobby is waiting (2.2).

### Phase 5: real PCs and docs
Three PCs, LAN and internet, a viewer whose network blocks punching, Smart App Control on, a match over 17 minutes, 100 and 150 ms turns. Read the Cloudflare dashboard before and after a match and compare it with 2.2. Then update the guide, `ARCHITECTURE_AND_SAFETY.md`, `README.md`, `ROADMAP.md` and `HANDOFF.md`, and fold section 3 into the guide. Correct the "dials" direction there.

## 6. Not in this plan
More than one Lead Observer, catch-up for late viewers, and a voluntary stream delay.

## 7. Reference
Working probe code: `probes/gate0a/nodeobs.js` (`NodeObserver`, `ViewerFeed`), `run2sc.js` (modes `join`, `view`, `sync`, `late`, `swap`), `spec.py` and `spec3.py` (layout checks). It is git-ignored and local to this PC. **It is not production code:** it fixes the name lengths, copies the Guest's hello, and does not handle pause or leaving.
