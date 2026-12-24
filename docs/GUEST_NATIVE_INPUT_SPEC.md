# Guest Native World-Space Input — Architecture & Implementation Spec

**Target Binary:** `SC2_x64.exe` (Build `5.0.17.98745` / `Base98745`, Windows x64)  
**Target Project:** SC2 LAN Client (`e:\sc2 lan`, zero-dependency Node.js v22+ on Windows)  
**Selected Architecture:** **Rank #1 — One-Shot Runtime Patch of the Guest `CGameUI` World-Input Gate (`WriteProcessMemory` + AOB Signature)**

> **Update (2026-12-25):** the C# `GuestInputUnlock.exe`, its build script and the SignPath workflow were removed. The unlock is now `src/sc2/helper/guest_unlock.py` on PSF-signed portable Python (§9.3). It uses the same RVAs, codecs and checks. Mentions of the `.exe` or `.cs` in §§4-10 describe the retired version.

---

## 1. Problem Statement & Goal

In a 2-player (or N-player) LAN match launched via Blizzard's `s2clientprotocol` over local WebSocket + protobuf (`realtime = true`, lockstep multiplayer via `PortSet` + `host_ip`):

- **Host (Player 1)** calls `RequestCreateGame(realtime = true)` + `RequestJoinGame(options: { raw: false, score: true })` and receives **100% native StarCraft II gameplay**: native 3D hitbox picking (including small moving units like Probes), native DX11 green marquee drag-box selection, native right-click smart commands, native building placement ghost/grid, and full FPS.
- **Guest (Player 2)** calls `RequestJoinGame` only, enters `Status.in_game` (`player_id = 2`), renders at full FPS, and simulates in lockstep — **but `SC2_x64.exe` ignores all 3D world-space mouse clicks and drag-box selection** (2D HUD, command card, minimap, and keyboard hotkeys still work).

### Goal
Give **Player 2 (Guest)** the **exact same 100% native StarCraft II engine feel as Player 1 (Host)**:
- Native 3D unit clicking (including moving Probes & overlapping units)
- Native DX11 green drag-box selection
- Native right-click smart commands & attack-move targeting
- Native building placement ghost & grid snapping
- Zero input lag, zero FPS drops, zero overlays, and **100% deterministic lockstep safety**

### Previously Tested Approaches (Explicitly Ruled Out)
1. **Win32 `WH_MOUSE_LL` + `InterfaceOptions.feature_layer` + `ActionSpatial` + `WS_EX_LAYERED` GDI drag-box**: Missed small moving units (orthographic grid hit-test vs. 3D hitbox) and caused DWM compositing lag / black artifacts.
2. **Polling or on-demand `InterfaceOptions.raw` (`RequestObservation`) raycasting**: Unacceptable latency/overhead and non-native feel.
3. **Priming Guest via `RequestCreateGame(realtime = true)` → `RequestJoinGame` → `RequestLeaveGame` before LAN `RequestJoinGame`**: `RequestLeaveGame` / new `RequestJoinGame` resets the local API session state.
4. **Launching Guest with `-realtime` CLI flag**: Ignored or overwritten by `RequestJoinGame`.

---

## 2. Engine-Level Root-Cause Diagnosis

When `SC2_x64.exe` launches with `-listen 127.0.0.1 -port <wsPort>`, it activates its **Bot API subsystem** (`s2clientprotocol`). To prevent accidental OS cursor clicks from corrupting deterministic bot runs, the engine activates a **3D world-input isolation gate** by default.

The Host vs. Guest discrepancy happens because of two decoupled mechanisms:

### 2.1 Lockstep Timing Syncs Over LAN; the Local API `realtime` Flag Does Not
- In `sc2api.proto` (implemented in `src/proto/sc2proto.js`), `optional bool realtime = 6` exists **only** on `RequestCreateGame`. `RequestJoinGame` has **no** `realtime` field (`race`, `observed_player_id`, `options`, `server_ports`, `client_ports`, `shared_port`, `player_name`, `host_ip`).
- On **Host**, `RequestCreateGame(realtime = true)` writes `m_realtime = true` into the Host process's local API session state and starts the lockstep host turn scheduler ticking in wall-clock time (~22.4 game loops/sec).
- On **Guest**, `SC2_x64.exe` transitions directly from `Status.launched` into `RequestJoinGame` (never running `RequestCreateGame`). The Guest renders and simulates in real time *only* because Host's `server_ports` delivers lockstep turn ticks in real time. Guest's **local** API session state initializes with `m_realtime = false` (step/bot-mode default).

### 2.2 `CGameUI` Separates 2D UI Frames from 3D World Viewport Mouse Routing
- **2D HUD Frames** (`CFrame`, `CCommandCard`, `CMinimapPanel`, control groups, keyboard hotkeys) receive standard Windows `WM_LBUTTONDOWN` / `WM_KEYDOWN` messages through the UI frame tree — so they continue working on Guest.
- **3D World Viewport Input** (`CWorldPanel` raycast unit picking, green marquee selection box, right-click smart commands, cursor targeting, building placement) is explicitly gated by an API-mode check:
  ```cpp
  // Conceptual engine gate inside CGameUI / CWorldPanel mouse handling
  if (g_sc2Api.IsActive() && !g_sc2Api.IsRealtime()) {
      return; // Swallow 3D world-space mouse event in bot/step mode
  }
  ```
