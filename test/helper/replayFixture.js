'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { mpq: { mpqHash, crypt, HASH } } = require('../../src/replay/replayFile');

const md5 = (b) => crypto.createHash('md5').update(b).digest();
const u32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeUInt32LE(x >>> 0, 4 * i)); return b; };

// Self-describing data, as in replay.details
const int = (v) => { const out = [((v & 0x3f) << 1) | (v > 63 ? 0x80 : 0)]; for (let r = Math.floor(v / 64); r > 0; r = Math.floor(r / 128)) out.push((r & 0x7f) | (r > 127 ? 0x80 : 0)); return Buffer.from(out); };
const kind = (k, ...parts) => Buffer.concat([Buffer.from([k]), ...parts]);
const num = (v) => kind(9, int(v));
const blob = (s) => kind(2, int(Buffer.byteLength(s)), Buffer.from(s));
const struct = (o) => kind(5, int(Object.keys(o).length), ...Object.entries(o).flatMap(([tag, v]) => [int(Number(tag)), v]));
const list = (...v) => kind(0, int(v.length), ...v);

/** replay.initData of build 98745 with no users, no slots and no mods. */
function initData({ mapFileName, realtime }) {
  const out = [];
  let pos = 0;
  const bits = (n, v = 0) => {
    for (let left = n; left > 0;) {
      const o = pos & 7;
      const k = Math.min(8 - o, left);
      left -= k;
      if (!o) out.push(0);
      out[pos >> 3] |= (Math.floor(v / 2 ** left) & ((1 << k) - 1)) << o;
      pos += k;
    }
  };
  const text = (sizeBits, s) => { bits(sizeBits, s.length); pos = Math.ceil(pos / 8) * 8; for (const c of Buffer.from(s)) { out.push(c); pos += 8; } };
  bits(5);
  bits(32, 0x12345678);
  text(10, 'Dflt');
  for (const n of [82, 6, 15, 26, 48]) bits(n);
  text(11, `Maps\\SC2LAN\\${mapFileName}`);
  text(8, 'Somebody');
  bits(32); bits(5); bits(14); bits(6); bits(5);
  const at = pos;
  bits(1, realtime ? 1 : 0);
  bits(7, 0x55);
  return { data: Buffer.concat([Buffer.from(out), Buffer.alloc(60, 0xa7)]), at };
}

/** A made-up .SC2Replay with just the files the app reads, one of them compressed. No real match, no real names. */
function makeReplay({ build = 98745, loops = 22400, mapFileName = 'UnitTestMap.SC2Map', realtime = true, players } = {}) {
  const init = initData({ mapFileName, realtime }).data;
  const who = players || [{ name: 'Ann', race: 'Protoss' }, { name: 'Ben', race: 'Zerg' }];
  const details = struct({ 0: list(...who.map((p) => struct({ 0: blob(p.name), 2: blob(p.race), 4: num(p.control ?? 2), 7: num(p.observe ?? 0) }))), 1: blob('Unit Test') });
  const files = [['replay.details', details, true], ['replay.initData', init], ['replay.initData.backup', init.subarray(5)], ['other', Buffer.alloc(900, 7), true]];
  const count = files.length + 1;
  const all = files.map((f) => f[1]);
  files.push(['(attributes)', Buffer.concat([u32(100, 5), ...all.map((d) => u32(zlib.crc32(d))), u32(0), ...all.map(md5), Buffer.alloc(16)])]);

  const parts = [Buffer.alloc(208)];
  let size = 208;
  const blocks = files.map(([, data, packed]) => {
    const stored = packed ? Buffer.concat([Buffer.from([2]), zlib.deflateSync(data)]) : data;
    parts.push(stored);
    size += stored.length;
    const compressed = packed && stored.length < data.length;
    if (!compressed && packed) { parts[parts.length - 1] = data; size += data.length - stored.length; }
    const length = parts.at(-1).length;
    return u32(size - length, length, data.length, 0x81000000 + (compressed ? 0x200 : 0));
  });
  const hashes = files.map(([name], i) => u32(mpqHash(name, HASH.NAME_A), mpqHash(name, HASH.NAME_B), 0, i));
  while (hashes.length < 8) hashes.push(u32(0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff));
  const hashTable = crypt(Buffer.concat(hashes), mpqHash('(hash table)', HASH.KEY), false);
  const blockTable = crypt(Buffer.concat(blocks), mpqHash('(block table)', HASH.KEY), false);
  const header = parts[0];
  header.write('MPQ\x1a', 'latin1');
  header.writeUInt32LE(208, 4);
  header.writeUInt16LE(3, 12);
  [size, size + hashTable.length, 8, count].forEach((v, i) => header.writeUInt32LE(v, 16 + 4 * i));
  md5(blockTable).copy(header, 0x70);
  md5(header.subarray(0, 0xc0)).copy(header, 0xc0);

  const about = struct({ 1: struct({ 5: num(build) }), 3: num(loops) });
  const front = Buffer.alloc(1024);
  Buffer.concat([Buffer.from('MPQ\x1b', 'latin1'), u32(1008, 1024, about.length), about]).copy(front);
  return Buffer.concat([front, ...parts, hashTable, blockTable]);
}

module.exports = { makeReplay, initData };
