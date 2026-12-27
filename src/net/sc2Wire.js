'use strict';

const crypto = require('crypto');
const zlib = require('zlib');

/**
 * Codec for SC2's own LAN frames over TCP (build Base98745). Pure: no sockets, files or timers.
 * Layouts and evidence: docs/VIRTUAL_OBSERVER_PLAN.md section 3.
 *
 * Bit packing: low bits of a byte are used first, high bits of a value are written first.
 * `parse*` / `decode*` return null for bytes that are truncated or malformed; `build*` / `encode*`
 * throw a RangeError for values that do not fit.
 */
const OP = Object.freeze({
  HELLO: 0x00, HELLO_REPLY: 0x01, SESSION_ACK: 0x02, TURN_ACK: 0x03, LOAD_ACK: 0x04,
  KEEPALIVE: 0x05, KEEPALIVE_REPLY: 0x06, JOIN: 0x07, LOBBY: 0x09, MEMBER_JOINED: 0x0a,
  TURN: 0x0b, LOAD: 0x0e, LEAVE: 0x12,
});
const ROLE = Object.freeze({ PLAYER: 0, OBSERVER: 4 });
const LEAVE_REASON = Object.freeze({ LEFT: 0, DROPPED: 12 });
const LEAVE_CODES = Object.freeze({
  host: { memberCode: 1, member: 1 },
  guest: { memberCode: 3, member: 2 },
  lead: { memberCode: 5, member: 3 }, // the Lead Observer, if the match has one
});

const SHORT = 11; // header only
const TURN_HEADER = 15;
const HELLO_BYTES = 37;
const LOAD_FIXED = 12; // load frame without its body; the last of these bytes is the body's size
const LOAD_VALUE = 6; // that size byte and the 5 bytes of a progress body
const LOAD_TEXT_HEAD = 4; // the size byte and 3 more before a text
const LEAVE_BYTES = 15;
const JOIN_NAME_AT = 47;
const JOIN_FIXED = 64; // join frame without its name
const ROSTER_NAME_AT = 51;
const ROSTER_FIXED = 71; // roster turn without its name
const MAX_NAME = 32;
const MAX_PAYLOAD = 0x7ff;
const VARIABLE_MIN = 60; // 09 and 0a are never shorter
const MAX_PENDING = 64 * 1024;
const CAMERA_EVENT = 0x31;

const FIXED_LENGTH = new Map([
  [OP.HELLO, HELLO_BYTES], [OP.HELLO_REPLY, 31], [OP.SESSION_ACK, SHORT], [OP.TURN_ACK, SHORT],
  [OP.LOAD_ACK, SHORT], [OP.KEEPALIVE, SHORT], [OP.KEEPALIVE_REPLY, SHORT],
  [OP.LEAVE, LEAVE_BYTES],
]);
const SHORT_OPS = new Set([OP.SESSION_ACK, OP.TURN_ACK, OP.LOAD_ACK, OP.KEEPALIVE, OP.KEEPALIVE_REPLY]);
/** Frames that can come straight after a lobby (09) or member-joined (0a) frame. */
const FOLLOWING_OPS = new Set([...SHORT_OPS, OP.MEMBER_JOINED, OP.TURN, OP.LOAD, OP.LEAVE]);

// Captured frames with their variable fields still zero, or overwritten by the builder.
const HELLO_TEMPLATE = Buffer.from('0000000000000000000000000a660201051001003037010030370100000001000000000000', 'hex');
const JOIN_HEAD = Buffer.from('07000100020008d228c40700000009d228c45786d6050144fe0000010000000000000000000000002c330000000004', 'hex');
const JOIN_TAIL = Buffer.from('00a091a70d000000000400000000000002', 'hex');

// --- UDP offer (04) -----------------------------------------------------------------------------

const UDP_OFFER = 0x04;
const OFFER_PORT_AT = 42;

