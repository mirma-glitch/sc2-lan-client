'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  Race,
  PlayerType,
  Status,
  encodeVarint,
  decodeVarint,
  parseFields,
  encodeRequest,
  decodeResponse,
} = require('../src/proto/sc2proto');
const { buildPortConfig } = require('../src/sc2/launcher');
const { LobbyHost } = require('../src/net/lobbyHost');
const { createDirectoryServer } = require('../master-server/server');
const { DirectoryClient } = require('../src/net/directoryClient');
const { SC2Tunnel, encodeBinaryTcpFrame, decodeBinaryTcpFrame } = require('../src/net/sc2Tunnel');
const net = require('node:net');
const dgram = require('node:dgram');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

test('fair play: the app has no way to send a debug command, and fog of war stays on unless a caller says otherwise', () => {
  assert.equal(encodeRequest({ debug: { gameState: 5 } }).length, 0, 'RequestDebug is not implemented');
  const fields = (extra) => encodeRequest({ createGame: { localMap: { mapPath: 'M' }, playerSetup: [], ...extra } });
  assert.deepEqual(fields({}), fields({ disableFog: false }));
  assert.notDeepEqual(fields({}), fields({ disableFog: true }));
  // Only a spectator's own SC2, which is in no match with the players, may ask for it.
  const src = path.join(__dirname, '..', 'src');
  const asking = fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js') && /disableFog: true/.test(fs.readFileSync(path.join(src, f), 'utf8')));
  assert.deepEqual(asking.map((f) => path.basename(f)), ['resumeViewer.js']);
});

test('protobuf varint round-trip', () => {
  for (const num of [0, 1, 127, 128, 300, 5677, 98745, 2147483647]) {
    const encoded = encodeVarint(num);
    const { value, next } = decodeVarint(encoded, 0);
    assert.equal(value, num);
    assert.equal(next, encoded.length);
  }
});

test('encodeRequest creates valid RequestCreateGame + RequestJoinGame wire payloads', () => {
  const createBuf = encodeRequest(
    {
      createGame: {
        localMap: { mapPath: 'C:\\SC2\\Maps\\Test.SC2Map' },
        playerSetup: [
          { type: PlayerType.Participant, race: Race.Terran, playerName: 'Host' },
          { type: PlayerType.Participant, race: Race.Zerg, playerName: 'Guest' },
        ],
        disableFog: false,
        realtime: true,
      },
    },
    42
  );

  const outer = parseFields(createBuf);
  assert.equal(outer.find((f) => f.fieldNumber === 97)?.value, 42);
  const createMsg = outer.find((f) => f.fieldNumber === 1);
  assert.ok(createMsg, 'Expected field 1 (create_game)');
  const inner = parseFields(createMsg.value);
  const playerSetups = inner.filter((f) => f.fieldNumber === 3);
  assert.equal(playerSetups.length, 2);
  assert.equal(inner.find((f) => f.fieldNumber === 6)?.value, 1); // realtime = true

  const joinBuf = encodeRequest(
    {
      joinGame: {
        race: Race.Protoss,
        options: { raw: true, score: true },
        sharedPort: 5677,
        serverPorts: { gamePort: 5678, basePort: 5679 },
        clientPorts: [{ gamePort: 5680, basePort: 5681 }],
        playerName: 'Artanis',
        hostIp: '192.168.1.50',
      },
    },
    7
  );

  const joinOuter = parseFields(joinBuf);
  assert.equal(joinOuter.find((f) => f.fieldNumber === 97)?.value, 7);
  const joinInner = parseFields(joinOuter.find((f) => f.fieldNumber === 2).value);
  assert.equal(joinInner.find((f) => f.fieldNumber === 1)?.value, Race.Protoss);
  assert.equal(joinInner.find((f) => f.fieldNumber === 6)?.value, 5677);
  assert.equal(joinInner.find((f) => f.fieldNumber === 7)?.value.toString('utf8'), 'Artanis');
  assert.equal(joinInner.find((f) => f.fieldNumber === 8)?.value.toString('utf8'), '192.168.1.50');

  const pingFields = parseFields(encodeRequest({ ping: true }, 1));
  assert.ok(pingFields.some((f) => f.fieldNumber === 19), 'ping must use field 19');
  const saveReplayFields = parseFields(encodeRequest({ saveReplay: true }, 2));
  assert.ok(saveReplayFields.some((f) => f.fieldNumber === 15), 'save_replay must use field 15');
});

