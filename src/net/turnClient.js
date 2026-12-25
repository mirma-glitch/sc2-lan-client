'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const dns = require('dns');
const net = require('net');
const tls = require('tls');
const { EventEmitter } = require('events');

/**
 * TURN client (RFC 8656) for UDP relaying over IPv4, connecting over UDP or TLS. It uses the long-term
 * credentials every server must accept (MD5 key, HMAC-SHA1); a server that also offers SHA-256
 * treats a client that does not mention it that way (RFC 8489, 9.2.4).
 */
const COOKIE = 0x2112a442;
const METHOD = { allocate: 0x003, refresh: 0x004, send: 0x006, data: 0x007, createPermission: 0x008, channelBind: 0x009 };
const CLASS = { request: 0x000, indication: 0x010, success: 0x100, error: 0x110 };
const ATTR = {
  username: 0x0006, integrity: 0x0008, errorCode: 0x0009, channelNumber: 0x000c, lifetime: 0x000d, peerAddress: 0x0012,
  data: 0x0013, realm: 0x0014, nonce: 0x0015, relayedAddress: 0x0016, requestedTransport: 0x0019, mappedAddress: 0x0020,
};
const TRANSPORT_UDP = Buffer.from([17, 0, 0, 0]);
const FIRST_CHANNEL = 0x4000;
const LAST_CHANNEL = 0x4fff;

const LIFETIME_S = 600;
const RTO_MS = 500; // doubles with each resend
const MAX_SENDS = 5;
const STREAM_REPLY_MS = 8000;
const CONNECT_TIMEOUT_MS = 8000;
const PERMISSION_REFRESH_MS = 240 * 1000; // a permission lasts 5 minutes, a channel 10
const DENIED_RETRY_MS = 10 * 1000;
const MAX_STREAM_BACKLOG = 256 * 1024; // then packets are dropped, as UDP would
const TLS_AFTER_MS = 1000; // head start for UDP
const NEXT_ATTEMPT_MS = 700;

const pad4 = (n) => (4 - (n % 4)) % 4;

// --- Messages -------------------------------------------------------------------------------------

function encodeAddress({ address, port }) {
  const out = Buffer.alloc(8);
  out[1] = 1; // IPv4
  out.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
  const raw = address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
  out.writeUInt32BE((raw ^ COOKIE) >>> 0, 4);
  return out;
}

/** Null for anything but IPv4: that is all this client asks for. */
function decodeAddress(value) {
  if (!value || value.length < 8 || value[1] !== 1) return null;
  const raw = Buffer.alloc(4);
  raw.writeUInt32BE((value.readUInt32BE(4) ^ COOKIE) >>> 0);
  return { address: raw.join('.'), port: value.readUInt16BE(2) ^ (COOKIE >>> 16) };
}

const longTermKey = (username, realm, password) => crypto.createHash('md5').update(`${username}:${realm}:${password}`).digest();

/** @param {[number, Buffer][]} attrs  @param {Buffer|null} key  adds MESSAGE-INTEGRITY */
function encodeMessage(type, txId, attrs = [], key = null) {
  const parts = [Buffer.alloc(20)];
  const add = (attr, value) => {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(attr, 0);
    head.writeUInt16BE(value.length, 2);
    parts.push(head, value, Buffer.alloc(pad4(value.length)));
  };
  for (const [attr, value] of attrs) add(attr, value);
  const length = () => parts.reduce((n, p) => n + p.length, -20);
  parts[0].writeUInt16BE(type, 0);
  parts[0].writeUInt32BE(COOKIE, 4);
  txId.copy(parts[0], 8);
  if (key) {
    parts[0].writeUInt16BE(length() + 24, 2); // the hash covers a length that includes itself
    add(ATTR.integrity, crypto.createHmac('sha1', key).update(Buffer.concat(parts)).digest());
  }
  parts[0].writeUInt16BE(length(), 2);
  return Buffer.concat(parts);
}

