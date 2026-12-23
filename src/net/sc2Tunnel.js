'use strict';

const net = require('net');
const dgram = require('dgram');
const { discoverStunEndpoint } = require('./stun');

const MAGIC_HELLO = Buffer.from('SC2H'); // 4B: Bidirectional UDP hole-punch hello
const MAGIC_ACK = Buffer.from('SC2A');   // 4B: Bidirectional UDP hole-punch ACK
const MAGIC_REDUNDANT = Buffer.from('SC2R'); // 4B: Redundant FEC bundle: [4B magic][1B count][count x (4B seq + 2B len + payload)]
const MAGIC_PING = Buffer.from('SC2P');  // 12B: [4B magic][8B uint64BE hrtime/ms]
const MAGIC_PONG = Buffer.from('SC2Q');  // 12B: echo of ping timestamp
const MAGIC_TCP = Buffer.from('SC2T');   // Reliable TCP-over-UDP: [4B magic][4B seq][1B op][1B idLen][connId][payload]
const MAGIC_TACK = Buffer.from('SC2K');  // 8B: [4B magic][4B cumulativeAckSeq]

const RUDP_OP_OPEN = 1;
const RUDP_OP_DATA = 2;
const RUDP_OP_CLOSE = 3;
const RUDP_MAX_CHUNK = 960;
const RUDP_WINDOW = 32;

const BIN_TCP_DATA = 0x01; // Binary WS frame prefix for zero-Base64 TCP tunnel chunks
const MAX_UDP_BUNDLE_BYTES = 1200; // Safe under PPPoE/VPN MTU (avoids IP fragmentation)
const REDUNDANCY_DEPTH = 3; // Bundle current packet + up to 2 previous packets (instant loss recovery!)

function encodeBinaryTcpFrame(clientIndex, connId, chunk) {
  const idBuf = Buffer.from(connId, 'utf8');
  const header = Buffer.allocUnsafe(3 + idBuf.length);
  header[0] = BIN_TCP_DATA;
  header[1] = clientIndex & 0xff;
  header[2] = idBuf.length & 0xff;
  idBuf.copy(header, 3);
  return Buffer.concat([header, chunk]);
}

function decodeBinaryTcpFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== BIN_TCP_DATA) return null;
  const clientIndex = buf[1];
  const idLen = buf[2];
  if (buf.length < 3 + idLen) return null;
  const connId = buf.subarray(3, 3 + idLen).toString('utf8');
  const data = buf.subarray(3 + idLen);
  return { clientIndex, connId, data };
}

/**
 * High-Performance SC2 Multiplayer Network Bridge:
 * 1. Direct Raw UDP with automatic NAT hole-punching (zero TCP head-of-line blocking).
 * 2. Sliding-Window Redundant Packet Bundling (FEC): bundles the last 3 SC2 lockstep
 *    packets into each MTU-safe UDP datagram with sequence deduplication, so dropped
 *    internet packets recover in 15-45ms with ZERO retransmit stall.
 * 3. Zero-Base64 Binary WebSocket framing for SC2's TCP control channel (TCP_NODELAY).
 * 4. Live UDP RTT (ping) + recovered-packet telemetry.
 */