test('decodeResponse decodes ResponseJoinGame and Status', () => {
  // Craft a raw Response: field 2 (join_game { player_id=2 }), field 97 (id=9), field 99 (status=in_game=3)
  const joinPayload = Buffer.concat([encodeVarint((1 << 3) | 0), encodeVarint(2)]);
  const responseBuf = Buffer.concat([
    encodeVarint((2 << 3) | 2),
    encodeVarint(joinPayload.length),
    joinPayload,
    encodeVarint((97 << 3) | 0),
    encodeVarint(9),
    encodeVarint((99 << 3) | 0),
    encodeVarint(Status.in_game),
  ]);

  const decoded = decodeResponse(responseBuf);
  assert.equal(decoded.id, 9);
  assert.equal(decoded.status, Status.in_game);
  assert.equal(decoded.statusName, 'in_game');
  assert.equal(decoded.joinGame.playerId, 2);
});

test('buildPortConfig allocates distinct ports for 2-player and 4-player matches', () => {
  const pc2 = buildPortConfig(6000, 2);
  assert.equal(pc2.sharedPort, 6000);
  assert.deepEqual(pc2.serverPorts, { gamePort: 6001, basePort: 6002 });
  assert.deepEqual(pc2.clientPorts, [{ gamePort: 6003, basePort: 6004 }]);

  const pc4 = buildPortConfig(6100, 4);
  assert.equal(pc4.clientPorts.length, 3);
  assert.deepEqual(pc4.clientPorts[2], { gamePort: 6107, basePort: 6108 });
});

test('LobbyHost supports guest WebSocket join, chat, race change, map download, and launch signals', async () => {
  // Create a dummy map file in temp dir
  const tmpMap = path.join(os.tmpdir(), `sc2lan_test_${Date.now()}.SC2Map`);
  fs.writeFileSync(tmpMap, Buffer.from('DUMMY_SC2_MAP_CONTENT'));

  const host = new LobbyHost({
    name: 'Test LAN Match',
    hostName: 'Raynor',
    hostIp: '127.0.0.1',
    lanOnly: true,
    map: {
      name: 'TestMap',
      fileName: path.basename(tmpMap),
      relativePath: path.basename(tmpMap),
      fullPath: tmpMap,
      size: 21,
    },
    sc2Version: 'Base98745',
    maxPlayers: 2,
    lobbyPort: PORT,
  });

  const port = await host.start();
  try {
    // 1. Verify HTTP /map download
    const mapResp = await fetch(`http://127.0.0.1:${port}/map`);
    assert.equal(mapResp.status, 200);
    assert.equal(await mapResp.text(), 'DUMMY_SC2_MAP_CONTENT');

    // 2. Connect a guest via WebSocket
    const messages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'hello', name: 'Kerrigan', race: 'Zerg', hasMap: true }));
      });
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data);
        messages.push(msg);
        if (msg.type === 'welcome') resolve();
      });
      ws.addEventListener('error', reject);
    });

    assert.equal(host.slots[1].name, 'Kerrigan');
    assert.equal(host.slots[1].race, 'Zerg');

    // 3. Guest readies up and prepares launch
    ws.send(JSON.stringify({ type: 'set_ready', ready: true }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(host.slots[1].ready, true);

    const launchPayload = host.prepareLaunch();
    host.signalJoinGame(launchPayload);
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(messages.some((m) => m.type === 'launch_prepare'));
    assert.ok(messages.some((m) => m.type === 'launch_join'));

    ws.close();
  } finally {
    host.close();
    try { fs.unlinkSync(tmpMap); } catch { /* ignore */ }
  }
});