- On Host, `g_sc2Api.IsRealtime()` evaluates to `true`, so the entire native 3D mouse pipeline executes normally.
- On Guest, `g_sc2Api.IsRealtime()` evaluates to `false`, so 3D world clicks and drag-box starts are silently dropped.

> **Key Conclusion:** Because `RequestJoinGame` has no protobuf field to opt into `realtime`, no pure `s2clientprotocol` message can unlock Guest's 3D world mouse input.

---

## 3. Comparison of Top 3 Native-Quality Architectures

| Rank | Architecture | Native Feel | Lockstep / Desync Safety | Complexity & Maintenance | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **#1** | **One-Shot Runtime Patch of Guest `CGameUI` World-Input Gate (`WriteProcessMemory` + AOB)** | **100% Native** (exact Host code path, 0 FPS loss, 0 latency) | **100% Safe** (UI-only gate; simulation & network untouched) | **Low** (1-time RE + tiny zero-dep Win32 helper, no DLL injection) | **SELECTED** |
| **#2** | **In-Process Proxy DLL (`Support64\` Shim) Hooking `CGameUI` / `RequestJoinGame`** | **100% Native** | **100% Safe** (when scoped to UI call-sites) | **Medium** (x64 detour trampoline, DLL lifecycle, higher AV friction) | **Fallback** (only if a shared `IsRealtime()` helper must be differentiated by call-site) |
| **#3** | **Local Battle.net / Aurora LAN Lobby Emulator (Drop `-listen` API Mode)** | **100% Native** (+ native pause/chat/lobby) | **100% Safe** | **Very High** (still requires TLS cert-pinning patch in `SC2_x64.exe` + full BGS RPC server) | **Rejected** (disproportionate engineering & maintenance cost) |

---

## 4. Detailed Engineering Specification — Rank #1 Architecture

### 4.1 High-Level Flow

```text
[Node.js: src/sc2/launcher.js (Guest only)]
   │
   ├─ 1. Spawn SC2_x64.exe with `-listen 127.0.0.1 -port <wsPort> ...`
   │
   ├─ 2. Wait for SC2_x64.exe to connect on API WebSocket (ping succeeds → modules loaded & initialized)
   │
   ├─ 3. Invoke one-shot Win32 helper:
   │       guest-unlock.exe --pid <childPid> --mode text-gate
   │       (or after RequestJoinGame returns in_game if data-only fallback is selected)
   │
   │       Inside guest-unlock.exe (<10 ms, exits immediately):
   │       a. Safety check: verify target PID is SC2_x64.exe launched with `-listen`
   │       b. OpenProcess(PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION | PROCESS_QUERY_INFORMATION)
   │       c. Locate SC2_x64.exe main module base & `.text` section bounds from PE header
   │       d. Scan `.text` for the verified AOB signature (with wildcard mask for RIP-relative displacements)
   │       e. Assert matchCount === 1 (fail-closed: NEVER patch if 0 or >1 matches!)
   │       f. Verify target bytes match expected original opcode bytes
   │       g. VirtualProtectEx(PAGE_EXECUTE_READWRITE)
   │       h. WriteProcessMemory(patchBytes)
   │       i. FlushInstructionCache()
   │       j. Restore original page protection & CloseHandle()
   │       k. Emit structured JSON result to stdout and exit(0)
   │
   └─ 4. Proceed with RequestJoinGame(hostIp, portConfig) → Status.in_game
         Guest now executes 100% native CGameUI 3D world picking, green drag-box, right-click & building placement!
```

### 4.2 Critical Safety Invariants
1. **Offline LAN Child-Process Only:** The unlock helper is invoked **only** on the `SC2_x64.exe` child PID spawned by `SC2MatchRunner` with `-listen` (offline API mode, no Battle.net login, no Warden). It will refuse to attach to any process whose command line does not contain `-listen`.
2. **Fail-Closed AOB Matching:** The patcher **must** verify `matchCount === 1` and verify the exact expected original instruction bytes at the patch offset before writing a single byte. If Blizzard ships a future build that changes the bytes, the patcher cleanly aborts with a clear warning instead of corrupting memory.
3. **UI-Gate Isolation (Lockstep Guarantee):** During Phase 1 reverse engineering, we explicitly distinguish between:
   - **Target A (Preferred): The `CGameUI` world-input gate branch** — patching only this conditional jump unlocks 3D world mouse input while leaving Guest's simulation/lockstep `m_realtime` untouched.
   - **Target B (Fallback): The `m_realtime` session boolean** — only used if live 2-instance lockstep testing proves flipping `m_realtime = 1` on Guest causes zero interference with Host-driven lockstep turns.
   - **Escalation Trigger to Rank #2:** If `CGameUI` and the lockstep scheduler share a single `IsAPIRealtime()` function whose single branch cannot be safely patched globally, we pivot cleanly to Rank #2 (targeted call-site hook).