class SC2Tunnel {
  constructor({
    role,
    sc2Role,
    portConfig,
    clientIndex = 0,
    remoteHostIp = '',
    wanUdpPort = 5685,
    relayMode = false,
    sendControl,
    sendBinary,
    onStats,
  }) {
    this.role = role;
    this.sc2Role = sc2Role || role;
    this.portConfig = portConfig;
    this.clientIndex = clientIndex;
    this.remoteHostIp = remoteHostIp;
    this.wanUdpPort = wanUdpPort;
    this.relayMode = Boolean(relayMode);
    this.sendControl = sendControl;
    this.sendBinary = sendBinary || null;
    this.onStats = onStats || (() => {});

    const srv = portConfig.serverPorts;
    const cli = portConfig.clientPorts[clientIndex] || portConfig.clientPorts[0];

    if (this.sc2Role === 'host') {
      this.bindUdpPort = cli.gamePort;     // Impersonate SC2 Guest UDP locally (5680)
      this.targetUdpPort = srv.gamePort;   // Deliver to local SC2 Host UDP (5678)
      this.bindTcpPort = cli.basePort;     // Impersonate SC2 Guest TCP locally (5681)
      this.targetTcpPort = srv.basePort;   // Deliver to local SC2 Host TCP (5679)
    } else {
      this.bindUdpPort = srv.gamePort;     // Impersonate SC2 Host UDP locally (5678)
      this.targetUdpPort = cli.gamePort;   // Deliver to local SC2 Guest UDP (5680)
      this.bindTcpPort = srv.basePort;     // Impersonate SC2 Host TCP locally (5679)
      this.targetTcpPort = cli.basePort;   // Deliver to local SC2 Guest TCP (5681)
    }

    this.localUdp = null;
    this.wanUdp = null;
    this.directUdpReady = false;
    this.remoteUdpPeer = null;
    this.stunPeer = null;
    this.localStunEndpoint = null;
    this.punchTimer = null;
    this.pingTimer = null;

    // Reliable TCP-over-UDP state (used in relayMode so SC2 TCP never hits HTTP relay rate limits)
    this.rudpNextSeq = 1;
    this.rudpUnacked = new Map(); // seq -> { pkt, lastSentAt }
    this.rudpExpectedSeq = 1;
    this.rudpRecvBuf = new Map(); // seq -> { op, connId, data }
    this.rudpTimer = null;

    // Redundant UDP FEC state
    this.nextSeq = 1;
    this.recentOutgoing = []; // [{ seq, payload }]
    this.seenSeq = new Set();
    this.highestSeq = 0;

    // Live telemetry
    this.pingMs = null;
    this.recoveredPackets = 0;
    this.totalUdpReceived = 0;

    this.tcpServer = null;
    this.tcpSockets = new Map();
    this.nextConnId = 1;
    this.closed = false;
  }

  async start() {
    this.closed = false;

    // 1. Start Direct WAN UDP socket + FEC + ping probe
    await this._startWanUdp();

    // 2. Bind local UDP proxy socket (talks to local SC2_x64.exe on 127.0.0.1)
    this.localUdp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.localUdp.on('message', (msg) => {
      if (this.closed) return;
      if (this.directUdpReady && this.wanUdp && this.remoteUdpPeer) {
        this._sendRedundantUdp(msg);
        return;
      }
      // Avoid flooding HTTP relay with high-rate UDP packets when in relayMode
      if (this.relayMode) return;
      // Fallback path only if direct UDP is blocked on a direct WebSocket connection
      this.sendControl({
        type: 'tunnel_udp',
        clientIndex: this.clientIndex,
        data: msg.toString('base64'),
      });
    });
    this.localUdp.on('error', () => {});
    await new Promise((resolve, reject) => {
      this.localUdp.once('error', reject);
      this.localUdp.bind(this.bindUdpPort, '127.0.0.1', () => resolve());
    });

    // 3. Bind local TCP proxy server (SC2 control channel)
    this.tcpServer = net.createServer((sock) => {
      if (this.closed) {
        sock.destroy();
        return;
      }
      const connId = `${this.role[0]}${this.nextConnId++}`;
      sock.setNoDelay(true);
      this.tcpSockets.set(connId, sock);

      if (this.relayMode) {
        this._sendRudpControl(RUDP_OP_OPEN, connId, Buffer.alloc(0));
      } else {
        this.sendControl({
          type: 'tunnel_tcp_open',
          clientIndex: this.clientIndex,
          connId,
        });
      }

      sock.on('data', (chunk) => {
        if (this.closed) return;
        this._sendTcpChunk(connId, chunk);
      });

      const onEnd = () => {
        if (this.tcpSockets.delete(connId)) {
          if (this.relayMode) {
            this._sendRudpControl(RUDP_OP_CLOSE, connId, Buffer.alloc(0));
          } else {
            this.sendControl({
              type: 'tunnel_tcp_close',
              clientIndex: this.clientIndex,
              connId,
            });
          }
        }
      };
      sock.on('close', onEnd);
      sock.on('error', onEnd);
    });

    this.tcpServer.on('error', () => {});
    await new Promise((resolve, reject) => {
      this.tcpServer.once('error', reject);
      this.tcpServer.listen(this.bindTcpPort, '127.0.0.1', () => resolve());
    });
  }