/** @returns {{ method, class, txId, attrs: Map<number, Buffer>, verify: (key: Buffer) => boolean }|null} */
function decodeMessage(buf) {
  if (buf.length < 20 || buf[0] > 0x3f || buf.readUInt32BE(4) !== COOKIE) return null;
  const end = 20 + buf.readUInt16BE(2);
  if (end > buf.length) return null;
  const type = buf.readUInt16BE(0);
  const attrs = new Map();
  let integrityAt = -1;
  for (let at = 20; at + 4 <= end;) {
    const attr = buf.readUInt16BE(at);
    const size = buf.readUInt16BE(at + 2);
    if (at + 4 + size > end) return null;
    if (integrityAt < 0 && !attrs.has(attr)) attrs.set(attr, buf.subarray(at + 4, at + 4 + size)); // nothing after the hash counts
    if (attr === ATTR.integrity && integrityAt < 0) integrityAt = at;
    at += 4 + size + pad4(size);
  }
  return {
    method: type & ~0x0110,
    class: type & 0x0110,
    txId: buf.subarray(8, 20),
    attrs,
    verify(key) {
      const hash = attrs.get(ATTR.integrity);
      if (hash?.length !== 20) return false;
      const covered = Buffer.from(buf.subarray(0, integrityAt));
      covered.writeUInt16BE(integrityAt + 24 - 20, 2);
      return crypto.timingSafeEqual(crypto.createHmac('sha1', key).update(covered).digest(), hash);
    },
  };
}

function encodeChannelData(channel, data, padded) {
  const out = Buffer.alloc(4 + data.length + (padded ? pad4(data.length) : 0));
  out.writeUInt16BE(channel, 0);
  out.writeUInt16BE(data.length, 2);
  data.copy(out, 4);
  return out;
}

/** Cuts a TCP byte stream into STUN messages and ChannelData. Throws if it is neither. */
class StreamFramer {
  constructor() { this._held = Buffer.alloc(0); }

  push(bytes) {
    this._held = this._held.length ? Buffer.concat([this._held, bytes]) : bytes;
    const out = [];
    while (this._held.length >= 4) {
      const kind = this._held[0] >> 6;
      if (kind > 1) throw new Error('unexpected data from the TURN server');
      const length = this._held.readUInt16BE(2);
      const size = kind === 0 ? 20 + length : 4 + length + pad4(length);
      if (this._held.length < size) break;
      out.push(this._held.subarray(0, size));
      this._held = this._held.subarray(size);
    }
    return out;
  }
}

// --- Transports -----------------------------------------------------------------------------------

function openUdp({ host, port }, { onMessage, onEnd }) {
  const socket = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
  socket.on('error', onEnd);
  socket.on('message', onMessage);
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.connect(port, host, () => resolve({ // connected: only the server's packets get in
      stream: false,
      send: (buf) => { try { socket.send(buf, () => {}); } catch { /* closing */ } },
      close: () => { try { socket.close(); } catch { /* closed already */ } },
    }));
  });
}

function openTls({ host, port, servername }, { onMessage, onEnd, tlsOptions, signal }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, ...(net.isIP(servername) ? {} : { servername }), ...tlsOptions });
    const framer = new StreamFramer();
    const fail = (err) => { socket.destroy(); reject(err); onEnd(err); };
    const cancel = () => fail(new Error('cancelled'));
    signal.addEventListener('abort', cancel, { once: true });
    socket.setNoDelay(true);
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('the TURN server closed the connection')));
    socket.on('data', (bytes) => {
      try {
        for (const message of framer.push(bytes)) onMessage(message);
      } catch (err) {
        fail(err);
      }
    });
    socket.once('secureConnect', () => {
      signal.removeEventListener('abort', cancel); // from here on close() ends it, after the last message
      resolve({
        stream: true,
        send: (buf) => { if (socket.writableLength < MAX_STREAM_BACKLOG) socket.write(buf); },
        close: () => socket.end(),
      });
    });
  });
}

// --- One allocation -------------------------------------------------------------------------------

/**
 * One relayed UDP address on a TURN server. Events: 'message' (data, { address, port }) and 'close'
 * (error), once, if it is lost without close().
 */
class TurnAllocation extends EventEmitter {
  constructor({ server, username, credential, tlsOptions = {} }) {
    super();
    Object.assign(this, { server, username, credential });
    this.relayed = null; // { address, port }
    this.closed = false;
    this._tlsOptions = tlsOptions;
    this._abort = new AbortController();
    this._transport = null;
    this._realm = null;
    this._nonce = null;
    this._key = null;
    this._pending = new Map(); // transaction ID -> (reply) => void
    this._permissions = new Map(); // address -> 'pending' | 'ok' | 'denied'
    this._channels = new Map(); // "address:port" -> { number, bound, peer }
    this._timers = new Set();
  }

