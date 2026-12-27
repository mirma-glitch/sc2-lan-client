"""`guest-unlock`: restores native 3D world input on a DirectLock Guest.

Data-only (.data, PAGE_READWRITE), 16 bytes at most, with SC2 suspended:
1. Clears Bit 10 (0x0400) in both copies of the world-input lock.
2. Sets Bit 6 (0x0040) in both copies of the human-command authorization.
This gives the Guest the same flag state as the Host. See docs/GUEST_NATIVE_INPUT_SPEC.md.
"""
import contextlib
import struct

import sc2mem
from sc2mem import EXIT_INVARIANT, EXIT_SLOT, HelperError

BIT_WORLD_LOCK = 0x0400
BIT_HUMAN_AUTH = 0x0040
TABLE_ENTRIES = 4096


def parse_table(raw):
    """S-box: 4096 entries, 4 bytes apart, low 16 bits used."""
    return struct.unpack("<%dI" % TABLE_ENTRIES, raw)


def _sbox(table, index):
    return table[index & 0xFFF] & 0xFFFF


def _sub(x, s):
    return x - s


def _add(x, s):
    return x + s


def _xor(x, s):
    return x ^ s


def _nsub(x, s):
    return ~(x - s)


def _nsub_inverse(y, s):
    return ~y + s


INVERSE = {_sub: _add, _add: _sub, _xor: _xor, _nsub: _nsub_inverse}


class Codec:
    """One of SC2's codecs for an obfuscated flag word: two 16-bit halves, each mixed with the S-box."""

    def __init__(self, lo_op, hi_op):
        self.lo_op, self.hi_op = lo_op, hi_op
        self.name = "%s/%s" % (lo_op.__name__[1:], hi_op.__name__[1:])

    def decode(self, table, raw, key=0):
        dx, w2 = struct.unpack("<HH", raw)
        hi = (self.hi_op(w2, _sbox(table, dx)) ^ key) & 0xFFFF
        return self.lo_op(dx, _sbox(table, hi)) & 0xFFFF, hi

    def encode(self, table, lo, hi, key=0):
        dx = INVERSE[self.lo_op](lo, _sbox(table, hi)) & 0xFFFF
        return struct.pack("<HH", dx, INVERSE[self.hi_op](hi ^ key, _sbox(table, dx)) & 0xFFFF)


# SC2 picks one codec pair per Windows installation: selector = object ID of the Windows folder,
# folded to 4 bits (0x002D1D20), or a random value if that cannot be read. All 16 are valid.
# Entry k is case k of SC2's own switches: (codec A, codec B), read from 0x00B4DA30 / 0x00B4C210.
CODECS = (
    (Codec(_nsub, _xor), Codec(_xor, _add)),
    (Codec(_sub, _nsub), Codec(_add, _xor)),
    (Codec(_nsub, _xor), Codec(_sub, _nsub)),
    (Codec(_add, _xor), Codec(_add, _nsub)),
    (Codec(_xor, _sub), Codec(_nsub, _add)),
    (Codec(_sub, _sub), Codec(_add, _sub)),
    (Codec(_sub, _sub), Codec(_add, _xor)),
    (Codec(_nsub, _nsub), Codec(_add, _xor)),
    (Codec(_sub, _nsub), Codec(_nsub, _sub)),
    (Codec(_xor, _add), Codec(_nsub, _nsub)),
    (Codec(_add, _xor), Codec(_xor, _xor)),
    (Codec(_xor, _sub), Codec(_nsub, _xor)),
    (Codec(_xor, _nsub), Codec(_sub, _sub)),
    (Codec(_sub, _xor), Codec(_sub, _add)),
    (Codec(_sub, _add), Codec(_add, _sub)),
    (Codec(_sub, _nsub), Codec(_nsub, _add)),
)
KEYED_SLOTS = (2, 5, 8, 11, 14)  # these also XOR a 16-bit key that SC2 draws at each start


def _read_key(sc2, profile, slot, diag):
    """The slot's 16-bit key, or 0 for a slot without one. The value itself is never reported."""
    if slot not in KEYED_SLOTS:
        diag["keyStatus"] = "not_used"
        return 0
    try:
        pointer = sc2.pointer(sc2.module_base + profile["rvaSlotKey%d" % slot])
        if not pointer:
            diag["keyStatus"] = "null_pointer"
            raise HelperError(EXIT_SLOT, "Slot %d key pointer is null (SC2 still starting?)" % slot,
                              status="slot_not_ready", **diag)
        key, = struct.unpack("<H", sc2.read(pointer, 2))
    except HelperError as err:
        if err.code == EXIT_SLOT:
            raise
        diag["keyStatus"] = "unreadable"
        raise HelperError(err.code, "Slot %d key: %s" % (slot, err), status="key_unreadable", **diag) from None
    diag["keyStatus"] = "ok"
    return key


