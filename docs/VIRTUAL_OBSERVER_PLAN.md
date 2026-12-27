# Virtual Observer: Wire Spec and PR 4 Plan

Status: **Phases 0-3, 3B and 4a-4f built; the 4e Worker is deployed (2026-12-25). Two viewers at once passed with 4 SC2s (end of Phase 3B). Left: Phase 5, checks on [real PCs](ROADMAP.md#checks-on-real-pcs), with the 20-minute match.** Written 2026-12-25 from the local probes Gate 0A, 0A-2 and Phase 0. Build `Base98745`.

Evidence labels: **[proven]** a real SC2 accepted it. **[captured]** seen in captures only. **[open]** not tested. All evidence is from one PC over loopback, with matches under a minute: 4 maps, 62/100/150 ms turns, player names of 1 to 32 bytes including non-ASCII.

## 1. Goal and decisions

- A **Node Virtual Observer (VO)** joins each match that has spectators as the third lobby member. It answers every turn, so no spectator can slow or stop the players.
- The VO's Node process sends the players' turns to **any number of viewer SC2s**. Each one is fed by Node on the viewer's own PC and never connects to a player.
- **Viewers should be in the lobby before launch.** Late arrivals can watch too (changed in Phase 3; they first had to wait for the next game), but a late SC2 starts at loop 0, plays at 1x and never catches up.
- **The delayed replay is removed** (Phase 4a), not kept as a fallback.
- **`src/sc2/helper/` stays unchanged for the core (Phases 1-3).** `observer_gate.py` already accepted one VO, and `observer_attach.py` already serves the viewers [proven]. A Lead Observer adds a second slot, and the unchanged gate accepts that too [proven]. No new executables in either case, so nothing changes for Smart App Control.
- **The Worker carries signaling only.** Turn frames, maps and observer mods never go through it. **Changed in 4f:** if no direct path works, turn frames go through Cloudflare's TURN service, for players and viewers. A viewer with neither is `UNAVAILABLE`.
- **Maps and observer mods are sent only in LAN lobbies**, directly from the lobby host. In Global lobbies everyone must already have the same files.
- **A running match sends nothing to the Worker** (2.2), except for new TURN credentials about every 55 minutes on a TURN relay.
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

The Match Guest dials the VO, not the reverse. (Guide §4 said the opposite until Phase 4b.)

### 2.1 Viewer link
| Viewer's lobby connection | Turn stream | Signaling |
|---|---|---|
| Direct to the lobby host (LAN, VPN or forwarded port) | The same lobby WebSocket. It is a direct TCP connection to the host | None needed |
| Through a relay (Cloudflare or `ntfy.sh`) | **Punched UDP, or UDP through TURN if that fails (4f)**, with sequence numbers, acknowledgements and resends | About 5 JSON messages per viewer: STUN addresses, candidates, result; with TURN 3 more |

- `peer.ws.isRelay` picks the row. **Code that sends frames must refuse a relay socket**, and a test must prove it.
- `ntfy.sh` lobbies can stream too, because the stream no longer depends on the relay. Its message limits were not checked.
- Reuse `SC2Tunnel`'s STUN, punching and resend code in a stream-only mode without local TCP or UDP listeners. Do not write a second reliable-UDP layer.
- Punch when the viewer **joins the lobby**, so the result shows before launch. Keep the path open with the tunnel's own UDP pings, and check it again at launch.
- No path, not even TURN: `UNAVAILABLE`, with the reason. It never blocks the launch. With no viewer left, launch without a VO.
- Viewer and host learn each other's public IP address, as players do today. Tell viewers in the lobby.

### 2.2 Cloudflare budget
Free plan, per day, from Cloudflare's pricing page (read 2026-12-25): **100,000 Durable Object requests** (20 incoming WebSocket messages count as 1, outgoing ones are free), **100,000 SQLite rows written** (each `setAlarm()` is one row, deletes count) and 13,000 GB-s of active time (idle rooms that can hibernate cost none).

**What a running match sent before Phase 4d** (from the code, not measured):

| Source | Cost |
|---|---|
| Directory refresh of every Global lobby, every 45 s | 1 request and about 3 rows each time. **A 20-minute match: about 27 requests and 80 rows, so about 1,200 matches use up a day's rows** |
| Tunnel `ping_report`, whenever RTT moves by 2 ms, plus the state broadcast it triggers | Messages through the relay room |
| `lobby_ping` from relayed viewers, every 15 s (relayed players already stop) | 3 messages each time |

**Pausing pings alone does not reach zero: the directory refresh is the biggest cost.** Phase 4d stopped all three.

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
  const fixed = { 0x00: 37, 0x01: 31, 0x02: 11, 0x03: 11, 0x04: 11, 0x05: 11, 0x06: 11, 0x12: 15 }[op];
  let n = fixed;
  if (op === 0x07) n = b.length > 46 ? 64 + bitsAt(b, at(45, 3), 8) : 0; // name length: 8 bits at (45,3)
  else if (op === 0x0e) n = b.length > 11 ? 12 + b[11] : 0;
  else if (op === 0x0b) {
    if (b.length < 15) return 0;
    const h = turnHeader(b);
    if (h.relayed) n = 15 + h.length;
    else if (h.roster) n = b.length > 50 ? 71 + b[50] : 0;
    else n = 15 + h.length;
  } else if (op === 0x09 || op === 0x0a) return -1; // no exact formula for 09: scan for the next valid header, see 3.5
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
| `09` | session | 950 + sum(59 + name), **sometimes 1 less** | Lobby. Size it by scanning, see 3.5 |
| `0a` | session | 69 + name | Host tells earlier members that another one joined. The last to join never gets one; `LeadObs` does |
| `02` | session | 11 | Acknowledges a session frame |
| `05` / `06` | session | 11 | Keepalive request / reply, about every 20 s |
| `12` | session | 15 | "Member X is out after turn N". **X need not be the sender**, see below |
| `0b` | turn | 15 + payload | Turn |
| `03` | turn | 11 | Turn acknowledgement when no turn follows, for example while loading |
| `0e` | load | 12 + byte 11 | Load progress: 17 bytes, 6 of them at offset 11. A resumed match also sends texts of other lengths; acknowledge them, do not repeat them |
| `04` | load | 11 | Acknowledges load progress |

- **`02`, `03`, `04`:** sequence and acknowledgement are both "next number I expect from you" [captured].
- **Reply to `05` (s, a):** `06` with sequence `a` and acknowledgement `s + 1` [proven].
- **Reply to `12` (s, a):** `02` with both fields `s + 1` [proven]. Without one, SC2 keeps repeating `12`.
- **Reply to `09`, `0a` and `06`:** also `02` with both fields `s + 1` [proven].
- **Session numbers:** every session frame except `02` uses one up, separately on each link. When passing a session frame on, give it the number of the link it goes out on.

**Fields of `12`** [captured; passing it on to a viewer is proven]

| Field | Start | Width | Values |
|---|---|---|---|
| Member, first copy | (10,3) | 5 | 1 = Host, 3 = Guest. Directly after the sender ID. **If it is zero, the receiver does not know who left** and shows "Waiting for players" |
| Member number | (12,0) | 4 | 1 = Host, 2 = Guest |
| Last turn N | (12,4) | 16 | |
| Reason | (14,4) | 4 | 0 = left or surrendered, 12 = dropped by the others |
- SC2 resends unacknowledged frames, so **drop duplicates by sequence number**.
- TCP chunks can hold several frames or parts of one. Always reassemble.

### 3.4 Discovery (UDP)
- `01` announce, 23 bytes: `01000533020105100100181b0900181b09000000010570` (the last 3 bytes vary; this value works).
- `02` query, 21 bytes: `02000533020105100100181b0900181b0900000001`.
- `04` offer, 1325 bytes on the test map: **session value** 32 bits at (20,4); IPv4 at byte 26; **TCP port at byte 42, 16-bit big-endian**; then host name, map path and description. The length depends on them.
- `03`: lobby closed.

The VO needs no UDP to join [proven], but it needs one `04`, for the session value and for the viewers. Where it gets it:
- Match Host on the same PC: send `02` from a free port to `127.0.0.1:5678`; Host answers the sender's port [captured through the one-PC relay of that time].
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
| **Name length** | (45,3) | 8 | UTF-8 bytes, 32 was accepted. It looks like byte 46 only up to 7. An 8-letter name written the old way was ignored by Host |
| Name | byte 47 | | |
| 5 bytes after the name | | | `00` + 4 unknown bytes; any earlier capture's value works |
| Role | 9 bytes after the name's end (8th byte from the frame's end) | 8 | `04` = observer, `00` = player |