  _sendTcpChunk(connId, chunk) {
    if (this.relayMode) {
      for (let off = 0; off < chunk.length; off += RUDP_MAX_CHUNK) {
        const slice = chunk.subarray(off, Math.min(chunk.length, off + RUDP_MAX_CHUNK));
        this._sendRudpControl(RUDP_OP_DATA, connId, slice);
      }
      return;
    }
    if (this.sendBinary) {
      this.sendBinary(encodeBinaryTcpFrame(this.clientIndex, connId, chunk));
    } else {
      this.sendControl({
        type: 'tunnel_tcp_data',
        clientIndex: this.clientIndex,
        connId,
        data: chunk.toString('base64'),
      });
    }
  }

  _sendRudpControl(op, connId, dataBuf) {
    const seq = this.rudpNextSeq++;
    const idBuf = Buffer.from(connId, 'utf8');
    const pkt = Buffer.allocUnsafe(10 + idBuf.length + dataBuf.length);
    MAGIC_TCP.copy(pkt, 0);
    pkt.writeUInt32BE(seq >>> 0, 4);
    pkt[8] = op;
    pkt[9] = idBuf.length & 0xff;
    idBuf.copy(pkt, 10);
    if (dataBuf.length) dataBuf.copy(pkt, 10 + idBuf.length);

    this.rudpUnacked.set(seq, { pkt, lastSentAt: 0 });
    this._flushRudp();
  }

  _flushRudp() {
    if (this.closed || !this.directUdpReady || !this.wanUdp || !this.remoteUdpPeer) return;
    const now = Date.now();
    let inFlight = 0;
    for (const entry of this.rudpUnacked.values()) {
      if (inFlight >= RUDP_WINDOW) break;
      inFlight++;
      if (entry.lastSentAt === 0 || now - entry.lastSentAt >= 80) {
        entry.lastSentAt = now;
        try {
          this.wanUdp.send(entry.pkt, 0, entry.pkt.length, this.remoteUdpPeer.port, this.remoteUdpPeer.address);
        } catch { /* ignore */ }
      }
    }
  }

  _handleRudpPacket(buf, rinfo) {
    if (buf.length < 10) return;
    const seq = buf.readUInt32BE(4);
    const op = buf[8];
    const idLen = buf[9];
    if (buf.length < 10 + idLen) return;
    const connId = buf.subarray(10, 10 + idLen).toString('utf8');
    const data = Buffer.from(buf.subarray(10 + idLen));

    if (seq >= this.rudpExpectedSeq && !this.rudpRecvBuf.has(seq)) {
      this.rudpRecvBuf.set(seq, { op, connId, data });
    }

    while (this.rudpRecvBuf.has(this.rudpExpectedSeq)) {
      const item = this.rudpRecvBuf.get(this.rudpExpectedSeq);
      this.rudpRecvBuf.delete(this.rudpExpectedSeq);
      this.rudpExpectedSeq++;

      if (item.op === RUDP_OP_OPEN) {
        this._openLocalTcpConn(item.connId);
      } else if (item.op === RUDP_OP_DATA) {
        this.handleBinaryTcpData(item.connId, item.data);
      } else if (item.op === RUDP_OP_CLOSE) {
        this._closeLocalTcpConn(item.connId);
      }
    }

    // Send cumulative ACK
    const ack = Buffer.allocUnsafe(8);
    MAGIC_TACK.copy(ack, 0);
    ack.writeUInt32BE((this.rudpExpectedSeq - 1) >>> 0, 4);
    try {
      this.wanUdp.send(ack, 0, 8, rinfo.port, rinfo.address);
    } catch { /* ignore */ }
  }

  _handleRudpAck(buf) {
    if (buf.length < 8) return;
    const ackSeq = buf.readUInt32BE(4);
    for (const seq of this.rudpUnacked.keys()) {
      if (seq <= ackSeq) this.rudpUnacked.delete(seq);
    }
    this._flushRudp();
  }

