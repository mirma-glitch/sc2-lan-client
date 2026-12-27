'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { bunzip2 } = require('./bunzip2');

/**
 * Reads what resuming needs from an .SC2Replay (an MPQ v4 archive after a block of user data), and
 * makes the copy that SC2 can be stepped through. Works on buffers; the original is never changed.
 */
const SUPPORTED_BUILD = 98745; // the layout of replay.initData below belongs to this build
const LOOPS_PER_SECOND = 22.4;
const HEADER_SIZE = 208;
const FLAG_SINGLE_UNIT = 0x01000000;
const FLAG_COMPRESSED = 0x200;
const FLAG_EXISTS = 0x80000000;
const FLAG_ENCRYPTED = 0x10000;
const INIT = 'replay.initData';
const INIT_BACKUP = 'replay.initData.backup';
const DETAILS = 'replay.details';
const ATTRIBUTES = '(attributes)';

const md5 = (b) => crypto.createHash('md5').update(b).digest();

// --- MPQ ----------------------------------------------------------------------------------------

const CRYPT = (() => {
  const table = new Uint32Array(0x500);
  let seed = 0x00100001;
  const half = () => { seed = (seed * 125 + 3) % 0x2aaaab; return seed & 0xffff; };
  for (let i = 0; i < 256; i++) for (let j = i; j < 0x500; j += 256) table[j] = ((half() << 16) | half()) >>> 0;
  return table;
})();
const HASH = { TABLE_OFFSET: 0, NAME_A: 1, NAME_B: 2, KEY: 3 };

function mpqHash(text, kind) {
  let a = 0x7fed7fed;
  let b = 0xeeeeeeee;
  for (const ch of Buffer.from(text.toUpperCase(), 'latin1')) {
    a = (CRYPT[kind * 256 + ch] ^ (a + b)) >>> 0;
    b = (ch + a + b + b * 32 + 3) % 2 ** 32;
  }
  return a;
}

function crypt(input, key, decrypt) {
  const out = Buffer.from(input);
  let a = key;
  let b = 0xeeeeeeee;
  for (let i = 0; i + 4 <= out.length; i += 4) {
    b = (b + CRYPT[0x400 + (a & 0xff)]) >>> 0;
    const from = out.readUInt32LE(i);
    const to = (from ^ (a + b)) >>> 0;
    out.writeUInt32LE(to, i);
    a = (((~a << 21) + 0x11111111) | (a >>> 11)) >>> 0;
    b = ((decrypt ? to : from) + b + b * 32 + 3) % 2 ** 32;
  }
  return out;
}

class Archive {
  constructor(file) {
    if (file.length < 1024 || file.toString('latin1', 0, 4) !== 'MPQ\x1b') throw new Error('not a StarCraft II replay');
    this.file = file;
    this.base = file.readUInt32LE(8);
    if (this.base + HEADER_SIZE > file.length) throw new Error('the replay file is incomplete');
    const h = file.subarray(this.base, this.base + HEADER_SIZE);
    if (h.toString('latin1', 0, 4) !== 'MPQ\x1a' || h.readUInt32LE(4) !== HEADER_SIZE || h.readUInt16LE(12) !== 3) {
      throw new Error('unknown replay archive format');
    }
    this.header = h;
    this.chunk = h.readUInt32LE(0x6c); // an MD5 follows every chunk of this size
    const table = (offsetAt, countAt, name) => {
      const start = this.base + h.readUInt32LE(offsetAt);
      const end = start + 16 * h.readUInt32LE(countAt);
      if (end > file.length) throw new Error('the replay file is incomplete');
      const raw = file.subarray(start, end);
      return { raw, plain: crypt(raw, mpqHash(name, HASH.KEY), true) };
    };
    this.hashes = table(16, 24, '(hash table)');
    this.blocks = table(20, 28, '(block table)');
    if (!md5(this.blocks.raw).equals(h.subarray(0x70, 0x80)) || !md5(h.subarray(0, 0xc0)).equals(h.subarray(0xc0, 0xd0))) {
      throw new Error('the replay file is damaged');
    }
  }

