"""`resume-view`: the memory side of watching a resumed match (one viewer's SC2, which is in no match
with the players and plays their recorded turns).

Commands on stdin and replies as in resume_match.py, with the same 8 checks before every write to the
match and the same rule: after a failure nothing more is written.

    arm                 send JoinGame after the `armed` event: observer role, then one loop per turn
    run                 the match is loaded: SC2 runs on its own clock
    wait-stop loop      read only: until SC2 has played all it was given and stands on `loop`
    pace      loops     what each later turn is worth: 1, or up to 128 loops for the bulk
    stop-replay loop    one loop after the players' takeover: ends SC2's own playback of the replay
    live      turnMs    opens the observer view (API state 6 -> 3) and the input, sets the turn length
    state               read only

`live` is the last command: from then on this helper keeps the view open, like observer-attach, until
SC2 exits or leaves the match. Data only (.data and heap).
"""
import struct
import sys
import time

import sc2mem
from observer_attach import PEER_SECONDS, STATE_OBSERVING, View, set_role, unlock_input, watch_view
from resume_match import MAX_BULK_LOOPS, PLAYER_TURN_BUFFER, POLL_SECONDS, Resume, _refuse, units_per_turn
from sc2mem import EXIT_REFUSED, EXIT_WIN32, HelperError

UNLOCK_TRIES = 10
UNLOCK_RETRY_SECONDS = 0.3


def viewer_buffer(profile, turn_ms):
    """Measured for 91 ms turns only; at the other lengths a viewer gets the players' own value."""
    return profile["resumeViewerTurnBuffer"].get(str(turn_ms), PLAYER_TURN_BUFFER.get(turn_ms))


class ResumeView(Resume):
    def __init__(self, sc2, profile, emit=lambda name, **fields: None, clock=time.monotonic, sleep=time.sleep,
                 priority=lambda high: None):
        super().__init__(sc2, profile, emit, clock, sleep)
        self._priority = priority
        self._per_turn, self._live_buffer = self._one, 0
        self.view = View(sc2, profile, playing=profile["resumeApiState"])
        self._commands = {
            "state": self.state, "arm": self.arm, "run": self.start, "wait-stop": self.wait_stop,
            "pace": self.pace, "stop-replay": self.stop_replay, "live": self.live,
        }

    @property
    def watching(self):
        return self._phase == "live"

    def _standing(self, taken_over, loop=None):
        return self.check_ready(taken_over=taken_over, realtime=1, per_turn=self._per_turn, buffer=self._live_buffer, loop=loop)

    def arm(self):
        self._need("new")
        self._priority(True)
        try:
            self._emit("armed", pid=self._sc2.pid)
            start = self._clock()
            while not set_role(self._sc2, self._p):  # no sleep: the window is 3-4 ms
                if self._clock() - start > PEER_SECONDS:
                    _refuse("SC2 did not join within %d s" % PEER_SECONDS)
        finally:
            self._priority(False)
        self._emit("role")
        reply = super().arm()
        self._phase = "loaded"
        return reply

    def start(self):
        self._need("loaded")
        with self._sc2.suspended():
            self.check_ready(taken_over=False, realtime=0, per_turn=self._one, buffer=0)
            self._write([self._realtime_write(1)])
        self._phase = "bulk"  # in realtime, as resume_match.py calls it
        return self.state()

    def pace(self, loops):
        self._need("bulk")
        if not 1 <= loops <= MAX_BULK_LOOPS:
            _refuse("Bad number of loops per turn: %d" % loops)
        per_turn, buffer = self._one * loops, self._p["resumeBulkTurnBuffer"] if loops > 1 else 0
        with self._sc2.suspended():
            self._standing(False)
            self._write([
                self._game_write("offTurnFixed", per_turn, self._per_turn),
                self._buffer_write(buffer, self._live_buffer),
            ])
        self._per_turn, self._live_buffer = per_turn, buffer
        return self.state()

    def stop_replay(self, loop):
        self._need("bulk")
        if self._per_turn != self._one:
            _refuse("The playback is still running in bulk")
        with self._sc2.suspended():
            self._standing(False, loop)
            self._write([self._game_write("offReplayActive", 0, 1), self._game_write("offTakeoverDone", 1, 0)])
        self._phase = "stopped"
        return self.state()

    def wait_stop(self, loop):
        if self._phase != "stopped":
            return super().wait_stop(loop)
        self._phase = "bulk"
        try:
            return super().wait_stop(loop)
        finally:
            self._phase = "stopped"

    def live(self, turnMs):
        self._need("stopped")
        buffer = viewer_buffer(self._p, turnMs) if turnMs in self._p["resumeTurnMs"] else None
        if buffer is None:
            _refuse("Bad turn length: %s ms" % turnMs)
        with self._sc2.suspended():
            self._standing(True)
            state = self.view.state()
            if state != self._p["resumeApiState"]:
                _refuse("SC2 is not in the expected state (API state %d)" % state)
            self.view.attach()
        # The input state settles right after the view has opened. Done now, it costs no hitch later.
        for _ in range(UNLOCK_TRIES):
            self._sleep(UNLOCK_RETRY_SECONDS)
            unlock = unlock_input(self._sc2, self._p)
            if unlock["ok"]:
                break
        self._emit("unlock", **unlock)
        with self._sc2.suspended():
            self._standing(True)
            if self.view.state() != STATE_OBSERVING:
                _refuse("The observer view did not stay open")
            session = self._session()
            default, units = self._p["defaultTurnMs"], units_per_turn(turnMs)
            timer = self._sc2.read(session + self._p["offTurnTimer"], 1)
            if timer not in (b"\0", b"\1"):
                _refuse("Unexpected turn timer value")
            self._write([
                (session + self._p["offTurnMs"], struct.pack("<I", turnMs), struct.pack("<I", default)),
                self._game_write("offTurnFixed", units, self._per_turn),
                self._buffer_write(buffer, 0),
                (session + self._p["offTurnTimer"], b"\1", timer),
            ])
        self._phase = "live"
        return {**self.state(), "sound": self.view.sound}

    def watch(self):
        """Until SC2 is gone ("exited") or out of the match ("left")."""
        try:
            watch_view(self._sc2, self._p, self.view, self._emit, self._clock, self._sleep, first_unlock=False)
            return "left"
        except HelperError as err:
            if err.code != EXIT_WIN32 or err.fields.get("rolledBack") is False:
                raise
        return "exited"


def add_arguments(parser):
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--build", required=True)


def run(args, emit, lines=None):
    profile = sc2mem.load_profile(args.build)
    if "resumeViewerTurnBuffer" not in profile:
        raise HelperError(EXIT_REFUSED, "Watching a resumed match is not supported on SC2 build %s" % args.build)
    with sc2mem.open_sc2(args.pid, profile, writable=True) as sc2:
        view = ResumeView(sc2, profile, emit, priority=sc2mem.raise_own_priority)
        emit("ready", pid=args.pid)
        for line in lines or iter(sys.stdin.readline, ""):
            emit("reply", **view.execute(line))
            if view.watching:
                return {"status": view.watch(), "pid": args.pid}
    return {"status": "closed", "pid": args.pid}
