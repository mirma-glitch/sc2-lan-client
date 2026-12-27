"""Tests for src/sc2/helper against fake memory. Started by test/pythonHelper.test.js."""
import contextlib
import io
import json
import os
import struct
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "src", "sc2", "helper"))

import guest_unlock  # noqa: E402
import main  # noqa: E402
import observer_attach  # noqa: E402
import resume_view  # noqa: E402
import observer_gate  # noqa: E402
import resume_match  # noqa: E402
import sc2mem  # noqa: E402
import turn_interval  # noqa: E402
import waiting_window  # noqa: E402
from sc2mem import HelperError  # noqa: E402

BASE = 0x7FF600000000
PROFILE = sc2mem.load_profile(98745)
KEY, KEY_AT = 0xBEEF, 0x33000000
FLAGS = ("rvaShadow", "rvaPrimary", "rvaAuthPrimary", "rvaAuthShadow")


def lcg(seed=20251224):
    while True:
        seed = (seed * 1103515245 + 12345) % 2**31
        yield seed


def make_table():
    numbers = lcg()
    return b"".join(struct.pack("<I", next(numbers)) for _ in range(4096))


TABLE_RAW = make_table()
TABLE = guest_unlock.parse_table(TABLE_RAW)


class FakeApi:
    """Stands in for sc2mem.Win32 and records what the helper does."""

    def __init__(self, image, cmdline="SC2_x64.exe -listen 127.0.0.1 -port 1", slot=6,
                 world=(0x0C01, 0x0C02), auth=(0x0103, 0x0104), suspend_status=0, fail_write=None):
        self.image, self.cmdline, self.suspend_status, self.fail_write = image, cmdline, suspend_status, fail_write
        self.calls, self.write_count, self.frozen = [], 0, False
        self.codecs = guest_unlock.CODECS[slot] if slot < 16 else guest_unlock.CODECS[6]
        self.key = KEY if slot in guest_unlock.KEYED_SLOTS else 0
        a, b = self.codecs
        self.mem = {
            BASE + PROFILE["rvaSwitch"]: struct.pack("<I", slot),
            BASE + PROFILE["rvaTable"]: TABLE_RAW,
            BASE + PROFILE["rvaShadow"]: a.encode(TABLE, world[0], 0x1111, self.key),
            BASE + PROFILE["rvaPrimary"]: b.encode(TABLE, world[1], 0x2222, self.key),
            BASE + PROFILE["rvaAuthPrimary"]: a.encode(TABLE, auth[0], 0x3333, self.key),
            BASE + PROFILE["rvaAuthShadow"]: b.encode(TABLE, auth[1], 0x4444, self.key),
        }
        if self.key:
            self.mem[BASE + PROFILE["rvaSlotKey%d" % slot]] = struct.pack("<Q", KEY_AT)
            self.mem[KEY_AT] = struct.pack("<H", KEY)

    def flags(self):
        raw = [self.mem[BASE + PROFILE[k]] for k in FLAGS]
        return [codec.decode(TABLE, r, self.key) for codec, r in zip(self.codecs * 2, raw)]

    def open(self, pid, writable):
        self.calls.append(("open", writable))
        return 1

    def close(self, handle):
        self.calls.append("close")

    def image_path(self, handle):
        return self.image

    def command_line(self, handle):
        return self.cmdline

    def module_base(self, handle):
        return BASE

    def read(self, handle, address, size):
        self.calls.append("read")
        data = self.mem[address]
        assert len(data) == size
        return data

    def write(self, handle, address, data):
        assert self.frozen, "write while SC2 is running"
        self.write_count += 1
        self.calls.append("write")
        if self.write_count == self.fail_write:
            raise HelperError(sc2mem.EXIT_WIN32, "WriteProcessMemory failed")
        self.mem[address] = data

    def suspend(self, handle):
        self.calls.append("suspend")
        self.frozen = self.suspend_status == 0
        return self.suspend_status

    def resume(self, handle):
        self.calls.append("resume")
        self.frozen = False


SESSION = 0x20000000
SESSION_PTR = BASE + PROFILE["rvaNetSession"]
TURN = SESSION + PROFILE["offTurnMs"]
DERIVED = BASE + PROFILE["rvaNetGame"] + PROFILE["offTurnFixed"]
BUFFER = BASE + PROFILE["rvaClientTurnBuffer"]


class FakeTurnApi(FakeApi):
    """SC2 creating its session after a few polls, then running match init."""

    def __init__(self, image, session_at=3, init_at=8, turn=62, race=None, bad_readback=False, derived=None, **kw):
        super().__init__(image, **kw)
        self.mem = {SESSION_PTR: bytes(8), DERIVED: bytes(4), BUFFER: bytes(4)}
        self.session_at, self.init_at, self.turn = session_at, init_at, turn
        self.race, self.bad_readback, self.derived = race, bad_readback, derived
        self.ticks, self.writes = 0, []

    def sleep(self, _):
        assert not self.frozen, "sleeping while SC2 is suspended"
        self.ticks += 1
        self.calls.append("sleep")
        if self.ticks == self.session_at:
            self.mem[SESSION_PTR] = struct.pack("<Q", SESSION)
            self.mem[TURN] = struct.pack("<I", self.turn)
        if self.ticks == self.init_at:
            self.match_init()

    def match_init(self):
        turn, = struct.unpack("<I", self.mem[TURN])
        self.mem[DERIVED] = struct.pack("<I", self.derived or turn_interval.expected_turn_fixed(turn))

    def suspend(self, handle):
        if self.race:  # match init wins the race between the last poll and the suspend
            self.match_init()
        return super().suspend(handle)

    def write(self, handle, address, data):
        super().write(handle, address, data)
        self.writes.append((address, struct.unpack("<I", data)[0]))
        if self.bad_readback and len(self.writes) == 1:
            self.mem[address] = struct.pack("<I", 99)


LATCH, CREATED = BASE + PROFILE["rvaStartLatch"], BASE + PROFILE["rvaLobbyCreated"]
PHASE = BASE + PROFILE["rvaLobbyState"]
READY_OWNER, READY_LIST = 0x30000000, 0x31000000


def u32(value):
    return struct.pack("<I", value)