  /** Position in the block table. */
  indexOf(name) {
    const { plain } = this.hashes;
    const [a, b] = [mpqHash(name, HASH.NAME_A), mpqHash(name, HASH.NAME_B)];
    for (let i = 0; i < plain.length; i += 16) {
      if (plain.readUInt32LE(i) === a && plain.readUInt32LE(i + 4) === b) {
        const index = plain.readUInt32LE(i + 12);
        if (index < this.blocks.plain.length / 16) return index;
      }
    }
    throw new Error(`${name} is not in the replay`);
  }

  read(name) {
    const at = 16 * this.indexOf(name);
    const [offset, packed, size, flags] = [0, 4, 8, 12].map((n) => this.blocks.plain.readUInt32LE(at + n));
    const start = this.base + offset;
    if (!(flags & FLAG_EXISTS) || !(flags & FLAG_SINGLE_UNIT) || flags & FLAG_ENCRYPTED || start + packed > this.file.length) {
      throw new Error(`${name} is stored in an unknown way`);
    }
    const raw = this.file.subarray(start, start + packed);
    if (!(flags & FLAG_COMPRESSED) || packed >= size) return Buffer.from(raw);
    let data;
    if (raw[0] === 0x10) data = bunzip2(raw.subarray(1));
    else if (raw[0] === 0x02) data = zlib.inflateSync(raw.subarray(1), { maxOutputLength: size });
    else throw new Error(`${name} has an unknown compression`);
    if (data.length !== size) throw new Error(`${name} is damaged`);
    return data;
  }

  /** Copy of the file with other contents for some of its files, all checksums included. */
  withFiles(changes) {
    const attributes = this.read(ATTRIBUTES);
    const flags = attributes.readUInt32LE(4);
    const count = this.blocks.plain.length / 16;
    const crcAt = 8;
    const md5At = 8 + (flags & 1 ? 4 * count : 0) + (flags & 2 ? 8 * count : 0);
    if (attributes.readUInt32LE(0) !== 100 || !(flags & 1) || !(flags & 4) || md5At + 16 * count > attributes.length) {
      throw new Error('unknown replay checksums');
    }
    const blocks = Buffer.from(this.blocks.plain);
    const parts = [this.file];
    let size = this.file.length - this.base;
    const append = (data) => { parts.push(data); size += data.length; };
    const put = (index, data) => { // stored as it is: equal sizes mean "not compressed"
      blocks.writeUInt32LE(size, 16 * index);
      blocks.writeUInt32LE(data.length, 16 * index + 4);
      blocks.writeUInt32LE(data.length, 16 * index + 8);
      append(data);
      for (let i = 0; this.chunk && i < data.length; i += this.chunk) append(md5(data.subarray(i, i + this.chunk)));
    };
    for (const [name, data] of Object.entries(changes)) {
      const index = this.indexOf(name);
      const old = this.read(name);
      if (attributes.readUInt32LE(crcAt + 4 * index) !== zlib.crc32(old)
        || !md5(old).equals(attributes.subarray(md5At + 16 * index, md5At + 16 * index + 16))) throw new Error(`${name} is damaged`);
      attributes.writeUInt32LE(zlib.crc32(data), crcAt + 4 * index);
      md5(data).copy(attributes, md5At + 16 * index);
      put(index, data);
    }
    put(this.indexOf(ATTRIBUTES), attributes);

    const header = Buffer.from(this.header);
    header.writeUInt32LE(size, 16);
    append(this.hashes.raw);
    const table = crypt(blocks, mpqHash('(block table)', HASH.KEY), false);
    header.writeUInt32LE(size, 20);
    append(table);
    header.writeUInt32LE(size, 8);
    header.writeBigUInt64LE(BigInt(size), 0x2c);
    // SC2 would read the old contents through the newer tables (HET, BET), so there are none.
    header.fill(0, 0x34, 0x44);
    header.fill(0, 0x5c, 0x6c);
    header.fill(0, 0xa0, 0xc0);
    md5(table).copy(header, 0x70);
    md5(header.subarray(0, 0xc0)).copy(header, 0xc0);
    const out = Buffer.concat(parts);
    header.copy(out, this.base);
    return out;
  }
}

