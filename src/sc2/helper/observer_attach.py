"""`observer-attach`: makes this SC2 a native Observer and keeps it one. Stays until SC2 exits or
leaves the match (F10 menu; SC2 then stays open without an API, so the caller should close it).

1. Role: when the local peer is created, before it joins, mark it as an observer (window: 3-4 ms).
2. View: when the match starts, API state 5 -> 3. State 5 runs player code that crashes on an
   observer; state 3 also stops the API, so this SC2 must be watched and closed by its PID.
3. Sound and frame rate: clear the `-listen` value.
4. Input: the same unlock as on Guest (guest_unlock.py). SC2 drops an Observer's orders.
5. Watchdog: repeats 2-4 if the engine undoes them, and stops writing on anything unknown.
Data only (.data and heap), plus the turn length (see turn_interval.py).

Events: `armed` (send JoinGame), `role`, `turn` (the match uses the agreed turn length),
`attached`, `unlock`, `rewritten`.
"""
import struct
import time

import guest_unlock
import sc2mem
from sc2mem import EXIT_INVARIANT, EXIT_WIN32, HelperError, unpack_u32
from turn_interval import TurnStep, add_turn_argument

STATE_IN_GAME = 5
STATE_OBSERVING = 3

PEER_SECONDS = 60       # JoinGame is sent right after `armed`
START_SECONDS = 180     # covers the other players still starting SC2
TURN_SECONDS = 10       # from the match start
POLL_SECONDS = 0.0005
UNLOCK_DELAY_SECONDS = 1.5
UNLOCK_CHECK_SECONDS = 10
WATCH_SECONDS = 0.25
WATCH_FAST_SECONDS = 0.001  # without the cleared -listen value, state 5 would crash at once


def _refuse(status, message, **fields):
    raise HelperError(EXIT_INVARIANT, message, status=status, **fields)


def _swap(sc2, address, old, new):
    """One aligned write to running SC2: suspending it first could cost the few ms there are."""
    sc2.write_all([(address, struct.pack("<I", new), struct.pack("<I", old))])
    return unpack_u32(sc2.read(address, 4)) == new


def set_role(sc2, profile):
    """True once the role is set, False while there is no local peer yet."""
    try:
        session = sc2.pointer(sc2.module_base + profile["rvaNetSession"])
        peer = session and sc2.pointer(session + profile["offLocalPeer"])
        if not peer:
            return False
        state = unpack_u32(sc2.read(peer + profile["offPeerState"], 4))
        observe = unpack_u32(sc2.read(peer + profile["offPeerObserve"], 4))
    except HelperError:  # being created
        return False
    if state != 0 or observe != 0:
        _refuse("role_missed", "The observer role could not be set in time (state %d, role %d)" % (state, observe))
    if not _swap(sc2, peer + profile["offPeerObserve"], 0, 1):
        _refuse("role_missed", "The observer role did not stay set")
    return True


class View:
    """`playing`: the API state this SC2 is in before the view opens, 6 instead of 5 in a resumed match."""

    def __init__(self, sc2, profile, playing=STATE_IN_GAME):
        self._sc2, self._profile, self._playing = sc2, profile, playing
        self._state = sc2.module_base + profile["rvaApiState"]
        self._listen = sc2.module_base + profile["rvaListenValue"]
        self._listen_was = None
        self.sound = False

    def state(self):
        return unpack_u32(self._sc2.read(self._state, 4))

    def attach(self):
        if not _swap(self._sc2, self._state, self._playing, STATE_OBSERVING):
            _refuse("attach_failed", "The observer view could not be opened")
        value = unpack_u32(self._sc2.read(self._listen, 4))
        try:
            # Known values are small and have more than the two low bits set (0x39 on this build).
            self.sound = bool(value & ~3 and value < 0x400) and _swap(self._sc2, self._listen, value, 0)
        except HelperError:
            self.sound = False
        if self.sound:
            self._listen_was = value
        else:  # full frame rate, but no sound
            render = self._sc2.module_base + self._profile["rvaGameStateRender"]
            self._sc2.write_all([(render, b"\x01", self._sc2.read(render, 1))])

    def watch(self):
        """Names what it had to put back, or None. Raises on a value it does not know."""
        fixed = None
        state = self.state()
        if state in (STATE_IN_GAME, self._playing):
            _swap(self._sc2, self._state, state, STATE_OBSERVING)
            fixed = "state"
        elif state != STATE_OBSERVING:
            _refuse("view_closed", "SC2 left the observer view (state %d)" % state, state=state)
        if self.sound:
            value = unpack_u32(self._sc2.read(self._listen, 4))
            if value == self._listen_was:
                _swap(self._sc2, self._listen, value, 0)
                fixed = "listen"
            elif value != 0:
                _refuse("view_closed", "Unexpected -listen value 0x%X" % value, listen=value)
        return fixed