  async open() {
    const hooks = {
      onMessage: (buf) => this._receive(buf),
      onEnd: (err) => {
        if (this.server.secure || !this.relayed) this._lost(err); // a single UDP error does not end a working relay
      },
      tlsOptions: this._tlsOptions,
      signal: this._abort.signal,
    };
    const transport = await (this.server.secure ? openTls : openUdp)(this.server, hooks);
    if (this.closed) {
      transport.close();
      throw new Error('cancelled');
    }
    this._transport = transport;
    const reply = await this._request(METHOD.allocate, [
      [ATTR.requestedTransport, TRANSPORT_UDP],
      [ATTR.lifetime, uint32(LIFETIME_S)],
    ]);
    this.relayed = decodeAddress(reply.attrs.get(ATTR.relayedAddress));
    if (!this.relayed) throw new Error('the TURN server gave no IPv4 address');
    this._scheduleRefresh(reply);
    this._every(PERMISSION_REFRESH_MS, () => this._renewPeers());
    return this;
  }

  /** Lets packets from this IP address in, on any port. Resolves to false if the server refuses. */
  async permit(address) {
    const known = this._permissions.get(address);
    if (known) return known === 'ok';
    this._permissions.set(address, 'pending');
    return this._askPermission(address);
  }

  async _askPermission(address) {
    try {
      await this._request(METHOD.createPermission, [[ATTR.peerAddress, encodeAddress({ address, port: 0 })]]);
      this._permissions.set(address, 'ok');
      return true;
    } catch {
      this._permissions.set(address, 'denied');
      this._later(DENIED_RETRY_MS, () => this._permissions.delete(address));
      return false;
    }
  }

  /** Shortens the header of every packet to and from this peer from 36 bytes to 4. */
  async bind({ address, port }) {
    const id = `${address}:${port}`;
    const number = FIRST_CHANNEL + this._channels.size;
    if (this._channels.has(id) || number > LAST_CHANNEL) return;
    const channel = { number, bound: false, peer: { address, port } };
    this._channels.set(id, channel);
    await this._bindChannel(channel);
  }

  async _bindChannel(channel) {
    const number = Buffer.alloc(4);
    number.writeUInt16BE(channel.number, 0);
    try {
      await this._request(METHOD.channelBind, [[ATTR.channelNumber, number], [ATTR.peerAddress, encodeAddress(channel.peer)]]);
      channel.bound = true;
    } catch {
      channel.bound = false; // Send indications go on working
    }
  }

  send(data, peer) {
    if (this.closed || !this._transport) return;
    const channel = this._channels.get(`${peer.address}:${peer.port}`);
    this._transport.send(channel?.bound
      ? encodeChannelData(channel.number, data, this._transport.stream)
      : encodeMessage(METHOD.send | CLASS.indication, crypto.randomBytes(12), [[ATTR.peerAddress, encodeAddress(peer)], [ATTR.data, data]]));
  }

  /** Gives the address back to the server. */
  close() {
    if (this.closed) return;
    if (this._transport && this._key) {
      this._transport.send(this._encodeRequest(METHOD.refresh, crypto.randomBytes(12), [[ATTR.lifetime, uint32(0)]]));
    }
    const transport = this._transport;
    if (transport && !transport.stream) setTimeout(() => transport.close(), 50).unref(); // the packet has to leave first
    else transport?.close();
    this._end(new Error('cancelled'));
  }

  _lost(err) {
    if (this.closed) return;
    this._transport?.close();
    const wasOpen = Boolean(this.relayed);
    this._end(err);
    if (wasOpen) this.emit('close', err);
  }

  _end(err) {
    this.closed = true;
    for (const timer of this._timers) clearTimeout(timer);
    for (const finish of [...this._pending.values()]) finish(null, err);
    this._abort.abort();
  }