**Lobby `09`.** Store the bytes and pass them to viewers **unchanged**. **Find its end by scanning**, not by the formula or by the TCP chunk: one optional byte was missing in 14 of 36 lobby frames with two or three members, and once a turn frame arrived in the same chunk. From byte 60 on, take the first place where a plain `0b` header follows: opcode `0b`, relayed flag 0, the 12 zero bits, and Host's sender ID. This sized every `09` in the probes. (`sc2Wire.js` also stops at the same sender's `02`-`06`, `0a`, `0e` or `12`, so that a keepalive is not glued on; same result on every capture.) If none is found within 2 s, refuse the VO for this launch.

**Roster entry.** Host announces a new member inside a `0b` frame with the roster flag set (call its turn `J`). The whole frame is 71 + name bytes [captured for 4 and 6 letters]:

| Field | Start |
|---|---|
| **Identity 1** / **Identity 2** | (18,6) / (22,6), 32 bits each |
| IPv4 / port | (28,2) / (44,2) |
| Name length, name | byte 50 (whole byte, checked up to 32), byte 51 |

**Use one fixed ASCII name, `Observer`, for the VO and for every viewer SC2.** Then no viewer-side length ever changes. The app's own UI shows real names.

### 3.6 VO behaviour, step by step [proven unless marked]

1. After `09`, acknowledge with `02` (3, 3).
2. Listen on the port named in `07`. The Guest dials it and sends turns at once; there is no hello on this link.
3. When turn `J` and the Guest's connection are both there, send turn `J + 1` on both links with hash 0 and no payload.
4. Turn `J + 2`: payload `00220100` (ready, lobby slot 2; `00230100` for slot 3).
   **From `J + 3` until the state blob has been sent, wait for both players' turn `n`** before answering. Answering the first one can miss Host's `02` or the blob, and loading then hangs on both PCs (it happened in Phase 0). Neither player needs the VO's turn `n` to send its own.