---

## 5. Step-by-Step Execution Plan

### Phase 1 — One-Time Reverse Engineering & Verification (`SC2_x64.exe` `5.0.17.98745`)

**Goal:** Find the exact code address, AOB signature, original bytes, and patch bytes for the Guest `CGameUI` world-input gate — verified empirically on a live 2-instance local Host+Guest match.

#### Step 1.1 — Locate `SC2_x64.exe` Binary & Embedded Protobuf Anchors
- Confirm local path of `Versions\Base98745\SC2_x64.exe` (via `src/sc2/detector.js`).
- Inspect `.rdata` / `.text` using a read-only Python/Node PE + disassembly analysis script (no external commercial tools required):
  1. Locate embedded protobuf descriptor strings: `"RequestCreateGame"`, `"RequestJoinGame"`, `"realtime"`, `"SC2APIProtocol.RequestCreateGame"`, and related UI/API strings (e.g., `"realtime"`, `"AllowUserInput"`, `"DisableInput"`, `"WorldInput"`, `"ClientAPI"`).
  2. Find XREFs to the `RequestCreateGame` protobuf parser / field `realtime` (field number `6`) handler.
  3. Trace the instruction that stores `request.realtime()` into the API controller/session struct (e.g., `mov [rbx + 0x...], al` or `mov byte ptr [rip + ...], al`).

#### Step 1.2 — Trace All Readers of the `realtime` Flag
- Using the exact struct offset or global RVA from Step 1.1, locate all `.text` instructions reading that flag/offset.
- Classify each reader into:
  - **Simulation / Stepping loop** (controls whether `RequestStep` is required vs. wall-clock stepping)
  - **`CGameUI` / `CWorldPanel` / Input gate** (controls whether 3D world mouse clicks & drag-box selection are accepted)
- **Dynamic Cross-Check (2-Instance Differential):**
  - If static tracing yields multiple candidates (or if `m_realtime` lives on a dynamically allocated object), spawn two local `SC2_x64.exe` instances on `127.0.0.1`:
    - Instance 1 (Host): `RequestCreateGame(realtime = true)` + `RequestJoinGame`
    - Instance 2 (Guest): `RequestJoinGame` (`host_ip = "127.0.0.1"`)
  - Compare the candidate flag / branch behavior between Host and Guest, and test flipping the candidate gate in Guest memory live to confirm immediate restoration of:
    - Left-click selection of individual moving Probes
    - Native green marquee drag-box selection
    - Right-click smart commands (harvest/move/attack)
    - Building placement ghost & click-to-place

#### Step 1.3 — Extract Resilient AOB Signature & Patch Spec
- Record in `src/sc2/patches.json` (or `src/sc2/guestInputUnlock.js`):
  - `build`: `98745` (`5.0.17.98745`)
  - `aobPattern`: ~20–32 byte unique signature around the gate instruction, with `??` wildcards for RIP-relative `disp32` / volatile immediate offsets
  - `patchOffset`: byte offset within the AOB match
  - `expectedBytes`: exact original opcode bytes (e.g., `74 XX` / `0F 84 XX XX XX XX` / `80 B9 ... 00`)
  - `patchBytes`: exact replacement bytes (e.g., `EB XX` / `90 90 ...` / `90 E9 ...`)
  - `timing`: `"post-spawn"` (for `.text` gate patch) or `"post-join"` (for data-only fallback)
- Verify across the entire `.text` section of `SC2_x64.exe` that the AOB pattern produces **exactly 1 match**.

---

### Phase 2 — Zero-Dependency Native Win32 One-Shot Patcher Helper

**Design Constraint:** Keep the project's **zero `npm install` / offline-ready** philosophy!

