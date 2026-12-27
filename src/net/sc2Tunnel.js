'use strict';

const os = require('os');
const net = require('net');
const crypto = require('crypto');
const dgram = require('dgram');
const { discoverStunEndpoint } = require('./stun');
const { connectTurn } = require('./turnClient');
const { isPublicIpv4 } = require('./portMapper');
const { parseOffer, withOfferPort } = require('./sc2Wire');
const { ConnectionHealth } = require('./connectionHealth');

const MAGIC_HELLO = Buffer.from('SC2H'); // 4B: Bidirectional UDP hole-punch hello
const MAGIC_ACK = Buffer.from('SC2A');   // 4B: Bidirectional UDP hole-punch ACK
const MAGIC_REDUNDANT = Buffer.from('SC2R'); // 4B: Redundant FEC bundle: [4B magic][1B count][count x (4B seq + 2B len + payload)]
const MAGIC_PING = Buffer.from('SC2P');  // 12B: [4B magic][8B uint64BE hrtime/ms]
const BURST_PING_FLAG = 1n << 63n; // marks measureRtt() pings: the other 63 bits are a sequence ID, not a time
const MAGIC_PONG = Buffer.from('SC2Q');  // 12B: echo of ping timestamp
const MAGIC_TCP = Buffer.from('SC2T');   // Reliable TCP-over-UDP: [4B magic][4B seq][1B op][1B idLen][connId][payload]
const MAGIC_TCP_FEC = Buffer.from('SC2F'); // Redundant FEC bundle of SC2T frames: [4B magic][1B count][count x (2B len + SC2T frame)]
const MAGIC_TACK = Buffer.from('SC2K');  // 12B: [4B magic][4B cumulativeAckSeq][4B sackMask]

const RUDP_OP_OPEN = 1;
const RUDP_OP_DATA = 2;
const RUDP_OP_CLOSE = 3;
const RUDP_OP_STREAM = 4; // bytes for onStream, no TCP connection
const RUDP_MAX_CHUNK = 960;
const RUDP_WINDOW = 64;        // Pipelined sliding window: up to 64 unacked SC2T frames in flight simultaneously
const RUDP_FEC_DEPTH = 3;      // 3x redundant FEC bundling on SC2T frames (eliminates 250-500ms HoL stalls on 1% loss)
const RUDP_MIN_RTO_MS = 40;
const RUDP_DEFAULT_RTO_MS = 350;
const RUDP_FAST_RETX_OUT_OF_ORDER = 2; // Fast retransmit after 2 higher SACKed out-of-order packets

const BIN_TCP_DATA = 0x01; // Binary WS frame prefix for zero-Base64 TCP tunnel chunks
const MAX_UDP_BUNDLE_BYTES = 1200; // Safe under PPPoE/VPN MTU (avoids IP fragmentation)
const MAX_CANDIDATES = 8; // IPv4: this PC's LAN addresses and a port opened on its router
const MAX_CANDIDATES_V6 = 6;

const PUNCH_MS = 200;
const FAN_AFTER_MS = 1800; // plain punching normally needs a few hundred ms
const FAN_MS = 6000;
const FAN_SOCKETS = 32;
const FAN_PORTS_PER_TICK = 32;
const FAN_KEEP_MS = 10000; // then the extra sockets that nothing used are closed
const DIRECT_TIMEOUT_MS = 5000; // then TURN, if the lobby can get credentials
const TURN_HOST_WAIT_MS = 3500; // one relay is enough, so the host leaves the first try to the guest
const TURN_RENEW_MS = 5 * 60 * 1000; // before the credentials run out
const TURN_RETRY_MS = 3000;
const TURN_MAX_FAILURES = 5;
const TURN_RETIRE_MS = 10000;
const PATH_STALE_MS = 4000; // pings are answered every 2 s, so this path has stopped working

const PATH_LABELS = { ipv4: 'Direct IPv4', ipv6: 'Direct IPv6', turn: 'Relayed (TURN)' };
const EXTRA_CONNS = ['x', 'y']; // connection IDs of the extraTcp links; the main link's start with h or g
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

/** Global unicast without Teredo and documentation addresses. */
function isPublicIpv6(ip) {
  return net.isIPv6(String(ip)) && /^[23][0-9a-f]{3}:/i.test(ip) && !/^2001:(0{0,4}:|db8:)/i.test(ip);
}

const isPort = (n) => Number.isInteger(n) && n > 0 && n < 65536;

/**
 * Peers are { address, port, via, sock, turn }. `via` says which way out leads there: 'v4' (default;
 * `sock` if it is not the main socket), 'v6', or 'turn' through our own relay `turn`.
 */
const samePeer = (a, b) => a.port === b.port && a.address === b.address
  && (a.via || 'v4') === (b.via || 'v4') && a.sock === b.sock && a.turn === b.turn;