// --- Self-describing data (header, details) ------------------------------------------------------

/** Structs become { [tag]: value }, integers numbers, blobs Buffers. */
function decodeVersioned(buf) {
  let pos = 0;
  const byte = () => {
    if (pos >= buf.length) throw new Error('truncated replay data');
    return buf[pos++];
  };
  const int = () => {
    let b = byte();
    const negative = b & 1;
    let v = (b >> 1) & 0x3f;
    for (let scale = 64; b & 0x80; scale *= 128) {
      b = byte();
      v += (b & 0x7f) * scale;
    }
    return negative ? -v : v;
  };
  const take = (n) => {
    if (n < 0 || pos + n > buf.length) throw new Error('truncated replay data');
    pos += n;
    return buf.subarray(pos - n, pos);
  };
  const value = (depth) => {
    if (depth > 20) throw new Error('bad replay data');
    const kind = byte();
    switch (kind) {
      case 0: return Array.from({ length: Math.min(int(), buf.length) }, () => value(depth + 1));
      case 1: { const n = int(); return take(Math.ceil(n / 8)); }
      case 2: return take(int());
      case 3: { const tag = int(); return { [tag]: value(depth + 1) }; }
      case 4: return byte() ? value(depth + 1) : null;
      case 5: {
        const out = {};
        for (let n = int(); n > 0; n--) { const tag = int(); out[tag] = value(depth + 1); }
        return out;
      }
      case 6: return byte();
      case 7: return take(4);
      case 8: return take(8);
      case 9: return int();
      default: throw new Error('bad replay data');
    }
  };
  return value(0);
}

// --- replay.initData (bit-packed) -----------------------------------------------------------------

/**
 * Where m_isRealtimeMode is in replay.initData of SUPPORTED_BUILD, in bits, and its value. It is the
 * last field of m_gameDescription, so everything before it has to be walked through.
 */
function findRealtimeFlag(buf) {
  let pos = 0;
  const bits = (n) => { // low bits of a byte first, high bits of a value first
    if (pos + n > buf.length * 8) throw new Error('truncated replay.initData');
    let v = 0;
    while (n > 0) {
      const o = pos & 7;
      const k = Math.min(8 - o, n);
      v = v * 2 ** k + ((buf[pos >> 3] >> o) & ((1 << k) - 1));
      pos += k;
      n -= k;
    }
    return v;
  };
  const blob = (sizeBits) => {
    const n = bits(sizeBits);
    pos = Math.ceil(pos / 8) * 8;
    if (pos + n * 8 > buf.length * 8) throw new Error('truncated replay.initData');
    pos += n * 8;
    return buf.toString('utf8', pos / 8 - n, pos / 8);
  };
  const optional = (read) => { if (bits(1)) read(); };
  const cacheHandle = () => {
    pos = Math.ceil(pos / 8) * 8;
    bits(320);
  };

  for (let users = bits(5); users > 0; users--) {
    blob(8); // name
    optional(() => blob(8)); // clan tag
    optional(cacheHandle); // clan logo
    optional(() => bits(8)); // highest league
    optional(() => bits(32)); // combined race levels
    bits(32); // random seed
    optional(() => bits(8)); // race
    optional(() => bits(8)); // team
    bits(4); // test map, test auto, examine, custom interface
    bits(32); // test type
    bits(2); // observe
    for (let i = 0; i < 3; i++) blob(9); // hero, skin, mount
    blob(7); // toon handle
    optional(() => bits(32)); // scaled rating
  }
  bits(32); // random value
  blob(10); // game cache name
  bits(11 + 3 * 2 + 64 + 1); // game options
  bits(3 + 3); // speed, type
  bits(5 + 5 + 5); // users, observers, players
  bits(4 + 6 + 8 + 8); // teams (2 of them - 1), colors, races, controls
  bits(8 + 8 + 32); // map size and checksum
  const mapFileName = blob(11);
  blob(8); // map author
  bits(32); // mod checksum
  for (let slots = bits(5); slots > 0; slots--) {
    for (const sizeBits of [6, 8, 6, 8, 2, 8]) bits(bits(sizeBits)); // allowed colors, races, ...
  }
  bits(6 + 8); // default difficulty, AI build
  for (let handles = bits(6); handles > 0; handles--) cacheHandle();
  bits(5); // extension mods, Blizzard map, FFA, co-op
  const at = pos;
  return { at, realtime: bits(1) === 1, mapFileName };
}

