"""`observer-gate`: lets a native Observer into a 1v1 lobby, on the SC2 Match Host's PC.

The engine starts a lobby as soon as exactly two members are ready, and it counts observers. So:
1. Hold: set the start latch once the lobby exists and before anyone else joins.
2. Wait until both players and the Observer are ready, with the roles they should have.
3. With SC2 suspended: take the Observer out of the ready count and release the latch.
Data only (.data and heap), 3 bytes, plus the turn length and pacing (see turn_interval.py).

Events: `armed` (send CreateGame and JoinGame), `held` (the others may join now), `released`.
"""
import time

import sc2mem
from sc2mem import EXIT_INVARIANT, HelperError
from turn_interval import TurnStep, add_turn_argument, smooth_pacing

MAX_SLOTS = 16
SLOT_TABLE, SLOT_STRIDE, SLOT_OBSERVE = 0x10, 0x988, 0x10  # from rvaLobbyState
PLAYER, OBSERVER = 0, 1
READY = b"\x01\x01"

POLL_SECONDS = 0.002
SETTLE_SECONDS = 0.3   # the ready list must stay the same this long
START_SECONDS = 10     # from the release to the engine's own start
TIMEOUT_SECONDS = 180  # covers the others still starting SC2


def _refuse(status, message, **fields):
    raise HelperError(EXIT_INVARIANT, message, status=status, **fields)


def read_ready(sc2, profile):
    """(address of the ready list, its bytes), or (0, b"") while there is no complete list."""
    try:
        owner = sc2.pointer(sc2.module_base + profile["rvaReadyList"])
        begin, end = (sc2.pointer(owner + 0x10), sc2.pointer(owner + 0x18)) if owner else (0, 0)
        if begin and end - begin == 2 * MAX_SLOTS:
            return begin, sc2.read(begin, 2 * MAX_SLOTS)
    except HelperError:  # being created or destroyed
        pass
    return 0, b""


def ready_slots(raw):
    return [i for i in range(len(raw) // 2) if raw[2 * i:2 * i + 2] == READY]


def observer_slot(sc2, profile, slots):
    """The Observer's slot, or an error if these three are not Host, Guest and one Observer."""
    table = profile["rvaLobbyState"] + SLOT_TABLE + SLOT_OBSERVE
    roles = {i: sc2.u32(table + SLOT_STRIDE * i) for i in slots}
    observers = [i for i, role in roles.items() if role == OBSERVER]
    if [i for i, role in roles.items() if role == PLAYER] != [0, 1] or len(observers) != 1:
        _refuse("unexpected_roles", "The lobby does not hold two players and one observer: %s" % roles)
    return observers[0]


def _hold(sc2, profile):
    latch = profile["rvaStartLatch"]
    with sc2.suspended():
        if sc2.u8(latch) != 0 or len(ready_slots(read_ready(sc2, profile)[1])) > 1:
            _refuse("hold_missed", "The lobby was already starting before it could be held")
        sc2.write_all([(sc2.module_base + latch, b"\x01", b"\x00")])


def _release(sc2, profile, seen, slot):
    """False: something changed since `seen` was read, so nothing was written."""
    latch = profile["rvaStartLatch"]
    with sc2.suspended():
        if read_ready(sc2, profile) != seen or sc2.u8(latch) != 1:
            return False
        sc2.write_all([(seen[0] + 2 * slot + 1, b"\x00", b"\x01"),
                       (sc2.module_base + latch, b"\x00", b"\x01")])
    return True


def gate(sc2, profile, turn_ms, emit, clock=time.monotonic, sleep=time.sleep):
    start = clock()
    turn = TurnStep(sc2, profile, turn_ms, emit)

    def wait(seconds, since, what):
        if clock() - since > seconds:
            _refuse("timeout", "%s within %d s" % (what, seconds))
        turn.tick()
        sleep(POLL_SECONDS)

    if sc2.u8(profile["rvaLobbyCreated"]) or sc2.u8(profile["rvaStartLatch"]):
        _refuse("hold_missed", "This SC2 already has a lobby")
    emit("armed", pid=sc2.pid)

    while sc2.u8(profile["rvaLobbyCreated"]) != 1:
        wait(TIMEOUT_SECONDS, start, "The lobby was not created")
    _hold(sc2, profile)
    emit("held")

    seen, since = None, 0
    while True:
        now = read_ready(sc2, profile)
        if len(ready_slots(now[1])) < 3:
            seen = None
        elif now != seen:
            seen, since = now, clock()
        elif clock() - since >= SETTLE_SECONDS:
            slot = observer_slot(sc2, profile, ready_slots(now[1]))
            if _release(sc2, profile, now, slot):
                break
            seen = None
        wait(TIMEOUT_SECONDS, start, "The players and the observer were not all ready")
    released = clock()
    emit("released", observerSlot=slot)

    while not (sc2.u32(profile["rvaLobbyState"]) != 0 and turn.tick()):
        wait(START_SECONDS, released, "The match did not start")
    return {"status": "started", "pid": sc2.pid, "observerSlot": slot, "turnMs": turn_ms,
            "turnFixed": turn.turn_fixed, "bytesWritten": 3 + turn.bytes_written,
            **smooth_pacing(sc2, profile, turn_ms)}


def add_arguments(parser):
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--build", required=True)
    add_turn_argument(parser)


def run(args, emit):
    profile = sc2mem.load_profile(args.build)
    with sc2mem.open_sc2(args.pid, profile, writable=True) as sc2:
        return gate(sc2, profile, args.turn_ms, emit)