  _later(ms, fn) {
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      fn();
    }, ms);
    this._timers.add(timer);
  }

  _every(ms, fn) {
    this._later(ms, () => { fn(); if (!this.closed) this._every(ms, fn); });
  }

  _scheduleRefresh(reply) {
    const value = reply.attrs.get(ATTR.lifetime);
    const lifetimeS = value?.length === 4 ? value.readUInt32BE(0) : LIFETIME_S;
    this._later(Math.max(500, Math.min(lifetimeS, 3600) * 500), async () => { // after half of it
      try {
        this._scheduleRefresh(await this._request(METHOD.refresh, [[ATTR.lifetime, uint32(LIFETIME_S)]]));
      } catch (err) {
        this._lost(new Error(`the TURN server ended the relay: ${err.message}`));
      }
    });
  }

  _renewPeers() {
    for (const [address, state] of this._permissions) if (state === 'ok') this._askPermission(address);
    for (const channel of this._channels.values()) this._bindChannel(channel);
  }

  _encodeRequest(method, txId, attrs) {
    const auth = this._key
      ? [[ATTR.username, Buffer.from(this.username)], [ATTR.realm, this._realm], [ATTR.nonce, this._nonce]]
      : [];
    return encodeMessage(method | CLASS.request, txId, [...attrs, ...auth], this._key);
  }

  /** Resolves with the success response. Answers the server's demands for credentials and a new nonce. */
  async _request(method, attrs) {
    for (let tries = 0; tries < 4; tries++) {
      const hadKey = Boolean(this._key);
      const reply = await this._exchange(method, attrs);
      if (reply.class === CLASS.success) return reply;
      const value = reply.attrs.get(ATTR.errorCode);
      const code = value?.length >= 4 ? (value[2] & 7) * 100 + value[3] : 0;
      const realm = reply.attrs.get(ATTR.realm);
      const nonce = reply.attrs.get(ATTR.nonce);
      const retry = nonce && ((code === 401 && !hadKey && realm) || code === 438);
      if (!retry) throw new Error(`TURN error ${code || 'unknown'} ${(value?.subarray(4) || '').toString().slice(0, 80)}`.trim());
      this._nonce = Buffer.from(nonce);
      if (realm) this._realm = Buffer.from(realm);
      this._key = longTermKey(this.username, this._realm, this.credential);
    }
    throw new Error('the TURN server keeps asking for credentials');
  }

  _exchange(method, attrs) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('the relay is closed'));
        return;
      }
      const txId = crypto.randomBytes(12);
      const id = txId.toString('hex');
      const packet = this._encodeRequest(method, txId, attrs);
      const { stream } = this._transport;
      let timer = null;
      const finish = (reply, err) => {
        clearTimeout(timer);
        this._timers.delete(timer);
        this._pending.delete(id);
        if (reply) resolve(reply);
        else reject(err);
      };
      let sends = 0;
      const send = () => {
        this._timers.delete(timer);
        if (sends === (stream ? 1 : MAX_SENDS)) {
          finish(null, new Error('the TURN server does not answer'));
          return;
        }
        this._transport.send(packet);
        timer = setTimeout(send, stream ? STREAM_REPLY_MS : RTO_MS * 2 ** sends);
        this._timers.add(timer);
        sends += 1;
      };
      this._pending.set(id, finish);
      send();
    });
  }

  _receive(buf) {
    if (this.closed || buf.length < 4) return;
    if (buf[0] >> 6 === 1) {
      const number = buf.readUInt16BE(0);
      const end = 4 + buf.readUInt16BE(2);
      const channel = [...this._channels.values()].find((c) => c.number === number);
      if (channel && end <= buf.length) this.emit('message', buf.subarray(4, end), channel.peer);
      return;
    }
    const msg = decodeMessage(buf);
    if (!msg) return;
    if (msg.class === CLASS.indication) {
      const peer = decodeAddress(msg.attrs.get(ATTR.peerAddress));
      const data = msg.attrs.get(ATTR.data);
      if (msg.method === METHOD.data && peer && data) this.emit('message', data, peer);
      return;
    }
    const finish = this._pending.get(msg.txId.toString('hex'));
    // Every success must carry a valid hash. An error may come without one, before the credentials count.
    if (finish && (msg.class === CLASS.error || (this._key && msg.verify(this._key)))) finish(msg);
  }
}

