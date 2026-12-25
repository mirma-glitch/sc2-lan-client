"""`turn-interval`: sets the LAN lockstep turn length once, before the match starts.

Waits for the network session, then writes 4 bytes of heap data while the engine has not
yet derived its own turn constant from it. Both players must use the same value, so any
doubt means no write and an error result: the caller then stops the match on both PCs.

At 150 ms turns it then also evens out the motion (smooth_pacing). That is local to this SC2 and
optional: if it fails, the match goes on without it.

Events: `armed` (all guards passed, safe to send CreateGame/JoinGame), then `written`.
"""
import struct
import time

import sc2mem
from sc2mem import EXIT_INVARIANT, HelperError, unpack_u32

ALLOWED_TURN_MS = (100, 150)
# ClientTurnBuffer per turn length (4096 = one turn). 62 and 100 ms are even without it, and it would
# cost speed there. See docs/LATENCY_OPTIMIZATION_NOTES.md.
TURN_BUFFER = {150: 1024}
POLL_SECONDS = 0.005
TIMEOUT_SECONDS = 180  # covers the other player still starting SC2


def expected_turn_fixed(turn_ms):
    """What match init derives from the turn length (0x1000 = 1.0 s)."""
    return (turn_ms + 1) * 4096 // 1000


def read_state(sc2, profile):
    """(address of the turn length or None, its value or None, derived constant or 0)"""
    derived = unpack_u32(sc2.read_rva(profile["rvaNetGame"] + profile["offTurnFixed"], 4))
    session, = struct.unpack("<Q", sc2.read_rva(profile["rvaNetSession"], 8))
    if not session:
        return None, None, derived
    address = session + profile["offTurnMs"]
    try:
        return address, unpack_u32(sc2.read(address, 4)), derived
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
        readback = unpack_u32(sc2.read(address, 4))
        if readback != turn_ms:
            sc2.write_all([(address, old, old)])
            _refuse("readback_mismatch", "Turn length reads %d after writing %d" % (readback, turn_ms))
    return True


class TurnStep:
    """The write and its check, one poll at a time, so that a command which already watches this
    SC2 can include it. With SC2's default turn length nothing is written, only verified."""

    def __init__(self, sc2, profile, turn_ms, emit):
        self._sc2, self._profile, self.turn_ms, self._emit = sc2, profile, turn_ms, emit
        self._written = turn_ms == profile["defaultTurnMs"]
        self.bytes_written = 0
        self._seen = "unknown"
        self.turn_fixed = None  # set once the match uses the wanted value
        _check_window(read_state(sc2, profile)[2], self._seen)

    def tick(self):
        """True once the engine has adopted the turn length. Raises on any doubt."""
        if self.turn_fixed is not None:
            return True
        _, current, derived = read_state(self._sc2, self._profile)
        if not self._written:
            self._seen = current if current is not None else self._seen
            _check_window(derived, self._seen)
            if current == self._profile["defaultTurnMs"] and _write_once(self._sc2, self._profile, self.turn_ms):
                self._written, self.bytes_written = True, 4
                self._emit("written", turnMs=self.turn_ms)
            return False
        if not derived:
            return False
        expected = expected_turn_fixed(self.turn_ms)
        if derived != expected or current != self.turn_ms:
            _refuse("verify_failed", "Match uses turn length %s / %d, expected %d / %d"
                    % (current, derived, self.turn_ms, expected), turnFixed=derived)
        self.turn_fixed = derived
        return True


def smooth_pacing(sc2, profile, turn_ms):
    """Player's SC2 only, once the turn length is verified: softens SC2's catch-up, which makes
    motion rush and freeze within each 150 ms turn. One 4-byte .data write. A failure is reported,
    never raised. Returns the result fields; none at other turn lengths."""
    wanted = TURN_BUFFER.get(turn_ms)
    if wanted is None:
        return {}
    try:
        if "rvaClientTurnBuffer" not in profile:
            raise HelperError(EXIT_INVARIANT, "No ClientTurnBuffer address for this SC2 build")
        address = sc2.module_base + profile["rvaClientTurnBuffer"]
        old, new = struct.pack("<I", 0), struct.pack("<I", wanted)
        with sc2.suspended():
            current = sc2.read(address, 4)
            if current not in (old, new):
                raise HelperError(EXIT_INVARIANT, "ClientTurnBuffer is %d, not 0" % unpack_u32(current))
            if current == old:
                sc2.write_all([(address, new, old)])
            readback = sc2.read(address, 4)
            if readback != new:
                sc2.write_all([(address, old, old)])
                raise HelperError(EXIT_INVARIANT, "ClientTurnBuffer reads %d after writing %d"
                                  % (unpack_u32(readback), wanted))
    except HelperError as err:
        return {"smoothing": {"ok": False, "error": str(err)}}
    return {"smoothing": {"ok": True, "value": wanted}}


def apply(sc2, profile, turn_ms, emit, clock=time.monotonic, sleep=time.sleep):
    start = clock()
    step = TurnStep(sc2, profile, turn_ms, emit)
    emit("armed", pid=sc2.pid)
    while not step.tick():  # SC2 keeps running here; it is suspended only for the one write
        if clock() - start > TIMEOUT_SECONDS:
            _refuse("timeout", "The match did not start within %d s" % TIMEOUT_SECONDS)
        sleep(POLL_SECONDS)
    return {"status": "verified", "pid": sc2.pid, "turnMs": turn_ms, "turnFixed": step.turn_fixed,
            "bytesWritten": step.bytes_written, **smooth_pacing(sc2, profile, turn_ms)}


def inspect(sc2, profile):
    _, current, derived = read_state(sc2, profile)
    return {"status": "inspected", "dryRun": True, "pid": sc2.pid,
            "turnMs": current, "turnFixed": derived, "bytesWritten": 0}


def add_turn_argument(parser):
    """For commands that include TurnStep: they also accept the default, which is only verified."""
    parser.add_argument("--turn-ms", type=int, choices=(62, *ALLOWED_TURN_MS), required=True)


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