5. Every later turn `n`: when the first of Host's or Guest's turn `n` arrives, send turn `n` to **both**, with that frame's hash. The payload is empty except for these three, copied in the turn where they first appear:
   - the **state blob** [proven]. In the first turn after Host's `02` where both players send a payload, send the part they share, which is their longest common ending. This was always 2 turns after `02`. It was the same 1097 bytes on 4 maps, with every set of names and all three turn lengths; one member may put 5 bytes (`76` + 4) before it. **Still do not hardcode it.** It came about 7 s after `02` here, because the map loads first, so allow 60 s before treating the VO as failed;
   - `04` (load finished);
   - `100d` (match begins). Players may send it in different turns, and other events can follow it in the same payload, so test the first two bytes. Send exactly `100d`, once. After a member leaves, everyone sends it again: copy that one too.
   **Copy nothing else.** Pause requests, chat, leave events and commands belong to their sender.
6. **Load progress:** when either player sends a new `0e` value, send the same 6 bytes to both, each value once: `058200000006`, `...000f`, `...0104`, `...0409`, `...040f`, `...0505`, `...050c`, `...0603`. Copy what arrives rather than using this list. Answer every `0e` with `04`.
7. Answer `03` with `03`, `05` with `06`, and `12` with `02`.

Each player passes turn `n` only with the VO's turn `n`: when Node went silent, the game froze at once. **Do no slow synchronous work in this process during a match.**

**The hash** covers game state, member identities and observers' own events. SC2 did not act on wrong values in tests of up to about 25 s. Always echo the real one, and treat it as opaque.

### 3.7 Camera events [proven]
A camera event is a payload in the Observer's own turn. Bit-packed like everything else, in this order:

| Field | Width |
|---|---|
| Event type `0x31` | 7 |
| Has target; if 1: x, y | 1; 16 + 16, 1/256 map units |
| Has distance; if 1: distance | 1; 16, 1/256 units (default 34) |
| Has pitch; if 1: pitch | 1; 16 |
| Has yaw; if 1: yaw | 1; 16 (default about 1024) |
| Has reason; if 1: reason | 1; 8 (width assumed, never seen) |
| Follow | 1, always 0 |

- Padded with zero bits to a whole byte. A plain move is the known `b1`, x, y, `00`. Zoom sends distance and pitch (6 bytes), rotation sends yaw (4 bytes), a full event is 12 bytes.
- 399 of 399 different captured events parse and rebuild byte for byte (`probes/phase0/camera.js`).
- Moves, zoom and rotation made up or resent by Node were followed by a viewer's SC2.
- In a raw capture a move shows as `0300b1...`, but `03 00` are the last two header bytes (the length). Search the parsed payload, never the raw frame.

**Native follow-camera [proven].** A viewer's SC2 lists `LeadObs (3)` under the two players. **Key `3` selects it and starts following; `C` (Player Camera) toggles following.** Do not press both: with following already on, `C` turns it off. Following starts at the last known position, so inject one move early.

### 3.8 Feeding one viewer [proven]

The viewer's Node imitates Host and Guest on `127.0.0.1`. The viewer SC2 starts through `SC2MatchRunner` with the native role `observer`, so `observer_attach.py` runs as today.

1. Repeat the `01` announce to the viewer's UDP port until it answers `02`. Then send `04` with byte 42 replaced by the feed's own TCP port.
2. On its `00`: send Host's stored `01`. On its `07`: send `09`, Host's turn `J - 1`, any relayed frames, then the turn-`J` frame with **both identity fields replaced by the viewer's own** (3.5), and the 5 bytes after the name copied from its `07`.
3. Dial the port from its `07` as the Guest, and send the Guest's stored turns `J - 1` and `J` (those that exist).
4. From `J + 1`: send every member's turn `n` when all are stored **and the viewer has sent turn `n - 1`**. Read the viewer's turns from any of its links, because the Host link may be the one that closes.
5. Answer its `0e` on each link with the same value and with `04`; answer `03`, `05` and `12` as above. Drop its turns: nothing goes back to the players.

6. **A member leaves (`12`, reason 0):** the leaver still sends one more turn, `N + 1`, after its `12`. Pass on turn `N`, then the `12` with all its fields, then turn `N + 1`. Stop waiting for that member only from `N + 2`.
7. **A member is dropped (`12`, reason 12):** close that member's link at the viewer once its stored turns are sent. When the survivor's `12` arrives, pass it on **from every member still there, `LeadObs` too**; without that, one viewer was still waiting 5 s later.

After 6 or 7 the viewer shows SC2's own "VICTORY!" screen with the winner's name [proven for Host and Guest, leaving and crashing]. **`LeadObs` must leave too [proven]:** in one Phase 0 crash test a "Waiting for players: LeadObs" box covered that screen. Nobody records a goodbye for it, so the feed makes one up as soon as no player is still needed: `12` with member code 5, member 3, reason 0, the winner's last turn. The box is gone after a leave, a Guest crash and a Host crash.

**A viewer's delay only grows [measured].** Each hitch adds to it for good: slow loading 0.2-0.85 s, the first camera jump about 0.1-0.2 s, and 1.4 s in a run where the viewer's window was in the background. Sending up to 30 turns ahead did not win any of it back.

A viewer with its own identity never matches Host's hash, and that is harmless. With the VO using the viewer's identity and events, 215 of 215 turns matched, and 344 of 344 with four members and injected camera events, so the feed is exact.

