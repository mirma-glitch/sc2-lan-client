"""`resume-match`: the memory side of resuming a replay as a live 1v1 (one player's SC2).

Stays until its stdin ends. Commands are JSON lines on stdin, {"id": n, "cmd": name, ...}, answered in
order with one `reply` event each, {"id": n, "ok": bool, ...}. After a failed command it only answers
`state`: nothing is written to an SC2 that is not in the expected state. The caller then starts over
with a new SC2.

    arm                 during loading: makes every turn worth exactly one loop
    bulk-on   loops     playback, at a stop: every turn is worth `loops` loops
    wait-stop loop      read only: until SC2 has played all it was given and stands on `loop`
    bulk-off            back to one loop per turn
    live      turnMs    after the takeover: turn length, its units, ClientTurnBuffer, turn timer
    go                  SC2 runs on its own clock from here on
    state               read only

Every write happens with SC2 suspended, after the 8 checks in check_ready(), and is read back.
How it is used: docs/ARCHITECTURE_AND_SAFETY.md, "Resuming a replay".
"""
import json
import struct
import sys
import time

import sc2mem
from sc2mem import EXIT_INVARIANT, EXIT_REFUSED, HelperError
from turn_interval import expected_turn_fixed

NONE = 0xFFFFFFFF
UNITS_PER_MS = 182 * 22.4 / 1000  # for exactly 22.4 loops per second
PLAYER_TURN_BUFFER = {65: 512, 78: 0, 91: 0, 143: 1024}
MAX_BULK_LOOPS = 128
MAX_LOOP = 22.4 * 3600 * 6
ARM_SECONDS = 180    # covers the other player still loading
STALL_SECONDS = 15
POLL_SECONDS = 0.005
PROGRESS_SECONDS = 0.5


def _refuse(message, **fields):
    raise HelperError(EXIT_INVARIANT, message, **fields)


def units_per_turn(turn_ms):
    return round(turn_ms * UNITS_PER_MS)


