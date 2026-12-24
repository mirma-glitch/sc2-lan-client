"""`turn-interval`: sets the LAN lockstep turn length once, before the match starts.

Waits for the network session, then writes 4 bytes of heap data while the engine has not
yet derived its own turn constant from it. Both players must use the same value, so any
doubt means no write and an error result: the caller then stops the match on both PCs.

Events: `armed` (all guards passed, safe to send CreateGame/JoinGame), then `written`.
"""
import struct
import time

import sc2mem
from sc2mem import EXIT_INVARIANT, HelperError

ALLOWED_TURN_MS = (100, 150)
POLL_SECONDS = 0.005
TIMEOUT_SECONDS = 180  # covers the other player still starting SC2


def expected_turn_fixed(turn_ms):
    """What match init derives from the turn length (0x1000 = 1.0 s)."""
    return (turn_ms + 1) * 4096 // 1000


def _u32(raw):
    return struct.unpack("<I", raw)[0]


def read_state(sc2, profile):
    """(address of the turn length or None, its value or None, derived constant or 0)"""
    derived = _u32(sc2.read_rva(profile["rvaNetGame"] + profile["offTurnFixed"], 4))
    session, = struct.unpack("<Q", sc2.read_rva(profile["rvaNetSession"], 8))
    if not session:
        return None, None, derived
    address = session + profile["offTurnMs"]
    try:
        return address, _u32(sc2.read(address, 4)), derived
    except HelperError:  # session is being created or destroyed
        return address, None, derived


def _refuse(status, message, **fields):
    raise HelperError(EXIT_INVARIANT, message, status=status, **fields)


def _check_window(derived, seen):
    if derived:
        _refuse("window_missed", "Match init ran before the turn length could be set (turn length %s, derived %d)"
                % (seen, derived), turnFixed=derived)


def _write_once(sc2, profile, turn_ms):
    """Re-checks everything with SC2 suspended, then writes. False means: keep polling."""
    default = profile["defaultTurnMs"]
    with sc2.suspended():
        address, current, derived = read_state(sc2, profile)
        _check_window(derived, current)
        if current != default:
            return False
        old, new = struct.pack("<I", default), struct.pack("<I", turn_ms)
        sc2.write_all([(address, new, old)])
        readback = _u32(sc2.read(address, 4))
        if readback != turn_ms:
            sc2.write_all([(address, old, old)])
            _refuse("readback_mismatch", "Turn length reads %d after writing %d" % (readback, turn_ms))
    return True


def apply(sc2, profile, turn_ms, emit, clock=time.monotonic, sleep=time.sleep):
    start = clock()

    def tick():
        if clock() - start > TIMEOUT_SECONDS:
            _refuse("timeout", "The match did not start within %d s" % TIMEOUT_SECONDS)
        sleep(POLL_SECONDS)

    _check_window(read_state(sc2, profile)[2], "unknown")
    emit("armed", pid=sc2.pid)
    seen = None
    while True:  # SC2 keeps running here; it is suspended only for the one write
        _, current, derived = read_state(sc2, profile)
        seen = current if current is not None else seen
        _check_window(derived, seen)
        if current == profile["defaultTurnMs"] and _write_once(sc2, profile, turn_ms):
            break
        tick()
    emit("written", turnMs=turn_ms, elapsedMs=round((clock() - start) * 1000))

    while True:
        _, current, derived = read_state(sc2, profile)
        if derived:
            break
        tick()
    expected = expected_turn_fixed(turn_ms)
    if derived != expected or current != turn_ms:
        _refuse("verify_failed", "Match uses turn length %s / %d, expected %d / %d"
                % (current, derived, turn_ms, expected), turnFixed=derived)
    return {"status": "verified", "pid": sc2.pid, "turnMs": turn_ms, "turnFixed": derived, "bytesWritten": 4}


def inspect(sc2, profile):
    _, current, derived = read_state(sc2, profile)
    return {"status": "inspected", "dryRun": True, "pid": sc2.pid,
            "turnMs": current, "turnFixed": derived, "bytesWritten": 0}


def add_arguments(parser):
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--build", required=True)
    parser.add_argument("--turn-ms", type=int, choices=ALLOWED_TURN_MS, required=True)
    parser.add_argument("--dry-run", action="store_true")


def run(args, emit):
    profile = sc2mem.load_profile(args.build)
    with sc2mem.open_sc2(args.pid, profile, writable=not args.dry_run) as sc2:
        if args.dry_run:
            return inspect(sc2, profile)
        return apply(sc2, profile, args.turn_ms, emit)