## 4. Edge cases

| Case | Rule | Status |
|---|---|---|
| **Pause / resume** | Pause is `0f11` and resume `1011`, in the turn of whoever pressed the key; the other player may resume. **Turns keep coming at the normal rate** with equal hashes, and only the game loop stands still. The VO needs no special case: it answers as always and never copies these. `0f06` / `1006` appear when a player opens and closes the F10 menu; ignore them too | VO [proven], 3 pauses. A viewer showed the pause and went on |
| **Player leaves or surrenders** | F10 surrender and the app's Stop look the same: a `12` with reason 0, no surrender command. Answer `02`, keep answering the other player with their hash, copy the new `100d`. SC2 then ends the match, and the winner's app sends its own `12` within about 0.6 s | [proven] both ways, viewers included |
| **Player crashes (no `12`)** | The link closes and the survivor freezes, **about 6 to 16 s in the Phase 3B runs** (4.5-6 s and about 14 s in Phase 0), then it sends a `12` naming the lost player. **Decided 2026-12-25: SC2's own timeout handles this. The VO never announces a drop itself**, because a short network problem must not end a match. It waits, and goes on when the survivor does. The length seems to depend on the moment: SC2 sends a keepalive (`05`) every 20 s, and in all three traced runs the `12` came 1.2-1.6 s after the next one. So expect up to about 21 s (inferred). It was the same with and without `LeadObs`. (Announcing at once cut the freeze to about 0.3 s in one run each; not used.) | Native timeout [proven] |
| **Survivor missed the lost player's last turn** | The VO may hold a turn that the survivor never got. Use the N from the survivor's `12` for viewers | **Open**, not seen on loopback |
| **Match end** | Keep the VO running until both player connections close, not at "match completed" | [proven] |
| **Viewer crashes, quits or lags** | Its feed only. Never touches the VO | Killed twice, no stall [proven] |
| **Viewer's direct path drops** | Punch again and continue from the last turn held; the host keeps the match in memory. After 30 s without a path: `ENDED`. Never moves to a relay | To build |
| **Signaling connection drops during a match** | **It does not end the match.** The relay client reconnects with the same ID; the lobby host keeps slot, tunnel and viewer path until the match ends (4d) | Built, unit tests only |
| **Lead Observer lags, crashes or leaves** | `LeadObs` keeps answering with empty turns. Players and other viewers notice only that the camera stops | Caster's connection dropped and returned, no stall [proven] |
| **Names** | Players' names are free: 1, 12, 31 and 32 characters, clan tag, German, Korean and a star symbol all worked. Never search a frame for a name | [proven] |
| **Other maps, 100/150 ms turns** | No constant may depend on them | 4 maps, 62/100/150 ms [proven] |
| **VO fails before the start** | No first turn within 6 s of dialling Host, or no blob turn within 60 s of `02`: cancel, then relaunch without spectators and say why. The start gate would otherwise wait 180 s | To build |
| **VO fails during a match** | Players stall about 15 s, then continue without an Observer | Known limit |
| **Payloads over 511 bytes** | The length is 11 bits; only 0-73 and the 1097/1102-byte blob were seen | Test a mid-size payload |

## 5. Phases

One PR each, in this order.

### Phase 0: close the open points: DONE (2026-12-25)
Code and captures: `probes/phase0/` (git-ignored). 36 launches. The first two hung, on the `07` name length and on the blob rule, both corrected above. One lost the window focus and was repeated.

| Question | Answer |
|---|---|
| State blob on other maps and names | Shared-ending rule works; same bytes everywhere. New rule: wait for both players until it is out |
| Do offsets move with the name length? | Not after the name, but the length field in `07` was described wrongly, and `09` has an optional byte (3.5) |
| Pause, leaving, crash | Rules written in 3.3, 3.8 and 4 |
| Two observer slots | **Yes.** Host accepts `LeadObs` (slot 2) and `Observer` (slot 3) |
| Does `observer_gate.py` need a change? | **No.** `LeadObs` never sends ready, and the shipped gate started every one of these matches |
| Native follow-camera | **Yes.** At 1 move per second the view glides to each target and rests; at 4 and 16 it moves without a break (filmed at 30 FPS). Zoom and rotation follow |
| Effect on the players | Host and Guest hashes equal in every turn of every run. Longest gap between VO turns in normal play at 62 ms: 79-101 ms with `LeadObs`, 69-97 ms with one VO. When a player left: up to 155 ms and 134 ms. Viewer hash equal to Host in 344 of 344 turns when it used the VO's place |

**Verdict: go for Phases 1-3 and for Phase 3B.** Left open: how `LeadObs` leaves at the match end (3.8), real PCs and real latency, two viewers at once, matches over a minute, payloads between 74 and 1096 bytes, and the last-turn mismatch in section 4.

### Phase 1: codec and fixtures: DONE (2026-12-25)
- New `src/net/sc2Wire.js`: section 3.1, plus builders for `00`, `07`, `12`, acknowledgements and load frames, the camera event codec (3.7), a stream splitter that scans for the end of `09` and `0a`, and the roster rewrite. Pure functions.
- New `test/fixtures/wire/`: short frame sets cut from the captures (test names and loopback addresses only). `probes/` is git-ignored, so copy what is needed.
- New `test/sc2Wire.test.js`: every fixture parses and rebuilds byte for byte; random chunk splits; wrap at 16384 and 65536; every name length from 1 to 32, above all 7, 8 and 9; `09` with and without the optional byte and with a turn glued on; `12` with all four fields; unknown opcode refused. Add it to the list in `package.json`.

