# Global WAN & Cross-Region Latency Optimization Notes

**Project:** SC2 LAN Client (`e:\sc2 lan`, `SC2_x64.exe` `Base98745`)  
**Target Regions:** Primary **NA, EU, KR**, plus full global support for **LA/SA (Latin & South America), CN (China), Middle East (ME), Africa (AF), SEA/Other Asia, and AUS/OCE**.  
**Already Implemented:** STUN bidirectional UDP NAT hole-punching (`src/net/stun.js`), Zero-Port-Forward Relay Lobby + **Pipelined 64-Frame Reliable TCP-over-UDP (`SC2T`/`SC2F`/`SC2K`) with 3x FEC Bundling, 32-bit SACK Bitmask, 2-OOO Fast Retransmit & SRTT-Based Adaptive RTO** (`src/net/sc2Tunnel.js`, `src/net/relayLobby.js`), 3x Sliding-Window FEC (`REDUNDANCY_DEPTH = 3` for `SC2R` UDP), zero-Base64 binary WebSocket TCP bridge (`TCP_NODELAY` on all local `127.0.0.1` sockets), live UDP RTT & recovered-packet telemetry (**verified live NL ↔ LT behind NAT with ~1s punch and low ping**).

---

## 0. 250 ms RTT Diagnosis: Slow Motion vs. Input Delay (`SC2Tunnel` + SC2 `-listen` Lockstep)

During live ~250 ms RTT testing, matches exhibited **slow-motion simulation** instead of normal `1.0x` game speed with ~250 ms click delay. Because SC2's ~16 Hz lockstep turn frames (`0x0b`) run over the **TCP `basePort`** (see `GUEST_NATIVE_INPUT_SPEC.md` §9.1), both the transport layer and SC2's `-listen` lockstep behavior were audited:

### 1. Root Cause Found & Fixed in `SC2Tunnel` (`src/net/sc2Tunnel.js`)
- **Hardcoded 80 ms Retransmit Storm:** The previous `SC2T`/`SC2K` RUDP loop used a fixed `80 ms` retransmit timeout. At `250 ms` RTT, **every single `SC2T` turn frame timed out and retransmitted 3+ times before its `SC2K` ACK could return**, flooding the UDP link and creating reordering/queuing stalls.
- **No SACK / No Fast Retransmit & 1x Unbundled `SC2T`:** Unlike UDP (`SC2R`), `SC2T` had no FEC bundling and only cumulative ACKs — losing a single `SC2T` packet at 250 ms RTT caused a **250–500 ms head-of-line stall** on SC2's lockstep TCP stream.
- **Implemented Upgrade:**
  - **64-frame pipelined sliding window** (`RUDP_WINDOW = 64`), zero stop-and-wait throttling.
  - **3x redundant FEC bundling (`SC2F`)** on `SC2T` frames (MTU-safe `<= 1200B`), recovering single-packet drops in ~50–60 ms instead of 250–500 ms.
  - **12-byte `SC2K` cumulative ACK + 32-bit SACK bitmask** with **Fast Retransmit** after 2 out-of-order SACKed packets.
  - **Adaptive SRTT-based RTO** (`max(40 ms, 1.25 * srtt)`, `350 ms` initial default) — zero spurious retransmit storms at 250 ms RTT.
  - **`socket.setNoDelay(true)` (`TCP_NODELAY`)** verified on every local `127.0.0.1` TCP socket on both Host and Guest.
  - **Verified via `test/sc2Tunnel.test.js`:** Sustains **16+ Hz in-order delivery** under simulated **250 ms RTT + 5% deterministic packet loss** with FEC/SACK recovery and zero timeout storms.