/** Host's answer to a joiner's UDP query: the session value for the hello, and Host's TCP port. */
function parseOffer(b) {
  if (b.length < OFFER_PORT_AT + 2 || b[0] !== UDP_OFFER) return null;
  return { session: bitsAt(b, at(20, 4), 32), port: b.readUInt16BE(OFFER_PORT_AT) };
}

/** Copy of an offer that names another TCP port. */
function withOfferPort(offer, port) {
  if (!parseOffer(offer)) throw new RangeError('not an offer');
  const b = Buffer.from(offer);
  b.writeUInt16BE(port, OFFER_PORT_AT);
  return b;
}

/** SC2 picks a random sender ID per session. */
const randomId = () => crypto.randomBytes(4).readUInt32BE(0);

// --- Bits ---------------------------------------------------------------------------------------

const at = (byte, bit) => byte * 8 + bit;

function bitsAt(b, pos, n) {
  let v = 0;
  while (n > 0) {
    const o = pos & 7;
    const k = Math.min(8 - o, n);
    v = v * 2 ** k + ((b[pos >> 3] >> o) & ((1 << k) - 1));
    pos += k;
    n -= k;
  }
  return v;
}

function putBits(b, pos, n, v) {
  while (n > 0) {
    const o = pos & 7;
    const k = Math.min(8 - o, n);
    const mask = (1 << k) - 1;
    const part = Math.floor(v / 2 ** (n - k)) & mask;
    b[pos >> 3] = (b[pos >> 3] & ~(mask << o)) | (part << o);
    pos += k;
    n -= k;
  }
}

/** putBits for caller-supplied values. */
function putField(b, pos, n, v, name) {
  if (!Number.isInteger(v) || v < 0 || v >= 2 ** n) throw new RangeError(`${name} must be a ${n}-bit unsigned integer`);
  putBits(b, pos, n, v);
}

// --- Header and sequence numbers ----------------------------------------------------------------

/** The top 2 bits of byte 0 belong to the sequence number, so never compare the whole byte. */
const opcode = (b) => b[0] & 0x3f;
const seqOf = (b) => bitsAt(b, 6, 16);
const ackOf = (b) => bitsAt(b, 22, 16);
/** Sender ID of any frame except a relayed turn (use turnHeader for those). */
const senderOf = (b) => bitsAt(b, 51, 32);

const next = (n) => (n + 1) & 0xffff;
/** True if 16-bit number `a` comes after `b`, across the wrap. */
const newer = (a, b) => ((a - b) & 0xffff) !== 0 && ((a - b) & 0xffff) < 0x8000;
/** The full counter value closest to `reference` whose low 16 bits are `seq`. Can be below 0 near 0. */
function unwrap(seq, reference) {
  const d = (seq - reference) & 0xffff;
  return reference + (d < 0x8000 ? d : d - 0x10000);
}

function putHeader(b, op, { seq, ack, sender }) {
  putBits(b, 0, 6, op);
  putField(b, 6, 16, seq, 'seq');
  putField(b, 22, 16, ack, 'ack');
  putField(b, 51, 32, sender, 'sender');
}

/** 02, 03, 04, 05 and 06: header only. */
function buildShort(op, header) {
  if (!SHORT_OPS.has(op)) throw new RangeError(`opcode ${op} is not a header-only frame`);
  const b = Buffer.alloc(SHORT);
  putHeader(b, op, header);
  return b;
}

// --- Turns (0b) ---------------------------------------------------------------------------------

/** Header of a turn frame, or null. `length` is the payload length; roster turns carry more bytes. */
function turnHeader(b) {
  if (b.length < TURN_HEADER || opcode(b) !== OP.TURN) return null;
  const relayed = bitsAt(b, 38, 1);
  const p = 51 + 4 * relayed;
  return {
    seq: seqOf(b),
    ack: ackOf(b),
    relayed: Boolean(relayed),
    sender: bitsAt(b, p, 32),
    hash: bitsAt(b, p + 32, 16), // opaque: echo it, never interpret it
    roster: Boolean(bitsAt(b, p + 48, 1)),
    length: bitsAt(b, p + 51, 11),
  };
}

