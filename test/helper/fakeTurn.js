'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const tls = require('tls');
const {
  METHOD, CLASS, ATTR, StreamFramer,
  encodeMessage, decodeMessage, encodeAddress, decodeAddress, encodeChannelData, longTermKey,
} = require('../../src/net/turnClient');

const REALM = 'fake.test';
const PSK = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
/** TLS without a certificate: both ends know the same key. */
const PSK_TLS = { ciphers: 'PSK-AES128-GCM-SHA256', maxVersion: 'TLSv1.2', pskCallback: () => ({ identity: 'test', psk: PSK }), checkServerIdentity: () => undefined };

/** A TURN server on loopback: checks credentials, nonces and permissions like a real one. */
class FakeTurn {
  constructor({ username = 'user', password = 'pass', lifetimeS = 600 } = {}) {
    Object.assign(this, { username, lifetimeS, key: longTermKey(username, REALM, password), nonce: 'n1' });
    this.log = []; // methods answered with success, by name
    this.errors = []; // error codes sent
    this.allocations = new Set();
    this.dropped = 0; // packets from peers without a permission
    this.viaChannel = 0;
    this.mute = false;
    this.forge = false; // answers without a valid hash
    this.conns = new Set();
  }

  async start() {
    const clients = new Map();
    this.udp = dgram.createSocket('udp4');
    this.udp.on('message', (buf, r) => {
      const id = `${r.address}:${r.port}`;
      if (!clients.has(id)) clients.set(id, { address: r, send: (b) => this.udp.send(b, r.port, r.address), padded: false });
      this._handle(buf, clients.get(id));
    });
    await new Promise((r) => this.udp.bind(0, '127.0.0.1', r));
    this.tls = tls.createServer({ ciphers: PSK_TLS.ciphers, maxVersion: 'TLSv1.2', pskCallback: () => PSK }, (socket) => {
      const framer = new StreamFramer();
      const client = { address: { address: '127.0.0.1', port: socket.remotePort }, send: (b) => socket.writable && socket.write(b), padded: true };
      this.conns.add(socket);
      socket.on('error', () => {});
      socket.on('data', (bytes) => { for (const b of framer.push(bytes)) this._handle(b, client); });
      socket.on('close', () => { this.conns.delete(socket); this._free(client); });
    });
    await new Promise((r) => this.tls.listen(0, '127.0.0.1', r));
    this.udpUrl = `turn:127.0.0.1:${this.udp.address().port}?transport=udp`;
    this.tlsUrl = `turns:127.0.0.1:${this.tls.address().port}?transport=tcp`;
    return this;
  }

  stop() {
    for (const a of [...this.allocations]) this._free(a.client);
    for (const c of this.conns) c.destroy();
    this.udp.close();
    this.tls.close();
  }

  _free(client) {
    if (!client.allocation) return;
    client.allocation.relay.close();
    this.allocations.delete(client.allocation);
    client.allocation = null;
  }

  async _handle(buf, client) {
    if (this.mute) return;
    const { allocation } = client;
    if (buf[0] >> 6 === 1) {
      const peer = allocation?.channels.get(buf.readUInt16BE(0));
      if (peer) {
        this.viaChannel += 1;
        allocation.relay.send(buf.subarray(4, 4 + buf.readUInt16BE(2)), peer.port, peer.address);
      }
      return;
    }
    const msg = decodeMessage(buf);
    if (msg.class === CLASS.indication) {
      const peer = decodeAddress(msg.attrs.get(ATTR.peerAddress));
      if (allocation?.permitted.has(peer.address)) allocation.relay.send(msg.attrs.get(ATTR.data), peer.port, peer.address);
      return;
    }
    const name = Object.keys(METHOD).find((k) => METHOD[k] === msg.method);
    const reply = (cls, attrs, key) => client.send(encodeMessage(msg.method | cls, msg.txId, attrs, key));
    const error = (code) => {
      this.errors.push(code);
      const value = Buffer.from([0, 0, Math.floor(code / 100), code % 100]);
      reply(CLASS.error, [[ATTR.errorCode, value], [ATTR.realm, Buffer.from(REALM)], [ATTR.nonce, Buffer.from(this.nonce)]], null);
    };
    if (!msg.attrs.has(ATTR.integrity)) return error(401);
    if (msg.attrs.get(ATTR.username)?.toString() !== this.username || !msg.verify(this.key)) return error(401);
    if (msg.attrs.get(ATTR.nonce)?.toString() !== this.nonce) return error(438);
    const ok = (attrs = []) => { this.log.push(name); reply(CLASS.success, attrs, this.forge ? Buffer.from('wrong') : this.key); };
    const lifetime = Buffer.alloc(4);
    lifetime.writeUInt32BE(this.lifetimeS);

    if (name === 'allocate') {
      if (allocation) return error(437);
      const relay = dgram.createSocket('udp4');
      const a = { client, relay, permitted: new Set(), channels: new Map() };
      client.allocation = a;
      this.allocations.add(a);
      await new Promise((r) => relay.bind(0, '127.0.0.1', r));
      relay.on('error', () => {});
      relay.on('message', (data, from) => {
        if (!a.permitted.has(from.address)) { this.dropped += 1; return; }
        const channel = [...a.channels].find(([, p]) => p.port === from.port && p.address === from.address);
        client.send(channel ? encodeChannelData(channel[0], data, client.padded)
          : encodeMessage(METHOD.data | CLASS.indication, crypto.randomBytes(12), [[ATTR.peerAddress, encodeAddress(from)], [ATTR.data, data]]));
      });
      return ok([[ATTR.relayedAddress, encodeAddress({ address: '127.0.0.1', port: relay.address().port })], [ATTR.lifetime, lifetime]]);
    }
    if (!allocation) return error(437);
    if (name === 'refresh') {
      if (msg.attrs.get(ATTR.lifetime)?.readUInt32BE(0) === 0) {
        ok();
        this._free(client);
        return undefined;
      }
      return ok([[ATTR.lifetime, lifetime]]);
    }
    const peer = decodeAddress(msg.attrs.get(ATTR.peerAddress));
    allocation.permitted.add(peer.address);
    if (name === 'channelBind') allocation.channels.set(msg.attrs.get(ATTR.channelNumber).readUInt16BE(0), peer);
    return ok();
  }
}

async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

module.exports = { FakeTurn, PSK_TLS, until };