class Resume:
    def __init__(self, sc2, profile, emit=lambda name, **fields: None, clock=time.monotonic, sleep=time.sleep):
        self._sc2, self._p, self._emit, self._clock, self._sleep = sc2, profile, emit, clock, sleep
        self._one = profile["resumeLoopUnits"]
        self._phase = "new"  # new -> playback <-> bulk; playback -> set -> live
        self._failed = None
        self._commands = {
            "state": self.state, "arm": self.arm, "bulk-on": self.bulk_on, "wait-stop": self.wait_stop,
            "bulk-off": self.bulk_off, "live": self.live, "go": self.go,
        }

    # --- Reading ---

    def _game(self, key):
        return self._sc2.u32(self._p["rvaNetGame"] + self._p[key])

    def _buffer(self):
        return struct.unpack("<i", self._sc2.read_rva(self._p["rvaClientTurnBuffer"], 4))[0]

    def _session(self):
        session = self._sc2.pointer(self._sc2.module_base + self._p["rvaNetSession"])
        if not session:
            _refuse("SC2 has no network session")
        return session

    def state(self):
        return {
            "loop": self._game("offLoop"), "left": self._game("offLoopBudget"),
            "perTurn": self._game("offTurnFixed"), "realtime": self._sc2.u8(self._p["rvaActiveRealtime"]),
            "buffer": self._buffer(), "replay": self._game("offReplayActive"), "takenOver": self._game("offTakeoverDone"),
            "phase": self._phase,
        }

    def failed_checks(self):
        """The 8 read-only checks: what SC2 must look like before anything is written to it."""
        g = self._game
        checks = {
            "offLoop": lambda v: v < MAX_LOOP,
            "offLoopBudget": lambda v: v == 0,
            "offLoopUnits": lambda v: v == self._one,
            "offReplayCheck13750": lambda v: v == 0,
            "offReplayCheck13758": lambda v: v == 0,
            "offReplayCheck13764": lambda v: v == NONE,
            "offReplayCheck1376C": lambda v: v == 0,
            "offTakeoverLoop": lambda v: v == NONE,
        }
        values = {key: g(key) for key in checks}
        return {key: value for key, value in values.items() if not checks[key](value)}

    def check_ready(self, *, taken_over, realtime, per_turn, buffer, loop=None):
        """Call with SC2 suspended, right before a write."""
        wrong = self.failed_checks()
        if wrong:
            _refuse("SC2 is not in the expected state (%s)"
                    % ", ".join("%s = 0x%X" % item for item in wrong.items()), checks=wrong)
        now = self.state()
        wanted = {
            "replay": 0 if taken_over else 1, "takenOver": 1 if taken_over else 0,
            "realtime": realtime, "perTurn": per_turn, "buffer": buffer,
        }
        if loop is not None:
            wanted["loop"] = loop
        for key, value in wanted.items():
            if now[key] != value:
                _refuse("SC2 is not in the expected state (%s is %d, not %d)" % (key, now[key], value))
        return now

    # --- Writing ---

    def _write(self, writes):
        """Writes [(address, new, old)] and reads all of it back. Call with SC2 suspended."""
        writes = [w for w in writes if w[1] != w[2]]
        for address, _, old in writes:
            if self._sc2.read(address, len(old)) != old:
                _refuse("Unexpected bytes at 0x%X" % address)
        self._sc2.write_all(writes)
        for address, new, _ in writes:
            if self._sc2.read(address, len(new)) != new:
                self._sc2.write_all([(a, old, old) for a, _, old in reversed(writes)])
                _refuse("A write did not stay")

    def _game_write(self, key, new, old):
        return (self._sc2.module_base + self._p["rvaNetGame"] + self._p[key], struct.pack("<I", new), struct.pack("<I", old))

    def _buffer_write(self, new, old):
        return (self._sc2.module_base + self._p["rvaClientTurnBuffer"], struct.pack("<i", new), struct.pack("<i", old))

    def _realtime_write(self, new):
        return (self._sc2.module_base + self._p["rvaActiveRealtime"], bytes([new]), bytes([1 - new]))

    def _need(self, *phases):
        if self._phase not in phases:
            _refuse("Not possible now (%s)" % self._phase)

    def arm(self):
        self._need("new")
        stock = expected_turn_fixed(self._p["defaultTurnMs"])
        end = self._clock() + ARM_SECONDS
        # SC2 marks the match as a replay a moment after it has set up the rest.
        while self._game("offTurnFixed") == 0 or self._game("offReplayActive") == 0 or self.failed_checks():
            if self._game("offLoop") > 0 or self._game("offLoopBudget") > 0:
                break  # turns are being played already; check_ready() says what is wrong
            if self._clock() > end:
                _refuse("The match did not load within %d s" % ARM_SECONDS, checks=self.failed_checks())
            self._sleep(POLL_SECONDS)
        with self._sc2.suspended():
            self.check_ready(taken_over=False, realtime=0, per_turn=stock, buffer=0, loop=0)
            self._write([self._game_write("offTurnFixed", self._one, stock)])
        self._phase = "playback"
        return self.state()

    def bulk_on(self, loops):
        self._need("playback")
        if not 1 < loops <= MAX_BULK_LOOPS:
            _refuse("Bad number of loops per turn: %d" % loops)
        with self._sc2.suspended():
            self.check_ready(taken_over=False, realtime=0, per_turn=self._one, buffer=0)
            self._write([
                self._game_write("offTurnFixed", self._one * loops, self._one),
                self._buffer_write(self._p["resumeBulkTurnBuffer"], 0),
                self._realtime_write(1),
            ])
        self._phase = "bulk"
        self._per_turn = self._one * loops
        return self.state()

    def wait_stop(self, loop):
        self._need("bulk")
        changed = shown = self._clock()
        last = None
        while True:
            now = (self._game("offLoop"), self._game("offLoopBudget"))
            if now == (loop, 0):
                return self.state()
            t = self._clock()
            if now != last:
                last, changed = now, t
            if now[0] > loop or t - changed > STALL_SECONDS:
                _refuse("Playback stopped at loop %d, not at %d" % (now[0], loop))
            if t - shown > PROGRESS_SECONDS:
                shown = t
                self._emit("progress", loop=now[0])
            self._sleep(POLL_SECONDS)

    def bulk_off(self):
        self._need("bulk")
        with self._sc2.suspended():
            self.check_ready(taken_over=False, realtime=1, per_turn=self._per_turn, buffer=self._p["resumeBulkTurnBuffer"])
            self._write([
                self._realtime_write(0),
                self._buffer_write(0, self._p["resumeBulkTurnBuffer"]),
                self._game_write("offTurnFixed", self._one, self._per_turn),
            ])
        self._phase = "playback"
        return self.state()

    def live(self, turnMs):
        self._need("playback")
        if turnMs not in self._p["resumeTurnMs"] or turnMs not in PLAYER_TURN_BUFFER:
            _refuse("Bad turn length: %s ms" % turnMs)
        default = self._p["defaultTurnMs"]
        self._per_turn, self._live_buffer = units_per_turn(turnMs), PLAYER_TURN_BUFFER[turnMs]
        with self._sc2.suspended():
            self.check_ready(taken_over=True, realtime=0, per_turn=self._one, buffer=0)
            session = self._session()
            self._write([
                (session + self._p["offTurnMs"], struct.pack("<I", turnMs), struct.pack("<I", default)),
                self._game_write("offTurnFixed", self._per_turn, self._one),
                self._buffer_write(self._live_buffer, 0),
                (session + self._p["offTurnTimer"], b"\1", b"\0"),
            ])
        self._phase = "set"
        return self.state()

    def go(self):
        self._need("set")
        with self._sc2.suspended():
            self.check_ready(taken_over=True, realtime=0, per_turn=self._per_turn, buffer=self._live_buffer)
            self._write([self._realtime_write(1)])
        self._phase = "live"
        return self.state()

    # --- Commands ---

    def execute(self, line):
        """The fields of the reply to one command line."""
        try:
            request = json.loads(line)
            number, name = request.pop("id"), request.pop("cmd")
            command = self._commands[name]
        except (ValueError, KeyError, AttributeError, TypeError):
            return {"id": None, "ok": False, "code": EXIT_REFUSED, "error": "Bad command"}
        if self._failed and name != "state":
            return {"id": number, "ok": False, "code": EXIT_INVARIANT, "error": "Stopped after: " + self._failed}
        try:
            if any(type(value) is not int for value in request.values()):
                _refuse("Bad command arguments")
            return {"id": number, "ok": True, **command(**request)}
        except (HelperError, TypeError) as err:
            if name != "state":
                self._failed = str(err)
            return {"id": number, "ok": False, "code": getattr(err, "code", EXIT_REFUSED), "error": str(err),
                    **getattr(err, "fields", {})}


def add_arguments(parser):
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--build", required=True)


def run(args, emit, lines=None):
    profile = sc2mem.load_profile(args.build)
    if "resumeTurnMs" not in profile:
        raise HelperError(EXIT_REFUSED, "Resuming is not supported on SC2 build %s" % args.build)
    with sc2mem.open_sc2(args.pid, profile, writable=True) as sc2:
        resume = Resume(sc2, profile, emit)
        emit("ready", pid=args.pid)
        for line in lines or sys.stdin:
            emit("reply", **resume.execute(line))
    return {"status": "closed", "pid": args.pid}