### Phase 2: Virtual Observer: DONE (2026-12-25)
- New `src/net/virtualObserver.js`: section 3.6, plus the match history. A closed or silent player link never makes it send a `12` (section 4); a test must prove it. Name, slot and ready payload are parameters, so Phase 3B can run two. Test it against a fake Host and Guest in plain Node, with blobs of different prefixes and lengths, either player arriving first, `100d` in different turns, and a `12` that names the other player.
- `sc2Tunnel.js`: option `extraTcp { bind, target }` for the second link, with its own connection-ID prefix (IDs today start with `h` or `g`), and a hook that copies the `04` offer.
- `lobbyHost.js`: start the VO in `prepareLaunch()` when there are spectators; replace `_pickNativeObserver()`'s one-viewer rules. `launchPayload.native` still gives the Match Host `{ role: 'host', portConfig }`, so the unchanged gate runs.
- `turnInterval.js`: the Observer no longer takes part in the RTT check. Only the players do.
- Raise `NATIVE_OBSERVER_PROTOCOL` to 2 for players and viewers. A lobby with an older player launches without spectators.

**As built, where it differs from the list above:**
- **Offer and join order:** the `04` is copied from passing UDP in every case (`onLocalUdp` / `onRemoteUdp`), so no `02` query is sent. The VO dials 300 ms after the Guest's `07` has passed (`LobbyWatcher`). The hello is not enough: over a real link the VO's `07` could overtake the Guest's and take slot 1.
- **Both players on one PC:** no tunnel to watch, so `LocalPlayerRelay` (`nativeMesh.js`) passes their UDP and the Guest's TCP through own ports, as the Phase 0 tap did.
- **`04` and `100d`** are also taken from a player's frame that arrives after its turn was answered, and then go into the next turn. `100d` is counted per player instead of being reset by a `12`, because the winner's new `100d` can arrive before the leaver's `12`.
- **Unreadable bytes from one player during a match:** that link is no longer read but still served, because closing it would freeze both players.
- **Match end:** the VO and the players' tunnel stay until both links close or both apps say that their SC2 is closed; at most 11 minutes, because players can stay on the result screen (20 s if the match did not get that far). A new launch, an abort or closing the lobby ends them at once.
- **VO failure before the start:** the launch stops on both PCs with the reason. The host has to press Launch again; that launch goes without a VO.
- The three-SC2 code in `lobbyHost.js` was no longer reached; removed in 4b.

**Exit:** a live match with 2 SC2s and the VO, no turn gap above the no-VO baseline by more than 10 ms, Observer slot cleanly released at the end.

**Result: passed** (`probes/phase2/smoke.js`, localhost, 62 ms turns, about 12 s measured per run, through `LobbyHost` and the shipped start gate). Longest gap between the Guest's turns: 88.9 and 73.1 ms with the VO, 90.0 and 78.9 ms without. Host and Guest hashes equal in 302 of 302 and 309 of 309 turns. After the Guest left, the Host won and the VO closed by itself. **Not tested live:** a tunnel between two PCs, pause and crashes with this code (unit tests only), 100/150 ms turns.

### Phase 3: viewers and fan-out
- New `src/net/viewerFeed.js`: section 3.8, one per viewer PC. The list of imitated members is a parameter (Host and Guest now, `LeadObs` later).
- New `src/net/observerStream.js`: one ordered record stream per viewer over the link in 2.1. Records: start data (offer, `01`, `09`, relayed frames, `J`), turns per member, leave, end. It resumes from the last record held.
- Signaling: reuse `tunnel_stun` and `tunnel_candidates`, and add `observer_path { ok, reason }`. These are the only stream messages a relay may carry.
- UDP packets carry a random per-viewer token sent through signaling. Send no turns to an address until it has returned the token.
- Bounded send queue per viewer. A slow viewer falls behind or ends alone; it never holds up the VO or another viewer.
- One PC with several games: the feed uses free ports, never 5678-5683.
- **Delay:** measure it from the turn numbers and show it. Keep the viewer's window in front while it loads. Nothing catches up yet.
- Viewer states: `WAITING`, `LIVE` (with seconds behind), `ENDED`, `UNAVAILABLE` with a reason. Joining during a match shows "Watching starts with the next game".
- Tests: a relay socket never receives a frame; loss, reordering and duplicates; a blocked path gives `UNAVAILABLE` and the match still starts; an `ntfy.sh`-signaled lobby streams.
**Exit:** 2 viewers at once (needs approval for 4 SC2s, or a second PC); killing either causes no stall; a 20-minute match crosses turn 16384; the relay sees no frames.

**Built 2026-12-25.** Differences from the text above:
- The viewer's PC side is `src/liveViewer.js`; `observerStream.js` also has the direct UDP path (`DirectPath`, `SC2Tunnel` in stream-only mode with a token on every packet).
- The viewer asks for the stream (`observer_ready`) after `observer_launch`, so no record can arrive before it is expected. Streams always start at the first record. There is no resume: after a lost connection the view has `ENDED`.
- Joining during a match is allowed (section 1). The states are `LIVE`, `WAITING`, `ENDED` and, since Phase 4a, `UNAVAILABLE`.
- If the recording ends after one player left but without the other one's `12`, the feed makes up that goodbye, so that no "Waiting for players" box covers the result. Only a fake SC2 has seen this.
- Not done: keeping the viewer's window in front while it loads.