test('Global Directory Server + DirectoryClient auto-discovers hosted games without entering IPs', async () => {
  const dirServer = createDirectoryServer();
  await new Promise((resolve) => dirServer.listen(0, '127.0.0.1', resolve));
  const { port } = dirServer.address();
  const url = `http://127.0.0.1:${port}`;

  const hostClient = new DirectoryClient(url);
  const guestClient = new DirectoryClient(url);
  try {
    hostClient.advertise(() => ({
      id: 'lobby123',
      name: 'Global 1v1 Ladder',
      hostName: 'Flash',
      hostIp: '203.0.113.10',
      lobbyPort: 7780,
      mapName: 'AcropolisLE',
      playerCount: 1,
      maxPlayers: 2,
      sc2Version: 'Base98745',
      region: 'Global',
      status: 'waiting',
    }));

    await new Promise((r) => setTimeout(r, 150));
    await guestClient.pollNow();

    assert.equal(guestClient.connected, true);
    assert.equal(guestClient.getLobbies().length, 1);
    assert.equal(guestClient.getLobbies()[0].name, 'Global 1v1 Ladder');
    assert.equal(guestClient.getLobbies()[0].source, 'global');

    await hostClient.stopAdvertising('lobby123');
    await guestClient.pollNow();
    assert.equal(guestClient.getLobbies().length, 0);
  } finally {
    hostClient.stop();
    guestClient.stop();
    dirServer.close();
  }
});