#### Implementation Strategy (Zero External Toolchain Required)
Windows ships with the .NET Framework 4.x C# compiler (`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`) on every Windows 10/11 machine, **and** we can also compile a tiny native C/C++ or C# x64 helper once and ship/build it cleanly:
- **Preferred Option:** Small, auditable C# source file (`src/sc2/native/GuestInputUnlock.cs`, ~150 lines) compiled to `src/sc2/native/GuestInputUnlock.exe` (x64, `/platform:x64 /optimize+`) using Windows' built-in `csc.exe` (or C/C++ if MSVC/MinGW is present).
  - Uses pure Win32 P/Invoke (`kernel32.dll`):
    - `OpenProcess`
    - `EnumProcessModules` / `GetModuleInformation` (or `CreateToolhelp32Snapshot(TH32CS_SNAPMODULE)`) to get `SC2_x64.exe` base address & module size
    - `ReadProcessMemory` to read PE header (`IMAGE_DOS_HEADER` → `IMAGE_NT_HEADERS64` → `.text` section `VirtualAddress` & `Misc.VirtualSize`)
    - Chunked `ReadProcessMemory` + masked AOB scan over `.text`
    - `VirtualProtectEx` → `WriteProcessMemory` → `FlushInstructionCache` → `VirtualProtectEx` (restore)
  - Command-line interface:
    ```text
    GuestInputUnlock.exe --pid <PID> --pattern "<HEX WITH ??>" --offset <N> --expected "<HEX>" --patch "<HEX>" [--dry-run]
    ```
  - Outputs a single JSON line to `stdout`:
    ```json
    { "ok": true, "pid": 12345, "moduleBase": "0x7FF6...", "matchRva": "0x1A2B3C", "bytesWritten": 2 }
    ```
  - Exit codes:
    - `0`: Patched successfully (or already patched — idempotent!)
    - `1`: Safety check failed (not `SC2_x64.exe` or missing `-listen`)
    - `2`: Pattern not found (0 matches — unsupported SC2 build)
    - `3`: Ambiguous pattern (>1 matches — refused to patch)
    - `4`: Expected bytes mismatch
    - `5`: Win32 memory API error (`GetLastError` included in JSON)

---

### Phase 3 — Integration into `SC2MatchRunner` (`src/sc2/launcher.js`)

1. **New module:** `src/sc2/guestInputUnlock.js`
   - Holds the verified build signature table (keyed by `baseBuild`, plus AOB fallback across adjacent 5.0.x builds).
   - Ensures `GuestInputUnlock.exe` exists (auto-compiling from `GuestInputUnlock.cs` on first run if missing).
   - Exposes `async unlockGuestNativeInput({ pid, baseBuild, logger })`.
2. **Hook into `src/sc2/launcher.js`:**
   - Only runs when `!isHost && isMultiplayer` (Guest peer in a multiplayer match) and `this.config.guestNativeInput !== false` (enabled by default).
   - Called right after `await this.client.ping()` succeeds (so `SC2_x64.exe` is guaranteed initialized and we have `pingResp.ping.baseBuild`!) and **before** `RequestJoinGame` (for `.text` gate patch) — or immediately after `RequestJoinGame` returns `in_game` (if data-only fallback).
   - Emits a clean status event (`status` phase `'unlocking_input'` / log line) and is **non-fatal** if a future build doesn't match (falls back gracefully with a clear UI warning instead of crashing the match launch).
3. **Configuration (`src/store/config.js`):**
   - Add `guestNativeInput: true` default setting so it can be toggled for A/B testing or troubleshooting.

---

### Phase 4 — Verification & Lockstep Desync Test Plan

Before considering the feature complete, run all checks below:

1. **Unit & Dry-Run Tests:**
   - Run `GuestInputUnlock.exe --dry-run` against a launched `SC2_x64.exe` (`5.0.17.98745`) and assert `ok: true`, `matchCount: 1`, and expected original bytes match.
   - Verify fail-closed behavior with a deliberately mutated `--expected` value (must exit `4` and write 0 bytes).
   - Verify idempotency (running twice returns `ok: true` / `alreadyPatched: true`).
2. **Localhost 2-Instance Functional Test (Same PC, Host + Guest):**
   - Launch Host (`Player 1`) and Guest (`Player 2`) on `127.0.0.1`.
   - On **Guest**, verify all of the following feel 100% identical to Host:
     - Single left-click on stationary and **moving Probes**
     - Double-click on a Probe to select all visible Probes
     - Native **green drag-box** selection (small & large boxes, Shift+drag add/remove)
     - Right-click smart commands (harvest minerals, move, attack-move `A` + left-click)
     - Building placement (`B` → `E` Pylon / `B` → `G` Gateway): green/red placement grid ghost + left-click to place
     - Camera pan, minimap clicks, control groups (`Ctrl+1` / `1`), command card clicks
     - Sustained FPS (zero stutters, zero DWM/overlay artifacts)
3. **Lockstep & Desync Stress Test (5–10 min match, both localhost and 2-PC LAN):**
   - Heavy simultaneous micro from both Host and Guest (spamming clicks, drag-boxes, mineral splits, building placements, combat).
   - Confirm zero lockstep stalls, zero desyncs, clean match end (`Status.ended`), and valid `.SC2Replay` saved on both Host and Guest that plays back identically.

---

## 6. Phase 1 Reverse-Engineering Findings (VERIFIED LIVE on `Base98745`)

- [x] **Exact `SC2_x64.exe` path & SHA-256 (`Base98745`):**
  - Path: `C:\Program Files (x86)\StarCraft II\Versions\Base98745\SC2_x64.exe` (64,977,104 bytes)
  - SHA-256: `2400f6a90e082320238c01c9f812649366b6597ea528cd4c79372eade5fd5aa8`
  - `.text` section: `VA = 0x00001000`, `VSize = 0x02CF8713` (encrypted on disk, 99.9% decrypted in live memory by the time `-listen` WebSocket responds to `RequestPing`).