def unlock(sc2, profile, dry_run):
    slot, = struct.unpack("<I", sc2.read_rva(profile["rvaSwitch"], 4))
    diag = {"slot": slot, "slotCount": len(CODECS)}
    if slot >= len(CODECS):
        raise HelperError(EXIT_SLOT, "Unsupported slot %d: SC2 has slots 0-%d" % (slot, len(CODECS) - 1),
                          status="unsupported_slot", **diag)
    diag["codecs"] = " ".join(c.name for c in CODECS[slot])
    raw = sc2.read_rva(profile["rvaTable"], TABLE_ENTRIES * 4)
    if not any(raw):  # slot 0 is valid, so an SC2 that is still starting is recognised by its empty table
        raise HelperError(EXIT_SLOT, "Slot table is empty (SC2 still starting?)", status="slot_not_ready", **diag)
    table = parse_table(raw)
    key = _read_key(sc2, profile, slot, diag)

    with contextlib.nullcontext() if dry_run else sc2.suspended():
        return _check_and_apply(sc2, profile, table, key, diag, dry_run)


def _check_and_apply(sc2, profile, table, key, diag, dry_run):
    codec_a, codec_b = CODECS[diag["slot"]]
    raw_s, raw_p, raw_ap, raw_as = (
        sc2.read_rva(profile[k], 4) for k in ("rvaShadow", "rvaPrimary", "rvaAuthPrimary", "rvaAuthShadow"))
    s_lo, s_hi = codec_a.decode(table, raw_s, key)
    p_lo, p_hi = codec_b.decode(table, raw_p, key)
    ap_lo, ap_hi = codec_a.decode(table, raw_ap, key)
    as_lo, as_hi = codec_b.decode(table, raw_as, key)

    if (s_lo ^ p_lo) & BIT_WORLD_LOCK:
        raise HelperError(EXIT_INVARIANT, "Bit-10 shadow/primary mismatch (shadow=0x%04X, primary=0x%04X)" % (s_lo, p_lo),
                          status="flag_mismatch", **diag)
    if (ap_lo ^ as_lo) & BIT_HUMAN_AUTH:
        raise HelperError(EXIT_INVARIANT, "Bit-6 auth primary/shadow mismatch (primary=0x%04X, shadow=0x%04X)" % (ap_lo, as_lo),
                          status="flag_mismatch", **diag)

    base = sc2.module_base
    writes = []
    if s_lo & BIT_WORLD_LOCK:
        new_s, new_p = s_lo & ~BIT_WORLD_LOCK, p_lo & ~BIT_WORLD_LOCK
        writes += [(base + profile["rvaShadow"], codec_a.encode(table, new_s, s_hi, key), raw_s),
                   (base + profile["rvaPrimary"], codec_b.encode(table, new_p, p_hi, key), raw_p)]
    else:
        new_s, new_p = s_lo, p_lo
    if not ap_lo & BIT_HUMAN_AUTH:
        new_ap, new_as = ap_lo | BIT_HUMAN_AUTH, as_lo | BIT_HUMAN_AUTH
        writes += [(base + profile["rvaAuthPrimary"], codec_a.encode(table, new_ap, ap_hi, key), raw_ap),
                   (base + profile["rvaAuthShadow"], codec_b.encode(table, new_as, as_hi, key), raw_as)]
    else:
        new_ap, new_as = ap_lo, as_lo

    status, written = "already_unlocked", 0
    if writes and dry_run:
        status = "verified_locked"
        new_s, new_p, new_ap, new_as = s_lo, p_lo, ap_lo, as_lo
    elif writes:
        sc2.write_all(writes)
        status, written = "unlocked", 4 * len(writes)
    return {
        "dryRun": dry_run,
        "pid": sc2.pid,
        "moduleBase": "0x%X" % base,
        **diag,
        "status": status,
        "shadowLo": "0x%04X" % new_s,
        "primaryLo": "0x%04X" % new_p,
        "authPrimaryLo": "0x%04X" % new_ap,
        "authShadowLo": "0x%04X" % new_as,
        "bytesWritten": written,
    }


def add_arguments(parser):
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--build", required=True)
    parser.add_argument("--dry-run", action="store_true")


def run(args, emit):
    profile = sc2mem.load_profile(args.build)
    with sc2mem.open_sc2(args.pid, profile, writable=not args.dry_run) as sc2:
        return unlock(sc2, profile, args.dry_run)