/** Header plus `payload` of one complete plain or relayed turn; null for roster turns and bad sizes. */
function parseTurn(b) {
  const h = turnHeader(b);
  if (!h || (h.roster && !h.relayed) || b.length !== TURN_HEADER + h.length) return null;
  return { ...h, payload: b.subarray(TURN_HEADER) };
}

function buildTurn({ seq, ack, sender, hash, payload = Buffer.alloc(0) }) {
  if (payload.length > MAX_PAYLOAD) throw new RangeError(`turn payload is over ${MAX_PAYLOAD} bytes`);
  const h = Buffer.alloc(TURN_HEADER);
  putHeader(h, OP.TURN, { seq, ack, sender });
  putField(h, 83, 16, hash, 'hash');
  putBits(h, 102, 11, payload.length);
  return Buffer.concat([h, payload]);
}

/**
 * SC2's own 3-2-1, as at a match start: UI state 15 on and off again. SC2 then shows the countdown
 * and stops the game until every player's SC2 has finished it. In front of the turn's other events, so that they count after it.
 */
const COUNTDOWN = Buffer.from('0f0f100f', 'hex');

/** A turn of a player with events added in front. Throws for anything else. */
function withEvents(frame, events) {
  const turn = parseTurn(frame);
  if (!turn || turn.relayed) throw new Error('not a turn of a player');
  return buildTurn({ ...turn, payload: Buffer.concat([events, turn.payload]) });
}

const withCountdown = (frame) => withEvents(frame, COUNTDOWN);

/**
 * Kind of a turn payload, or null for anything else (commands, chat, ready, state blob...).
 * 'start' and 'loaded' are the whole payload; the others can be followed by more events.
 */
function eventKind(payload) {
  if (payload.length === 1) return { 0x02: 'start', 0x04: 'loaded' }[payload[0]] ?? null;
  if (payload.length < 2) return null;
  const kind = {
    0x100d: 'matchBegin', 0x0f11: 'pause', 0x1011: 'resume', 0x0f06: 'menuOpen', 0x1006: 'menuClose',
  }[payload.readUInt16BE(0)];
  if (kind) return kind;
  return (payload[0] & 0x7f) === CAMERA_EVENT && decodeCamera(payload) ? 'camera' : null;
}

/**
 * State blob: the longest common ending of both players' payloads, in the first turn after 'start'
 * where both have one. Either may put a few bytes before it. Null if they share nothing.
 */
function sharedEnding(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n ? a.subarray(a.length - n) : null;
}

// --- Joining (00, 07) and the roster entry ------------------------------------------------------

function buildHello({ sender, session, port }) {
  const b = Buffer.from(HELLO_TEMPLATE);
  putField(b, at(6, 3), 32, sender, 'sender');
  putField(b, at(30, 3), 32, session, 'session');
  putField(b, at(34, 3), 16, port, 'port');
  return b;
}

function parseHello(b) {
  if (b.length !== HELLO_BYTES || opcode(b) !== OP.HELLO) return null;
  return { sender: senderOf(b), session: bitsAt(b, at(30, 3), 32), port: bitsAt(b, at(34, 3), 16) };
}

const joinNameLength = (b) => bitsAt(b, at(45, 3), 8);