- [x] **Root-Cause Refinement (Verified via Live Host-vs-Guest Memory Diff):**
  - `g_realtime` (staging, `RVA 0x043C6361`) and `g_activeRealtime` (active, `RVA 0x043C6AF1`) are **both** synced to `1` on Guest once `in_game` (via `NNet::Game::SGameDescription::m_isRealtimeMode`).
  - Instead, `SC2_x64.exe` maintains an obfuscated 32-bit engine-flags word (read via the 16-case switch on `RVA 0x03B6E648` / decoder `0x002A7ED0`).
  - **Bit 10 (`0x00000400`)** of that engine-flags word is **`0` on Host** and **`1` on Guest**!
  - Inside **`CWorldPanel`** (`0x00C4F9D0..0x00C51CA2`), **exactly 4 functions** test bit `0x400` and immediately return `1` (swallowing all 3D world-space mouse events: left-click unit picking, green marquee drag-box selection, right-click smart commands, and building placement):

| Gate | Function RVA | `test ..., 0x400` RVA | Exact 16-byte AOB (Unique: `1/1` in `.text`) | Patch Offset | Original → Patch |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Gate 1** | `0x00C4F9D0..0x00C4FDF5` | `0x00C4FB52` | `F7 44 24 40 00 04 00 00 74 15 B8 01 00 00 00 48` | `+5` | `04` → `00` (mask `0x400` → `0x0`) |
| **Gate 2** | `0x00C50DC0..0x00C512CB` (`CWorldPanel::OnEvent`) | `0x00C50F42` | `F7 44 24 40 00 04 00 00 0F 85 53 02 00 00 48 8B` | `+5` | `04` → `00` (mask `0x400` → `0x0`) |
| **Gate 3** | `0x00C514C0..0x00C51642` | `0x00C51631` | `F7 45 20 00 04 00 00 0F 85 46 01 00 00 48 8B D3` | `+4` | `04` → `00` (mask `0x400` → `0x0`) |
| **Gate 4** | `0x00C51B20..0x00C51CA2` | `0x00C51C91` | `F7 45 20 00 04 00 00 0F 85 20 01 00 00 48 8B D3` | `+4` | `04` → `00` (mask `0x400` → `0x0`) |

- [x] **Confirmed Patch Type (Finalized & Verified Live in Phase 4):** **Target B — Pure Data-Only Atomic Dual-Pair Unlock (16 bytes total in `.data` `PAGE_READWRITE`).**
  - **Why Target B over Target A:** Live `VirtualQueryEx` showed `SC2_x64.exe` maps `.text` as `MEM_MAPPED` + `SEC_NO_CHANGE` (`PAGE_EXECUTE_READ`), so `VirtualProtectEx` on `.text` returns `ERROR_INVALID_PARAMETER (87)`. Meanwhile, `.data` is standard `PAGE_READWRITE`.
  - **Exact Host vs. Guest Divergence (`0x00B4BEE8`):**
    - On Host (`numHumanParticipants == 2 > 1`), SC2 runs `0x00B4DA30(1)`: **Bit 10 = `0`**, **Bit 6 = `1`**.
    - On Guest (`numHumanParticipants == 0 <= 1`), SC2 runs `0x00B4C210(1)`: **Bit 10 = `1`** (blocks all 4 `CWorldPanel` mouse gates), **Bit 6 = `0`** (causes `0x002D3262` to raise `0x19CF` / `Unknown System Error 480098739` when issuing world commands).
  - **Atomic Dual-Pair Synchronization (`<0.2 ms` via `NtSuspendProcess` / `NtResumeProcess`):**
    1. **Clear Bit 10 (`0x0400`: `1 → 0`)** in `0x0405604C` (Codec A) + `0x03B6ECB0` (Codec B).
    2. **Set Bit 6 (`0x0040`: `0 → 1`)** in `0x03B6ECBC` (Codec A) + `0x04056048` (Codec B).
    - Both pairs use the same 4096-entry S-box table (`RVA 0x03A8A2E0`, stride 4) under slot `6` (`RVA 0x03B6E648`).
    - **Zero `.text` writes, zero `VirtualProtectEx`, zero DLL injection, zero hooks, and 100% lockstep-safe.**
  - **Phase 4 Verified Live:** `SC2MatchRunner` automatically unlocked Guest on `RequestJoinGame`; both Host and Guest ran in lockstep for 40+ seconds with full native 3D Probe clicking, green drag-box selection, right-click smart commands, and building placement, ending cleanly with `[HOST] ended: match_completed` / `[GUEST] ended: match_completed` and zero errors.

---

## 7. Real-World Deployment Finding: Windows 11 Smart App Control (SAC)