  _sendRedundantUdp(payload) {
    const seq = this.nextSeq++;
    this.recentOutgoing.unshift({ seq, payload: Buffer.from(payload) });
    if (this.recentOutgoing.length > REDUNDANCY_DEPTH) {
      this.recentOutgoing.length = REDUNDANCY_DEPTH;
    }

    // Pack newest packet + as many recent packets as fit under MAX_UDP_BUNDLE_BYTES
    const entries = [];
    let totalBytes = 5; // 4B magic + 1B count
    for (const item of this.recentOutgoing) {
      const entrySize = 6 + item.payload.length;
      if (entries.length > 0 && totalBytes + entrySize > MAX_UDP_BUNDLE_BYTES) break;
      entries.push(item);
      totalBytes += entrySize;
    }

    const out = Buffer.allocUnsafe(totalBytes);
    MAGIC_REDUNDANT.copy(out, 0);
    out[4] = entries.length;
    let offset = 5;
    for (const item of entries) {
      out.writeUInt32BE(item.seq >>> 0, offset);
      out.writeUInt16BE(item.payload.length, offset + 4);
      item.payload.copy(out, offset + 6);
      offset += 6 + item.payload.length;
    }

    try {
      this.wanUdp.send(out, 0, out.length, this.remoteUdpPeer.port, this.remoteUdpPeer.address);
    } catch {
      // ignore transient send errors
    }
  }

  _handleRedundantUdp(buf) {
    if (buf.length < 5) return;
    const count = buf[4];
    let offset = 5;
    const fresh = [];

    for (let i = 0; i < count; i++) {
      if (offset + 6 > buf.length) break;
      const seq = buf.readUInt32BE(offset);
      const len = buf.readUInt16BE(offset + 4);
      offset += 6;
      if (offset + len > buf.length) break;
      const payload = buf.subarray(offset, offset + len);
      offset += len;

      if (!this.seenSeq.has(seq) && seq > this.highestSeq - 256) {
        // If i > 0, this packet was recovered from a redundant copy after an earlier drop!
        if (i > 0) this.recoveredPackets++;
        this.seenSeq.add(seq);
        if (seq > this.highestSeq) this.highestSeq = seq;
        fresh.push({ seq, payload });
      }
    }

    // Deliver unseen packets in ascending sequence order to local SC2_x64.exe
    if (fresh.length > 1) {
      fresh.sort((a, b) => a.seq - b.seq);
    }
    for (const item of fresh) {
      this.totalUdpReceived++;
      try {
        this.localUdp.send(item.payload, 0, item.payload.length, this.targetUdpPort, '127.0.0.1');
      } catch { /* ignore */ }
    }

    // Prune seenSeq ring window
    if (this.seenSeq.size > 512) {
      const cutoff = this.highestSeq - 256;
      for (const s of this.seenSeq) {
        if (s < cutoff) this.seenSeq.delete(s);
      }
    }
  }

  _emitStats() {
    this.onStats({
      mode: this.directUdpReady ? 'direct_udp_fec' : 'ws_fallback',
      pingMs: this.pingMs,
      recoveredPackets: this.recoveredPackets,
    });
  }