def unlock_input(sc2, profile):
    """Never fatal unless SC2 is left half unlocked: the Observer then still has the minimap."""
    try:
        if sc2.u8(profile["rvaStartLatch"]) != 1:
            _refuse("not_started", "The match has not started on this PC")
        return {"ok": True, **guest_unlock.unlock(sc2, profile, False)}
    except HelperError as err:
        if err.fields.get("rolledBack") is False:
            raise
        return {"ok": False, "status": "failed", "code": err.code, "error": str(err), **err.fields}


def observe(sc2, profile, turn_ms, emit, clock=time.monotonic, sleep=time.sleep, priority=lambda high: None):
    turn = TurnStep(sc2, profile, turn_ms, emit)
    view = View(sc2, profile)
    if view.state() == STATE_IN_GAME:
        _refuse("role_missed", "This SC2 is already in a match")

    priority(True)
    emit("armed", pid=sc2.pid)
    start = clock()
    while not set_role(sc2, profile):  # no sleep: the window is 3-4 ms
        if clock() - start > PEER_SECONDS:
            _refuse("timeout", "SC2 did not join within %d s" % PEER_SECONDS)
    emit("role")

    while view.state() != STATE_IN_GAME:
        turn.tick()
        if clock() - start > START_SECONDS:
            _refuse("timeout", "The match did not start within %d s" % START_SECONDS)
        sleep(POLL_SECONDS)
    view.attach()
    attached = clock()
    priority(False)
    # A wrong turn length is reported before anything else about the view.
    while not turn.tick():
        if clock() - attached > TURN_SECONDS:
            _refuse("verify_failed", "The turn length could not be confirmed")
        view.watch()
        sleep(POLL_SECONDS)
    emit("turn", turnMs=turn_ms, turnFixed=turn.turn_fixed)
    emit("attached", sound=view.sound)

    try:
        watch_view(sc2, profile, view, emit, clock, sleep, attached)
        return {"status": "left", "pid": sc2.pid}
    except HelperError as err:
        if err.code != EXIT_WIN32 or err.fields.get("rolledBack") is False:
            raise
    return {"status": "exited", "pid": sc2.pid}  # SC2's memory is gone


def watch_view(sc2, profile, view, emit, clock, sleep, attached=None, first_unlock=True):
    delay = UNLOCK_DELAY_SECONDS if first_unlock else UNLOCK_CHECK_SECONDS
    next_unlock, last = (clock() if attached is None else attached) + delay, None
    while sc2.u32(profile["rvaLobbyState"]) != 0:  # 0: left the match
        fixed = view.watch()
        if fixed:
            emit("rewritten", what=fixed)
        if clock() >= next_unlock:
            result = unlock_input(sc2, profile)
            if result["status"] != last or result["status"] == "unlocked":
                emit("unlock", **result)
            last = result["status"]
            next_unlock = clock() + UNLOCK_CHECK_SECONDS
        sleep(WATCH_SECONDS if view.sound else WATCH_FAST_SECONDS)


def add_arguments(parser):
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--build", required=True)
    add_turn_argument(parser)


def run(args, emit):
    profile = sc2mem.load_profile(args.build)
    with sc2mem.open_sc2(args.pid, profile, writable=True) as sc2:
        return observe(sc2, profile, args.turn_ms, emit, priority=sc2mem.raise_own_priority)
