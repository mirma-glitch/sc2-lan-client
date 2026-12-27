# Guest Native Input

Why SC2 ignores 3D input for the player who joins, what the helper changes, and why no simpler fix exists. Applies to `SC2_x64.exe` `Base98745` (`5.0.17.98745`) only.

> *Retired 2026-12-25:* an unsigned C# helper did this job before. The Python helper uses the same addresses, codecs and checks. The old code is in git at `aef6eb9`.

## 1. Problem

- **Host** calls `RequestCreateGame` + `RequestJoinGame` and has normal input.
- **Guest** only calls `RequestJoinGame`. The match runs normally and the HUD, minimap and hotkeys work, but SC2 drops every click in the 3D world: unit selection, drag-box, right-click orders and building placement.

Ruled out earlier: a mouse hook with `ActionSpatial` and a drawn drag-box (misses small moving units, adds lag), raycasting through raw observations (too slow), creating and leaving a game first (`RequestLeaveGame` resets the state), and the `-realtime` flag (overwritten on join).

## 2. Root cause

SC2 keeps an obfuscated engine-flags word. Two bits differ between Host and Guest:

| Bit | Host | Guest | Effect on Guest |
|---|---|---|---|
| 10 (`0x400`), world-input lock | 0 | 1 | All four `CWorldPanel` mouse handlers return at once |
| 6 (`0x40`), command authority | 1 | 0 | World orders raise `Unknown System Error 480098739` |

Both are set once, at `0x00B4BEE8`. It compares the number of human participants, which only `RequestCreateGame` fills in: more than 1 runs `0x00B4DA30(1)` (Host), otherwise `0x00B4C210(1)` (Guest).

The `realtime` flags are not the cause: `0x043C6361` and `0x043C6AF1` are both 1 on Guest during a match.

| Mouse handler (function) | Bit 10 test |
|---|---|
| `0x00C4F9D0` | `0x00C4FB52` |
| `0x00C50DC0` (`CWorldPanel::OnEvent`) | `0x00C50F42` |
| `0x00C514C0` | `0x00C51631` |
| `0x00C51B20` | `0x00C51C91` |

## 3. The unlock

`guest_unlock.py` gives the Guest the Host's flag state: 16 bytes in `.data`, written while SC2 is suspended.

| Address (RVA) | Copy | Codec | Change |
|---|---|---|---|
| `0x0405604C` | Bit 10, shadow | A | 1 -> 0 |
| `0x03B6ECB0` | Bit 10, primary | B | 1 -> 0 |
| `0x03B6ECBC` | Bit 6, primary | A | 0 -> 1 |
| `0x04056048` | Bit 6, shadow | B | 0 -> 1 |

- **Slot:** SC2 has 16 codec pairs (A, B) and picks one through the selector at `0x03B6E648`. All use the 4096-entry table at `0x03A8A2E0` (stride 4). "Slot" has nothing to do with player or lobby slots.
  - The selector is the 16-byte object ID of the Windows folder (`FSCTL_CREATE_OR_GET_OBJECT_ID`), folded by XOR to 4 bits (`0x002D1D20`), or a random value if that fails (`0x002D0FC0`). So it is normally fixed per Windows installation: always 6 on the development PC (predicted from its object ID and confirmed), 5 on a tester's PC.
  - Slots 2, 5, 8, 11 and 14 also XOR a 16-bit key, drawn at every SC2 start. Its pointers are `0x03B6F0C8`, `0x03B6F0D8`, `0x03B6F0E8`, `0x03B6F0F8` and `0x03B6F108` (`rvaSlotKeyN`). The helper only reads them and never logs the key.
  - `CODECS` in `guest_unlock.py` holds all 16 pairs, in the order of SC2's jump tables (`0x00B4E4B8` decode A, `0x00B4E4F8` encode A, `0x00B4E438` decode B, `0x00B4E478` encode B). They were compared with formulas lifted from SC2's own 64 functions: 192,000 results, no difference. `test/helper/slot_vectors.json` keeps a sample.
  - The helper refuses a slot above 15, an empty table (SC2 still starting) and a key it cannot read. It never guesses a codec.
- The two copies of each bit must agree before anything is written. If a write fails partway, the old bytes are restored.
- SC2 checks the copies against each other from time to time (`0x00B4F170`), so both must change together.
- `.text` cannot be patched here in any case: it is mapped `SEC_NO_CHANGE`, and `VirtualProtectEx` fails with error 87.
- Do not write only Bit 10: Guest orders then raise the error above, and an Observer's SC2 froze in 2 of 2 runs.

## 4. Helper contract

- **Runtime** (`src/sc2/pythonRuntime.js`): nine files of `python-3.14.11-embed-amd64.zip` in `data/python/3.14.11/`, downloaded once or taken from a zip placed in `data/python/`. At each app start every file must match its pinned SHA-256, extra files are refused, and every PE file must be signed by the PSF or Microsoft. System Python is never used.
- **Call:** `python.exe -I -S -B src/sc2/helper/main.py <subcommand> [options]`