  async _startWanUdp() {
    try {
      this.wanUdp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.wanUdp.on('error', () => {});

      this.wanUdp.on('message', (msg, rinfo) => {
        if (this.closed || msg.length < 4) return;
        const tag = msg.subarray(0, 4);

        if (tag.equals(MAGIC_HELLO)) {
          this.remoteUdpPeer = { address: rinfo.address, port: rinfo.port };
          const becameReady = !this.directUdpReady;
          this.directUdpReady = true;
          try {
            this.wanUdp.send(MAGIC_ACK, 0, MAGIC_ACK.length, rinfo.port, rinfo.address);
          } catch { /* ignore */ }
          if (becameReady) {
            this._emitStats();
            this._flushRudp();
          }
          return;
        }

        if (tag.equals(MAGIC_ACK)) {
          this.remoteUdpPeer = { address: rinfo.address, port: rinfo.port };
          const becameReady = !this.directUdpReady;
          this.directUdpReady = true;
          if (becameReady) {
            this._emitStats();
            this._flushRudp();
          }
          return;
        }

        if (tag.equals(MAGIC_TCP)) {
          this.remoteUdpPeer = { address: rinfo.address, port: rinfo.port };
          const becameReady = !this.directUdpReady;
          this.directUdpReady = true;
          if (becameReady) {
            this._emitStats();
            this._flushRudp();
          }
          this._handleRudpPacket(msg, rinfo);
          return;
        }

        if (tag.equals(MAGIC_TACK)) {
          this._handleRudpAck(msg);
          return;
        }

        if (tag.equals(MAGIC_PING) && msg.length === 12) {
          const pong = Buffer.allocUnsafe(12);
          MAGIC_PONG.copy(pong, 0);
          msg.copy(pong, 4, 4, 12);
          try {
            this.wanUdp.send(pong, 0, 12, rinfo.port, rinfo.address);
          } catch { /* ignore */ }
          return;
        }

        if (tag.equals(MAGIC_PONG) && msg.length === 12) {
          const sentMs = Number(msg.readBigUInt64BE(4));
          const rtt = Math.max(1, Date.now() - sentMs);
          this.pingMs = this.pingMs === null ? rtt : Math.round(this.pingMs * 0.6 + rtt * 0.4);
          this._emitStats();
          return;
        }

        if (tag.equals(MAGIC_REDUNDANT) && this.localUdp) {
          this.remoteUdpPeer = { address: rinfo.address, port: rinfo.port };
          if (!this.directUdpReady) {
            this.directUdpReady = true;
            this._emitStats();
          }
          this._handleRedundantUdp(msg);
        }
      });

      if (this.role === 'host') {
        try {
          await new Promise((resolve, reject) => {
            this.wanUdp.once('error', reject);
            this.wanUdp.bind(this.wanUdpPort, '0.0.0.0', () => resolve());
          });
        } catch {
          // Fallback to ephemeral port if preferred UDP port is busy
          await new Promise((resolve, reject) => {
            this.wanUdp.once('error', reject);
            this.wanUdp.bind(0, '0.0.0.0', () => resolve());
          });
        }
      } else {
        await new Promise((resolve, reject) => {
          this.wanUdp.once('error', reject);
          this.wanUdp.bind(0, '0.0.0.0', () => resolve());
        });
      }

      // Discover our NAT-mapped external UDP endpoint via STUN and share with peer
      discoverStunEndpoint(this.wanUdp).then((ep) => {
        if (this.closed || !ep) return;
        this.localStunEndpoint = ep;
        this.sendControl({
          type: 'tunnel_stun',
          clientIndex: this.clientIndex,
          ip: ep.ip,
          port: ep.port,
        });
      }).catch(() => {});

      // Bidirectional UDP hole-punching loop (punches both STUN peer and direct hostIp:wanUdpPort)
      const sendPunch = () => {
        if (this.closed || !this.wanUdp) return;
        const targets = [];
        if (this.stunPeer) targets.push(this.stunPeer);
        if (this.role === 'guest' && this.remoteHostIp && this.wanUdpPort) {
          if (!this.stunPeer || this.stunPeer.address !== this.remoteHostIp || this.stunPeer.port !== this.wanUdpPort) {
            targets.push({ address: this.remoteHostIp, port: this.wanUdpPort });
          }
        }
        for (const t of targets) {
          try {
            this.wanUdp.send(MAGIC_HELLO, 0, MAGIC_HELLO.length, t.port, t.address);
          } catch { /* ignore */ }
        }
      };

      sendPunch();
      let attempts = 0;
      this.punchTimer = setInterval(() => {
        attempts++;
        if (!this.directUdpReady) {
          sendPunch();
        } else if (attempts % 15 === 0) {
          // Keep NAT pinhole warm every ~3s
          sendPunch();
        }
      }, 200);

      // RUDP retransmit timer for reliable TCP-over-UDP in relayMode
      if (this.relayMode) {
        this.rudpTimer = setInterval(() => this._flushRudp(), 80);
      }

      // Live UDP RTT probe every 2s once punched
      this.pingTimer = setInterval(() => {
        if (this.closed || !this.directUdpReady || !this.wanUdp || !this.remoteUdpPeer) return;
        const pkt = Buffer.allocUnsafe(12);
        MAGIC_PING.copy(pkt, 0);
        pkt.writeBigUInt64BE(BigInt(Date.now()), 4);
        try {
          this.wanUdp.send(pkt, 0, 12, this.remoteUdpPeer.port, this.remoteUdpPeer.address);
        } catch { /* ignore */ }
      }, 2000);
    } catch {
      if (this.wanUdp) {
        try { this.wanUdp.close(); } catch { /* ignore */ }
        this.wanUdp = null;
      }
    }
  }

