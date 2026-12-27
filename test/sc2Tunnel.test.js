'use strict';

const net = require('net');
const dgram = require('dgram');
const test = require('node:test');
const assert = require('node:assert/strict');

const { SC2Tunnel, RUDP_WINDOW, RUDP_FEC_DEPTH } = require('../src/net/sc2Tunnel');
const { buildPortConfig, findFreePort } = require('../src/sc2/launcher');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

/**
 * Creates a bidirectional UDP impairment proxy that injects fixed one-way latency
 * (e.g. 125 ms each way = 250 ms RTT) and deterministic packet loss (e.g. 1% + explicit drops).
 */
async function createUdpImpairmentProxy({ oneWayDelayMs = 125, dropEveryN = 0 }) {
  const sockA = dgram.createSocket('udp4');
  const sockB = dgram.createSocket('udp4');
  let peerA = null;
  let peerB = null;
  let countAtoB = 0;
  let countBtoA = 0;
  let dropped = 0;
  const timers = new Set();

  const forward = (fromSock, toSock, getDest, msg, isAtoB) => {
    if (isAtoB) countAtoB++;
    else countBtoA++;
    const idx = isAtoB ? countAtoB : countBtoA;
    // Never drop initial handshake HELLO/ACK (first 4 packets), then drop every Nth packet
    if (dropEveryN > 0 && idx > 4 && idx % dropEveryN === 0) {
      dropped++;
      return;
    }
    const copy = Buffer.from(msg);
    const t = setTimeout(() => {
      timers.delete(t);
      const dest = getDest();
      if (!dest) return;
      try {
        toSock.send(copy, 0, copy.length, dest.port, dest.address);
      } catch { /* ignore */ }
    }, oneWayDelayMs);
    timers.add(t);
  };

  sockA.on('message', (msg, rinfo) => {
    peerA = { address: rinfo.address, port: rinfo.port };
    forward(sockA, sockB, () => peerB, msg, true);
  });
  sockB.on('message', (msg, rinfo) => {
    peerB = { address: rinfo.address, port: rinfo.port };
    forward(sockB, sockA, () => peerA, msg, false);
  });

  await Promise.all([
    new Promise((r) => sockA.bind(0, '127.0.0.1', r)),
    new Promise((r) => sockB.bind(0, '127.0.0.1', r)),
  ]);

  return {
    portA: sockA.address().port,
    portB: sockB.address().port,
    getStats: () => ({ countAtoB, countBtoA, dropped }),
    close: () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      try { sockA.close(); } catch {}
      try { sockB.close(); } catch {}
    },
  };
}

test('the port search skips the ports a WebSocket cannot be opened to', async (t) => {
  assert.equal(await findFreePort(5060, '127.0.0.1') > 5061, true, 'chosen at random');

  // The port before them is taken: the search goes on past them.
  const taken = net.createServer();
  await new Promise((resolve) => { taken.once('error', resolve).listen(5059, '127.0.0.1', resolve); }); // taken by someone else is as good
  t.after(() => taken.close());
  assert.equal(await findFreePort(5059, '127.0.0.1') > 5061, true, 'after a taken port');

  // Every port that Node refuses is skipped, whatever its version thinks of it.
  for (const port of [1720, 2049, 3659, 4045, 4190, 6000, 6566, 6665, 6697, 10080]) {
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), (err) => err.cause?.message === 'bad port', String(port));
    const found = await findFreePort(port, '127.0.0.1');
    assert.equal(found > port, true, String(port));
    await fetch(`http://127.0.0.1:${found}/`).catch((err) => assert.notEqual(err.cause?.message, 'bad port', String(found)));
  }
});