| Subcommand | Options |
|---|---|
| `probe` | none |
| `guest-unlock` | `--pid N --build 98745 [--dry-run]` |
| `turn-interval` | `--pid N --build 98745 --turn-ms 100\|150` |
| `observer-gate`, `observer-attach` | `--pid N --build 98745 --turn-ms 62\|100\|150` |

- **Output:** JSON lines: any number of `{"type":"event",...}`, then one `{"type":"result","ok":...}`.
- **Exit codes:** 0 ok; 1 refused (arguments, build, process name or no `-listen`); 2 codec slot unknown or not set up yet; 3 a value was not as expected (flag copies disagree, turn length not applied, observer step missed); 4 SHA-256 mismatch; 5 Win32 error; 70 helper bug.
- **Addresses** come only from `profiles.json`. Never change them or the SHA-256 without approval.
- **New subcommand:** add a module with `add_arguments(parser)` and `run(args, emit)`, and one line in `COMMANDS` in `main.py`. Get process access only through `sc2mem.open_sc2()`. Two helpers must never touch the same SC2 at once. One exception: `waiting-window` may meet the unlock watchdog, because it writes only the `-listen` value, which that one never touches, and never suspends SC2.

## 5. In the app

- **Startup probe:** the lobby shows `HELPER OK`, `SAC BLOCKED`, `HELPER BLOCKED` or `PROBING...`, plus the Smart App Control (SAC) state from the registry. `SAC BLOCKED` needs a Windows block error; SAC merely being on is not enough. Auto-Swap messages name the actual cause.
- **During the match:** `UNLOCK APPLIED`, `UNLOCK FAILED (code N)` or `UNLOCK PENDING`, from real unlock results and visible to both players. `HELPER OK` alone does not mean the unlock worked.
- **Watchdog:** re-checks after 1, 3, 10 and 30 s, then every 10 s for 3 minutes, and unlocks again if needed. Until the unlock has worked once, each check is one real attempt without a dry run. It stops at once on an unknown slot, build or hash, and after 4 identical code 2 or 3 failures in a row (about 10 s). **Re-apply Unlock** still works then.
- **Manual:** **Re-apply Unlock**, **Copy Unlock Log**, and `node scripts/unlock-diag.js` (wants Bit 10 = 0 and Bit 6 = 1).
- **Log:** `data/guest-unlock.log`, one JSON line per run with `ts`, `pid`, `baseBuild`, `args`, `exitCode`, `parsedJson`, `stderr` and `elapsedMs`. `parsedJson` names the `slot`, `slotCount`, `codecs` (lo/hi operation of A and B) and `keyStatus` (`not_used`, `ok`, `null_pointer`, `unreadable`), also on most failures. The warning in `server.log` shows slot and key status.

### Smart App Control
SAC blocks unsigned executables, which is why the helper runs on signed Python. The Guest unlock, turn scaling, native Observer and folder picker all passed on localhost with SAC on (2026-12-25).

**Host swap is only a fallback.** If the helper cannot run on one player's PC, for SAC or any other reason, that PC becomes the SC2 match host. If it cannot run on either, the lobby shows a warning and the Guest has no 3D input.

### Open case
In one cross-network test the Guest had no 3D input although the probe passed and SAC was off. The watchdog, SHA-256 check and log were added because of it. Probable cause, found later: until 2026-12-25 the helper refused every codec slot except 6 (section 3). Not confirmed on that PC; its `data/guest-unlock.log` after a failing match is needed.

## 6. Why no protocol, CLI or packet fix exists

From an audit of the decrypted code and data of `Base98745`:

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

## 7. Why a dual-host bridge does not work

Idea: both players create their own game, and the app translates between them. Disproved with a live localhost capture (8 UDP and 241 TCP packets over 6 s):

1. **Strictly Asymmetric Client–Server Handshake:**
   - Host (`serverPorts.gamePort`) initiates UDP `0x01` (23B) → Guest replies `0x02` (21B) → Host sends UDP `0x04` (1326B) embedding its own `IP:basePort` (`127.0.0.1:5702` at offset `26`), Host name, map path (`SC2LAN/AcropolisLE.SC2Map`), and `SGameDescription`.
   - Guest then initiates a **TCP** connection to Host's `basePort`: Guest sends `0x00` (37B, client session ID) → Host replies `0x01` (31B, server session ID) → Guest sends `0x07` (71B, player join) → Host sends `0x09` (1015B, authoritative lobby/slot/seed state) → both exchange `1117B`/`1112B` bit-packed `NNet::Game` initial-state blobs, followed by ~16 Hz sequenced `0x0b` bit-packed turn + sync-checksum frames (`15B+` each).
   - Neither Host ever initiates a Client TCP connection.
2. **Unbridgeable Player-1 Slot & Unit-Tag Collision:**
   - Both Hosts calling `RequestCreateGame(2 humans)` + `RequestJoinGame` claim **Player ID 1 (`userId 0`)** in their own simulation.
   - Even if a Node.js proxy impersonated a fake Guest to *both* Hosts and implemented a full build-specific bit-packed `NNet::Game` codec, swapping slot order on Host B inverts spawn locations, entity creation order, unit tags (breaking every `SCmdEvent` / `SSelectionDeltaEvent`), and lockstep sync hashes (`0x0b`), causing immediate tick-1 desync.