/** `port` is where the sender listens for the Match Guest. The address in the frame is 127.0.0.1. */
function buildJoin({ sender, identity2, port, name, role = ROLE.OBSERVER }) {
  const text = Buffer.from(name, 'utf8');
  if (text.length < 1 || text.length > MAX_NAME) throw new RangeError(`name must be 1 to ${MAX_NAME} UTF-8 bytes`);
  const b = Buffer.concat([JOIN_HEAD, text, JOIN_TAIL]);
  putField(b, at(6, 3), 32, sender, 'sender');
  putBits(b, at(14, 3), 32, sender); // identity 1
  putField(b, at(18, 3), 32, identity2, 'identity2');
  putField(b, at(39, 7), 16, port, 'port');
  putBits(b, at(45, 3), 8, text.length);
  putField(b, at(b.length - 8, 0), 8, role, 'role');
  return b;
}

function parseJoin(b) {
  if (b.length <= JOIN_FIXED || opcode(b) !== OP.JOIN) return null;
  const length = joinNameLength(b);
  if (length < 1 || length > MAX_NAME || b.length !== JOIN_FIXED + length) return null;
  const nameEnd = JOIN_NAME_AT + length;
  return {
    seq: seqOf(b),
    ack: ackOf(b),
    sender: senderOf(b),
    identity1: bitsAt(b, at(14, 3), 32),
    identity2: bitsAt(b, at(18, 3), 32),
    port: bitsAt(b, at(39, 7), 16),
    name: b.toString('utf8', JOIN_NAME_AT, nameEnd),
    afterName: b.subarray(nameEnd, nameEnd + 5),
    role: b[nameEnd + 9],
  };
}

/** Host's announcement of a new member, inside a turn frame. */
function parseRoster(b) {
  const h = turnHeader(b);
  if (!h || h.relayed || !h.roster || b.length < ROSTER_FIXED) return null;
  const length = b[ROSTER_NAME_AT - 1];
  if (length < 1 || length > MAX_NAME || b.length !== ROSTER_FIXED + length) return null;
  const nameEnd = ROSTER_NAME_AT + length;
  return {
    ...h,
    identity1: bitsAt(b, at(18, 6), 32),
    identity2: bitsAt(b, at(22, 6), 32),
    port: bitsAt(b, at(44, 2), 16),
    name: b.toString('utf8', ROSTER_NAME_AT, nameEnd),
    afterName: b.subarray(nameEnd, nameEnd + 5),
  };
}

/** In a resumed lobby SC2 ignores the player name it was given and calls itself this. */
const resumedName = (apiPort) => `foo${apiPort}`;
const isResumedName = (name) => /^foo[1-9][0-9]{0,4}$/.test(name);

/**
 * Copy of the roster turn with the identity of the viewer whose join frame is given. The names must
 * be equal, except in a resumed lobby: there each viewer's own name (resumedName) is put in.
 */
function rewriteRoster(rosterFrame, joinFrame) {
  const r = parseRoster(rosterFrame);
  const j = parseJoin(joinFrame);
  if (!r || !j) throw new RangeError('need a roster turn and a join frame');
  if (r.name !== j.name && !isResumedName(j.name)) throw new RangeError('roster and join frame have different names');
  const name = Buffer.from(j.name);
  const b = Buffer.concat([
    rosterFrame.subarray(0, ROSTER_NAME_AT), name, rosterFrame.subarray(rosterFrame.length - (ROSTER_FIXED - ROSTER_NAME_AT)),
  ]);
  b[ROSTER_NAME_AT - 1] = name.length;
  putBits(b, at(18, 6), 32, j.identity1);
  putBits(b, at(22, 6), 32, j.identity2);
  j.afterName.copy(b, b.length - (ROSTER_FIXED - ROSTER_NAME_AT));
  return b;
}

// --- Lobby seed ---------------------------------------------------------------------------------

/**
 * The lobby's random seed is part of the lobby frame (09), and every member brings a seed of its
 * own: the `afterName` bytes of its join frame and roster turn. Each join changes the lobby's seed.
 */
const SEED_BYTES = 5;
const SEED_TAIL = Buffer.from('000000000003', 'hex'); // follows the seed in every captured 09