function uint32(n) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
}

// --- Choosing a server ----------------------------------------------------------------------------

/** The servers this client can use, best first: UDP 3478, then TLS 443, then TLS 5349, then other ports. */
function parseTurnUrls(iceServers) {
  const out = [];
  for (const url of iceServers.flatMap((s) => s?.urls ?? [])) {
    const m = /^(turns?):(\[[0-9a-f:.]+\]|[^:?[\]/\s]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i.exec(String(url));
    if (!m) continue;
    const secure = m[1].toLowerCase() === 'turns';
    const transport = (m[4] || (secure ? 'tcp' : 'udp')).toLowerCase();
    const port = Number(m[3] || (secure ? 5349 : 3478));
    if (transport !== (secure ? 'tcp' : 'udp') || port < 1 || port > 65535) continue; // no DTLS, no plain TCP
    out.push({ host: m[2].replace(/^\[|\]$/g, ''), port, secure });
  }
  const rank = (s) => (s.secure ? { 443: 2, 5349: 3 }[s.port] ?? 4 : { 3478: 0 }[s.port] ?? 1);
  return out.sort((a, b) => rank(a) - rank(b));
}

async function lookup(host) {
  if (net.isIP(host)) return [host];
  const found = await dns.promises.lookup(host, { all: true });
  // One of each kind: some networks have only one of them.
  return [4, 6].map((family) => found.find((a) => a.family === family)?.address).filter(Boolean);
}

/**
 * Gets a relayed address from the first server that answers. UDP starts; TLS joins in after a
 * second, or at once if `udpBlocked`.
 * @returns {Promise<TurnAllocation>}
 */
async function connectTurn({ iceServers, username, credential, udpBlocked = false, signal, tlsOptions, timeoutMs = CONNECT_TIMEOUT_MS }) {
  const servers = parseTurnUrls(iceServers);
  if (!servers.length) throw new Error('no usable TURN server');
  const plan = [];
  let udpAt = udpBlocked ? TLS_AFTER_MS : 0;
  let tlsAt = udpBlocked || servers.every((s) => s.secure) ? 0 : TLS_AFTER_MS;
  for (const server of servers) {
    plan.push({ server, at: server.secure ? tlsAt : udpAt });
    if (server.secure) tlsAt += NEXT_ATTEMPT_MS;
    else udpAt += NEXT_ATTEMPT_MS;
  }

  const open = new Set();
  const errors = [];
  return new Promise((resolve, reject) => {
    let left = plan.length;
    const timers = [];
    const settle = (winner, err) => {
      timers.forEach(clearTimeout);
      signal?.removeEventListener('abort', onAbort);
      left = -1;
      for (const a of open) if (a !== winner) a.close();
      if (winner) resolve(winner);
      else reject(err);
    };
    const onAbort = () => settle(null, new Error('cancelled'));
    const failed = (what, err) => {
      errors.push(`${what}: ${err.message}`);
      if (left > 0 && --left === 0) settle(null, new Error(errors.join('; ')));
    };
    const attempt = async (server) => {
      const what = `${server.secure ? 'TLS' : 'UDP'} ${server.port}`;
      try {
        // TLS tries every address of the name by itself.
        const hosts = server.secure ? [server.host] : await lookup(server.host);
        if (left < 0) return;
        await Promise.any(hosts.map(async (host) => {
          const allocation = new TurnAllocation({ server: { ...server, host, servername: server.host }, username, credential, tlsOptions });
          open.add(allocation);
          try {
            await allocation.open();
          } catch (err) {
            allocation.close();
            throw err;
          }
          if (left < 0) allocation.close();
          else settle(allocation);
        }));
      } catch (err) {
        failed(what, err.errors?.[0] || err);
      }
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timers.push(setTimeout(() => settle(null, new Error(errors.join('; ') || 'no TURN server answered')), timeoutMs));
    for (const { server, at } of plan) timers.push(setTimeout(() => attempt(server), at));
  });
}

module.exports = {
  METHOD, CLASS, ATTR,
  encodeMessage, decodeMessage, encodeAddress, decodeAddress, encodeChannelData, longTermKey,
  StreamFramer, TurnAllocation, parseTurnUrls, connectTurn,
};