### 2. Remaining Engine-Level Factor: SC2 `-listen` Mode's LAN Lockstep Turn-Delay Floor
- Even over **raw direct TCP** (with zero tunnel overhead), `SC2_x64.exe` in offline `-listen` LAN mode initializes `NNet::Game` with a **LAN-tuned lockstep turn-delay window** (typically 2–3 game turns ≈ 125–187 ms at 16 Hz).
- When real end-to-end RTT exceeds `turnDelay * turnInterval` (e.g. `250 ms RTT > ~187 ms`) and SC2's LAN lockstep estimator does not expand the turn-delay cap fast enough (or caps it for LAN), each simulation turn briefly waits on the remote peer's `0x0b` frame before stepping — causing slow motion (measured: about `0.47x` at 250 ms RTT with default 62 ms turns) rather than `1.0x` speed with a longer command buffer.
- Eliminating all tunnel-induced stalls via `SC2F` 3x FEC + SACK + adaptive RTO ensures SC2 receives the cleanest possible 16+ Hz turn stream at the true fiber RTT floor; the remaining slowdown is fixed by longer turns (next section).

### 3. Implemented: turn length scaled to RTT (`src/sc2/turnInterval.js`, `src/sc2/helper/turn_interval.py`)
Full speed needs about 2 turns to cover the RTT, so high-ping matches use longer turns. The cost is input delay, so low-ping matches keep SC2's default and never run the helper.

| Median RTT (higher of both peers) | Turn | Derived `136B0` |
| :--- | :---: | :---: |
| up to 100 ms, same PC, AI, or RTT unknown | 62 ms (default) | 258 |
| 101-165 ms | 100 ms | 413 |
| above 165 ms | 150 ms | 618 |

- The next tier up is used if p90 RTT is above 2 turns.
- **Measuring:** after `launch_prepare` both peers wait up to 6 s for the game path, then send 12 pings 100 ms apart. Relay lobbies use direct UDP, others the lobby WebSocket, because that is where the turn frames travel. The normal lobby ping is not used: on relay lobbies it times the cloud relay.
- **Agreeing:** `turn_rtt` -> `turn_propose` -> `turn_accept` -> `turn_commit` / `launch_join`. Older clients, a blocked helper, a refusal or a timeout mean 62 ms on both. SC2 starts only after this.
- **Applying:** the helper is armed before `CreateGame`/`JoinGame`, polls every 5 ms without suspending SC2, then suspends it once to re-check, write `g_netSession+0x12608` (4 bytes) and read it back. It then waits for the engine to derive `136B0`. The Guest unlock starts only after that.
- **Failing:** unless both PCs confirm the same value, `launch_abort` closes both SC2s, and that lobby uses 62 ms from then on. Nothing is saved to the config.
- **Known trade-off, for later:** at 250 ms RTT with 150 ms turns, speed held about 1.01x but motion looked noticeably choppy (user, hands-on, 2026-12-25). Likely causes, not confirmed: the smoothing write `0x05686024` is left out, and the single-PC delay proxy adds jitter. Follow-up: check pacing on two real PCs, with and without `0x05686024 = 4096` (in the earlier A/B it evened out motion but cost about 3% speed and 45 ms input delay).

---

## 1. Fundamental Physics, Regional Corridors & Engine Constraints

The total perceived delay between clicking a unit and seeing it react is:

```text
Total Delay = T_OS_Input (1–8ms)
            + T_SC2_TurnBuffer (45–250ms)   <-- Huge optimization target!
            + T_Tunnel_Runtime (2–25ms)     <-- Fixable (Node GC / timer jitter)
            + T_Network_RTT (Physics floor) <-- Subsea/terrestrial fiber floor by corridor
            + T_Render_DWM (5–50ms)         <-- Fixable (DWM / VSync / FPS)
```