/** Where the seed starts in a lobby frame, or -1. Its distance from the end varies by a byte. */
function lobbySeedAt(b) {
  if (!b.length || opcode(b) !== OP.LOBBY) return -1;
  for (let i = Math.max(SHORT, b.length - 18); i + SEED_BYTES + SEED_TAIL.length <= b.length; i++) {
    const tail = i + SEED_BYTES;
    if (!(b[i] & 1) && (b[tail - 1] & 0xfe) === 2 && b.subarray(tail, tail + SEED_TAIL.length).equals(SEED_TAIL)) return i;
  }
  return -1;
}

/** The seed in a lobby frame, or null. */
function parseLobbySeed(lobbyFrame) {
  const i = lobbySeedAt(lobbyFrame);
  return i < 0 ? null : ((lobbyFrame[i] >> 1) * 2 ** 25 + lobbyFrame.readUIntBE(i + 1, 3) * 2 + (lobbyFrame[i + 4] & 1)) >>> 0;
}

/** Copy of a lobby frame with another seed. */
function withLobbySeed(lobbyFrame, seed) {
  const i = lobbySeedAt(lobbyFrame);
  if (i < 0) throw new RangeError('no seed in this lobby frame');
  const b = Buffer.from(lobbyFrame);
  putField(b, at(i, 1), 7, Math.floor(seed / 2 ** 25), 'seed');
  putBits(b, at(i + 1, 0), 24, Math.floor(seed / 2));
  putBits(b, at(i + 4, 0), 1, seed % 2);
  return b;
}

/** A member's seed from the 5 bytes after its name (`afterName`). */
function memberSeed(afterName) {
  if (afterName.length !== SEED_BYTES) throw new RangeError(`a member's seed is packed in ${SEED_BYTES} bytes`);
  return bitsAt(afterName, 4, 32);
}

/** The lobby's seed after a member has joined: SC2 continues a CRC-32 over the member's seed. */
function nextLobbySeed(joining, lobbySeed) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(joining);
  return zlib.crc32(b, lobbySeed);
}

// --- Load channel (0e) and leaving (12) ---------------------------------------------------------

/** `value`: the 6 progress bytes, copied from a player. */
function buildLoad({ seq, ack, sender, value }) {
  if (value.length !== LOAD_VALUE || value[0] !== LOAD_VALUE - 1) throw new RangeError('load value must be 6 bytes, the first one 5');
  const b = Buffer.alloc(SHORT + LOAD_VALUE);
  putHeader(b, OP.LOAD, { seq, ack, sender });
  b.set(value, SHORT);
  return b;
}

/**
 * The load channel carries progress and, when a replay is resumed, short texts ("Starting from
 * frame 6000"). Exactly one of `value` (the 6 progress bytes) and `text` is set. Both kinds must be
 * acknowledged; only progress is passed on to other members.
 */
function parseLoad(b) {
  if (b.length < LOAD_FIXED + 1 || opcode(b) !== OP.LOAD || b.length !== LOAD_FIXED + b[SHORT]) return null;
  const body = b.subarray(SHORT);
  const progress = body.length === LOAD_VALUE && body[1] !== 0; // a text has 0 there
  return {
    seq: seqOf(b),
    ack: ackOf(b),
    sender: senderOf(b),
    value: progress ? body : null,
    text: progress ? null : body.toString('utf8', LOAD_TEXT_HEAD),
  };
}

/**
 * "`member` is out after turn `lastTurn`". The member need not be the sender. `memberCode` is 1 for
 * Host and 3 for Guest, `member` 1 and 2; with a zero `memberCode` SC2 does not know who left.
 */
function buildLeave({ seq, ack, sender, memberCode, member, lastTurn, reason = LEAVE_REASON.LEFT }) {
  const b = Buffer.alloc(LEAVE_BYTES);
  putHeader(b, OP.LEAVE, { seq, ack, sender });
  putField(b, at(10, 3), 5, memberCode, 'memberCode');
  putField(b, at(12, 0), 4, member, 'member');
  putField(b, at(12, 4), 16, lastTurn, 'lastTurn');
  putField(b, at(14, 4), 4, reason, 'reason');
  return b;
}