test('SC2Tunnel bridges both TCP and UDP packets cleanly between Host and Guest', async () => {
  // Use distinct port blocks to simulate two separate PCs' localhosts in one test
  const hostPortConfig = {
    sharedPort: PORT + 100,
    serverPorts: { gamePort: PORT + 101, basePort: PORT + 102 }, // Host SC2 listens here
    clientPorts: [{ gamePort: PORT + 103, basePort: PORT + 104 }], // Host tunnel binds here
  };
  const guestPortConfig = {
    sharedPort: PORT + 200,
    serverPorts: { gamePort: PORT + 201, basePort: PORT + 202 }, // Guest tunnel binds here
    clientPorts: [{ gamePort: PORT + 203, basePort: PORT + 204 }], // Guest SC2 listens here
  };

  let hostTunnel, guestTunnel;
  let wsUdpFallbackCount = 0;
  let binaryTcpCount = 0;
  hostTunnel = new SC2Tunnel({
    role: 'host',
    portConfig: hostPortConfig,
    wanUdpPort: PORT + 305,
    sendControl: (m) => {
      if (m.type === 'tunnel_udp') wsUdpFallbackCount++;
      setImmediate(() => guestTunnel.handleMessage(m));
    },
    sendBinary: (buf) => {
      binaryTcpCount++;
      const f = decodeBinaryTcpFrame(buf);
      setImmediate(() => guestTunnel.handleBinaryTcpData(f.connId, f.data));
    },
  });
  guestTunnel = new SC2Tunnel({
    role: 'guest',
    portConfig: guestPortConfig,
    remoteHostIp: '127.0.0.1',
    wanUdpPort: PORT + 305,
    sendControl: (m) => {
      if (m.type === 'tunnel_udp') wsUdpFallbackCount++;
      setImmediate(() => hostTunnel.handleMessage(m));
    },
    sendBinary: (buf) => {
      binaryTcpCount++;
      const f = decodeBinaryTcpFrame(buf);
      setImmediate(() => hostTunnel.handleBinaryTcpData(f.connId, f.data));
    },
  });

  // Mock Host SC2 TCP server on PORT + 102 and UDP socket on PORT + 101
  const mockHostTcp = net.createServer((s) => s.on('data', (d) => s.write(Buffer.concat([Buffer.from('ECHO:'), d]))));
  await new Promise((r) => mockHostTcp.listen(PORT + 102, '127.0.0.1', r));

  const mockHostUdp = dgram.createSocket('udp4');
  await new Promise((r) => mockHostUdp.bind(PORT + 101, '127.0.0.1', r));
  mockHostUdp.on('message', (msg, rinfo) => {
    mockHostUdp.send(Buffer.concat([Buffer.from('UDP:'), msg]), rinfo.port, '127.0.0.1');
  });

  const mockGuestUdp = dgram.createSocket('udp4');
  await new Promise((r) => mockGuestUdp.bind(PORT + 203, '127.0.0.1', r));

  try {
    await hostTunnel.start();
    await guestTunnel.start();
    // Wait briefly for direct UDP hole-punch handshake
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(hostTunnel.directUdpReady, true, 'Host direct UDP should be punched');
    assert.equal(guestTunnel.directUdpReady, true, 'Guest direct UDP should be punched');

    // 1. Test TCP: Guest SC2 connects to Guest Tunnel (PORT + 202) -> reaches Host SC2 (PORT + 102) -> echoes back
    const tcpReply = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: PORT + 202 });
      sock.on('connect', () => sock.write('HELLO_SC2'));
      sock.on('data', (d) => {
        sock.destroy();
        resolve(d.toString('utf8'));
      });
      sock.on('error', reject);
    });
    assert.equal(tcpReply, 'ECHO:HELLO_SC2');

    // 2. Test UDP: Guest SC2 (PORT + 203) sends to Guest Tunnel (PORT + 201) -> reaches Host SC2 (PORT + 101) -> replies back to Guest SC2 (PORT + 203)
    const udpReply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UDP tunnel timed out')), 3000);
      mockGuestUdp.once('message', (msg) => {
        clearTimeout(timer);
        resolve(msg.toString('utf8'));
      });
      mockGuestUdp.send(Buffer.from('PING_LOCKSTEP'), PORT + 201, '127.0.0.1');
    });
    assert.equal(udpReply, 'UDP:PING_LOCKSTEP');
    assert.equal(wsUdpFallbackCount, 0, 'UDP packets must travel via direct raw UDP, not TCP WebSocket fallback');
    assert.ok(binaryTcpCount >= 2, 'TCP tunnel must use raw binary frames (zero Base64/JSON)');

    // 3. Test FEC Packet-Loss Recovery: simulate dropping pkt #2 on the wire, then sending pkt #3 -> receiver recovers #2!
    const received = [];
    const origLocalSend = hostTunnel.localUdp.send.bind(hostTunnel.localUdp);
    hostTunnel.localUdp.send = (buf, off, len, port, ip) => {
      received.push(buf.subarray(off, off + len).toString('utf8'));
      return origLocalSend(buf, off, len, port, ip);
    };
    const origWanSend = guestTunnel.wanUdp.send.bind(guestTunnel.wanUdp);
    let dropNext = true;
    guestTunnel.wanUdp.send = (buf, off, len, port, ip) => {
      if (dropNext && buf.subarray(0, 4).toString('utf8') === 'SC2R') {
        dropNext = false; // Drop first bundle on purpose!
        return;
      }
      return origWanSend(buf, off, len, port, ip);
    };

    mockGuestUdp.send(Buffer.from('FRAME_A_DROPPED'), PORT + 201, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 30));
    mockGuestUdp.send(Buffer.from('FRAME_B_RECOVER'), PORT + 201, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 80));

    assert.deepEqual(received, ['FRAME_A_DROPPED', 'FRAME_B_RECOVER']);
    assert.ok(hostTunnel.recoveredPackets >= 1, 'Expected FEC to recover dropped packet');
  } finally {
    hostTunnel.stop();
    guestTunnel.stop();
    mockHostTcp.close();
    mockHostUdp.close();
    mockGuestUdp.close();
  }
});