### Typical Fiber-Floor RTTs & Regional Routing Quirks
| Corridor | Approximate Fiber-Floor RTT | Common ISP / Routing Bottlenecks |
| :--- | :---: | :--- |
| **NA East ↔ EU West** | ~75–105 ms | Cleanest transatlantic fiber; main issues are home Wi-Fi & bufferbloat |
| **NA West ↔ KR / JP / TW** | ~110–145 ms | Transpacific subsea cables; consumer ISP BGP detours & CGNAT |
| **EU ↔ KR / SEA** | ~175–220 ms | Often misrouted via US instead of direct Eurasia/Red Sea fiber (IPv6 / Mesh Relay huge win) |
| **NA ↔ LA / SA (Brazil/Chile/Arg)** | ~110–170 ms | Asymmetric ISP transit & packet loss spikes (Adaptive FEC huge win) |
| **EU ↔ Middle East / Africa** | ~60–160 ms | Subsea cable detours (e.g., Africa routed via Marseille/London); high CGNAT/Symmetric NAT rate |
| **CN (China) ↔ Global** | ~130–250+ ms | Heavy international gateway congestion, **UDP QoS throttling/policing**, & Symmetric NAT (Smart Adaptive FEC + Multi-Port ECMP + Peer Mesh/Relay critical) |
| **AUS / OCE ↔ NA / SEA / EU** | ~90–290 ms | Long subsea hops (Sydney↔Singapore ~90 ms, Sydney↔LA ~155 ms, Sydney↔EU ~260–300 ms) |

### Why True ShieldBattery-Style Rollback Is Not Feasible in `SC2_x64.exe`
- **Brood War (ShieldBattery):** ~15–30 MB flat single-threaded simulation state (24 FPS, 28 years of RE) — snapshotting and re-simulating 4–8 frames in `<10 ms` is feasible.
- **StarCraft II (`SC2_x64.exe`):** Live simulation heap is **~1.15 GB across 1.31 million heap blocks**, heavily multithreaded (Havok physics, NavMesh, Actor/Sound/Galaxy VM), with `.text` mapped `SEC_NO_CHANGE`. External state snapshotting + multi-frame re-simulation in `<10 ms` is impossible without Blizzard's source code.

### Why Direct P2P Already Gives Equal Ping (Host-Independent)
- Unlike Battle.net (where a KR server gives Korea 10 ms and Europe 260 ms), SC2's `PortSet` lockstep over direct P2P is **inherently symmetric**: Host cannot execute turn $T + d$ until Guest's turn packet arrives, and vice versa. Both players experience the exact same command latency regardless of who hosts.

---

## 2. Dramatic Ping & Responsiveness Improvements **WITHOUT** Midpoint Servers

You cannot beat the speed of light in fiber (~180–210 ms RTT for KR↔EU), **but** real-world KR↔EU matches often feel like **350–500 ms** due to bad ISP routing, jitter-induced lockstep over-buffering, Node.js GC stalls, and DWM display lag. Eliminating those can cut **100–200 ms of real + perceived latency** with **zero self-hosted servers**.

### A. Dual-Stack IPv4 + IPv6 Packet Racing (0 Servers, Free — Often 20–60 ms Lower RTT)
- Many Korean and European ISPs use **completely different BGP routing tables for IPv6 vs. IPv4** — IPv6 often bypasses congested CGNAT/NAT444 gateways and takes newer, shorter submarine/terrestrial fiber paths.
- **How to implement in `SC2Tunnel`:**
  - Open **both** a `udp4` and a `udp6` socket during NAT hole-punching.
  - Send each `SC2R` FEC datagram over **both** IPv4 and IPv6 simultaneously.
  - Your existing `seenSeq` deduplicator automatically accepts whichever packet arrives first on every single tick!
  - **Bonus:** Zero extra latency, instant failover if one stack has a transient routing hiccup.

