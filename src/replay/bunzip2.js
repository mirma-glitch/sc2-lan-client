'use strict';

const MAX_OUTPUT = 4 * 1024 * 1024; // the files read here have a few KB

/** Decompresses one bzip2 stream. Throws on anything malformed. Checksums are left to the caller. */
function bunzip2(input) {
  let pos = 0;
  const bit = () => {
    if (pos >= input.length * 8) throw new Error('bzip2: truncated');
    const b = (input[pos >> 3] >> (7 - (pos & 7))) & 1;
    pos++;
    return b;
  };
  const bits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + bit();
    return v;
  };

  if (bits(24) !== 0x425a68) throw new Error('bzip2: bad header');
  const level = bits(8) - 0x30;
  if (level < 1 || level > 9) throw new Error('bzip2: bad header');
  const blockLimit = level * 100000;
  const out = [];
  let total = 0;
  for (;;) {
    const magic = bits(48);
    if (magic === 0x177245385090) break;
    if (magic !== 0x314159265359) throw new Error('bzip2: bad block');
    const block = readBlock(bit, bits, blockLimit);
    total += block.length;
    if (total > MAX_OUTPUT) throw new Error('bzip2: too large');
    out.push(block);
  }
  return Buffer.concat(out);
}

function readBlock(bit, bits, blockLimit) {
  bits(32); // checksum
  if (bit()) throw new Error('bzip2: randomised blocks are not supported');
  const origin = bits(24);

  const groups = bits(16);
  const used = [];
  for (let i = 0; i < 16; i++) {
    if (!(groups & (0x8000 >> i))) continue;
    const map = bits(16);
    for (let j = 0; j < 16; j++) if (map & (0x8000 >> j)) used.push(i * 16 + j);
  }
  const tableCount = bits(3);
  const selectorCount = bits(15);
  if (!used.length || tableCount < 2 || tableCount > 6 || !selectorCount) throw new Error('bzip2: bad tables');

  const order = [...Array(tableCount).keys()];
  const selectors = [];
  for (let i = 0; i < selectorCount; i++) {
    let j = 0;
    while (bit()) if (++j >= tableCount) throw new Error('bzip2: bad selector');
    const [t] = order.splice(j, 1);
    order.unshift(t);
    selectors.push(t);
  }

  const alphabet = used.length + 2;
  const tables = [];
  for (let t = 0; t < tableCount; t++) {
    let length = bits(5);
    const lengths = [];
    for (let i = 0; i < alphabet; i++) {
      while (bit()) {
        length += bit() ? -1 : 1;
        if (length < 1 || length > 20) throw new Error('bzip2: bad code length');
      }
      lengths.push(length);
    }
    tables.push(huffman(lengths));
  }

  const end = alphabet - 1;
  const front = [...used];
  const data = [];
  let run = 0;
  let runBit = 1;
  const flushRun = () => {
    if (data.length + run > blockLimit) throw new Error('bzip2: block too large');
    for (; run > 0; run--) data.push(front[0]);
    runBit = 1;
  };
  let group = 0;
  let left = 0;
  let table;
  for (;;) {
    if (!left) {
      if (group >= selectors.length) throw new Error('bzip2: out of selectors');
      table = tables[selectors[group++]];
      left = 50;
    }
    left--;
    const symbol = table(bit);
    if (symbol <= 1) {
      run += runBit * (symbol + 1);
      runBit *= 2;
      if (run > blockLimit) throw new Error('bzip2: block too large');
      continue;
    }
    flushRun();
    if (symbol === end) break;
    const [value] = front.splice(symbol - 1, 1);
    front.unshift(value);
    data.push(value);
  }
  if (origin >= data.length) throw new Error('bzip2: bad origin');

  // Burrows-Wheeler
  const starts = new Array(257).fill(0);
  for (const b of data) starts[b + 1]++;
  for (let i = 0; i < 256; i++) starts[i + 1] += starts[i];
  const nextOf = new Uint32Array(data.length);
  for (let i = 0; i < data.length; i++) nextOf[starts[data[i]]++] = i;

  // Runs of 4 equal bytes are followed by a repeat count
  const out = [];
  let at = nextOf[origin];
  let same = 0;
  let previous = -1;
  for (let i = 0; i < data.length; i++) {
    const b = data[at];
    at = nextOf[at];
    if (same === 4) {
      for (let k = 0; k < b; k++) out.push(previous);
      same = 0;
      previous = -1;
    } else {
      same = b === previous ? same + 1 : 1;
      previous = b;
      out.push(b);
    }
    if (out.length > MAX_OUTPUT) throw new Error('bzip2: too large');
  }
  return Buffer.from(out);
}

/** A decoder for canonical codes with these lengths: (bit) => symbol. */
function huffman(lengths) {
  const codes = new Map(); // length -> Map(code -> symbol)
  let code = 0;
  for (let n = 1; n <= 20; n++) {
    const level = new Map();
    lengths.forEach((length, symbol) => { if (length === n) level.set(code++, symbol); });
    codes.set(n, level);
    code *= 2;
  }
  return (bit) => {
    let v = 0;
    for (let n = 1; n <= 20; n++) {
      v = v * 2 + bit();
      const symbol = codes.get(n).get(v);
      if (symbol !== undefined) return symbol;
    }
    throw new Error('bzip2: bad code');
  };
}

module.exports = { bunzip2 };
