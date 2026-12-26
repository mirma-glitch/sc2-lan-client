'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bunzip2 } = require('../src/replay/bunzip2');
const { readReplay, resumeBlocker, toSteppedReplay, findRealtimeFlag } = require('../src/replay/replayFile');
const { encodeRequest, decodeResponse, parseFields, encodeVarint } = require('../src/proto/sc2proto');
const { makeReplay, initData } = require('./helper/replayFixture');

test('bunzip2 reads what bzip2 wrote, and refuses cut data', () => {
  const packed = Buffer.from('QlpoOTFBWSZTWX6tpKQAAMD/////////////////////////////////////////////sAD7TCAAAAAAmAABMADRMAAAARgEwAAAAAmAANAAAAAAAAAAAAJgAAAEmAAmAAJgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAANKplNkjyMobUepoxNGhppo0NGTTBMmQ0NBowIGhgQzIZR5AIMgyMjIyDEBoMEyNMQGgAGI00GmJiNMJkyaaaaZMjFqBgzgFE0bUsDgjh1TVDx/B4TCqqDDYdDiFbE4pXWFlOtPIBDYgEDJEBjSEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj9AQUJDREVGR0hJSktMTU5PUFFScXJzdHXVavWa3XO2v2DQAQvR/s6CeEQBAwA9PaMAhskoAIaLaPr8iRpACEAmAIHjqQ4AQSm0BEQHZ2x80AQTECCc7BQaEAFBHpde3x9fn+AgYKDhIWGh4iJiv9FxkbHR8hIyUnKSstLzEyBmpucnZ6foKGio6SlpqeoqaqrrK2ur7CxsrO0tba3AXCZc3V3eXt9f4GDhYeJi42PkZOVl5mbnZ+ho6Wnqautr7Gztbe5u72/wcPF/+Pk5ebn6Onq6+zt7u/w8fLz9PX2AAnuB+Pn6+xdyRThQkH6tpKQ', 'base64');
  const all = Buffer.concat([Buffer.from('resume a replay '.repeat(20)), Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.alloc(700, 'a')]);
  assert.ok(bunzip2(packed).equals(all));
  assert.throws(() => bunzip2(packed.subarray(0, packed.length - 40)));
  assert.throws(() => bunzip2(Buffer.from('not bzip2')));
});

test('replay: map, players, length and build', () => {
  assert.deepEqual(readReplay(makeReplay()), {
    build: 98745, loops: 22400, seconds: 1000, mapFileName: 'UnitTestMap.SC2Map',
    players: [{ name: 'Ann', race: 'Protoss', human: true, observes: false }, { name: 'Ben', race: 'Zerg', human: true, observes: false }],
  });
});

test('replay: which ones can be resumed', () => {
  const why = (opts) => resumeBlocker(readReplay(makeReplay(opts)));
  const [ann, ben] = [{ name: 'Ann', race: 'Zerg' }, { name: 'Ben', race: 'Zerg' }];
  assert.equal(why(), null);
  assert.match(why({ build: 90000 }), /another StarCraft II build \(90000\)/);
  for (const players of [[ann], [ann, ben, ann], [ann, { ...ben, control: 3 }], [ann, { ...ben, observe: 1 }]]) assert.match(why({ players }), /two people/);
});

test('replay: the copy for SC2 differs only in the realtime flag; the original stays as it is', () => {
  const file = makeReplay();
  const before = Buffer.from(file);
  const copy = toSteppedReplay(file);
  assert.ok(file.equals(before));
  assert.deepEqual(readReplay(copy), readReplay(file));
  const { data, at } = initData({ mapFileName: 'UnitTestMap.SC2Map', realtime: true });
  assert.deepEqual(findRealtimeFlag(data), { at, realtime: true, mapFileName: 'Maps\\SC2LAN\\UnitTestMap.SC2Map' });
  const stepped = initData({ mapFileName: 'UnitTestMap.SC2Map', realtime: false }).data;
  assert.ok(copy.includes(stepped));
  assert.ok(toSteppedReplay(copy).equals(copy), 'nothing left to change');
});

test('replay: damaged, cut and foreign files are refused with a reason', () => {
  const file = makeReplay();
  assert.throws(() => readReplay(Buffer.from('hello')), /not a StarCraft II replay/);
  assert.throws(() => readReplay(file.subarray(0, file.length - 30)), /incomplete/);
  for (const at of [1024 + 0x20, file.length - 5]) { // header, block table
    const bad = Buffer.from(file);
    bad[at] ^= 1;
    assert.throws(() => readReplay(bad), /damaged/);
  }
  const bad = Buffer.from(file);
  bad[file.indexOf('Somebody')] ^= 1; // in replay.initData, whose checksum no longer fits
  assert.throws(() => toSteppedReplay(bad), /damaged/);
});

test('SC2 API: the requests for resuming, and their answers', () => {
  const fieldsOf = (buf) => [...parseFields(buf)].map((f) => f.field ?? f.fieldNumber ?? f.number);
  assert.ok(fieldsOf(encodeRequest({ step: { count: 8 } })).includes(12));
  assert.ok(fieldsOf(encodeRequest({ warmstartGame: { replayData: Buffer.from('r'), mapData: Buffer.from('m') } })).includes(23));
  assert.ok(fieldsOf(encodeRequest({ takeOver: {} })).includes(24));
  const message = (field, body) => Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(body.length), body]);
  assert.equal(decodeResponse(message(12, Buffer.from([8, 9]))).step.gameLoop, 9);
  const failed = decodeResponse(message(23, Buffer.concat([Buffer.from([8, 1]), message(2, Buffer.from('bad'))]))).warmstartGame;
  assert.deepEqual([failed.error, failed.errorDetails], [1, 'bad']);
  assert.ok(decodeResponse(message(24, Buffer.alloc(0))).takeOver);
});