  handleBinaryTcpData(connId, dataBuf) {
    if (this.closed) return;
    const sock = this.tcpSockets.get(connId);
    if (sock && !sock.destroyed) {
      sock.write(dataBuf);
    }
  }

  _openLocalTcpConn(connId) {
    if (this.closed || !connId) return;
    const sock = net.createConnection({ host: '127.0.0.1', port: this.targetTcpPort });
    sock.setNoDelay(true);
    this.tcpSockets.set(connId, sock);

    sock.on('data', (chunk) => {
      if (this.closed) return;
      this._sendTcpChunk(connId, chunk);
    });

    const onEnd = () => {
      if (this.tcpSockets.delete(connId)) {
        if (this.relayMode) {
          this._sendRudpControl(RUDP_OP_CLOSE, connId, Buffer.alloc(0));
        } else {
          this.sendControl({
            type: 'tunnel_tcp_close',
            clientIndex: this.clientIndex,
            connId,
          });
        }
      }
    };
    sock.on('close', onEnd);
    sock.on('error', onEnd);
  }

  _closeLocalTcpConn(connId) {
    const sock = this.tcpSockets.get(connId);
    if (sock) {
      this.tcpSockets.delete(connId);
      try { sock.destroy(); } catch { /* ignore */ }
    }
  }

  handleMessage(msg) {
    if (this.closed || !msg) return;

    if (msg.type === 'tunnel_stun' && msg.ip && msg.port) {
      this.stunPeer = { address: String(msg.ip), port: parseInt(msg.port, 10) };
      if (!this.directUdpReady && this.wanUdp) {
        try {
          this.wanUdp.send(MAGIC_HELLO, 0, MAGIC_HELLO.length, this.stunPeer.port, this.stunPeer.address);
        } catch { /* ignore */ }
      }
      return;
    }

    if (msg.type === 'tunnel_udp' && msg.data && this.localUdp) {
      const buf = Buffer.from(msg.data, 'base64');
      try {
        this.localUdp.send(buf, 0, buf.length, this.targetUdpPort, '127.0.0.1');
      } catch { /* ignore */ }
      return;
    }

    if (msg.type === 'tunnel_tcp_open' && msg.connId) {
      this._openLocalTcpConn(msg.connId);
      return;
    }

    if (msg.type === 'tunnel_tcp_data' && msg.connId && msg.data) {
      this.handleBinaryTcpData(msg.connId, Buffer.from(msg.data, 'base64'));
      return;
    }

    if (msg.type === 'tunnel_tcp_close' && msg.connId) {
      this._closeLocalTcpConn(msg.connId);
    }
  }

  stop() {
    this.closed = true;
    this.directUdpReady = false;
    if (this.rudpTimer) {
      clearInterval(this.rudpTimer);
      this.rudpTimer = null;
    }
    this.rudpUnacked.clear();
    this.rudpRecvBuf.clear();
    if (this.punchTimer) {
      clearInterval(this.punchTimer);
      this.punchTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const sock of this.tcpSockets.values()) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    this.tcpSockets.clear();
    if (this.tcpServer) {
      try { this.tcpServer.close(); } catch { /* ignore */ }
      this.tcpServer = null;
    }
    if (this.localUdp) {
      try { this.localUdp.close(); } catch { /* ignore */ }
      this.localUdp = null;
    }
    if (this.wanUdp) {
      try { this.wanUdp.close(); } catch { /* ignore */ }
      this.wanUdp = null;
    }
  }
}

module.exports = { SC2Tunnel, encodeBinaryTcpFrame, decodeBinaryTcpFrame };