test('SC2Tunnel SC2T/SC2F/SC2K maintains 16+ Hz pipelined throughput under 250ms RTT + 1%+ packet loss with zero stop-and-wait throttling', async () => {
  assert.ok(RUDP_WINDOW >= 32, 'RUDP sliding window must support 32+ frames in flight');
  assert.ok(RUDP_FEC_DEPTH >= 2, 'SC2T FEC depth must be >= 2x');

  const hostBasePort = await findFreePort(PORT + 200);
  const guestBasePort = await findFreePort(PORT + 300);
  const hostPortConfig = buildPortConfig(hostBasePort, 2);
  const guestPortConfig = buildPortConfig(guestBasePort, 2);
  const wanUdpPort = hostBasePort + 20;

  // 125ms one-way each direction = 250ms RTT; dropEveryN=20 = 5% deterministic loss (harsher than 1%)
  const proxy = await createUdpImpairmentProxy({ oneWayDelayMs: 125, dropEveryN: 20 });

  // Mock SC2 Host TCP server listening on hostPortConfig.serverPorts.basePort (receives Guest's ~16-20 Hz turn frames)
  const receivedFrames = [];
  let recvCarry = Buffer.alloc(0);
  const FRAME_SIZE = 32; // Representative SC2 0x0b turn frame size (15-40B)
  const TOTAL_FRAMES = 40; // 40 frames at 20 Hz = 2.0s stream

  const mockSc2HostTcp = net.createServer((sock) => {
    sock.setNoDelay(true);
    sock.on('data', (chunk) => {
      recvCarry = Buffer.concat([recvCarry, chunk]);
      while (recvCarry.length >= FRAME_SIZE) {
        const frame = recvCarry.subarray(0, FRAME_SIZE);
        recvCarry = recvCarry.subarray(FRAME_SIZE);
        const seq = frame.readUInt32BE(0);
        receivedFrames.push({ seq, receivedAt: Date.now() });
      }
    });
  });
  await new Promise((r) => mockSc2HostTcp.listen(hostPortConfig.serverPorts.basePort, '127.0.0.1', r));

  const hostTunnel = new SC2Tunnel({
    role: 'host',
    sc2Role: 'host',
    portConfig: hostPortConfig,
    clientIndex: 0,
    wanUdpPort,
    relayMode: true,
    sendControl: () => {},
  });
  const guestTunnel = new SC2Tunnel({
    role: 'guest',
    sc2Role: 'guest',
    portConfig: guestPortConfig,
    clientIndex: 0,
    remoteHostIp: '127.0.0.1',
    wanUdpPort: proxy.portB,
    relayMode: true,
    sendControl: () => {},
  });

  let mockSc2GuestTcp = null;
  try {
    await hostTunnel.start();
    await guestTunnel.start();

    // Point both tunnels at opposite sides of the 250ms RTT impairment proxy
    hostTunnel.stunPeer = { address: '127.0.0.1', port: proxy.portA };
    guestTunnel.stunPeer = { address: '127.0.0.1', port: proxy.portB };
    hostTunnel.wanUdp.send(Buffer.from('SC2H'), 0, 4, proxy.portA, '127.0.0.1');
    guestTunnel.wanUdp.send(Buffer.from('SC2H'), 0, 4, proxy.portB, '127.0.0.1');

    // Wait for hole-punch over the 250ms RTT proxy
    const punchDeadline = Date.now() + 3000;
    while ((!hostTunnel.directUdpReady || !guestTunnel.directUdpReady) && Date.now() < punchDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(hostTunnel.directUdpReady, true, 'Host tunnel should punch through 250ms proxy');
    assert.equal(guestTunnel.directUdpReady, true, 'Guest tunnel should punch through 250ms proxy');

    // Connect mock SC2 Guest TCP client to guestTunnel's local basePort proxy
    mockSc2GuestTcp = net.createConnection({ host: '127.0.0.1', port: guestTunnel.bindTcpPort });
    mockSc2GuestTcp.setNoDelay(true);
    await new Promise((r) => mockSc2GuestTcp.once('connect', r));

    // Pump TOTAL_FRAMES (40) frames at ~20-22 Hz (40ms nominal -> ~47ms on Windows 15.6ms timer) over 250ms RTT + loss
    const sendStartAt = Date.now();
    for (let i = 1; i <= TOTAL_FRAMES; i++) {
      const frame = Buffer.alloc(FRAME_SIZE, i & 0xff);
      frame.writeUInt32BE(i, 0);
      mockSc2GuestTcp.write(frame);
      await new Promise((r) => setTimeout(r, 40));
    }

    // Wait for all 40 frames to arrive at Host SC2
    const recvDeadline = Date.now() + 3000;
    while (receivedFrames.length < TOTAL_FRAMES && Date.now() < recvDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const elapsedMs = Date.now() - sendStartAt;

    assert.equal(receivedFrames.length, TOTAL_FRAMES, `Expected all ${TOTAL_FRAMES} frames delivered in order`);
    for (let i = 0; i < TOTAL_FRAMES; i++) {
      assert.equal(receivedFrames[i].seq, i + 1, `Frame ${i} must arrive in strict TCP order`);
    }

    // Under stop-and-wait at 250ms RTT, 40 frames would take >= 10,000 ms (4 Hz).
    // With pipelined sliding window + 3x SC2F FEC, 40 frames @ 20 Hz + 125ms one-way completes in ~2.2-2.7s (>= 15-16 Hz)!
    const firstRecvAt = receivedFrames[0].receivedAt;
    const lastRecvAt = receivedFrames[receivedFrames.length - 1].receivedAt;
    const deliverySpanSec = Math.max(0.1, (lastRecvAt - firstRecvAt) / 1000);
    const effectiveHz = (TOTAL_FRAMES - 1) / deliverySpanSec;

    assert.ok(
      effectiveHz >= 16,
      `Expected >= 16 Hz sustained delivery under 250ms RTT + loss, got ${effectiveHz.toFixed(2)} Hz (total ${elapsedMs}ms)`
    );
    assert.ok(
      guestTunnel.rudpTimeoutRetransmits <= 2,
      `Adaptive SRTT-based RTO must avoid spurious timeout storms at 250ms RTT (got ${guestTunnel.rudpTimeoutRetransmits} timeout retransmits)`
    );
    const proxyStats = proxy.getStats();
    assert.ok(proxyStats.dropped > 0, 'Impairment proxy should have dropped at least 1 packet');
    assert.ok(
      hostTunnel.rudpFecRecovered > 0 || guestTunnel.rudpFastRetransmits > 0,
      `Expected dropped SC2T/SC2F packets to recover via FEC (${hostTunnel.rudpFecRecovered}) or SACK fast-retx (${guestTunnel.rudpFastRetransmits})`
    );
  } finally {
    try { mockSc2GuestTcp?.destroy(); } catch {}
    hostTunnel.stop();
    guestTunnel.stop();
    try { mockSc2HostTcp.close(); } catch {}
    proxy.close();
  }
});