- **Finding (Live Cross-Country Test — Netherlands ↔ Lithuania):** On Windows 11 PCs with **Smart App Control = On**, Windows blocks unsigned `.exe` files (including `GuestInputUnlock.exe`, even when compiled locally via `csc.exe`). When blocked on the Guest PC, the match still connects in lockstep, but Guest cannot click 3D units or drag-box.
- **Implemented Mitigations:**
  1. **Startup Pre-Flight Probe (`probeGuestInputHelper()` in `src/sc2/guestInputUnlock.js`):** Detects on startup whether Windows allows running `GuestInputUnlock.exe` and surfaces `env.guestHelperStatus` to the UI.
  2. **Automatic SC2 Match-Host Swap (`swapSc2Host` / `SC2Tunnel.sc2Role`):** In 1v1 lobbies where one player has Smart App Control blocking the helper and the other does not, `LobbyHost` automatically assigns the Smart App Control peer to run `RequestCreateGame` (SC2 Match Host — never needs `GuestInputUnlock.exe`) while the other peer joins as SC2 Guest and runs `GuestInputUnlock.exe`. Combined with **Zero-Port-Forwarding Relay + STUN UDP Hole-Punching**, either player can host the lobby with zero router setup.
  3. **Both-SAC Warning Banner:** If *both* players have Smart App Control blocking the helper, the Active Lobby displays a clear warning before launch.
- **Permanent Fix for All Users (Including Both-SAC Matches):** Run the unlock on PSF-signed portable Python (§9.3).

---

## 8. Exhaustive `Base98745` Disassembly Proof — Why No Pure-Protocol / CLI / Network-Packet Fix Exists

To verify whether `GuestInputUnlock.exe` could be eliminated completely via SC2's own launch, `s2clientprotocol`, or lockstep network layer, the entire decrypted live `.text` (`47,154,963` bytes, `11,513/11,513` pages), `.rdata`, and `.data` sections of `SC2_x64.exe` (`Base98745`) were statically audited:

1. **Hard Host/Guest Role Coupling in `0x00B4BE50` (`0x00B4BEE8`):**
   - `0x00B4BE50` has **1 caller** (`0x00D28FB8`, inside `RequestJoinGame` `0x00D28BD0` when `client_ports.size() >= 1`) and **0 indirect pointers** in `.rdata`/`.data`.
   - It compares `g_numHumanParticipants` (`0x043C5BF4`) against `g_playerSetupCount` (`0x043C6350`), both populated exclusively by `RequestCreateGame` (`0x00D289CE`, `0x00D28AF7`) and zeroed on join/reset (`0x00D24AEC`, `0x00D24D58`, `0x00D29D8B`).
   - When `numHuman > 1` (Host), `0x00B4BEF4` calls `0x00B4DA30(1)` (**Bit 6 = `1`**, **Bit 10 = `0`**). This is the **only instruction in the entire binary** that sets Bit 6 to `1` (`0x00B4DA30`'s only other caller, `0x00B4F136`, clears Bit 6 to `0` on teardown).
   - When `numHuman <= 1` (Guest), `0x00B4BEFB` calls `0x00B4C210(1)` (**Bit 10 = `1`**, **Bit 6 = `0`**). `0x00B4BEFB` is the **only caller** of `0x00B4C210` (`0x00B4C210(0)` is dead/unreachable code).
   - `0x00B4B1A0` (`0x015A77DC`, startup init) clears Bit 2, Bit 6, and Bit 10; `0x00B4F170` (`0x00673FE7`, `0x00675F3F`, `0x00675FD8`) is a read-only periodic shadow/primary integrity verifier (`0x19CB`/`0x19CC`/`0x19CD`).

2. **Why Guest Cannot Call `RequestCreateGame` First (Protocol Path Ruled Out):**
   - **Bit 6 (`0x40`) is simultaneously the Lockstep Server (Host) network-role flag**:
     - `0x00B4C081`: `test Bit6, 0x40` swaps `(localPort, remotePort)` to `(serverPorts, clientPorts[0])`.
     - `0x0159432C`: `test Bit6, 0x40` branches between `0x01594364` → `0x002D72C0`/`0x002D70A0` (**Lockstep Server / Host**) and `0x01594376` → `0x002D77E0` (**Lockstep Client / Guest** connecting to `host_ip`).
   - Consequently, any instance that triggers `0x00B4DA30(1)` natively becomes a second independent Lockstep Server instead of connecting to Host.
   - `"Humanstart takeover"` (`0x02D730E8`, referenced only at `0x00D25BC2` inside `0x00D25B30`), `RequestStartReplay`, and `RequestQuickLoad` never call `0x00B4DA30(1)` or clear Bit 10.

3. **Why No CLI Flag, `Variables.txt` Cvar, or `SGameDescription` Packet Field Can Bypass It:**
   - All 4 `CWorldPanel` gates (`0x00C4F9D0`, `0x00C50DC0`, `0x00C514C0`, `0x00C51B20`) decode `0x03B6ECB0` and test Bit 10 (`0x400`) as the **first logic after their stack prologue** (zero cvar, CLI, or `g_activeRealtime` checks).
   - Every `0x4F` (79) clicks after passing Bit 10, `0x002D2F80` (`0x002D3262`) decodes `0x03B6ECBC` and raises `0x19CF` (`Unknown System Error 480098739`) if Bit 6 is `0`.
   - Zero instructions in the lockstep network/deserialization layer (`NNet::Game::SGameDescription`) reference `0x043C5BF4`, `0x043C6350`, `0x0405604C`, `0x03B6ECB0`, `0x03B6ECBC`, or `0x04056048`.

4. **Implication for Both-SAC Matches:**
   - A third non-SAC relay peer cannot unlock a SAC Guest without implementing a full SC2 lockstep server/client protocol translator.
   - The cleanest permanent fix for Both-SAC matches is **Authenticode code-signing `GuestInputUnlock.exe`** (Path A below).

---

## 9. Both-SAC Guest Evaluation Matrix (Paths A, B, and C)

When **both** players have Windows 11 Smart App Control (SAC) enabled, auto-swapping the SC2 Match Host role is insufficient because whichever peer runs `RequestJoinGame` as Guest cannot execute an unsigned `GuestInputUnlock.exe`. All three candidate paths were evaluated empirically:

| Path | Approach | Native 3D Feel | SAC / WDAC Compliant | Feasibility & Maintenance | Verdict |
| :--- | :--- | :---: | :---: | :--- | :--- |
| **Path A** | **Authenticode Code-Signed `GuestInputUnlock.exe`** (SignPath Foundation OSS / Azure Trusted Signing / Certum) | **100% Native** | **100% Compliant** (trusted PE signature + RFC 3161 timestamp) | **High / Minimal** (`ensureHelperExe()` preserves pre-built signed `.exe`; deterministic build + signing script in `scripts/build-and-sign-helper.ps1`) | **Replaced by Path D** (SignPath declined until the project has public traction) |
| **Path B** | **Dual-Host Node.js Lockstep Bridge** (both peers run `RequestCreateGame` + `RequestJoinGame`, bridged by `SC2Tunnel`) | N/A | 100% Compliant | **Infeasible** (empirically disproven via live localhost capture below) | **Rejected** |
| **Path C** | **OS-Sanctioned Zero-Unsigned-Binary Runtime / `s2clientprotocol` Fallback** | Degraded (no native 3D picking) | PowerShell CLM & UMCI block `Add-Type`/P/Invoke/`.node` DLLs; LOLBins violate SAC | **Not viable for native input** (only 2D HUD / minimap / hotkeys work without helper) | **Rejected** |
| **Path D** | **Python `ctypes` helper on the official signed Python embeddable package** | **100% Native** | Yes: the PSF-signed Python `ctypes` Guest unlock writes passed in a live match with SAC On (2026-12-25) | **High** (plain source, no build or signing step) | **WINNER (Implemented)** |

### 9.1 Path B Empirical Disproof (Live Localhost Lockstep Capture on `Base98745`)
A full-duplex localhost MITM proxy was placed between two live `SC2_x64.exe` (`Base98745`) instances on `AcropolisLE.SC2Map`, capturing `8` UDP handshake packets and `241` TCP packets (`120` H→G, `121` G→H) over 6 seconds of live gameplay:

1. **Strictly Asymmetric Client–Server Handshake:**
   - Host (`serverPorts.gamePort`) initiates UDP `0x01` (23B) → Guest replies `0x02` (21B) → Host sends UDP `0x04` (1326B) embedding its own `IP:basePort` (`127.0.0.1:5702` at offset `26`), Host name, map path (`SC2LAN/AcropolisLE.SC2Map`), and `SGameDescription`.
   - Guest then initiates a **TCP** connection to Host's `basePort`: Guest sends `0x00` (37B, client session ID) → Host replies `0x01` (31B, server session ID) → Guest sends `0x07` (71B, player join) → Host sends `0x09` (1015B, authoritative lobby/slot/seed state) → both exchange `1117B`/`1112B` bit-packed `NNet::Game` initial-state blobs, followed by ~16 Hz sequenced `0x0b` bit-packed turn + sync-checksum frames (`15B+` each).
   - Neither Host ever initiates a Client TCP connection.
2. **Unbridgeable Player-1 Slot & Unit-Tag Collision:**
   - Both Hosts calling `RequestCreateGame(2 humans)` + `RequestJoinGame` claim **Player ID 1 (`userId 0`)** in their own simulation.
   - Even if a Node.js proxy impersonated a fake Guest to *both* Hosts and implemented a full build-specific bit-packed `NNet::Game` codec, swapping slot order on Host B inverts spawn locations, entity creation order, unit tags (breaking every `SCmdEvent` / `SSelectionDeltaEvent`), and lockstep sync hashes (`0x0b`), causing immediate tick-1 desync.

### 9.2 Path A (retired)
Signing our own `GuestInputUnlock.exe` is no longer needed. The build script and SignPath workflow are in git history at `aef6eb9`.

### 9.3 Path D: signed portable Python helper
- **Runtime (`src/sc2/pythonRuntime.js`):** nine files of `python-3.14.11-embed-amd64.zip` in `data/python/3.14.11/`, downloaded once or taken from a zip placed in `data/python/`. At each app start every file must match its pinned SHA-256, extra files are refused, and every PE file must be signed by the PSF or Microsoft. System Python is never used.
- **Call:** `python.exe -I -S -B src/sc2/helper/main.py <probe|guest-unlock|turn-interval> --pid N --build 98745 [--dry-run]` (`turn-interval` also needs `--turn-ms 100|150`; see `LATENCY_OPTIMIZATION_NOTES.md` §0.3). RVAs come only from `profiles.json`.
- **Output:** JSON lines: optional `{"type":"event",...}`, then one `{"type":"result","ok":...}`.
- **Exit codes:** 0 ok; 1 refused (arguments, build, process name or no `-listen`); 2 slot mismatch; 3 flag copies disagree, or the turn length was not applied as expected; 4 SHA-256 mismatch; 5 Win32 error; 70 helper bug.
- **Stricter than the C# version:** the SHA-256 check is on the running process's own exe and cannot be skipped; nothing is written if SC2 cannot be suspended; a failed write is rolled back.
- **New subcommand:** add a module with `add_arguments(parser)` and `run(args, emit)`, and one line in `COMMANDS` in `main.py`. Get process access only through `sc2mem.open_sc2()`.

---

## 10. Live WAN Diagnostic Findings & Runtime Hardening (`Base98745`)

During a live cross-network test (Host `ksk04` ↔ Guest `Family`, `Base98745`, SAC OFF `0x0`, Firewall OFF, `GuestInputUnlock.exe --probe` exited `0`), the Guest lobby showed `UNLOCK OK` yet 3D clicking/drag-box remained locked in-game (while playing as SC2 Host worked cleanly). Root-cause analysis showed that `UNLOCK OK` only reflected the pre-game `--probe`, while `launcher.js` ran unlock once right after `RequestJoinGame` without logging, SHA-256 verification, or re-checking if SC2 initialized/re-locked Bit 10 or cleared Bit 6 after map load.

### Implemented Hardening (`src/sc2/guestInputUnlock.js`, `src/sc2/launcher.js`, `src/net/lobbyHost.js`, `src/server.js`, `public/app.js`, `scripts/unlock-diag.js`)
1. **Split Pre-Game vs. Live In-Game Badges:**
   - Pre-game lobby probe badge renamed from `UNLOCK OK` → **`HELPER OK`** (reflects `--probe` only).
   - Separate live in-game badge on both Host and Guest UIs: **`UNLOCK APPLIED`** / **`UNLOCK FAILED (code N)`** / **`UNLOCK PENDING`**, driven by real `unlockGuestNativeInput()` results relayed via `{ type: 'unlock_result', ok, status, exitCode, slot, bytesWritten, error, ts }`.
2. **SHA-256 Binary Pinning (`BUILD_PROFILES[98745]`):**
   - `BUILD_PROFILES[98745].sha256` is pinned to `2400f6a90e082320238c01c9f812649366b6597ea528cd4c79372eade5fd5aa8`.
   - `computeFileSha256Cached()` caches the hash of the launched `SC2_x64.exe` (keyed by path + size + mtime). On mismatch, `unlockGuestNativeInput()` refuses to patch and emits a `hash_mismatch` error containing both expected and actual SHA-256 hashes.
3. **Persistent NDJSON Invocation Logging (`data/guest-unlock.log`):**
   - Every helper invocation appends `{ ts, pid, baseBuild, args, exitCode, parsedJson, stderr, elapsedMs }` to `data/guest-unlock.log` (gitignored, auto-creates `data/`).
4. **Post-`JoinGame` Watchdog (`GuestUnlockWatchdog`):**
   - Runs initial unlock after `RequestJoinGame`, then **always** schedules `--dry-run` checks at **`+1s`, `+3s`, `+10s`, `+30s`**, and **every `10s` thereafter for 3 minutes** (never gated on `already_unlocked`; also retries if an earlier attempt returned code `2`/`3` during SC2 init).
   - Whenever `--dry-run` reports `verified_locked` (or unlock has not yet succeeded), immediately runs the real unlock and broadcasts the updated `unlock_result`. Cancels cleanly on match end or PID exit/change.
5. **Manual In-Game Re-Apply (`POST /api/match/reapply-unlock`):**
   - Adds a **`Re-apply Unlock`** button in the Guest's in-game status bar that re-runs `unlockGuestNativeInput()` on the active `SC2_x64.exe` PID, logs to `data/guest-unlock.log`, and broadcasts the result.
6. **Standalone Diagnostic CLI (`scripts/unlock-diag.js`):**
   - Run `node scripts/unlock-diag.js` while an offline `-listen` `SC2_x64.exe` is running to verify `Base98745` SHA-256, run `--dry-run`, and print decoded Bit 10 (world-input lock, want `0`) and Bit 6 (human-command auth, want `1`) values cleanly.