**Live, localhost, 3 SC2s, 62 ms turns** (`probes/phase3/smoke.js`, git-ignored):
- `sync`: the VO takes the viewer's identity and events, as in 3.8. 272 of 273 and 273 of 274 hashes equal Host's, through the match end; the one other is the viewer's opening turn, which always carries hash 0.
- `kill`: a viewer joins mid-match and is force-killed. Longest turn gap Host / Guest: 93 / 65 ms before, 104 / 100 while its SC2 starts and loads, 94 / 68 while watching, 93 / 65 after the kill.
- `end`: Guest leaves; the viewer shows "VICTORY!" with Host's name, with no box over it, and stays open.
- The shipped path uses the viewer's own identity, so its hashes differ by design and cannot be compared.
- **Not tested live here** (two viewers: see the end of Phase 3B): the UDP path with a real SC2 or a real NAT, 100/150 ms turns, long matches, two PCs.

### Phase 3B: Lead Observer
Phase 0 proved two slots and following, with the shipped helper unchanged.
- **Lobby:** the lobby host can mark one viewer as Main Observer. They need a working direct path. Nobody marked: one VO, as in Phase 3.
- **Host:** run two VOs, `LeadObs` (joins first, **never sends ready**) and `Observer` (joins once `LeadObs` has sent its first turn, sends `00230100`). They need no link to each other. `LeadObs` listens on 5683 and `Observer` on another port, so the tunnel needs a third TCP link (2). Both answer every turn at once. All `LeadObs` turns, with their exact payloads, go into every viewer's stream as a third member.
- **Main Observer's PC:** its feed takes camera events out of its own SC2's turns and sends them to the host over the same direct link. Only the newest matters, so they are not resent.
- **Viewers:** tell them to press `3` to follow and `C` to stop or resume.
- **Injection:** the host puts the newest camera event into the next `LeadObs` turn and sends that same payload to both players and all viewers. **`LeadObs` never waits for a camera event:** none ready means an empty turn, so a slow or missing Main Observer adds no delay.
- **Safety:** these bytes enter the players' game, so parse them with the layout in 3.7, rebuild them, and accept only what comes out the same, with no reason field and follow 0, from the marked viewer, at most one per turn. Drop everything else. This keeps a modified client from injecting commands or chat.
- **Limit:** the Main Observer watches slightly behind the match, so the shared camera trails the action by that delay plus the trip to the host.
**Exit:** a viewer follows the Main Observer; killing or freezing the Main Observer's app causes no turn gap above the Phase 3 baseline.

**Built 2026-12-25. Differences from the text above:**
- **The Caster role marks the Main Observer.** Every observed match gets `LeadObs`, with or without a Caster, unless the player or a live viewer runs an app without it; the chat then says why. With several Casters the first one steers until they leave, then the next.
- If an observed launch with `LeadObs` fails, the next one in that lobby goes without it but still with the Virtual Observer.
- The Caster's PC sends its whole camera (position, zoom, pitch, rotation), newest only. The host passes on what changed, in at most one event per turn, and only after `100d`.
- The Caster's own SC2 gets `LeadObs`' turns without the camera, so that it cannot follow itself.
- A Caster more than 10 s behind keeps watching, but no longer steers in that match.
- `LeadObs` listens on TCP 5683, `Observer` on 5685; the tunnel carries both as extra links.

