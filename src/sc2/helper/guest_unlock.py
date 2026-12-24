"""`guest-unlock`: restores native 3D world input on an SC2 LAN Guest.

Data-only (.data, PAGE_READWRITE), 16 bytes at most, with SC2 suspended:
1. Clears Bit 10 (0x0400) in both copies of the world-input lock.
2. Sets Bit 6 (0x0040) in both copies of the human-command authorization.
This gives the Guest the same flag state as the Host. See docs/GUEST_NATIVE_INPUT_SPEC.md.
"""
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


# Codec A (0x002A7590 / 0x002A9400): sub/sub decode, add/add encode
def decode_a(table, raw):
    dx, w2 = struct.unpack("<HH", raw)
    hi = (w2 - _sbox(table, dx)) & 0xFFFF
    return (dx - _sbox(table, hi)) & 0xFFFF, hi


def encode_a(table, lo, hi):
    dx = (_sbox(table, hi) + lo) & 0xFFFF
    return struct.pack("<HH", dx, (_sbox(table, dx) + hi) & 0xFFFF)


# Codec B (0x002A7ED0 / 0x002A9870): xor/add decode, sub/xor encode
def decode_b(table, raw):
    dx, w2 = struct.unpack("<HH", raw)
    hi = _sbox(table, dx) ^ w2
    return (_sbox(table, hi) + dx) & 0xFFFF, hi


def encode_b(table, lo, hi):
    dx = (lo - _sbox(table, hi)) & 0xFFFF
    return struct.pack("<HH", dx, _sbox(table, dx) ^ hi)


def unlock(sc2, profile, dry_run):
    slot, = struct.unpack("<I", sc2.read_rva(profile["rvaSwitch"], 4))
    if slot != profile["slot"]:
        raise HelperError(EXIT_SLOT, "Slot mismatch: expected %d, got %d" % (profile["slot"], slot))
    table = parse_table(sc2.read_rva(profile["rvaTable"], TABLE_ENTRIES * 4))

    if dry_run:
        return _check_and_apply(sc2, profile, table, slot, True)
    with sc2.suspended():
        return _check_and_apply(sc2, profile, table, slot, False)


def _check_and_apply(sc2, profile, table, slot, dry_run):
    raw_s, raw_p, raw_ap, raw_as = (
        sc2.read_rva(profile[k], 4) for k in ("rvaShadow", "rvaPrimary", "rvaAuthPrimary", "rvaAuthShadow"))
    s_lo, s_hi = decode_a(table, raw_s)
    p_lo, p_hi = decode_b(table, raw_p)
    ap_lo, ap_hi = decode_a(table, raw_ap)
    as_lo, as_hi = decode_b(table, raw_as)

    if (s_lo ^ p_lo) & BIT_WORLD_LOCK:
        raise HelperError(EXIT_INVARIANT, "Bit-10 shadow/primary mismatch (shadow=0x%04X, primary=0x%04X)" % (s_lo, p_lo))
    if (ap_lo ^ as_lo) & BIT_HUMAN_AUTH:
        raise HelperError(EXIT_INVARIANT, "Bit-6 auth primary/shadow mismatch (primary=0x%04X, shadow=0x%04X)" % (ap_lo, as_lo))

    base = sc2.module_base
    writes = []
    if s_lo & BIT_WORLD_LOCK:
        new_s, new_p = s_lo & ~BIT_WORLD_LOCK, p_lo & ~BIT_WORLD_LOCK
        writes += [(base + profile["rvaShadow"], encode_a(table, new_s, s_hi), raw_s),
                   (base + profile["rvaPrimary"], encode_b(table, new_p, p_hi), raw_p)]
    else:
        new_s, new_p = s_lo, p_lo
    if not ap_lo & BIT_HUMAN_AUTH:
        new_ap, new_as = ap_lo | BIT_HUMAN_AUTH, as_lo | BIT_HUMAN_AUTH
        writes += [(base + profile["rvaAuthPrimary"], encode_a(table, new_ap, ap_hi), raw_ap),
                   (base + profile["rvaAuthShadow"], encode_b(table, new_as, as_hi), raw_as)]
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
        "slot": slot,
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