// --- Public ---------------------------------------------------------------------------------------

/**
 * @returns {{ build: number, loops: number, seconds: number, mapFileName: string, players: { name: string, race: string }[] }}
 *   Throws with a readable reason for a file that cannot be read.
 */
function readReplay(file) {
  const archive = new Archive(file);
  const header = decodeVersioned(file.subarray(16, 16 + file.readUInt32LE(12)));
  const details = decodeVersioned(archive.read(DETAILS));
  const loops = header[3];
  const build = header[1]?.[5];
  if (!Number.isInteger(loops) || !Number.isInteger(build) || !Array.isArray(details[0])) throw new Error('unknown replay format');
  return {
    build,
    loops,
    seconds: Math.floor(loops / LOOPS_PER_SECOND),
    mapFileName: findMapFileName(archive, build),
    players: details[0].map((p) => ({ name: String(p[0] || ''), race: String(p[2] || ''), human: p[4] === 2, observes: p[7] > 0 })),
  };
}

function findMapFileName(archive, build) {
  if (build !== SUPPORTED_BUILD) return '';
  return findRealtimeFlag(archive.read(INIT)).mapFileName.split(/[\\/]/).pop();
}

/**
 * Is this a whole replay? Null, or what is wrong. The archive's own checksums decide; a format that
 * only this reader does not know, such as another build's, is no fault of the file.
 */
function checkReplay(file) {
  try {
    const { loops } = readReplay(file);
    return loops > 0 ? null : 'the replay is empty';
  } catch (err) {
    return /^unknown /.test(err.message) ? null : err.message;
  }
}

/** Why this replay cannot be resumed, or null. */
function resumeBlocker(info) {
  if (info.build !== SUPPORTED_BUILD) return `it was recorded with another StarCraft II build (${info.build})`;
  if (info.players.length !== 2 || info.players.some((p) => !p.human || p.observes)) return 'it is not a match between two people';
  return null;
}

/**
 * Copy of a replay in which m_isRealtimeMode is off. With the flag on, SC2 plays the replay by
 * itself, ignores Step and TakeOver, and ends the match with the recording.
 */
function toSteppedReplay(file) {
  const archive = new Archive(file);
  if (readReplay(file).build !== SUPPORTED_BUILD) throw new Error('another StarCraft II build');
  const init = archive.read(INIT);
  const { at, realtime } = findRealtimeFlag(init);
  if (!realtime) return Buffer.from(file);
  const byte = at >> 3;
  const changed = Buffer.from(init);
  changed[byte] ^= 1 << (at & 7);
  // The backup holds the same data with a shorter start.
  const backup = archive.read(INIT_BACKUP);
  const shift = init.length - backup.length;
  const around = (b, i) => b.subarray(i - 12, i + 40);
  if (byte - shift < 12 || !around(init, byte).equals(around(backup, byte - shift))) throw new Error('unknown replay.initData.backup');
  backup[byte - shift] = changed[byte];
  const out = archive.withFiles({ [INIT]: changed, [INIT_BACKUP]: backup });
  const check = new Archive(out);
  if (findRealtimeFlag(check.read(INIT)).realtime || !check.read(INIT_BACKUP).equals(backup)) throw new Error('the replay could not be converted');
  return out;
}

module.exports = {
  readReplay, checkReplay, resumeBlocker, toSteppedReplay, findRealtimeFlag, LOOPS_PER_SECOND, SUPPORTED_BUILD, mpq: { mpqHash, crypt, HASH }, // mpq: for the tests
};