**Live, localhost, 3 SC2s, 62 ms turns** (`probes/phase3b/smoke.js`, git-ignored). Host and Guest hashes were equal in every turn. Longest turn gap Host / Guest in ms:
- `crash`: at rest 66 / 81, while following a 16 Hz pan, zoom and rotation 76 / 86. `LeadObs` sent 47 of 50 pan moves; every frame filmed at 30 FPS during the pan showed motion. Zoom and rotation glide to the target in about 1.2 s. Guest killed: "VICTORY!" with nothing over it.
- `leave`: `3` follows, `C` stops, `C` again resumes (each move seen after about 0.9 s, which is the viewer's delay). 67 / 92 before the scripted Caster dropped, 66 / 67 after, 67 / 65 when they returned; following went on. Guest left: "VICTORY!", clear.
- `caster`: a real SC2 steers with minimap, wheel and rotation key; all 30 camera moves went out. 69 / 92. Host killed: "VICTORY!", clear.
- **Not tested live:** a Caster over UDP, real PCs, 100/150 ms turns.

**Exit check with 4 SC2s (2026-12-25, localhost, 62 ms turns):** Host, Guest, a real Caster and a real Follower, all through `LobbyHost` and `LiveViewer` (`probes/phase3_exit/smoke4.js sync|kill`, git-ignored). Three runs (`sync` twice, `kill` once), all passed; no bug found, no source changed. Matches lasted about 20 s. Free RAM fell to 0.3-0.5 GB.
- **Players:** Host and Guest hashes equal in every turn compared (318, 321, 315). Longest turn gap Host / Guest in ms:

| Run | Before the pan | While steering | After the Caster was killed |
|---|---|---|---|
| `sync` 1 | 90 / 78 | 74 / 81 | - |
| `sync` 2 | 79 / 69 | 67 / 70 | - |
| `kill` | 76 / 66 | 71 / 66 | 75 / 66 (7 s) |

- **Caster to Follower:** real minimap drag, arrow key, wheel and rotate key on the Caster's SC2. The Follower repeated the path about 1.4 s later (its own delay plus the Caster's), within 0.4 map units (median), 1.0 (p95) and 1.8 (worst after its first event). In the 5 s film of the Follower 94-95% of frames showed motion, longest still time 69 ms. Final position and zoom were the same on both; yaw differed by 3-4 of 65,536 units.
- **The Caster stays free:** key `3` was pressed there too. Its SC2 got 0 of the `LeadObs` camera events (the Follower's got 94 and 97), and a minimap click still moved its camera. The only events after the input stopped were about 1.2 s of yaw, SC2 turning the view back after the rotate key.
- **Caster force-killed:** steering ended when its SC2 had exited (0.6 s). The Follower's SC2 took 114 turns in the next 7 s, longest gap 66 ms, and its delay did not grow. Its hashes differ from Host's by design, so "no desync" rests on this and on the correct result, not on a hash comparison.
- **Guest left:** Host had the result after 1.2 s; the Follower showed "VICTORY!" with Host's name, nothing over it, and stayed open.
- One hitch: the Follower had a single 226 ms turn before the kill, with no effect on the players.
- **Left for real PCs (Phase 5):** the 20-minute match past turn 16384 (user decision), a Caster over UDP, 100/150 ms turns.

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

**Built 2026-12-25** (unit tests only, no SC2 launched). Everything listed is gone.
- Never had a view: `UNAVAILABLE`. Had one that failed, for example because the path was lost: `ENDED`. Both carry the reason, and the lobby chat says it once.
- A spectator in a lobby without a second player is `WAITING`, not `UNAVAILABLE`, unless something on their side prevents watching.
- A spectator's own bar shows `UNAVAILABLE` before the launch too.
- The Worker still has its file storage (4e); its README names `/live-replay` until then.

**4b. Three-SC2 mesh:** the one-PC relay for three SC2s, the Observer's tunnels and their signaling, and the Observer part of the RTT negotiation. Keep the Observer launch in `launcher.js` and all of `src/sc2/helper/`.

**Built 2026-12-25** (unit tests only, no SC2 launched). Everything listed is gone, and with it what only the mesh used:
- `LobbyAnnouncer` and `edgePorts` (`nativeMesh.js`), the `ports` option of `SC2Tunnel`, the messages `native_left` and `native_stop`, the `meshRtt` field, and the `NATIVE` label in the UI.
- `TurnCoordinator` talks to one peer. The Virtual Observer still reports as side `observer`, from the lobby host's own process. Turn tiers and the 150 ms smoothing are unchanged.
- Kept: `LocalPlayerRelay`, `extraTcp`, `lanCandidates` and `silenceMs` (the viewers' direct path uses both), and the protocol numbers in `hello`, so app versions still recognize each other.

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

**Built 2026-12-25** (unit tests only, no SC2 launched, not tried between two PCs). Everything listed is done. What the list does not say:
- `files_checked` also carries `mapSha256` and `modSha256`, so an answer about a file the host has replaced since is ignored. The state has `fileChecks` by peer. LAN guests still send `map_synced` and `interface_synced`.
- `UNAVAILABLE` spectators no longer block the launch over files (left over from 4a).
- The viewer's SC2 gets the exact mod file that matched. Before, it was looked up by name and could be another one.
- Two old stalls are gone: choosing the same map again, and a player with the mod becoming a spectator.
- A host with an unreadable file sees the banner too; its **Check again** reads the file again.
- Mixed app versions: an older guest without the file waits at "sync map" in a Global lobby. Everyone should update.
- The Worker still has its file storage until 4e; no code here uses it.

**4d. No relay traffic during a match**
- From launch until the lobby is waiting again, with a relayed connection: no `lobby_ping`, no `ping_report`, and no state broadcast for a ping change. RTT comes from the UDP tunnel and is shown locally.
- **Take the lobby off the global list at launch and list it again afterwards.** Visible change: running matches no longer appear in the global browser. LAN discovery is not affected.
- A lost signaling connection must not end a running match (section 4). The relay client reconnects with the same ID; the lobby host keeps the slot and tunnel until the match ends.
- Test with fake timers: 20 minutes in a match send no relay message and no directory request.

**Built 2026-12-25** (unit tests against a fake Worker; no SC2 launched, not tried with the real Worker). Everything listed is done. Rules: [architecture](ARCHITECTURE_AND_SAFETY.md#relay-use-during-a-match). What the list does not say:
- The deployed Worker reports a lost connection and a real goodbye with the same `bye`. The app now marks the real one (`left: true`), which the Worker passes on unchanged. **4e must keep passing unknown fields on.**
- When the host's own connection drops, the Worker says `bye` to every guest. They now ask first instead of leaving.
- "Nothing" means nothing regular. Events still send: chat, a viewer joining or stopping, a lost connection coming back, and one question when a guest's match is over before the lobby's.
- Guests and viewers in a match also stop polling a directory server and do not reopen a lost list connection.
- `lobby_closed` never reached relayed guests, because the host closed the connection first. Fixed, since they no longer leave on a bare `bye`.
- A spectator who watches nothing leaves if the host's relay connection is away for over 60 s. Players and watching viewers stay.
- Mixed versions: an older guest who drops still leaves at once, and an older host still removes a guest who drops.

**4e. Worker cleanup** (needs an authorized `npx wrangler deploy`, after 4a and 4c have shipped)
- Remove the blob routes, both blob tables and the cleanup alarm in `RelayRoomDO`. The constructor must create no tables, so a new room writes no rows. Keep an `alarm()` that calls `deleteAll()`, for alarms that are still pending in old rooms. Keep the class and its migration.
- App versions from before 4c can then no longer download maps through the relay.
- The lobby list still writes rows while a lobby is waiting (2.2).

**Built and deployed 2026-12-25** (`a7df4b9`, version `147c66dd`, both TURN secrets set; tests against a mock, plus a run in the local Workers runtime with a fake TURN API). Everything listed is done; `RelayRoomDO` now uses no storage and sets no alarms. `left: true` passes through unchanged, with a test.

Added by user request: **TURN credentials**, used by Phase 4f.
- A member sends `{ type: 'request_turn_credentials' }` on its room WebSocket, at the top level and not inside `batch`. Only that socket gets the answer: `turn_credentials { to, ttl: 3600, iceServers }` or `turn_unavailable { to, reason }`, with reason `disabled`, `no_host`, `not_enough_peers`, `rate_limited`, `ip_limit`, `daily_limit` or `error`. There is no HTTP route.
- **The answers have no `from`.** Every message forwarded from another member has one, so 4f must reject a `turn_*` message with `from` as forged. Today's client ignores messages without `from`, so 4f must let these through.
- Off when `TURN_DISABLED` is `true`, or when `TURN_KEY_ID` or `TURN_KEY_API_TOKEN` is missing. Credentials already given out stay valid for up to an hour.
- Limits: 2 requests per peer ID in 10 minutes, 10 per room in an hour; failed API calls count, `daily_limit` refusals do not. The client does not retry after `daily_limit`. The host counts as a peer. A host must be connected.
- Hibernation clears a Durable Object's memory after seconds of idling, so the counters are also kept in the WebSocket attachments (no rows).
- **Limits for the whole account (live since 2026-12-25: `9b8971f`, Worker version `bcdc9a96-0e99-4ded-abdd-aa342c0fc86c`):** 200 mints a day from 00:00 UTC and 10 an hour per public IP, counted in `LobbyDirectoryDO`. A room must also have two members connected from different IPs. An IPv6 /64 counts as one IP. If the directory does not answer, the request is refused. They cap credentials, not traffic; `TURN_DISABLED` is the kill switch.

**4f. Better direct connections, TURN as last resort, debug bundle**

**Built 2026-12-25** (unit tests on one PC with a fake TURN server; no SC2 launched, not tried with the real Worker, Cloudflare's TURN, a real NAT or a real router). Rules: [architecture](ARCHITECTURE_AND_SAFETY.md#how-two-pcs-connect).
- **Direct first:** IPv4 and IPv6 race; UPnP or NAT-PMP on both sides in Global lobbies; a punch fan of 32 sockets and 32 ports per round after 1.8 s. LAN addresses are now also offered between players in relay lobbies.
- **TURN:** `src/net/turnClient.js`, over UDP or TLS. Plain TCP (3478, 80) is not used. Cloudflare relays IPv4 only and does not document its allocation lifetime, or whether two of its relays may talk to each other; the latter is needed only if **both** PCs block UDP.
- One relay normally serves both PCs, so a match uses one of the room's 10 credentials an hour.
- Cloudflare's price (read 2026-12-25): the first 1,000 GB a month are free, then $0.05 per GB sent to clients.
- Launch agreement waits up to 18 s for a path and its RTT (was 11 s). It takes that long only if nothing connects.
- **Mixed versions:** an older app ignores `tunnel_relay`. TURN can still work if the newer PC gets the relay and the older one's NAT lets it in; the older app then shows it as direct.
- **Copy Debug Bundle:** `GET /api/debug-bundle`, local only.

### Phase 5: real PCs and docs
Three PCs, LAN and internet, a viewer whose network blocks punching, Smart App Control on, a match of 20 minutes (past turn 16384 at about 17; deferred from Phase 3's exit list), 100 and 150 ms turns. Read the Cloudflare dashboard before and after a match and compare it with 2.2. Then update the guide, `ARCHITECTURE_AND_SAFETY.md`, `README.md` and `ROADMAP.md`, and fold section 3 into the guide.

## 6. Not in this plan
More than one Lead Observer, catch-up for late viewers, and a voluntary stream delay.

## 7. Reference
Newest probe code, written from this plan: `probes/phase0/` with `wire.js`, `vo.js` (`VirtualObserver`, `ViewerFeed`), `camera.js`, `run.js` and `scripts.js`. It handles any name length, pause, leaving and crashes, but is not production code.

Older: `probes/gate0a/nodeobs.js` (`NodeObserver`, `ViewerFeed`), `run2sc.js` (modes `join`, `view`, `sync`, `late`, `swap`), `spec.py` and `spec3.py` (layout checks). It is git-ignored and local to this PC. **It is not production code:** it fixes the name lengths, copies the Guest's hello, and does not handle pause or leaving.
