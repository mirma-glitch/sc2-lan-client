"""`waiting-window`: lets a player's SC2 show its own "Waiting for players" window.

SC2 wants to open it 4 s after the last turn, on every frame, but hides every dialog as soon as it
opens while the `-listen` value is set. Only the moment of opening counts. So: clear the value, wait
until the window is open, put the value back. The window then stays, counts down and closes by itself.

The value must never stay cleared: SC2 would not tell the API that the match has ended, and would go
on to its Battle.net login. It is therefore put back when the window is open, when the match moves or
ends, on any error, and after OPEN_SECONDS at the latest. If this process is killed in between, the
app starts it again with `--restore` and the value from the `clearing` event.

Reads, and one 4-byte write to running SC2 with its undo. SC2 is never suspended.
"""
import struct
import time

import sc2mem
from sc2mem import EXIT_INVARIANT, HelperError, unpack_u32

STATE_IN_GAME = 5
STILL_SECONDS = 0.15  # three game loops
OPEN_SECONDS = 1.0    # measured: 0.01 to 0.2 s
POLL_SECONDS = 0.001
STAY_SECONDS = 0.02   # a window that SC2 hides again is open for up to 2 ms
RESTORE_TRIES = 50


def _refuse(status, message, **fields):
    raise HelperError(EXIT_INVARIANT, message, status=status, **fields)


def known(value):
    """Small, with more than the two low bits set: 0x39 on this build."""
    return bool(value & ~3) and value < 0x400


class WaitingWindow:
    def __init__(self, sc2, profile):
        self._sc2, self._profile = sc2, profile
        self._listen = sc2.module_base + profile["rvaListenValue"]

    def value(self):
        return unpack_u32(self._sc2.read(self._listen, 4))

    def state(self):
        return self._sc2.u32(self._profile["rvaApiState"])

    def loop(self):
        return self._sc2.u32(self._profile["rvaNetGame"] + self._profile["offLoop"])

    def find(self):
        """Address of the window's flag byte. SC2 has the window from the match start on, hidden."""
        sc2, profile = self._sc2, self._profile
        ui = sc2.pointer(sc2.module_base + profile["rvaGameUi"])
        if not ui or sc2.pointer(ui) != sc2.module_base + profile["rvaGameUiType"]:
            _refuse("window_unknown", "SC2's game window was not found")
        window = sc2.pointer(ui + profile["offWaitingWindow"])
        if not window:
            _refuse("window_unknown", "SC2 has no waiting window")
        return window + profile["offWindowVisible"]

    def is_open(self, flag, clock=time.monotonic, sleep=time.sleep):
        """Open and staying so, not the moment before SC2 hides it."""
        start = clock()
        while self._sc2.read(flag, 1)[0] & 1:
            if clock() - start >= STAY_SECONDS:
                return True
            sleep(POLL_SECONDS)
        return False

    def _write(self, old, new):
        self._sc2.write_all([(self._listen, struct.pack("<I", new), struct.pack("<I", old))])

    def restore(self, value, sleep=time.sleep):
        """Puts `value` back if the field is cleared. Never overwrites anything else."""
        found = None
        for _ in range(RESTORE_TRIES):
            try:
                found = self.value()
                if found == value:
                    return
                if found == 0:
                    self._write(0, value)
                    continue
            except HelperError as err:
                error = err
            else:
                error = None
            sleep(POLL_SECONDS)
        if found == value:
            return
        raise HelperError(EXIT_INVARIANT, "The -listen value could not be put back (%s)" % (error or "found 0x%X" % found),
                          status="restore_failed", restored=False)

    def show(self, emit, clock=time.monotonic, sleep=time.sleep):
        if self.state() != STATE_IN_GAME:
            _refuse("not_playing", "This SC2 is not in a match")
        value = self.value()
        if not known(value):
            _refuse("listen_unknown", "Unexpected -listen value 0x%X" % value)
        flag = self.find()
        if self.is_open(flag, clock, sleep):
            return {"status": "open", "heldMs": 0}
        loop, start = self.loop(), clock()
        while clock() - start < STILL_SECONDS:
            if self.loop() != loop:
                return {"status": "moving", "heldMs": 0}
            sleep(POLL_SECONDS)
        emit("clearing", value=value)  # the app must know the value before it is gone

        status, start = "not_opened", clock()
        try:
            self._write(value, 0)
            while clock() - start < OPEN_SECONDS:
                if self.is_open(flag, clock, sleep):
                    status = "open"
                    break
                if self.loop() != loop or self.state() != STATE_IN_GAME:
                    status = "moving"
                    break
                sleep(POLL_SECONDS)
        finally:
            self.restore(value, sleep)
        return {"status": status, "heldMs": round((clock() - start) * 1000)}


def add_arguments(parser):
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--build", required=True)
    parser.add_argument("--restore", type=int, help="only put this value back, after a helper that was killed")


def run(args, emit):
    profile = sc2mem.load_profile(args.build)
    if args.restore is not None and not known(args.restore):
        raise HelperError(sc2mem.EXIT_REFUSED, "Invalid arguments: --restore")
    with sc2mem.open_sc2(args.pid, profile, writable=True) as sc2:
        window = WaitingWindow(sc2, profile)
        if args.restore is None:
            return {**window.show(emit), "restored": True}
        window.restore(args.restore)
        try:
            shown = window.is_open(window.find())
        except HelperError:
            shown = False
        return {"status": "open" if shown else "restored", "restored": True}