function parseLeave(b) {
  if (b.length !== LEAVE_BYTES || opcode(b) !== OP.LEAVE) return null;
  return {
    seq: seqOf(b),
    ack: ackOf(b),
    sender: senderOf(b),
    memberCode: bitsAt(b, at(10, 3), 5),
    member: bitsAt(b, at(12, 0), 4),
    lastTurn: bitsAt(b, at(12, 4), 16),
    reason: bitsAt(b, at(14, 4), 4),
  };
}

// --- Camera events ------------------------------------------------------------------------------

const toFixed = (v) => Math.round(v * 256);

/**
 * Camera payload. All fields are optional: target { x, y } and distance in map units (steps of
 * 1/256), pitch and yaw as raw 16-bit values, reason (8 bits, never seen in a capture).
 */
function encodeCamera({ target, distance, pitch, yaw, reason, follow = false } = {}) {
  const b = Buffer.alloc(16);
  let pos = 0;
  const put = (n, v, name) => { putField(b, pos, n, v, name); pos += n; };
  const optional = (n, v, name) => {
    put(1, v === undefined ? 0 : 1);
    if (v !== undefined) put(n, v, name);
  };
  put(7, CAMERA_EVENT);
  put(1, target ? 1 : 0);
  if (target) {
    put(16, toFixed(target.x), 'target.x * 256');
    put(16, toFixed(target.y), 'target.y * 256');
  }
  optional(16, distance === undefined ? undefined : toFixed(distance), 'distance * 256');
  optional(16, pitch, 'pitch');
  optional(16, yaw, 'yaw');
  optional(8, reason, 'reason');
  put(1, follow ? 1 : 0);
  return b.subarray(0, Math.ceil(pos / 8));
}

/**
 * The camera event that fills `payload`, with only the fields it carries, or null. Accepts exactly
 * what encodeCamera produces: truncated events, extra bytes and non-zero padding are refused.
 */
function decodeCamera(payload) {
  const total = payload.length * 8;
  let pos = 0;
  const get = (n) => {
    const v = pos + n <= total ? bitsAt(payload, pos, n) : 0; // overruns are caught by the size check
    pos += n;
    return v;
  };
  if (get(7) !== CAMERA_EVENT) return null;
  const e = {};
  if (get(1)) e.target = { x: get(16) / 256, y: get(16) / 256 };
  if (get(1)) e.distance = get(16) / 256;
  if (get(1)) e.pitch = get(16);
  if (get(1)) e.yaw = get(16);
  if (get(1)) e.reason = get(8);
  e.follow = Boolean(get(1));
  if (Math.ceil(pos / 8) !== payload.length) return null;
  return get(total - pos) === 0 ? e : null;
}

/**
 * The camera fields of `payload` if it is one harmless camera event, else null. For bytes from
 * another PC: nothing passes that encodeCamera would not write itself, so no command or chat can.
 */
function plainCamera(payload) {
  const e = decodeCamera(payload);
  if (!e || e.reason !== undefined || e.follow) return null;
  const { follow, ...fields } = e;
  if (!Object.keys(fields).length || !encodeCamera(fields).equals(payload)) return null;
  return fields;
}

/** The same for this PC's own SC2, whose turn can hold other events (byte-aligned) before the camera. */
function lastCamera(payload) {
  for (let i = 0; i < payload.length; i++) {
    const fields = (payload[i] & 0x7f) === CAMERA_EVENT && plainCamera(payload.subarray(i));
    if (fields) return fields;
  }
  return null;
}

// --- Framing ------------------------------------------------------------------------------------