/**
 * High-Performance SC2 Multiplayer Network Bridge:
 * 1. Direct Raw UDP with automatic NAT hole-punching (zero TCP head-of-line blocking). IPv4 and IPv6
 *    race; the first that works carries the match. In a relay lobby, a TURN relay takes over if
 *    neither does (`getTurn`).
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
    lanCandidates = false, // also offer this PC's LAN addresses for the hole punch
    silenceMs = 0, // report a path that was up and then carried nothing for this long
    onSilent = () => {},
    onLocalUdp = () => {}, // every UDP packet from the local SC2
    onRemoteUdp = () => {}, // every UDP packet from the remote SC2
    onTcpData = () => {}, // (connId, chunk, inbound) for every piece of TCP data
    extraTcp = null, // more TCP links, one or a list: { bind } listens here, { target } is where the peer's end leads
    timing = null, // TimingController of this player's match. It only looks at turns, after they have been passed on
    barrier = null, // TurnBarrier on the players' own link; may hold back what our SC2 sends
    rewriteOffer = false, // both players on one PC: our SC2 has to connect to this tunnel, not to Host itself
    onStream = null, // stream only: no SC2 on either side, just sendStream() to the peer's onStream(bytes)
    token = null, // Buffer that ends every UDP packet; packets without it are ignored. Both peers need the same
    mapPort = null, // (port) => Promise<{ ip, port, release }|null>: opens a UDP port on this PC's router
    getTurn = null, // () => Promise<credentials|{ error }>: asked only once a direct connection has failed
    openTurn = connectTurn,
    stun = discoverStunEndpoint, // null: ask no server on the internet
    directTimeoutMs = DIRECT_TIMEOUT_MS,
    turnHostWaitMs = TURN_HOST_WAIT_MS,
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

    this.lanCandidates = lanCandidates;
    this.candidates = []; // the peer's LAN addresses
    this.silenceMs = silenceMs;
    this.onSilent = onSilent;
    this.onLocalUdp = onLocalUdp;
    this.onRemoteUdp = onRemoteUdp;
    this.onTcpData = onTcpData;
    this.extraTcp = [extraTcp || []].flat().slice(0, EXTRA_CONNS.length);
    this.barrier = barrier;
    this.timing = timing;
    this.lastSentAt = 0; // when this PC's SC2 last sent something into the match
    this.rewriteOffer = rewriteOffer;
    this.onStream = onStream;
    this.token = token;
    this.lastHeardAt = 0;
    this.health = new ConnectionHealth();
    this.failed = false;

    Object.assign(this, { mapPort, getTurn, openTurn, stun, directTimeoutMs, turnHostWaitMs });
    this.udpBlocked = false; // no STUN server answered
    this.turn = null; // our own relay
    this._oldTurns = []; // replaced; closed soon after
    this.peerRelay = null; // the peer's
    this._oldPeerRelays = new Set(); // "address:port"
    this._ownCandidates = [];
    this._mapping = null;
    this._peerHeardAt = 0; // the current path
    this._shownPath = null;
    this._fan = null; // [{ sock, heardAt }] once plain punching has stalled
    this._timers = new Set();
    this._turnStarting = false;
    this._turnFailures = 0;
    this._abort = new AbortController();

    const srv = portConfig?.serverPorts;
    const cli = portConfig?.clientPorts[clientIndex] || portConfig?.clientPorts[0];

    if (onStream) {
      this.relayMode = true; // the reliable link over direct UDP is all there is
    } else if (this.sc2Role === 'host') {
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
    this.wanUdp6 = null;
    this.directUdpReady = false; // a UDP path works: a direct one, or a TURN relay
    this.remoteUdpPeer = null;
    this.stunPeer = null;
    this.localStunEndpoint = null;
    this.punchTimer = null;
    this.pingTimer = null;

    // Reliable TCP-over-UDP state (used in relayMode so SC2 TCP never hits HTTP relay rate limits)
    // Upgraded with 64-frame pipelined sliding window, SACK bitmask, fast retransmit, SRTT-based RTO, and 3x FEC bundling.
    this.rudpNextSeq = 1;
    this.rudpUnacked = new Map(); // seq -> { pkt, firstSentAt, lastSentAt, txCount, sacked }
    this.rudpRecentFrames = [];   // [{ seq, pkt }] for 3x redundant SC2F FEC bundling
    this.rudpExpectedSeq = 1;
    this.rudpRecvBuf = new Map(); // seq -> { op, connId, data }
    this.rudpTimer = null;
    this.rudpSrttMs = null;
    this.rudpFecRecovered = 0;
    this.rudpFastRetransmits = 0;
    this.rudpTimeoutRetransmits = 0;

    // Redundant UDP FEC state
    this.nextSeq = 1;
    this.recentOutgoing = []; // [{ seq, payload }]
    this.seenSeq = new Set();
    this.highestSeq = 0;

    // Live telemetry
    this.pingMs = null;
    this.recoveredPackets = 0;
    this.totalUdpReceived = 0;
    this._burst = null; // running measureRtt(): (seq) => void

    this.tcpServer = null;
    this.extraTcpServers = [];
    this.tcpSockets = new Map();
    this.nextConnId = 1;
    this.closed = false;
  }

  async start() {
    try {
      await this._start();
    } catch (err) {
      this.failed = true; // e.g. another SC2 session on this PC already uses these ports
      throw err;
    }
  }

  async _start() {
    this.closed = false;

    // 1. Start Direct WAN UDP socket + FEC + ping probe
    await this._startWanUdp();
    if (this.onStream) return;

    // 2. Bind local UDP proxy socket (talks to local SC2_x64.exe on 127.0.0.1)
    this.localUdp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.localUdp.on('message', (msg) => {
      if (this.closed) return;
      this.onLocalUdp(msg);
      this.sendLocalUdp(msg);
    });
    this.localUdp.on('error', () => {});
    await new Promise((resolve, reject) => {
      this.localUdp.once('error', reject);
      this.localUdp.bind(this.bindUdpPort, '127.0.0.1', () => resolve());
    });

    // 3. Bind local TCP proxy server (SC2 control channel)
    this.tcpServer = await this._listenTcp(this.bindTcpPort, this.role[0]);
    for (const [i, { bind }] of this.extraTcp.entries()) {
      if (!bind) continue;
      try {
        this.extraTcpServers.push(await this._listenTcp(bind, `${EXTRA_CONNS[i]}${this.role[0]}`));
      } catch (err) { // the players' own link works without it
        console.warn(`[SC2 LAN Client] TCP port ${bind} for live observing is not available: ${err.message}`);
      }
    }
  }

  async _listenTcp(port, idPrefix) {
    const server = net.createServer((sock) => {
      if (this.closed) {
        sock.destroy();
        return;
      }
      const connId = `${idPrefix}${this.nextConnId++}`;
      if (this.relayMode) {
        this._sendRudpControl(RUDP_OP_OPEN, connId, Buffer.alloc(0));
      } else {
        this.sendControl({
          type: 'tunnel_tcp_open',
          clientIndex: this.clientIndex,
          connId,
        });
      }
      this._attachTcpConn(connId, sock);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    server.on('error', () => {});
    if (this.closed) server.close(); // stopped while the port was being opened
    return server;
  }

  _attachTcpConn(connId, sock) {
    sock.setNoDelay(true);
    this.tcpSockets.set(connId, sock);
    sock.on('data', (chunk) => {
      if (this.closed) return;
      if (!EXTRA_CONNS.includes(connId[0])) this.lastSentAt = Date.now();
      this.onTcpData(connId, chunk, false);
      if (!this._watched(connId)) this._sendTcpChunk(connId, chunk);
      else for (const part of this.barrier.outgoing(connId, chunk)) this._sendTcpChunk(connId, part);
      if (this._timed(connId)) this.timing.sent(connId, chunk);
      if (!EXTRA_CONNS.includes(connId[0])) this.health.bytes(connId, chunk, false);
    });
    const onEnd = () => {
      this.barrier?.close(connId);
      if (this.tcpSockets.delete(connId)) this._sendTcpClose(connId);
    };
    sock.on('close', onEnd);
    sock.on('error', onEnd);
  }

  _watched(connId) {
    return Boolean(this.barrier) && !EXTRA_CONNS.includes(connId[0]);
  }

  /** Only the players' own link, and only while someone wants the report. */
  _timed(connId) {
    return Boolean(this.timing?.watching) && !EXTRA_CONNS.includes(connId[0]);
  }

  /** Sends what the barrier has held back, and holds nothing back from now on. */
  releaseBarrier() {
    for (const [connId, bytes] of this.barrier.release()) this._sendTcpChunk(connId, bytes);
  }

  /** For a new pair of SC2s: what the last pair sent, or held back, is over. */
  resetBarrier() {
    this.barrier.reset();
    this.timing?.reset();
    this.health.reset();
  }

  /** A UDP packet of the other SC2, for ours. */
  _deliverUdp(msg) {
    this.onRemoteUdp(msg);
    const out = this.rewriteOffer && parseOffer(msg) ? withOfferPort(msg, this.bindTcpPort) : msg;
    try {
      this.localUdp.send(out, 0, out.length, this.targetUdpPort, '127.0.0.1');
    } catch { /* ignore */ }
  }

  _sendTcpClose(connId) {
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

  /** Delivers a UDP packet to the remote SC2 as if the local SC2 had sent it. */
  sendLocalUdp(msg) {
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

  /** Stream only. Everything arrives once and in order, or not at all if the path is gone. */
  sendStream(bytes) {
    for (let off = 0; off < bytes.length; off += RUDP_MAX_CHUNK) {
      this._sendRudpControl(RUDP_OP_STREAM, '', bytes.subarray(off, off + RUDP_MAX_CHUNK));
    }
  }

  /** Stream bytes the peer has not confirmed yet (rounded up to whole packets). */
  get unconfirmedBytes() {
    return this.rudpUnacked.size * RUDP_MAX_CHUNK;
  }

  _sendWan(pkt, peer) {
    if (!this.wanUdp || !peer) return;
    const out = this.token ? Buffer.concat([pkt, this.token]) : pkt;
    if (peer.via === 'turn') {
      peer.turn.send(out, peer);
      return;
    }
    const socket = peer.via === 'v6' ? this.wanUdp6 : (peer.sock || this.wanUdp);
    try {
      socket?.send(out, 0, out.length, peer.port, peer.address);
    } catch { /* closing, or a transient send error */ }
  }

  /** The packet without its token, or null if it has none. */
  _checkToken(msg) {
    if (!this.token) return msg;
    const at = msg.length - this.token.length;
    return at >= 0 && crypto.timingSafeEqual(msg.subarray(at), this.token) ? msg.subarray(0, at) : null;
  }

  _getRudpRtoMs() {
    const srtt = this.rudpSrttMs !== null ? this.rudpSrttMs : this.pingMs;
    if (srtt === null || !Number.isFinite(srtt)) return RUDP_DEFAULT_RTO_MS;
    return Math.max(RUDP_MIN_RTO_MS, Math.round(1.25 * srtt));
  }

  _sendRudpBundled(primarySeq, primaryPkt) {
    if (this.closed || !this.wanUdp || !this.remoteUdpPeer) return;
    // Pack primary SC2T frame + up to (RUDP_FEC_DEPTH - 1) recent SC2T frames under MAX_UDP_BUNDLE_BYTES
    const frames = [primaryPkt];
    let totalBytes = 5 + 2 + primaryPkt.length; // 4B 'SC2F' + 1B count + (2B len + frame)
    for (const item of this.rudpRecentFrames) {
      if (frames.length >= RUDP_FEC_DEPTH) break;
      if (item.seq === primarySeq) continue;
      const addSize = 2 + item.pkt.length;
      if (totalBytes + addSize > MAX_UDP_BUNDLE_BYTES) continue;
      frames.push(item.pkt);
      totalBytes += addSize;
    }

    if (frames.length === 1) {
      this._sendWan(primaryPkt, this.remoteUdpPeer);
      return;
    }

    const out = Buffer.allocUnsafe(totalBytes);
    MAGIC_TCP_FEC.copy(out, 0);
    out[4] = frames.length;
    let offset = 5;
    for (const f of frames) {
      out.writeUInt16BE(f.length, offset);
      f.copy(out, offset + 2);
      offset += 2 + f.length;
    }
    this._sendWan(out, this.remoteUdpPeer);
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

    this.rudpUnacked.set(seq, {
      pkt,
      firstSentAt: 0,
      lastSentAt: 0,
      txCount: 0,
      sacked: false,
    });
    this.rudpRecentFrames.unshift({ seq, pkt });
    if (this.rudpRecentFrames.length > RUDP_FEC_DEPTH) {
      this.rudpRecentFrames.length = RUDP_FEC_DEPTH;
    }
    this._flushRudp();
  }

  _flushRudp() {
    if (this.closed || !this.directUdpReady || !this.wanUdp || !this.remoteUdpPeer) return;
    const now = Date.now();
    const rtoMs = this._getRudpRtoMs();
    let inFlight = 0;
    for (const [seq, entry] of this.rudpUnacked.entries()) {
      if (inFlight >= RUDP_WINDOW) break;
      inFlight++;
      if (entry.sacked) continue;
      if (entry.lastSentAt === 0) {
        entry.firstSentAt = now;
        entry.lastSentAt = now;
        entry.txCount = 1;
        this._sendRudpBundled(seq, entry.pkt);
      } else if (now - entry.lastSentAt >= rtoMs) {
        entry.lastSentAt = now;
        entry.txCount++;
        this.rudpTimeoutRetransmits++;
        this._sendRudpBundled(seq, entry.pkt);
      }
    }
  }

  _ingestRudpFrame(buf, fromFecSecondary = false) {
    if (buf.length < 10) return false;
    const seq = buf.readUInt32BE(4);
    const op = buf[8];
    const idLen = buf[9];
    if (buf.length < 10 + idLen) return false;
    const connId = buf.subarray(10, 10 + idLen).toString('utf8');
    const data = Buffer.from(buf.subarray(10 + idLen));

    if (seq >= this.rudpExpectedSeq && !this.rudpRecvBuf.has(seq)) {
      if (fromFecSecondary) {
        this.rudpFecRecovered++;
      }
      this.rudpRecvBuf.set(seq, { op, connId, data });
      return true;
    }
    return false;
  }

  _deliverAndAckRudp(rinfo) {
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
      } else if (item.op === RUDP_OP_STREAM) {
        this.onStream?.(item.data);
        if (this.closed) return; // stopped by the receiver
      }
    }

    // Build 32-bit SACK bitmask for out-of-order packets already received beyond rudpExpectedSeq - 1
    const cumAck = (this.rudpExpectedSeq - 1) >>> 0;
    let sackMask = 0;
    for (let i = 0; i < 32; i++) {
      if (this.rudpRecvBuf.has(cumAck + 1 + i)) {
        sackMask |= (1 << i);
      }
    }

    // Send immediate 12-byte cumulative ACK + SACK bitmask
    const ack = Buffer.allocUnsafe(12);
    MAGIC_TACK.copy(ack, 0);
    ack.writeUInt32BE(cumAck, 4);
    ack.writeUInt32BE(sackMask >>> 0, 8);
    this._sendWan(ack, rinfo);
  }

  _handleRudpPacket(buf, rinfo) {
    this._ingestRudpFrame(buf, false);
    this._deliverAndAckRudp(rinfo);
  }

  _handleRudpFecBundle(buf, rinfo) {
    if (buf.length < 5) return;
    const count = buf[4];
    let offset = 5;
    for (let i = 0; i < count; i++) {
      if (offset + 2 > buf.length) break;
      const len = buf.readUInt16BE(offset);
      offset += 2;
      if (offset + len > buf.length) break;
      const frame = buf.subarray(offset, offset + len);
      offset += len;
      if (frame.length >= 10 && frame.subarray(0, 4).equals(MAGIC_TCP)) {
        this._ingestRudpFrame(frame, i > 0);
      }
    }
    this._deliverAndAckRudp(rinfo);
  }

  _handleRudpAck(buf) {
    if (buf.length < 8) return;
    const ackSeq = buf.readUInt32BE(4);
    const sackMask = buf.length >= 12 ? buf.readUInt32BE(8) : 0;
    const now = Date.now();

    for (const [seq, entry] of this.rudpUnacked.entries()) {
      if (seq <= ackSeq) {
        // Karn's algorithm: update SRTT from first-transmission ACKs; if SRTT is still uninitialized
        // on an ultra-high-RTT link (>350ms), seed it from firstSentAt so RTO adapts immediately.
        if (entry.firstSentAt > 0 && (entry.txCount === 1 || this.rudpSrttMs === null)) {
          const sample = Math.max(1, now - entry.firstSentAt);
          this.rudpSrttMs = this.rudpSrttMs === null
            ? sample
            : Math.round(this.rudpSrttMs * 0.75 + sample * 0.25);
        }
        this.rudpUnacked.delete(seq);
      } else if (sackMask !== 0) {
        const bit = seq - (ackSeq + 1);
        if (bit >= 0 && bit < 32 && ((sackMask >>> bit) & 1) === 1) {
          entry.sacked = true;
        }
      }
    }

    // Fast retransmit: if >= RUDP_FAST_RETX_OUT_OF_ORDER (2) higher packets are SACKed,
    // immediately retransmit any unsacked lower gap without waiting for RTO!
    if (sackMask !== 0 && this.directUdpReady && this.wanUdp && this.remoteUdpPeer) {
      const minFastRetxGapMs = Math.max(RUDP_MIN_RTO_MS, Math.round((this.rudpSrttMs || RUDP_DEFAULT_RTO_MS) * 0.5));
      for (const [seq, entry] of this.rudpUnacked.entries()) {
        if (entry.sacked || entry.lastSentAt === 0) continue;
        let higherSacked = 0;
        for (const [otherSeq, otherEntry] of this.rudpUnacked.entries()) {
          if (otherSeq > seq && otherEntry.sacked) higherSacked++;
        }
        if (higherSacked >= RUDP_FAST_RETX_OUT_OF_ORDER && (now - entry.lastSentAt) >= minFastRetxGapMs) {
          entry.lastSentAt = now;
          entry.txCount++;
          this.rudpFastRetransmits++;
          this._sendRudpBundled(seq, entry.pkt);
        }
      }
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

    this._sendWan(out, this.remoteUdpPeer);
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
      this._deliverUdp(item.payload);
    }

    // Prune seenSeq ring window
    if (this.seenSeq.size > 512) {
      const cutoff = this.highestSeq - 256;
      for (const s of this.seenSeq) {
        if (s < cutoff) this.seenSeq.delete(s);
      }
    }
  }

  /**
   * Pre-match RTT over the path SC2's turn frames will take: direct UDP in relay mode, the
   * lobby WebSocket otherwise. Pings go out at a fixed cadence without waiting for replies.
   * Resolves with one RTT per answered ping, or [] if fewer than half were answered.
   */
  async measureRtt({ count = 12, intervalMs = 100, pathTimeoutMs = this.getTurn ? 12000 : 6000, timeoutMs = 4000, graceMs = 1500 } = {}) {
    const pathDeadline = performance.now() + pathTimeoutMs;
    while (this.relayMode && !this.directUdpReady) {
      if (this.closed || this.failed || performance.now() > pathDeadline) return [];
      await new Promise((r) => setTimeout(r, 25));
    }
    const sentAt = new Map();
    const samples = [];
    return new Promise((resolve) => {
      let seq = 0;
      let sendTimer = null;
      let endTimer = null;
      const finish = () => {
        clearInterval(sendTimer);
        clearTimeout(endTimer);
        this._burst = null;
        resolve(!this.closed && !this.failed && samples.length * 2 >= count ? samples : []);
      };
      this._burst = (id) => {
        if (!sentAt.has(id)) return; // unknown or duplicate
        samples.push(performance.now() - sentAt.get(id));
        sentAt.delete(id);
        if (samples.length === count) finish();
      };
      const sendNext = () => {
        if (this.closed) return finish();
        sentAt.set(++seq, performance.now());
        this._sendBurstPing(seq);
        if (seq === count) {
          clearInterval(sendTimer);
          clearTimeout(endTimer);
          endTimer = setTimeout(finish, Math.min(graceMs, Math.max(0, timeoutMs - (count - 1) * intervalMs)));
        }
      };
      endTimer = setTimeout(finish, timeoutMs);
      sendTimer = setInterval(sendNext, intervalMs);
      sendNext();
    });
  }

  _sendBurstPing(seq) {
    if (!this.relayMode) {
      this.sendControl({ type: 'tunnel_rtt_ping', clientIndex: this.clientIndex, seq });
      return;
    }
    const pkt = Buffer.allocUnsafe(12);
    MAGIC_PING.copy(pkt, 0);
    pkt.writeBigUInt64BE(BURST_PING_FLAG | BigInt(seq), 4); // peers echo these 8 bytes as they are
    this._sendWan(pkt, this.remoteUdpPeer);
  }

  _emitStats() {
    this.onStats({
      mode: this.pathKind === 'turn' ? 'turn_fec' : this.directUdpReady ? 'direct_udp_fec' : 'ws_fallback',
      path: this.pathLabel,
      pingMs: this.pingMs,
      recoveredPackets: this.recoveredPackets,
    });
  }

  async _startWanUdp() {
    try {
      this.wanUdp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.wanUdp.on('error', () => {});

      this.wanUdp.on('message', (packet, { address, port }) => this._receive(packet, { address, port, via: 'v4' }));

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

      await this._startWanUdp6(); // unless this PC has no IPv6
      if (this.closed || !this.wanUdp) return;

      const { port } = this.wanUdp.address();
      const port6 = this.wanUdp6?.address().port;
      const own = Object.values(os.networkInterfaces()).flat().filter((a) => !a.internal);
      if (this.lanCandidates) {
        this._ownCandidates.push(...own.filter((a) => a.family === 'IPv4').slice(0, MAX_CANDIDATES - 1).map((a) => ({ ip: a.address, port })));
      }
      if (port6) {
        this._ownCandidates.push(...own.filter((a) => isPublicIpv6(a.address)).slice(0, MAX_CANDIDATES_V6).map((a) => ({ ip: a.address, port: port6 })));
      }
      if (this.lanCandidates || this._ownCandidates.length) this._sendCandidates();
      if (this.mapPort) this._openRouterPort(port);

      // Discover our NAT-mapped external UDP endpoint via STUN and share with peer
      if (this.stun) this.stun(this.wanUdp).catch(() => null).then((ep) => {
        if (this.closed) return;
        if (!ep) {
          this.udpBlocked = true;
          this._startTurn(); // no point in waiting any longer
          return;
        }
        this.localStunEndpoint = ep;
        this.sendControl({
          type: 'tunnel_stun',
          clientIndex: this.clientIndex,
          ip: ep.ip,
          port: ep.port,
        });
      });

      const startedAt = Date.now();
      this._punch();
      let attempts = 0;
      this.punchTimer = setInterval(() => {
        attempts++;
        // Once connected: keep NAT pinholes warm every ~3s
        if (!this.directUdpReady || attempts % 15 === 0) this._punch();
        if (!this.directUdpReady && !this.turn && Date.now() - startedAt >= FAN_AFTER_MS) this._punchFan();
      }, PUNCH_MS);
      if (this.getTurn) this._later(this.directTimeoutMs + (this.role === 'host' ? this.turnHostWaitMs : 0), () => this._startTurn());

      // RUDP retransmit timer for reliable TCP-over-UDP in relayMode (20ms tick for low-jitter adaptive RTO)
      if (this.relayMode) {
        this.rudpTimer = setInterval(() => this._flushRudp(), 20);
      }

      // Live UDP RTT probe every 2s once punched (faster when the path is watched for silence)
      this.pingTimer = setInterval(() => {
        if (this.closed || !this.directUdpReady || !this.wanUdp || !this.remoteUdpPeer) return;
        if (this.silenceMs && Date.now() - this.lastHeardAt > this.silenceMs) {
          this.silenceMs = 0; // report once
          this.onSilent();
          return;
        }
        const pkt = Buffer.allocUnsafe(12);
        MAGIC_PING.copy(pkt, 0);
        pkt.writeBigUInt64BE(BigInt(Date.now()), 4);
        this._sendWan(pkt, this.remoteUdpPeer);
      }, this.silenceMs ? 500 : 2000);
    } catch {
      if (this.wanUdp) {
        try { this.wanUdp.close(); } catch { /* ignore */ }
        this.wanUdp = null;
      }
    }
  }

  _later(ms, fn) {
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      if (!this.closed) fn();
    }, ms);
    this._timers.add(timer);
  }

  /** The same port as for IPv4 if it is free, so that one firewall rule covers both. */
  async _startWanUdp6() {
    const bind = (port) => new Promise((resolve) => {
      const socket = dgram.createSocket({ type: 'udp6', ipv6Only: true });
      socket.once('error', () => {
        try { socket.close(); } catch { /* closed already */ }
        resolve(null);
      });
      socket.bind(port, '::', () => resolve(socket));
    });
    const { port } = this.wanUdp.address();
    const socket = await bind(port) || await bind(0);
    if (this.closed) {
      socket?.close();
      return;
    }
    this.wanUdp6 = socket;
    socket?.on('error', () => {});
    socket?.on('message', (packet, { address, port: from }) => this._receive(packet, { address, port: from, via: 'v6' }));
  }

  /** Always the whole list: it replaces the one before. Older app versions skip the IPv6 entries. */
  _sendCandidates() {
    this.sendControl({ type: 'tunnel_candidates', list: this._ownCandidates });
  }

  async _openRouterPort(port) {
    const mapping = await this.mapPort(port).catch(() => null);
    if (!mapping) return;
    if (this.closed) {
      mapping.release();
      return;
    }
    this._mapping = mapping;
    this._ownCandidates.unshift({ ip: mapping.ip, port: mapping.port });
    this._sendCandidates();
  }

  // --- Paths ---

  /** 'ipv4' | 'ipv6' | 'turn', or null while there is none. */
  get pathKind() {
    return this.directUdpReady && this.remoteUdpPeer ? this._kindOf(this.remoteUdpPeer) : null;
  }

  /** For the user; null while there is no connection at all. */
  get pathLabel() {
    const kind = this.pathKind;
    if (kind) return PATH_LABELS[kind];
    return this.relayMode || this.closed ? null : 'Lobby connection (TCP)';
  }

  /** The peer's relay looks like any IPv4 address; only the lobby messages tell. */
  _kindOf(peer) {
    if (peer.via === 'v6') return 'ipv6';
    const id = `${peer.address}:${peer.port}`;
    const relayed = peer.via === 'turn' || this._oldPeerRelays.has(id)
      || (this.peerRelay && id === `${this.peerRelay.address}:${this.peerRelay.port}`);
    return relayed ? 'turn' : 'ipv4';
  }

  /**
   * A packet came from `from`. The first path that works stays, whichever others work too, until it
   * goes silent. Exceptions: the peer's address changed, and a direct path replaces a relay as soon
   * as it is proven in both directions (`confirmed`).
   */
  _heardOn(from, confirmed) {
    const now = Date.now();
    const current = this.directUdpReady ? this.remoteUdpPeer : null;
    if (current && samePeer(current, from)) {
      this._peerHeardAt = now;
      return;
    }
    if (current && now - this._peerHeardAt <= PATH_STALE_MS) {
      const relayedNow = this._kindOf(current) === 'turn';
      const relayedThen = this._kindOf(from) === 'turn';
      if (relayedNow && !relayedThen) {
        if (!confirmed) {
          this._sendWan(MAGIC_HELLO, from);
          return;
        }
      } else if (relayedNow !== relayedThen || (current.via || 'v4') !== from.via || this._isRetired(from)) return;
    }
    this.remoteUdpPeer = from;
    this._peerHeardAt = now;
    const becameReady = !this.directUdpReady;
    this.directUdpReady = true;
    if (from.via === 'turn') from.turn.bind(from);
    if (becameReady) this._later(FAN_KEEP_MS, () => this._closeFan());
    if (this._shownPath !== this.pathKind) {
      this._shownPath = this.pathKind;
      console.log(`[SC2 LAN Client] Connection to the other PC: ${this.pathLabel}`);
      this._emitStats();
    }
    if (becameReady) this._flushRudp();
  }

  /** A relay that has been replaced: what still arrives there counts, but nothing goes back to it. */
  _isRetired(peer) {
    return Boolean(peer.turn?.retired) || (peer.via !== 'turn' && this._oldPeerRelays.has(`${peer.address}:${peer.port}`));
  }

  _receive(packet, from) {
    const msg = this._checkToken(packet);
    if (this.closed || !msg || msg.length < 4) return;
    this.lastHeardAt = Date.now();
    this.health.heard();
    if (this.remoteUdpPeer && samePeer(this.remoteUdpPeer, from)) this._peerHeardAt = this.lastHeardAt;
    const tag = msg.subarray(0, 4);

    if (tag.equals(MAGIC_HELLO)) {
      this._sendWan(MAGIC_ACK, from);
      this._heardOn(from, false);
      return;
    }

    if (tag.equals(MAGIC_ACK)) {
      this._heardOn(from, true);
      return;
    }

    if (tag.equals(MAGIC_TCP)) {
      this._heardOn(from, false);
      this._handleRudpPacket(msg, from);
      return;
    }

    if (tag.equals(MAGIC_TCP_FEC)) {
      this._heardOn(from, false);
      this._handleRudpFecBundle(msg, from);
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
      this._sendWan(pong, from);
      return;
    }

    if (tag.equals(MAGIC_PONG) && msg.length === 12) {
      const stamp = msg.readBigUInt64BE(4);
      if (stamp & BURST_PING_FLAG) {
        this._burst?.(Number(stamp ^ BURST_PING_FLAG));
        return;
      }
      const sentMs = Number(stamp);
      const rtt = Math.max(1, Date.now() - sentMs);
      this.pingMs = this.pingMs === null ? rtt : Math.round(this.pingMs * 0.6 + rtt * 0.4);
      this._emitStats();
      this.timing?.rtt(rtt);
      return;
    }

    if (tag.equals(MAGIC_REDUNDANT) && this.localUdp) {
      this._heardOn(from, false);
      this._handleRedundantUdp(msg);
    }
  }

  /** Says hello wherever the peer could be. The peer does the same, which opens both NATs. */
  _punch() {
    if (this.closed || !this.wanUdp) return;
    const current = this.directUdpReady ? this.remoteUdpPeer : null;
    const targets = [];
    if (this.lanCandidates && current) {
      targets.push(current);
      // Keeps the other family open as a spare; other IPv4 addresses could take over from a LAN address.
      if (current.via === 'v6' && this.stunPeer) targets.push(this.stunPeer);
      else if (current.via !== 'v6') targets.push(...this.candidates.filter((c) => c.via === 'v6'));
      if (this.pathKind === 'turn') targets.push(...this.candidates.filter((c) => c.via !== 'v6'), this.stunPeer);
    } else {
      targets.push(...(current ? this.candidates.filter((c) => c.via === 'v6') : this.candidates), this.stunPeer);
    }
    if (this.role === 'guest' && this.remoteHostIp && this.wanUdpPort && !(this.lanCandidates && current)) {
      if (!this.stunPeer || this.stunPeer.address !== this.remoteHostIp || this.stunPeer.port !== this.wanUdpPort) {
        targets.push({ address: this.remoteHostIp, port: this.wanUdpPort });
      }
    }
    if (this.pathKind === 'turn' || !current) targets.push(this.peerRelay);
    for (const t of targets) if (t) this._sendWan(MAGIC_HELLO, t);
    if (this.turn) this._helloThroughTurn(this.turn);
  }

  /**
   * For a NAT that gives every destination another port: 32 more sockets try to reach the peer, and
   * the main one opens the way for many of the ports the peer may show up with. A match needs only
   * one hit. The ports next to the known one come first, because some NATs count up.
   */
  _punchFan() {
    if (!this.stunPeer) return;
    if (!this._fan) {
      this._fan = Array.from({ length: FAN_SOCKETS }, () => {
        const sock = dgram.createSocket('udp4');
        const entry = { sock, heardAt: 0 };
        sock.on('error', () => {});
        sock.on('message', (packet, { address, port }) => {
          if (this._checkToken(packet)) entry.heardAt = Date.now();
          this._receive(packet, { address, port, via: 'v4', sock });
        });
        return entry;
      });
      this._fanUntil = Date.now() + FAN_MS;
      this._fanNext = 0;
    }
    if (Date.now() > this._fanUntil) return;
    const { address, port } = this.stunPeer;
    for (const { sock } of this._fan) this._sendWan(MAGIC_HELLO, { address, port, sock });
    for (let i = 0; i < FAN_PORTS_PER_TICK; i++) {
      const step = this._fanNext++;
      const near = step < 64 ? port + (step % 2 ? -1 : 1) * ((step >> 1) + 1) : 0;
      this._sendWan(MAGIC_HELLO, { address, port: isPort(near) ? near : crypto.randomInt(1024, 65536) });
    }
  }

  /** The peer may use another of the sockets than we do, so every one that still hears something stays. */
  _closeFan() {
    const now = Date.now();
    this._fan = this._fan?.filter(({ sock, heardAt }) => {
      if (sock === this.remoteUdpPeer?.sock || now - heardAt < FAN_KEEP_MS / 2) return true;
      try { sock.close(); } catch { /* closed already */ }
      return false;
    }) ?? null;
  }

  // --- TURN: the last resort ---

  /**
   * Gets a relayed address and tells the peer. One relay is enough for both, unless the peer's
   * network blocks UDP; then the peer gets one too and the two relays talk to each other.
   * `replace`: although a path works or worked, because its relay ends or has ended.
   */
  async _startTurn({ replace = false } = {}) {
    const needed = () => !this.closed && (replace || !this.directUdpReady);
    if (!this.getTurn || this._turnStarting || (this.turn && !replace) || !needed()) return;
    this._turnStarting = true;
    let turn = null;
    let credentials = null;
    try {
      credentials = await this.getTurn();
      if (!needed()) return;
      if (!credentials?.username) throw new Error(credentials?.error || 'no credentials');
      turn = await this.openTurn({ ...credentials, udpBlocked: this.udpBlocked, signal: this._abort.signal });
      if (!needed()) {
        turn.close();
        return;
      }
      this._useTurn(turn, credentials.expiresAt);
    } catch (err) {
      if (this.closed) return;
      this._turnFailures += 1;
      console.warn(`[SC2 LAN Client] No TURN relay: ${err.message}`);
      // Trying again within seconds cannot help once the day's credentials are used up.
      if (credentials?.reason !== 'daily_limit' && this._turnFailures < TURN_MAX_FAILURES) {
        this._later(replace ? 4 * TURN_RETRY_MS : TURN_RETRY_MS, () => this._startTurn({ replace }));
      }
    } finally {
      this._turnStarting = false;
    }
  }

  _useTurn(turn, expiresAt) {
    const old = this.turn;
    this.turn = turn;
    this._turnFailures = 0;
    turn.on('message', (packet, { address, port }) => this._receive(packet, { address, port, via: 'turn', turn }));
    turn.on('close', (err) => {
      if (this.closed || this.turn !== turn) return;
      console.warn(`[SC2 LAN Client] TURN relay lost: ${err.message}`);
      this.turn = null;
      const inUse = this.remoteUdpPeer?.turn === turn;
      this._later(TURN_RETRY_MS / 3, () => this._startTurn({ replace: inUse }));
    });
    if (old) {
      old.retired = true;
      this._oldTurns.push(old);
      this._later(TURN_RETIRE_MS, () => old.close());
    }
    // A relay does not outlive its credentials, so a long match moves to a new one in time.
    this._later(Math.max(1000, expiresAt - Date.now() - TURN_RENEW_MS), () => {
      if (this.turn === turn && this.pathKind === 'turn') this._startTurn({ replace: true });
    });
    this.sendControl({ type: 'tunnel_relay', clientIndex: this.clientIndex, ip: turn.relayed.address, port: turn.relayed.port });
    for (const ms of [0, 500, 1500]) this._later(ms, () => this._helloThroughTurn(turn)); // the peer opens its NAT meanwhile
  }

  /** To the peer's public addresses and its relay. The server lets a peer in only once it is permitted. */
  _helloThroughTurn(turn) {
    const { address: current, via } = this.remoteUdpPeer || {};
    const targets = [
      this.stunPeer, this.peerRelay, ...this.candidates.filter((c) => c.via === 'v4' && isPublicIpv4(c.address)),
      this.role === 'guest' && isPublicIpv4(this.remoteHostIp) ? { address: this.remoteHostIp, port: this.wanUdpPort } : null,
      current && via === 'turn' ? this.remoteUdpPeer : null, // may have shown up with another port
    ].filter(Boolean);
    for (const { address, port } of targets) {
      turn.permit(address).then((ok) => { if (ok && !this.closed) this._sendWan(MAGIC_HELLO, { address, port, via: 'turn', turn }); });
    }
  }

  handleBinaryTcpData(connId, dataBuf) {
    if (this.closed) return;
    const sock = this.tcpSockets.get(connId);
    if (sock && !sock.destroyed) {
      this.onTcpData(connId, dataBuf, true);
      const bytes = this._watched(connId) ? this.barrier.incoming(connId, dataBuf) : dataBuf;
      sock.write(bytes);
      if (this._timed(connId)) this.timing.received(connId, bytes);
      if (!EXTRA_CONNS.includes(connId[0])) this.health.bytes(connId, dataBuf, true);
    }
  }

  _openLocalTcpConn(connId) {
    if (this.closed || !connId) return;
    const extra = EXTRA_CONNS.indexOf(connId[0]);
    const port = extra < 0 ? this.targetTcpPort : this.extraTcp[extra]?.target;
    if (!port) {
      this._sendTcpClose(connId);
      return;
    }
    this._attachTcpConn(connId, net.createConnection({ host: '127.0.0.1', port }));
  }

  _closeLocalTcpConn(connId) {
    if (connId && !EXTRA_CONNS.includes(connId[0]) && this.tcpSockets.has(connId)) this.health.peerClosed();
    const sock = this.tcpSockets.get(connId);
    if (sock) {
      this.tcpSockets.delete(connId);
      try { sock.destroy(); } catch { /* ignore */ }
    }
  }

  handleMessage(msg) {
    if (this.closed || !msg) return;

    if (msg.type === 'tunnel_stun' && msg.ip && msg.port) {
      const port = parseInt(msg.port, 10);
      if (!net.isIPv4(String(msg.ip)) || !isPort(port)) return;
      this.stunPeer = { address: String(msg.ip), port };
      if (!this.directUdpReady && this.wanUdp) {
        this._sendWan(MAGIC_HELLO, this.stunPeer);
      }
      return;
    }

    if (msg.type === 'tunnel_candidates' && Array.isArray(msg.list)) {
      const list = msg.list.filter((c) => isPort(c?.port));
      const v4 = list.filter((c) => net.isIPv4(String(c.ip))).slice(0, MAX_CANDIDATES);
      const v6 = list.filter((c) => isPublicIpv6(c.ip)).slice(0, MAX_CANDIDATES_V6);
      this.candidates = [
        ...v4.map((c) => ({ address: String(c.ip), port: c.port, via: 'v4' })),
        ...v6.map((c) => ({ address: String(c.ip), port: c.port, via: 'v6' })),
      ];
      return;
    }

    if (msg.type === 'tunnel_relay') {
      if (!net.isIPv4(String(msg.ip)) || !isPort(msg.port)) return;
      if (this.peerRelay) this._oldPeerRelays.add(`${this.peerRelay.address}:${this.peerRelay.port}`);
      this.peerRelay = { address: String(msg.ip), port: msg.port };
      this._oldPeerRelays.delete(`${msg.ip}:${msg.port}`);
      if (!this.directUdpReady || this.pathKind === 'turn') this._punch(); // lets the relay in through our NAT
      return;
    }

    if (msg.type === 'tunnel_rtt_ping') {
      this.sendControl({ type: 'tunnel_rtt_pong', clientIndex: this.clientIndex, seq: msg.seq });
      return;
    }
    if (msg.type === 'tunnel_rtt_pong') {
      this._burst?.(msg.seq);
      return;
    }

    if (msg.type === 'tunnel_udp' && msg.data && this.localUdp) {
      this._deliverUdp(Buffer.from(msg.data, 'base64'));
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

  /** Until the other PC has everything that was sent, or `limitMs` have passed. */
  async drain(limitMs) {
    const until = Date.now() + limitMs;
    while (!this.closed && this.rudpUnacked.size && Date.now() < until) {
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
  }

  stop() {
    this.closed = true;
    this.timing?.end();
    this.directUdpReady = false;
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    this._abort.abort();
    for (const turn of [this.turn, ...this._oldTurns]) turn?.close();
    this._mapping?.release();
    this._mapping = null;
    for (const { sock } of this._fan || []) {
      try { sock.close(); } catch { /* closed already */ }
    }
    this._fan = null;
    if (this.rudpTimer) {
      clearInterval(this.rudpTimer);
      this.rudpTimer = null;
    }
    this.rudpUnacked.clear();
    this.rudpRecentFrames = [];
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
    for (const server of this.extraTcpServers.splice(0)) {
      try { server.close(); } catch { /* ignore */ }
    }
    if (this.localUdp) {
      try { this.localUdp.close(); } catch { /* ignore */ }
      this.localUdp = null;
    }
    if (this.wanUdp) {
      try { this.wanUdp.close(); } catch { /* ignore */ }
      this.wanUdp = null;
    }
    if (this.wanUdp6) {
      try { this.wanUdp6.close(); } catch { /* ignore */ }
      this.wanUdp6 = null;
    }
  }
}

module.exports = {
  SC2Tunnel,
  PATH_LABELS,
  isPublicIpv6,
  encodeBinaryTcpFrame,
  decodeBinaryTcpFrame,
  RUDP_WINDOW,
  RUDP_FEC_DEPTH,
  RUDP_MIN_RTO_MS,
  RUDP_FAST_RETX_OUT_OF_ORDER,
  MAGIC_TCP,
  MAGIC_TCP_FEC,
  MAGIC_TACK,
};