class TimedApi(FakeTurnApi):
    """Runs `script[tick]` when SC2 has been polled that often. Ticks are 1 ms, by sleep or by read."""

    def __init__(self, image, script, turn=62, **kw):
        super().__init__(image, session_at=None, init_at=None, turn=turn, **kw)
        self.mem = {**FakeApi(image).mem, **self.mem}
        self.script, self.events = script, []
        self.mem[SESSION_PTR], self.mem[TURN] = struct.pack("<Q", SESSION), u32(turn)

    def sleep(self, _=0):
        assert not self.frozen, "sleeping while SC2 is suspended"
        self.ticks += 1
        action = self.script.pop(self.ticks, None)
        if action:
            action()

    def read(self, handle, address, size):
        if self.mem is None:
            raise HelperError(sc2mem.EXIT_WIN32, "ReadProcessMemory failed")
        return super().read(handle, address, size)

    def emit(self, name, **fields):
        self.events.append({"event": name, "tick": self.ticks, **fields})

    def names(self):
        return [e["event"] for e in self.events]


class GateApi(TimedApi):
    def __init__(self, image, roles=(0, 0, 1), **kw):
        super().__init__(image, {
            5: lambda: self.mem.update({CREATED: b"\1"}),
            20: lambda: self.ready(0, 2),
            60: lambda: self.ready(0, 1, 2),
        }, **kw)
        self.released_ready = None
        self.mem.update({CREATED: b"\0", LATCH: b"\0", PHASE: u32(0), BASE + PROFILE["rvaReadyList"]: struct.pack("<Q", READY_OWNER),
                         READY_OWNER + 0x10: struct.pack("<Q", READY_LIST), READY_OWNER + 0x18: struct.pack("<Q", READY_LIST + 32)})
        self.ready(0)
        for i in range(3):
            self.mem[PHASE + 0x20 + 0x988 * i] = u32(roles[i])

    def ready(self, *slots):
        self.mem[READY_LIST] = b"".join(b"\1\1" if i in slots else b"\0\0" for i in range(16))

    def write(self, handle, address, data):
        if READY_LIST <= address < READY_LIST + 32:
            assert self.frozen
            raw = bytearray(self.mem[READY_LIST])
            raw[address - READY_LIST] = data[0]
            self.mem[READY_LIST] = bytes(raw)
            self.writes.append((address, data[0]))
            return
        FakeApi.write(self, handle, address, data)
        self.writes.append((address, int.from_bytes(data, "little")))

    def resume(self, handle):
        super().resume(handle)
        if self.mem[LATCH] == b"\0" and CREATED in self.mem and self.mem[CREATED] == b"\1":
            self.released_ready = self.mem[READY_LIST].count(b"\1\1")
            self.script[self.ticks + 5] = lambda: (self.mem.update({PHASE: u32(1)}), self.match_init())


PEER = 0x32000000
ROLE = PEER + PROFILE["offPeerObserve"]
STATE, LISTEN = BASE + PROFILE["rvaApiState"], BASE + PROFILE["rvaListenValue"]
RENDER = BASE + PROFILE["rvaGameStateRender"]


class ObserverApi(TimedApi):
    def __init__(self, image, listen=0x39, script=None, **kw):
        super().__init__(image, {
            10: lambda: self.mem.update({SESSION + PROFILE["offLocalPeer"]: struct.pack("<Q", PEER)}),
            50: lambda: (self.match_init(), self.mem.update({STATE: u32(5), LATCH: b"\1", PHASE: u32(4)})),
            9000: self.exit_process,
            **(script or {}),
        }, **kw)
        self.mem.update({SESSION + PROFILE["offLocalPeer"]: bytes(8), PEER + PROFILE["offPeerState"]: u32(0), ROLE: u32(0),
                         STATE: u32(3), LISTEN: u32(listen), LATCH: b"\0", RENDER: b"\0", PHASE: u32(0)})

    def exit_process(self):
        self.mem = None

    def write(self, handle, address, data):
        frozen, self.frozen = self.frozen, True  # the role and view writes go to running SC2
        try:
            FakeApi.write(self, handle, address, data)
        finally:
            self.frozen = frozen
        self.writes.append((address, int.from_bytes(data, "little")))

    def clock(self):
        if not self.frozen and "role" not in self.names():
            self.sleep()  # the tight loop does not sleep
        return self.ticks * 0.001

    def slow(self, seconds):
        for _ in range(max(1, round(seconds * 1000))):
            self.sleep()


UI, WINDOW = 0x40000000, 0x41000000
FLAG = WINDOW + PROFILE["offWindowVisible"]
LOOP = BASE + PROFILE["rvaNetGame"] + PROFILE["offLoop"]


class WindowApi(FakeApi):
    """A match that stands still at loop 500. SC2 tries to open its window all the time and hides it while -listen is set."""

    def __init__(self, image, opens_after=0.05, script=lambda api: None, **kw):
        super().__init__(image, **kw)
        self.mem = {LISTEN: u32(0x39), STATE: u32(5), LOOP: u32(500), FLAG: b"\x02",
                    BASE + PROFILE["rvaGameUi"]: struct.pack("<Q", UI), UI: struct.pack("<Q", BASE + PROFILE["rvaGameUiType"]),
                    UI + PROFILE["offWaitingWindow"]: struct.pack("<Q", WINDOW)}
        self.opens_after, self.script = opens_after, script
        self.now, self.cleared_at, self.cleared_for = 0.0, None, 0
        self.writes, self.events, self.break_reads = [], [], False

    @property
    def cleared(self):
        return self.mem[LISTEN] == u32(0)

    def emit(self, name, **fields):
        self.events.append({"event": name, **fields, "writes": len(self.writes)})

    def sleep(self, seconds):
        self.now += seconds
        self.script(self)
        if self.cleared and self.opens_after is not None and self.now - self.cleared_at >= self.opens_after:
            self.mem[FLAG] = b"\x03"

    def read(self, handle, address, size):
        if self.break_reads and self.cleared and address == FLAG:
            raise HelperError(sc2mem.EXIT_WIN32, "ReadProcessMemory failed")
        return super().read(handle, address, size)

    def write(self, handle, address, data):
        self.frozen = True
        try:
            super().write(handle, address, data)
        finally:
            self.frozen = False
        self.writes.append((address, int.from_bytes(data, "little")))
        if self.cleared:
            self.cleared_at = self.now
        else:
            self.cleared_for = self.now - self.cleared_at if self.cleared_at is not None else 0


class HelperTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.image = os.path.join(tmp.name, "SC2_x64.exe")
        with open(self.image, "wb") as f:
            f.write(b"fake game")
        self.profile = {**PROFILE, "sha256": sc2mem.sha256_file(self.image)}

    def unlock(self, api, dry_run=False, profile=None):
        with sc2mem.open_sc2(42, profile or self.profile, writable=not dry_run, api=api) as sc2:
            return guest_unlock.unlock(sc2, self.profile, dry_run)

    def assert_refused(self, code, api, **kw):
        before = dict(api.mem)
        with self.assertRaises(HelperError) as ctx:
            self.unlock(api, **kw)
        self.assertEqual(ctx.exception.code, code)
        self.assertEqual(api.mem, before, "memory must be unchanged")
        self.assertFalse(api.frozen, "SC2 must be running again")
        self.assertEqual(api.calls[-1], "close")
        return ctx.exception

    def test_codecs_match_csharp_vectors(self):
        # codec_vectors.json was produced by the retired GuestInputUnlock.exe with the same table.
        with open(os.path.join(HERE, "codec_vectors.json")) as f:
            rows = json.load(f)
        self.assertEqual(len(rows), 100)
        codec_a, codec_b = guest_unlock.CODECS[6]
        for a, b, *expected in rows:
            raw = struct.pack("<HH", a, b)
            self.assertEqual(expected, [
                *codec_a.decode(TABLE, raw), *struct.unpack("<HH", codec_a.encode(TABLE, a, b)),
                *codec_b.decode(TABLE, raw), *struct.unpack("<HH", codec_b.encode(TABLE, a, b))])

    def test_all_slot_codecs_match_sc2_vectors(self):
        # slot_vectors.json: [slot, key, lo, hi, decode A, encode A, decode B, encode B], computed from
        # formulas lifted out of SC2's own 64 codec functions, not from guest_unlock.py.
        with open(os.path.join(HERE, "slot_vectors.json")) as f:
            rows = json.load(f)
        self.assertEqual({r[0] for r in rows}, set(range(16)))
        for slot, key, a, b, *expected in rows:
            raw, got = struct.pack("<HH", a, b), []
            for codec in guest_unlock.CODECS[slot]:
                got += [*codec.decode(TABLE, raw, key), *struct.unpack("<HH", codec.encode(TABLE, a, b, key))]
            self.assertEqual(expected, got, "slot %d" % slot)

    def test_every_slot_unlocks_and_changes_only_the_two_bits(self):
        for slot in range(16):
            with self.subTest(slot=slot):
                api = FakeApi(self.image, slot=slot)
                dry = self.unlock(api, dry_run=True)
                self.assertEqual((dry["status"], dry["slot"], dry["bytesWritten"]), ("verified_locked", slot, 0))
                self.assertEqual(dry["keyStatus"], "ok" if slot in (2, 5, 8, 11, 14) else "not_used")
                self.assertEqual(self.unlock(api)["bytesWritten"], 16)
                self.assertEqual(api.flags(), [(0x0801, 0x1111), (0x0802, 0x2222), (0x0143, 0x3333), (0x0144, 0x4444)])
                self.assertEqual(self.unlock(api)["status"], "already_unlocked")

    def test_slot_5_key_that_cannot_be_read_is_refused_and_reported(self):
        pointer = BASE + PROFILE["rvaSlotKey5"]
        api = FakeApi(self.image, slot=5)
        api.mem[pointer] = bytes(8)
        err = self.assert_refused(2, api)
        self.assertEqual((err.fields["status"], err.fields["slot"], err.fields["keyStatus"]), ("slot_not_ready", 5, "null_pointer"))

        class NoKey(FakeApi):
            def read(self, handle, address, size):
                if address == KEY_AT:
                    raise HelperError(sc2mem.EXIT_WIN32, "ReadProcessMemory failed")
                return super().read(handle, address, size)

        err = self.assert_refused(5, NoKey(self.image, slot=5))
        self.assertEqual((err.fields["status"], err.fields["slot"], err.fields["keyStatus"]), ("key_unreadable", 5, "unreadable"))

    def test_unlock_changes_only_the_two_bits(self):
        api = FakeApi(self.image)
        res = self.unlock(api)
        self.assertEqual((res["status"], res["bytesWritten"], res["slot"]), ("unlocked", 16, 6))
        self.assertEqual(api.flags(), [(0x0801, 0x1111), (0x0802, 0x2222), (0x0143, 0x3333), (0x0144, 0x4444)])
        self.assertEqual((res["shadowLo"], res["authShadowLo"]), ("0x0801", "0x0144"))
        self.assertEqual(api.calls[-6:], ["write"] * 4 + ["resume", "close"])
        self.assertEqual(self.unlock(api)["status"], "already_unlocked")

    def test_unlock_writes_only_the_pair_that_needs_it(self):
        self.assertEqual(self.unlock(FakeApi(self.image, world=(1, 2)))["bytesWritten"], 8)
        self.assertEqual(self.unlock(FakeApi(self.image, auth=(0x40, 0x41)))["bytesWritten"], 8)

    def test_dry_run_never_writes_or_suspends(self):
        for world, auth, status in (((0x400, 0x400), (0, 0), "verified_locked"), ((0, 0), (0x40, 0x40), "already_unlocked")):
            api = FakeApi(self.image, world=world, auth=auth)
            res = self.unlock(api, dry_run=True)
            self.assertEqual((res["status"], res["bytesWritten"]), (status, 0))
            self.assertIn(("open", False), api.calls)
            self.assertNotIn("write", api.calls)
            self.assertNotIn("suspend", api.calls)

    def test_refuses_wrong_process(self):
        for api in (FakeApi(self.image.replace("SC2_x64", "notepad")), FakeApi(self.image, cmdline="SC2_x64.exe")):
            self.assertIn("Safety check failed", str(self.assert_refused(1, api)))
            self.assertNotIn("read", api.calls)

    def test_refuses_hash_mismatch_before_reading_or_writing(self):
        api = FakeApi(self.image)
        err = self.assert_refused(4, api, profile=PROFILE)
        self.assertEqual(err.fields["status"], "hash_mismatch")
        self.assertEqual(err.fields["actualSha256"], self.profile["sha256"])
        self.assertNotIn("read", api.calls)

    def test_refuses_slot_and_invariant_mismatch(self):
        err = self.assert_refused(2, FakeApi(self.image, slot=16))
        self.assertEqual((err.fields["status"], err.fields["slot"], err.fields["slotCount"]), ("unsupported_slot", 16, 16))
        starting = FakeApi(self.image, slot=0)
        starting.mem[BASE + PROFILE["rvaTable"]] = bytes(4096 * 4)
        self.assertEqual(self.assert_refused(2, starting).fields["status"], "slot_not_ready")
        err = self.assert_refused(3, FakeApi(self.image, world=(0x400, 0), slot=5))
        self.assertEqual((err.fields["status"], err.fields["slot"], err.fields["keyStatus"]), ("flag_mismatch", 5, "ok"))
        self.assert_refused(3, FakeApi(self.image, auth=(0, 0x40)))

    def test_refuses_to_write_when_suspend_fails(self):
        api = FakeApi(self.image, suspend_status=-0x3FFFFFDE)
        self.assertIn("0xC0000022", str(self.assert_refused(5, api)))
        self.assertNotIn("write", api.calls)

    def test_failed_write_is_rolled_back(self):
        for n in range(1, 5):
            err = self.assert_refused(5, FakeApi(self.image, fail_write=n))
            self.assertTrue(err.fields["rolledBack"])

    def turn(self, api, turn_ms=150, profile=None):
        events = []
        with sc2mem.open_sc2(42, profile or self.profile, writable=True, api=api) as sc2:
            res = turn_interval.apply(sc2, self.profile, turn_ms, lambda name, **_: events.append(name),
                                      clock=lambda: api.ticks * 0.005, sleep=api.sleep)
        return res, events

    def assert_turn_refused(self, status, api, writes=(), **kw):
        with self.assertRaises(HelperError) as ctx:
            self.turn(api, **kw)
        self.assertEqual(ctx.exception.fields.get("status"), status)
        self.assertEqual(api.writes, list(writes))
        self.assertFalse(api.frozen, "SC2 must be running again")
        self.assertEqual(api.calls[-1], "close")

    def test_turn_interval_writes_once_and_suspends_per_write(self):
        for turn_ms, derived in ((100, 413), (150, 618)):
            api = FakeTurnApi(self.image)
            res, events = self.turn(api, turn_ms)
            self.assertEqual((res["status"], res["turnMs"], res["turnFixed"]), ("verified", turn_ms, derived))
            self.assertEqual(events, ["armed", "written"])
            self.assertEqual(api.writes, [(TURN, turn_ms), *([(BUFFER, 1024)] if turn_ms == 150 else [])])
            self.assertEqual(res.get("smoothing"), {"ok": True, "value": 1024} if turn_ms == 150 else None)
            self.assertEqual((api.calls.count("suspend"), api.calls.count("resume")), (len(api.writes),) * 2)
            self.assertGreaterEqual(api.calls[:api.calls.index("suspend")].count("sleep"), 3, "polls run unsuspended")
        self.assertEqual(turn_interval.expected_turn_fixed(62), 258)

    def test_smoothing_failure_never_fails_the_match(self):
        def smoothing(api, writes, helper_profile=None):
            self.profile, saved = helper_profile or self.profile, self.profile
            try:
                res, _ = self.turn(api)
            finally:
                self.profile = saved
            self.assertEqual((res["status"], res["turnFixed"]), ("verified", 618))
            self.assertEqual([w for w in api.writes if w[0] == BUFFER], writes)
            self.assertFalse(api.frozen)
            return res["smoothing"]

        class Api(FakeTurnApi):
            """The first write to ClientTurnBuffer fails, or does not stay."""
            broken = None

            def write(self, handle, address, data):
                if address == BUFFER and self.broken:
                    broken, self.broken = self.broken, None
                    if broken == "error":
                        raise HelperError(sc2mem.EXIT_WIN32, "WriteProcessMemory failed")
                    super().write(handle, address, data)
                    self.mem[address] = u32(99)
                    return
                super().write(handle, address, data)

        api = Api(self.image)
        api.broken = "error"
        self.assertRegex(smoothing(api, [(BUFFER, 0)])["error"], "WriteProcessMemory")
        api = Api(self.image)
        api.broken = "readback"
        self.assertRegex(smoothing(api, [(BUFFER, 1024), (BUFFER, 0)])["error"], "reads 99")
        api = Api(self.image)
        api.mem[BUFFER] = u32(2048)  # not SC2's default: leave it alone
        self.assertRegex(smoothing(api, [])["error"], "2048")
        api = Api(self.image)
        api.mem[BUFFER] = u32(1024)
        self.assertTrue(smoothing(api, [])["ok"])
        other_build = {k: v for k, v in self.profile.items() if k != "rvaClientTurnBuffer"}
        self.assertRegex(smoothing(Api(self.image), [], other_build)["error"], "No ClientTurnBuffer")

    def test_smoothing_is_for_150_ms_only(self):
        for turn_ms, writes in ((62, []), (100, []), (150, [(BUFFER, 1024)])):
            api = TimedApi(self.image, {})
            with sc2mem.open_sc2(42, self.profile, writable=True, api=api) as sc2:
                res = turn_interval.smooth_pacing(sc2, self.profile, turn_ms)
            self.assertEqual((api.writes, "smoothing" in res), (writes, bool(writes)))

    def test_turn_interval_never_writes_outside_the_window(self):
        self.assert_turn_refused("window_missed", FakeTurnApi(self.image, race=True))
        self.assert_turn_refused("window_missed", FakeTurnApi(self.image, turn=50))  # not the default
        late = FakeTurnApi(self.image)
        late.mem[DERIVED] = struct.pack("<I", 258)
        self.assert_turn_refused("window_missed", late)
        self.assert_turn_refused("timeout", FakeTurnApi(self.image, session_at=10**9, init_at=10**9))
        self.assert_turn_refused("hash_mismatch", FakeTurnApi(self.image), profile=PROFILE)
        self.assert_turn_refused(None, FakeTurnApi(self.image, suspend_status=-1))

    def test_turn_interval_rejects_bad_readback_and_wrong_derived_value(self):
        self.assert_turn_refused("readback_mismatch", FakeTurnApi(self.image, bad_readback=True),
                                 writes=[(TURN, 150), (TURN, 62)])
        self.assert_turn_refused("verify_failed", FakeTurnApi(self.image, derived=258), writes=[(TURN, 150)])

    def test_turn_interval_dry_run_only_reads(self):
        api = FakeTurnApi(self.image)
        for _ in range(3):
            api.sleep(0)
        with sc2mem.open_sc2(42, self.profile, writable=False, api=api) as sc2:
            res = turn_interval.inspect(sc2, self.profile)
        self.assertEqual((res["turnMs"], res["turnFixed"], res["bytesWritten"]), (62, 0, 0))
        self.assertNotIn("suspend", api.calls)
        self.assertEqual(api.writes, [])

    def gate(self, api, turn_ms=62):
        with sc2mem.open_sc2(42, self.profile, writable=True, api=api) as sc2:
            return observer_gate.gate(sc2, self.profile, turn_ms, api.emit, clock=lambda: api.ticks * 0.002, sleep=api.sleep)

    def test_gate_holds_until_three_are_ready_and_starts_with_two(self):
        for turn_ms, fixed in ((62, 258), (150, 618)):
            api = GateApi(self.image)
            res = self.gate(api, turn_ms)
            self.assertEqual((res["status"], res["observerSlot"], res["turnMs"], res["turnFixed"]), ("started", 2, turn_ms, fixed))
            self.assertEqual([n for n in api.names() if n != "written"], ["armed", "held", "released"])
            self.assertEqual([w for w in api.writes if w[0] == BUFFER], [(BUFFER, 1024)] if turn_ms == 150 else [])
            self.assertEqual([w for w in api.writes if w[0] not in (TURN, BUFFER)], [(LATCH, 1), (READY_LIST + 5, 0), (LATCH, 0)])
            self.assertEqual([w for w in api.writes if w[0] == TURN], [] if turn_ms == 62 else [(TURN, turn_ms)])
            self.assertEqual(api.released_ready, 2, "the engine must see exactly two ready members")
            held, released = (next(e["tick"] for e in api.events if e["event"] == n) for n in ("held", "released"))
            self.assertTrue(5 <= held < 20 and released >= 60 + 150, "held before anyone joined, released once settled")

    def test_gate_refuses_wrong_roles_late_holds_and_silence(self):
        def refused(status, api, writes):
            with self.assertRaises(HelperError) as ctx:
                self.gate(api)
            self.assertEqual((ctx.exception.fields.get("status"), api.writes, api.frozen), (status, writes, False))

        for roles in ((0, 0, 0), (0, 1, 0), (0, 0, 2)):
            refused("unexpected_roles", GateApi(self.image, roles=roles), [(LATCH, 1)])
        late = GateApi(self.image)
        late.mem[CREATED] = b"\1"
        refused("hold_missed", late, [])
        alone = GateApi(self.image)
        del alone.script[60]
        refused("timeout", alone, [(LATCH, 1)])

    def observe(self, api, turn_ms=62):
        with sc2mem.open_sc2(42, self.profile, writable=True, api=api) as sc2:
            return observer_attach.observe(sc2, self.profile, turn_ms, api.emit, clock=api.clock, sleep=api.slow)

    def test_observer_writes_in_order_and_stays_until_exit(self):
        for turn_ms in (62, 150):
            api = ObserverApi(self.image)
            self.assertEqual(self.observe(api, turn_ms)["status"], "exited")
            self.assertEqual([n for n in api.names() if n != "written"], ["armed", "role", "turn", "attached", "unlock"])
            self.assertNotIn(BUFFER, [a for a, _ in api.writes], "pacing is for the players only")
            order = [w for w in api.writes if w[0] in (ROLE, STATE, LISTEN, TURN)]
            self.assertEqual(order, [(ROLE, 1), *([(TURN, 150)] if turn_ms == 150 else []), (STATE, 3), (LISTEN, 0)])
            unlock = api.events[-1]
            self.assertEqual((unlock["ok"], unlock["status"], unlock["bytesWritten"]), (True, "unlocked", 16))
            self.assertGreaterEqual(unlock["tick"], 1550)
            self.assertTrue(next(e for e in api.events if e["event"] == "attached")["sound"])

    def test_observer_watchdog_puts_back_known_values_only(self):
        api = ObserverApi(self.image, script={3000: lambda: api.mem.update({STATE: u32(5)}), 4000: lambda: api.mem.update({LISTEN: u32(0x39)})})
        self.observe(api)
        self.assertEqual([e["what"] for e in api.events if e["event"] == "rewritten"], ["state", "listen"])
        for change in ({STATE: u32(8)}, {LISTEN: u32(7)}):
            api = ObserverApi(self.image, script={3000: lambda c=change: api.mem.update(c)})
            with self.assertRaises(HelperError) as ctx:
                self.observe(api)
            self.assertEqual(ctx.exception.fields["status"], "view_closed")
            self.assertGreaterEqual(api.ticks, 3000)
            self.assertEqual([w for w in api.writes if w[0] in (STATE, LISTEN)], [(STATE, 3), (LISTEN, 0)], "nothing written after the change")

    def test_observer_ends_when_the_user_leaves_the_match(self):
        api = ObserverApi(self.image, script={3000: lambda: api.mem.update({PHASE: u32(0)})})
        self.assertEqual(self.observe(api)["status"], "left")
        self.assertLess(api.ticks, 3500)

    def test_observer_failures(self):
        api = ObserverApi(self.image, listen=0x5000)  # unknown -listen value: keep it, use the render flag
        self.observe(api)
        self.assertIn((RENDER, 1), api.writes)
        self.assertNotIn(LISTEN, [a for a, _ in api.writes])
        self.assertFalse(next(e for e in api.events if e["event"] == "attached")["sound"])

        api = ObserverApi(self.image)
        api.mem[PEER + PROFILE["offPeerState"]] = u32(3)
        with self.assertRaises(HelperError) as ctx:
            self.observe(api)
        self.assertEqual((ctx.exception.fields["status"], api.writes), ("role_missed", []))

        api = ObserverApi(self.image, derived=413)  # the match started with another turn length
        with self.assertRaises(HelperError) as ctx:
            self.observe(api)
        self.assertEqual(ctx.exception.fields["status"], "verify_failed")
        self.assertNotIn("turn", api.names())

    def test_waiting_window_clears_only_until_it_is_open(self):
        for opens_after in (0, 0.2):
            api = WindowApi(self.image, opens_after=opens_after)
            res = self.window(api)
            self.assertEqual((res["status"], api.writes), ("open", [(LISTEN, 0), (LISTEN, 0x39)]))
            self.assertEqual(api.events, [{"event": "clearing", "value": 0x39, "writes": 0}], "announced before it is gone")
            self.assertLess(api.cleared_for, opens_after + 0.04)
            self.assertNotIn("suspend", api.calls)

    def test_waiting_window_never_leaves_the_value_cleared(self):
        cases = {
            "not_opened": {"opens_after": None},
            "moving": {"opens_after": None, "script": lambda api: api.cleared and api.mem.update({LOOP: u32(501)})},
        }
        for status, kw in cases.items():
            api = WindowApi(self.image, **kw)
            self.assertEqual((self.window(api)["status"], api.mem[LISTEN]), (status, u32(0x39)))
            self.assertLessEqual(api.cleared_for, 1.01)
        ended = WindowApi(self.image, opens_after=None, script=lambda api: api.cleared and api.mem.update({STATE: u32(8)}))
        self.assertEqual((self.window(ended)["status"], ended.mem[LISTEN]), ("moving", u32(0x39)))
        self.assertLess(ended.cleared_for, 0.01, "the match is ending")

        for fail_write in (1, 2, 3):  # a write that fails, also the one that puts it back
            api = WindowApi(self.image, fail_write=fail_write)
            try:
                self.window(api)
            except HelperError:
                pass
            self.assertEqual(api.mem[LISTEN], u32(0x39), fail_write)

        api = WindowApi(self.image)
        api.break_reads = True  # any error while it is cleared
        with self.assertRaises(HelperError):
            self.window(api)
        self.assertEqual(api.mem[LISTEN], u32(0x39))

    def test_waiting_window_touches_nothing_unless_the_match_stands_still(self):
        def broken(change):
            api = WindowApi(self.image)
            api.mem.update(change)
            return api
        running = WindowApi(self.image, script=lambda api: api.mem.update({LOOP: u32(500 + int(api.now * 22))}))
        self.assertEqual((self.window(running)["status"], running.writes), ("moving", []))
        shown = broken({FLAG: b"\x01"})
        self.assertEqual((self.window(shown)["status"], shown.writes), ("open", []))
        for status, change in (("not_playing", {STATE: u32(8)}), ("listen_unknown", {LISTEN: u32(0)}), ("listen_unknown", {LISTEN: u32(0x5000)}),
                               ("window_unknown", {UI: struct.pack("<Q", 0x99)}), ("window_unknown", {UI + 0xD40: bytes(8)})):
            api = broken(change)
            with self.assertRaises(HelperError) as ctx:
                self.window(api)
            self.assertEqual((ctx.exception.fields["status"], api.writes), (status, []))

    def test_waiting_window_is_not_fooled_by_the_moment_before_sc2_hides_it(self):
        def flash(api):  # 2 ms open, 5 ms hidden, whatever -listen is
            api.mem[FLAG] = b"\x03" if round(api.now * 1000) % 7 < 2 else b"\x02"
        api = WindowApi(self.image, opens_after=None, script=flash)
        api.mem[FLAG] = b"\x03"
        self.assertEqual((self.window(api)["status"], api.mem[LISTEN]), ("not_opened", u32(0x39)))
        self.assertEqual(api.writes, [(LISTEN, 0), (LISTEN, 0x39)])

    def test_waiting_window_restore_after_a_killed_helper(self):
        for found, writes in ((0, [(LISTEN, 0x39)]), (0x39, [])):
            api = WindowApi(self.image)
            api.mem[LISTEN] = u32(found)
            with sc2mem.open_sc2(42, self.profile, writable=True, api=api) as sc2:
                waiting_window.WaitingWindow(sc2, self.profile).restore(0x39, api.sleep)
            self.assertEqual(api.writes, writes)
        api = WindowApi(self.image)
        api.mem[LISTEN] = u32(0x77)  # not ours: leave it
        with sc2mem.open_sc2(42, self.profile, writable=True, api=api) as sc2, self.assertRaises(HelperError) as ctx:
            waiting_window.WaitingWindow(sc2, self.profile).restore(0x39, api.sleep)
        self.assertEqual((ctx.exception.fields["status"], api.writes), ("restore_failed", []))

    def window(self, api):
        with sc2mem.open_sc2(42, self.profile, writable=True, api=api) as sc2:
            return waiting_window.WaitingWindow(sc2, self.profile).show(api.emit, clock=lambda: api.now, sleep=api.sleep)

    def cli(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = main.main(list(argv))
        line, = out.getvalue().splitlines()
        return code, json.loads(line)

    def test_cli_contract(self):
        code, res = self.cli("probe")
        self.assertEqual((code, res["type"], res["ok"], res["probe"]), (0, "result", True, True))
        for argv in ((), ("nope",), ("guest-unlock",), ("guest-unlock", "--pid", "x", "--build", "98745"),
                     ("guest-unlock", "--pid", "1", "--build", "98745", "--rva-table", "0x1"),
                     ("turn-interval", "--pid", "1", "--build", "98745", "--turn-ms", "125"),
                     ("turn-interval", "--pid", "1", "--build", "98745", "--turn-ms", "62"),
                     ("observer-gate", "--pid", "1", "--build", "98745"),
                     ("waiting-window", "--pid", "1", "--build", "98745", "--restore", "0"),
                     ("observer-attach", "--pid", "1", "--build", "98745", "--turn-ms", "50")):
            code, res = self.cli(*argv)
            self.assertEqual((code, res["ok"], res["code"]), (1, False, 1), argv)
        code, res = self.cli("guest-unlock", "--pid", "1", "--build", "11111")
        self.assertEqual((code, res["status"]), (1, "unsupported_build"))

    def test_real_win32_layer_on_this_process(self):
        # Real OpenProcess, image path, PEB command line, module base, read and write; no SC2 involved.
        import ctypes
        api = sc2mem.Win32()
        handle = api.open(os.getpid(), True)
        try:
            self.assertEqual(os.path.basename(api.image_path(handle)).lower(), "python.exe")
            self.assertIn("helper_tests.py", api.command_line(handle))
            self.assertEqual(api.read(handle, api.module_base(handle), 2), b"MZ")
            buf = ctypes.create_string_buffer(b"old!", 4)
            api.write(handle, ctypes.addressof(buf), b"new!")
            self.assertEqual(buf.raw, b"new!")
            with self.assertRaises(HelperError):
                api.read(handle, 0x10, 4)
        finally:
            api.close(handle)
        with self.assertRaises(HelperError) as ctx:
            guest_unlock.run(type("Args", (), {"pid": os.getpid(), "build": "98745", "dry_run": True}), None)
        self.assertIn("not SC2_x64.exe", str(ctx.exception))


GAME = BASE + PROFILE["rvaNetGame"]
REALTIME = BASE + PROFILE["rvaActiveRealtime"]
API_STATE = BASE + PROFILE["rvaApiState"]
LISTEN = BASE + PROFILE["rvaListenValue"]
CHECK_KEYS = ("offLoop", "offLoopBudget", "offLoopUnits", "offReplayCheck13750", "offReplayCheck13758",
              "offReplayCheck13764", "offReplayCheck1376C", "offTakeoverLoop")


class FakeResumeApi(FakeApi):
    """SC2 with a replay loaded, standing at loop 0. `ignore`: an address where writes do nothing."""

    def __init__(self, image, ignore=None, **kw):
        super().__init__(image, **kw)
        self.ignore = ignore
        self.mem = {SESSION_PTR: struct.pack("<Q", SESSION), TURN: struct.pack("<I", 62),
                    SESSION + PROFILE["offTurnTimer"]: b"\0", BUFFER: bytes(4), REALTIME: b"\0"}
        for key, value in (("offLoop", 0), ("offLoopBudget", 0), ("offLoopUnits", 182), ("offTurnFixed", 258),
                           ("offReplayActive", 1), ("offTakeoverDone", 0), ("offReplayCheck13750", 0),
                           ("offReplayCheck13758", 0), ("offReplayCheck13764", 0xFFFFFFFF),
                           ("offReplayCheck1376C", 0), ("offTakeoverLoop", 0xFFFFFFFF)):
            self.set(key, value)

    def set(self, key, value):
        self.mem[GAME + PROFILE[key]] = struct.pack("<I", value)

    def get(self, key):
        return struct.unpack("<I", self.mem[GAME + PROFILE[key]])[0]

    def write(self, handle, address, data):
        kept = self.mem.get(address)
        super().write(handle, address, data)
        if address == self.ignore:
            self.mem[address] = kept

    def take_over(self):
        self.set("offReplayActive", 0)
        self.set("offTakeoverDone", 1)


class ResumeMatchTest(unittest.TestCase):
    setUp = HelperTest.setUp

    @contextlib.contextmanager
    def resume(self, sleep=lambda _: None, **kw):
        api = FakeResumeApi(self.image, **kw)
        clock = iter(range(0, 100000))
        with sc2mem.open_sc2(1, self.profile, True, api) as sc2:
            yield api, resume_match.Resume(sc2, self.profile, clock=lambda: next(clock), sleep=lambda s: sleep(api))

    def ask(self, resume, cmd, **args):
        return resume.execute(json.dumps({"id": 1, "cmd": cmd, **args}))

    def test_whole_sequence(self):
        with self.resume() as (api, r):
            self.assertTrue(self.ask(r, "arm")["ok"])
            self.assertEqual(api.get("offTurnFixed"), 182)
            api.set("offLoop", 9)
            on = self.ask(r, "bulk-on", loops=128)
            self.assertEqual((on["perTurn"], on["buffer"], on["realtime"]), (182 * 128, -65536, 1))
            api.set("offLoop", 9 + 128)
            self.assertTrue(self.ask(r, "wait-stop", loop=9 + 128)["ok"])
            off = self.ask(r, "bulk-off")
            self.assertEqual((off["perTurn"], off["buffer"], off["realtime"]), (182, 0, 0))
            api.take_over()
            live = self.ask(r, "live", turnMs=65)
            self.assertEqual((live["perTurn"], live["buffer"], live["realtime"]), (265, 512, 0))
            self.assertEqual((api.mem[TURN], api.mem[SESSION + PROFILE["offTurnTimer"]]), (struct.pack("<I", 65), b"\1"))
            self.assertEqual(self.ask(r, "go")["realtime"], 1)
            self.assertFalse(self.ask(r, "go")["ok"])  # only once
            self.assertFalse(api.frozen)

    def test_units_and_buffers_match_the_measured_ones(self):
        self.assertEqual({ms: resume_match.units_per_turn(ms) for ms in PROFILE["resumeTurnMs"]},
                         {65: 265, 78: 318, 91: 371, 143: 583})
        self.assertEqual(sorted(resume_match.PLAYER_TURN_BUFFER), PROFILE["resumeTurnMs"])

    def test_each_of_the_8_checks_blocks_every_write(self):
        bad = {"offLoop": 0xFFFFFFF0, "offLoopBudget": 5, "offLoopUnits": 256, "offReplayCheck13764": 0, "offTakeoverLoop": 7}
        self.assertEqual(len(CHECK_KEYS), 8)
        to_playback = ("arm",)
        cases = {
            "arm": ((), {}), "bulk-on": (to_playback, {"loops": 128}),
            "bulk-off": (("arm", "bulk-on"), {}), "live": (to_playback, {"turnMs": 91}), "go": (("arm", "live"), {}),
        }
        for command, (before, args) in cases.items():
            for key in CHECK_KEYS:
                with self.subTest(command=command, check=key), self.resume() as (api, r):
                    for step in before:
                        if step == "live":
                            api.take_over()
                        self.assertTrue(self.ask(r, step, **cases[step][1])["ok"])
                    if command == "live":
                        api.take_over()
                    writes = api.write_count
                    api.set(key, bad.get(key, 1))
                    reply = self.ask(r, command, **args)
                    self.assertFalse(reply["ok"])
                    self.assertEqual(api.write_count, writes)
                    self.assertFalse(api.frozen)

    def test_arm_waits_for_the_replay_flag_but_not_past_the_first_turn(self):
        def load(api):
            api.set("offReplayActive", 1)
        with self.resume(sleep=load) as (api, r):
            api.set("offReplayActive", 0)
            self.assertTrue(self.ask(r, "arm")["ok"])
        with self.resume() as (api, r):
            api.set("offReplayActive", 0)
            api.set("offLoop", 1)
            self.assertFalse(self.ask(r, "arm")["ok"])
            self.assertEqual(api.write_count, 0)
        with self.resume() as (api, r):  # never loads
            api.set("offTurnFixed", 0)
            self.assertIn("did not load", self.ask(r, "arm")["error"])

    def test_live_only_after_the_takeover_and_bulk_only_before(self):
        with self.resume() as (api, r):
            self.ask(r, "arm")
            self.assertFalse(self.ask(r, "live", turnMs=91)["ok"])
        with self.resume() as (api, r):
            self.ask(r, "arm")
            api.take_over()
            self.assertFalse(self.ask(r, "bulk-on", loops=128)["ok"])
            self.assertEqual(api.write_count, 1)

    def test_a_write_that_does_not_stay_is_undone_and_ends_everything(self):
        with self.resume(ignore=BUFFER) as (api, r):
            self.ask(r, "arm")
            self.assertIn("did not stay", self.ask(r, "bulk-on", loops=128)["error"])
            self.assertEqual((api.get("offTurnFixed"), api.mem[REALTIME]), (182, b"\0"))
            self.assertIn("Stopped after", self.ask(r, "bulk-on", loops=128)["error"])
            self.assertTrue(self.ask(r, "state")["ok"])

    def test_failed_write_is_rolled_back(self):
        with self.resume(fail_write=3) as (api, r):
            self.ask(r, "arm")
            self.assertFalse(self.ask(r, "bulk-on", loops=128)["ok"])
            self.assertEqual((api.get("offTurnFixed"), api.mem[BUFFER], api.mem[REALTIME]), (182, bytes(4), b"\0"))
            self.assertFalse(api.frozen)

    def test_wait_stop_reports_a_stall_and_an_overshoot(self):
        for loop in (100, 300):
            with self.resume() as (api, r):
                self.ask(r, "arm")
                self.ask(r, "bulk-on", loops=128)
                api.set("offLoop", loop)
                self.assertIn("stopped at loop %d" % loop, self.ask(r, "wait-stop", loop=200)["error"])

    def test_bad_commands(self):
        for line in ("", "x", "[]", "{}", '{"id":1,"cmd":"write"}', '{"id":1}'):
            with self.resume() as (api, r):
                self.assertFalse(r.execute(line)["ok"])
                self.assertEqual(api.write_count, 0)
        for cmd, args in (("bulk-on", {"loops": 129}), ("bulk-on", {"loops": 1}), ("bulk-on", {}), ("bulk-on", {"loops": "128"}),
                          ("bulk-on", {"loops": True}), ("live", {"turnMs": 62}), ("arm", {"address": 1})):
            with self.resume() as (api, r):
                if cmd != "arm":
                    self.ask(r, "arm")
                writes = api.write_count
                self.assertFalse(self.ask(r, cmd, **args)["ok"], (cmd, args))
                self.assertEqual(api.write_count, writes)

class FakeViewApi(FakeResumeApi):
    """The observer role is the one write to running SC2: suspending it could cost the few ms there are."""

    def write(self, handle, address, data):
        if address != ROLE:
            return super().write(handle, address, data)
        self.mem[ROLE] = data


class ResumeViewTest(unittest.TestCase):
    setUp = HelperTest.setUp
    STEPS = {  # command: (steps before it, its arguments)
        "arm": ((), {}), "run": (("arm",), {}), "pace": (("arm", "run"), {"loops": 128}),
        "stop-replay": (("arm", "run"), {"loop": 1345}), "live": (("arm", "run", "stop-replay"), {"turnMs": 91}),
    }

    @contextlib.contextmanager
    def viewer(self, unlock=None, **kw):
        api = FakeViewApi(self.image, **kw)
        api.mem.update({
            SESSION + PROFILE["offLocalPeer"]: struct.pack("<Q", PEER), PEER + PROFILE["offPeerState"]: bytes(4), ROLE: bytes(4),
            API_STATE: struct.pack("<I", 6), LISTEN: struct.pack("<I", 0x39), RENDER: b"\0",
        })
        clock, events = iter(range(0, 100000)), []
        real = resume_view.unlock_input  # by hand: the portable Python cannot load unittest.mock
        resume_view.unlock_input = unlock or (lambda *_: {"ok": True, "status": "unlocked"})
        self.addCleanup(setattr, resume_view, "unlock_input", real)
        with sc2mem.open_sc2(1, self.profile, True, api) as sc2:
            yield api, resume_view.ResumeView(sc2, self.profile, lambda name, **f: events.append(name),
                                              clock=lambda: next(clock), sleep=lambda _: None), events

    def ask(self, view, cmd, api=None):
        args = self.STEPS[cmd][1] if cmd in self.STEPS else {}
        if cmd == "stop-replay" and api:
            api.set("offLoop", args["loop"])
        return view.execute(json.dumps({"id": 1, "cmd": cmd, **args}))

    def test_whole_sequence(self):
        with self.viewer() as (api, v, events):
            def ask(cmd, **args):
                reply = v.execute(json.dumps({"id": 1, "cmd": cmd, **args}))
                self.assertTrue(reply["ok"], reply)
                self.assertFalse(api.frozen)
                return reply
            ask("arm")
            self.assertEqual((events, api.mem[ROLE], api.get("offTurnFixed")), (["armed", "role"], struct.pack("<I", 1), 182))
            self.assertEqual(ask("run")["realtime"], 1)
            on = ask("pace", loops=128)
            self.assertEqual((on["perTurn"], on["buffer"]), (182 * 128, -65536))
            api.set("offLoop", 1344)
            ask("wait-stop", loop=1344)
            off = ask("pace", loops=1)
            self.assertEqual((off["perTurn"], off["buffer"]), (182, 0))
            api.set("offLoop", 1345)
            ask("stop-replay", loop=1345)
            self.assertEqual((api.get("offReplayActive"), api.get("offTakeoverDone")), (0, 1))
            api.set("offLoop", 1352)
            ask("wait-stop", loop=1352)
            live = ask("live", turnMs=91)
            self.assertEqual((live["perTurn"], live["buffer"], live["realtime"], live["sound"]), (371, 1472, 1, True))
            self.assertEqual((api.mem[TURN], api.mem[SESSION + PROFILE["offTurnTimer"]]), (struct.pack("<I", 91), b"\1"))
            self.assertEqual(api.mem[API_STATE], struct.pack("<I", 3))
            self.assertTrue(v.watching)

    def test_each_of_the_8_checks_blocks_every_write(self):
        bad = {"offLoop": 0xFFFFFFF0, "offLoopBudget": 5, "offLoopUnits": 256, "offReplayCheck13764": 0, "offTakeoverLoop": 7}
        for command, (before, _) in self.STEPS.items():
            for key in CHECK_KEYS:
                with self.subTest(command=command, check=key), self.viewer() as (api, v, _events):
                    for step in before:
                        self.assertTrue(self.ask(v, step, api)["ok"])
                    if command == "stop-replay":
                        api.set("offLoop", 1345)
                    writes = dict(api.mem)
                    api.set(key, bad.get(key, 1))
                    writes[GAME + PROFILE[key]] = api.mem[GAME + PROFILE[key]]
                    if command == "arm":  # the role comes before the match, which has nothing to check yet
                        writes[ROLE] = struct.pack("<I", 1)
                    self.assertFalse(v.execute(json.dumps({"id": 1, "cmd": command, **self.STEPS[command][1]}))["ok"])
                    self.assertEqual(api.mem, writes)
                    self.assertFalse(api.frozen)

    def test_wrong_moments_are_refused(self):
        with self.viewer() as (api, v, _):  # still in bulk
            for step in ("arm", "run", "pace"):
                self.ask(v, step)
            self.assertIn("still running in bulk", self.ask(v, "stop-replay", api)["error"])
        with self.viewer() as (api, v, _):  # not on the takeover loop
            for step in ("arm", "run"):
                self.ask(v, step)
            self.assertFalse(self.ask(v, "stop-replay")["ok"])
            self.assertEqual(api.get("offReplayActive"), 1)
        with self.viewer() as (api, v, _):  # an API state other than "in replay"
            for step in ("arm", "run", "stop-replay"):
                self.ask(v, step, api)
            api.mem[API_STATE] = struct.pack("<I", 5)
            self.assertIn("API state 5", self.ask(v, "live")["error"])
            self.assertEqual(api.mem[TURN], struct.pack("<I", 62))

    def test_a_failed_input_unlock_does_not_stop_the_view(self):
        tries = []

        def unlock(*_):
            tries.append(1)
            return {"ok": False, "status": "failed"}
        with self.viewer(unlock) as (api, v, events):
            for step in ("arm", "run", "stop-replay"):
                self.ask(v, step, api)
            self.assertTrue(self.ask(v, "live")["ok"])
            self.assertEqual((len(tries), events[-1]), (resume_view.UNLOCK_TRIES, "unlock"))

    def test_only_the_buffer_for_91_ms_is_a_measured_one(self):
        self.assertEqual({ms: resume_view.viewer_buffer(PROFILE, ms) for ms in PROFILE["resumeTurnMs"]},
                         {65: 512, 78: resume_match.PLAYER_TURN_BUFFER[78], 91: 1472, 143: 1024})


if __name__ == "__main__":
    unittest.main()