/** True if a frame header from `sender` starts at byte `i`: known opcode, not relayed, 12 zero bits. */
function headerAt(b, i, sender) {
  const p = i * 8;
  return FOLLOWING_OPS.has(b[i] & 0x3f) && bitsAt(b, p + 38, 13) === 0 && bitsAt(b, p + 51, 32) === sender;
}

/**
 * 09 and 0a have no reliable size field (09 has an optional byte), so they end where the same
 * sender's next header starts. 0 until that header has arrived.
 */
function scanLength(b) {
  if (b.length < SHORT) return 0;
  const sender = senderOf(b);
  for (let i = VARIABLE_MIN; i + SHORT <= b.length; i++) if (headerAt(b, i, sender)) return i;
  return 0;
}

/** Size of the frame at the start of `b`, or 0 if more bytes are needed. Throws on an unknown opcode. */
function frameLength(b) {
  if (!b.length) return 0;
  const op = opcode(b);
  let n = FIXED_LENGTH.get(op);
  if (op === OP.LOBBY || op === OP.MEMBER_JOINED) return scanLength(b);
  if (op === OP.JOIN) {
    if (b.length < JOIN_NAME_AT) return 0;
    n = JOIN_FIXED + joinNameLength(b);
  } else if (op === OP.LOAD) {
    if (b.length < LOAD_FIXED) return 0;
    n = LOAD_FIXED + b[SHORT];
  } else if (op === OP.TURN) {
    const h = turnHeader(b);
    if (!h) return 0;
    if (h.roster && !h.relayed) {
      if (b.length < ROSTER_NAME_AT) return 0;
      n = ROSTER_FIXED + b[ROSTER_NAME_AT - 1];
    } else n = TURN_HEADER + h.length;
  }
  if (n === undefined) throw new Error(`unknown opcode 0x${op.toString(16).padStart(2, '0')}`);
  return b.length >= n ? n : 0;
}

/**
 * Cuts one direction of one TCP link into frames, however the bytes are chunked. A 09 or 0a comes
 * out only once the next frame has started; the caller decides how long to wait (`pending`).
 */
class FrameSplitter {
  constructor() {
    this._held = Buffer.alloc(0);
    this._error = null;
  }

  /** Bytes held back as an incomplete frame. */
  get pending() { return this._held.length; }

  /** Those bytes. Valid until the next push(). */
  get unread() { return this._held; }

  /**
   * Returns the frames completed by `chunk`, as copies. On bytes that cannot be framed it throws,
   * now and on every later call; `error.frames` has the good frames that came before them.
   */
  push(chunk) {
    if (this._error) throw this._error;
    this._held = this._held.length ? Buffer.concat([this._held, chunk]) : Buffer.from(chunk);
    const frames = [];
    try {
      for (let n; (n = frameLength(this._held)) > 0;) {
        frames.push(Buffer.from(this._held.subarray(0, n)));
        this._held = this._held.subarray(n);
      }
      if (this._held.length > MAX_PENDING) throw new Error('no frame end found');
    } catch (err) {
      this._error = new Error(`SC2 stream cannot be framed: ${err.message}`);
      this._error.frames = frames;
      this._held = Buffer.alloc(0);
      throw this._error;
    }
    return frames;
  }
}

module.exports = {
  OP, ROLE, LEAVE_REASON, LEAVE_CODES, MAX_PENDING,
  at, bitsAt, putBits, randomId,
  parseOffer, withOfferPort,
  opcode, seqOf, ackOf, senderOf, next, newer, unwrap,
  buildShort,
  turnHeader, parseTurn, buildTurn, COUNTDOWN, withEvents, withCountdown, eventKind, sharedEnding,
  buildHello, parseHello, buildJoin, parseJoin, parseRoster, resumedName, rewriteRoster,
  parseLobbySeed, withLobbySeed, memberSeed, nextLobbySeed,
  buildLoad, parseLoad, buildLeave, parseLeave,
  encodeCamera, decodeCamera, plainCamera, lastCamera,
  frameLength, FrameSplitter,
};