### B. Multi-Interface Racing (Direct ISP + Free Backbone VPN like Cloudflare WARP — 30–70 ms Lower RTT)
- Without *you* hosting or paying for any relay servers, players can optionally run a free backbone tunnel (e.g., **Cloudflare WARP** / WireGuard, which routes KR↔EU over Cloudflare's private backbone fiber instead of cheap consumer ISP transit).
- **How to implement in `SC2Tunnel`:**
  - Bind a second UDP socket to the secondary OS network interface (if present) and race packets over **Direct ISP UDP + Secondary Interface UDP** simultaneously, deduplicating by `seq`.
  - Automatically gets $\min(\text{RTT}_{\text{ISP}}, \text{RTT}_{\text{Backbone}})$ on every single packet with zero manual server picking.

### C. Move the UDP Hot-Path Out of Node.js Into a Native High-Priority Bridge (Eliminates Lockstep Over-Buffering: 45–135 ms Saved!)
- **Why this matters massively for SC2:** SC2's adaptive lockstep turn-buffer measures **peak jitter / worst-case RTT**, not average RTT. A single 40–80 ms V8 garbage-collection pause or Windows 15.6 ms default timer tick in Node.js causes SC2 to bump its command delay up by **+1 to +3 full game loops (+45 to +135 ms!)** for every command!
- **How to implement (Zero external deps — note: the C# helper pattern was retired; an unsigned `.exe` is blocked by Smart App Control):**
  - Build a tiny native x64 UDP forwarder (`SC2UdpBridge.exe`) launched only during a match:
    - Calls `timeBeginPeriod(1)` (1 ms OS timer resolution instead of 15.6 ms).
    - Sets `HIGH_PRIORITY_CLASS` + dedicated socket thread (`ThreadPriority.Highest`).
    - Zero-allocation ring buffer (zero GC pauses for the entire match).
    - Sets `SO_SNDBUF` / `SO_RCVBUF` appropriately and keeps `SC2R` FEC + `seenSeq` deduplication in native memory.
  - Keeps SC2's adaptive lockstep turn buffer pinned at its **absolute mathematical minimum**!

### D. Windows Network Stack, Router QoS & Wi-Fi Anti-Sleep Tuning (15–80 ms Jitter Saved)
1. **DSCP / QoS Packet Tagging (`IP_TOS = 0xB8` / DSCP EF 46):** Tag `SC2Tunnel` UDP packets as Expedited Forwarding so home routers (SQM / CAKE / `fq_codel` / gaming routers) put SC2 lockstep turns at the front of the queue ahead of background traffic.
2. **Anti-Sleep Micro-Heartbeats (50–100 ms Wi-Fi Jitter Fix):** Consumer Wi-Fi adapters (`WMM-PS`) and Gigabit NICs (Energy-Efficient Ethernet) enter micro-sleep states between sparse packets, adding 30–100 ms spikes. Sending tiny 12-byte UDP keepalives during idle gaps keeps the radio/NIC awake.
3. **Adaptive FEC Depth + Selective Retransmit:**
   - Dynamically scale `REDUNDANCY_DEPTH` from `2` (LAN / 0% loss) to `3–4` (intercontinental / >0.5% loss) based on live `recoveredPackets` telemetry.
   - Ensure `TCP_NODELAY` is set on every local loopback TCP socket (`127.0.0.1`) between `SC2Tunnel` and `SC2_x64.exe`.

### E. Local Input-to-Photon Latency Reduction (25–50 ms Perceived Latency Saved!)
Even if network RTT is fixed at 190 ms, cutting 40 ms of local display lag makes a 190 ms match *feel* like 150 ms:
- **Exclusive Fullscreen (`displayMode = 1`)** instead of Windowed/Borderless (`displayMode = 0/2`) bypasses Windows DWM's 2–3 frame compositor queue (**33–50 ms saved at 60 Hz**!).
- **Disable VSync + High Frame Rate** (rendering at 240+ FPS cuts frame-delivery latency from 16.6 ms to ~4 ms).
- **NVIDIA Low Latency Mode = Ultra / AMD Anti-Lag** cuts the CPU-to-GPU render queue from 1–3 frames down to 0.

### F. Multi-Port UDP Spraying (ECMP Backbone Flow-Hash Diversity — 5–30 ms + Jitter Killer)
- Core internet routers between KR and EU use **ECMP (Equal-Cost Multi-Path)** hashing on `(srcIP, dstIP, srcPort, dstPort, proto)` to assign your UDP flow to one of several parallel fiber links. One ECMP link can be congested (+25 ms queuing or 2% loss) while a sibling link on the *same* ISP is completely clean.
- **How to implement in `SC2Tunnel`:**
  - Open **2–3 UDP port pairs** (e.g., `5685`, `5687`, `5689`) and probe RTT/jitter on each every 5 seconds.
  - Route traffic on the lowest-jitter port (or race the top 2 ports simultaneously) — zero servers, pure UDP, bypasses congested backbone ECMP links automatically.

### G. Piggybacked ACK Bitmask + Smart Adaptive FEC (Avoids ISP UDP Flood-Policing)
- Blindly sending `3x` redundant packets at all times can trigger UDP flood-policers / rate-limiters on some KR/EU ISPs and gaming routers, which ironically *creates* packet loss.
- **How to implement:**
  - Piggyback a 6-byte `(lastAckSeq, 32-bit ackMask)` header on every outgoing `SC2R` packet.
  - When loss = `0%`: send `1x`–`2x` (minimal bandwidth, zero policer risk).
  - The instant a missing bit appears in `ackMask` or jitter rises: automatically boost `REDUNDANCY_DEPTH` to `3–4` and re-bundle the exact missing sequence numbers.

### H. Path-MTU Discovery (PMTUD) + Fast Header/Padding Compression
- On PPPoE, DS-Lite, IPv6, or WireGuard/WARP links, datagrams above ~1232–1280 bytes get silently fragmented or dropped, causing instant lockstep stalls.
- Run a 1-second `DF` (Don't Fragment) binary-search probe at lobby connect time to cap `MAX_UDP_BUNDLE_BYTES` strictly below the true Path MTU, and strip/RLE-compress zero-padding in SC2 turn packets so 3x–4x FEC always fits in one unfragmented frame.

### I. Zero-Cost Peer-Assisted Mesh Relay (Observer/Friend as Dynamic Relay!)
- When playing KR vs. EU **with an Observer or Referee** (Milestone 1) located geographically in-between or on a better-peered ISP, the Observer's `SC2Tunnel` can act as a **free secondary UDP relay hop**:
  - Race `Direct KR ↔ EU` against `KR → Observer → EU` and deduplicate by `seq`.
  - Zero rented servers, 100% peer-powered!

### J. Hybrid Spin-Wait + Core-Pinned Native Socket Thread (Eliminates OS C-State Wakeup Jitter)
- In `SC2UdpBridge.exe`, pin the UDP forwarding thread to a dedicated physical CPU core (`SetThreadAffinityMask`) with a short hybrid spin-wait (`100–200 µs` before blocking) to avoid Windows CPU C-state (`C1E`/`C6`) wakeup delays (`0.5–3 ms` jitter per hop).

### K. Built-In Windows & NIC Pre-Flight Diagnostics (Real Latency Killers, No Placebo Tweaks)
Add a one-click **Network Diagnostics** check in the SC2 LAN Client UI that inspects real, measurable latency sources:
- **Wi-Fi vs. Ethernet warning** (Wi-Fi CSMA/CA contention + power-save adds 15–80 ms random spikes).
- **NIC Hardware Properties** (`Get-NetAdapterAdvancedProperty`): flag **Interrupt Moderation**, **Energy-Efficient Ethernet (EEE)**, and **Flow Control** (disabling them saves 2–10 ms of NIC queuing).
- **Windows `NetworkThrottlingIndex`**: Windows throttles non-multimedia sockets when audio (like SC2) is playing.
- **2-Second Bufferbloat Check**: measure unloaded vs. loaded RTT to detect home-router queuing and recommend SQM/CAKE or capping background uploads.

### L. Engine-Level Lockstep Buffer & Manual Turn-Delay Lock (`NNet::Game` Research)
- Just as we located `CWorldPanel` and `0x00B4BEE8` in `SC2_x64.exe`, we can inspect `NNet::Game`'s lockstep turn-delay estimator in `Base98745` to check:
  - Whether `-listen` multiplayer mode enforces an artificially high minimum turn-delay floor or slow decay timer after a jitter spike.
  - Whether a **Manual Fixed Turn-Delay Mode** (like Brood War's `Low`/`High`/`Extra High` or ShieldBattery's manual turn-rate lock) is possible — preventing SC2's auto-buffer from wildly oscillating on 180–220 ms KR↔EU links while staying 100% deterministic lockstep.

---

## 3. Server-Side / Midpoint Relay Notes (For Future Optional Use)

*(Kept for reference if you ever deploy lightweight VPS relays later, ShieldBattery `rally-point` style:)*
- **Dual-Path Racing (Direct P2P + Regional Midpoint UDP Relay):** Deploy tiny stateless UDP forwarders in well-peered global hubs matching your player corridors:
  - **Core Hubs (NA / EU / KR):** **US-West (LA/San Jose)**, **US-East (Ashburn/NY)**, **Frankfurt / Amsterdam**, **Tokyo / Seoul**
  - **Extended Global Hubs (LA/SA, CN, ME, AF, SEA, AUS):** **Singapore** (SEA/AUS/CN/EU-Asia bridge), **Hong Kong** (CN↔Global), **São Paulo / Miami** (LA/SA↔NA/EU), **Dubai / Bahrain / Marseille** (ME/AF↔EU/Asia), **Sydney** (AUS/OCE).
- Race FEC datagrams over both Direct P2P and the lowest-sum-RTT hub simultaneously and deduplicate by `seq` — guarantees $\min(\text{RTT}_{\text{direct}}, \text{RTT}_{\text{relay}})$ and 100% host-independent symmetric ping worldwide.
- **Cost:** A single \$4–5/mo VPS handles hundreds of concurrent SC2 1v1 matches (SC2 lockstep uses only ~10–30 KB/s per player).

---

## 4. SC2 Rollback-Lite (Experimental R&D — Milestone X)

For long-haul global corridors where fiber physics alone sets RTT at **150–290 ms** (e.g., **EU ↔ KR**, **CN ↔ Global**, **AUS ↔ NA/EU**, **NA ↔ SA**), pure network transport optimization eventually hits the speed-of-light floor. **Rollback-Lite** attacks the remaining *perceived* latency and lockstep-buffer inflation without requiring full GGPO heap snapshotting:

1. **Optimistic Local Feedback (`0 ms` Click & Selection Feel):**
   - Research `CWorldPanel` / `CGameUI` local feedback paths in `SC2_x64.exe` (`Base98745`) so selection highlights, green move-click markers, attack-move cursors, and click acknowledgments react immediately at `0 ms` locally while the authoritative lockstep command executes deterministically on its scheduled turn.
   - Zero desync risk — only local visual/audio feedback is optimistic, never simulation state.
2. **Tight Lockstep Turn-Delay Lock (`NNet::Game`):**
   - Paired with `SC2UdpBridge.exe` (zero-GC) + Smart Adaptive FEC, investigate SC2's internal turn-delay estimator in `Base98745` to test a **ShieldBattery-style manual/tight turn-delay mode** (`Auto` / `Tight` / `Fixed`).
   - Prevents SC2 from conservatively over-buffering to 8–10+ loops (`360–450 ms`) on 180–250 ms corridors, cutting **45–135 ms of baseline input lag** on every click while staying 100% deterministic lockstep.
3. **Engine Snapshot Benchmark (`RequestQuickSave` / `RequestQuickLoad`):**
   - Benchmark SC2's built-in in-memory snapshot/restore speed in `Base98745` to evaluate whether it can power **instant in-session "Micro-Rewind" / disconnect recovery** without restarting `SC2_x64.exe`.

