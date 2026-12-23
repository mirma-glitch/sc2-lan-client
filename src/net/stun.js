'use strict';

const crypto = require('crypto');
const dns = require('dns');

const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_MAGIC_COOKIE = 0x2112a442;
const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;

const DEFAULT_STUN_SERVERS = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun1.l.google.com', port: 19302 },
  { host: 'stun.cloudflare.com', port: 3478 },
];

function buildStunBindingRequest(txId) {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  buf.writeUInt16BE(0, 2); // message length
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(buf, 8, 0, 12);
  return buf;
}

function parseStunBindingResponse(buf, expectedTxId) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) return null;
  const msgType = buf.readUInt16BE(0);
  const msgLen = buf.readUInt16BE(2);
  const cookie = buf.readUInt32BE(4);
  if (msgType !== STUN_BINDING_RESPONSE || cookie !== STUN_MAGIC_COOKIE) return null;
  if (!buf.subarray(8, 20).equals(expectedTxId)) return null;

  let offset = 20;
  const end = Math.min(buf.length, 20 + msgLen);
  let mapped = null;

  while (offset + 4 <= end) {
    const attrType = buf.readUInt16BE(offset);
    const attrLen = buf.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + attrLen > end) break;

    if (attrType === ATTR_XOR_MAPPED_ADDRESS && attrLen >= 8) {
      const family = buf[offset + 1];
      if (family === 0x01) {
        const port = buf.readUInt16BE(offset + 2) ^ (STUN_MAGIC_COOKIE >>> 16);
        const rawIp = buf.readUInt32BE(offset + 4) ^ STUN_MAGIC_COOKIE;
        const ip = [
          (rawIp >>> 24) & 0xff,
          (rawIp >>> 16) & 0xff,
          (rawIp >>> 8) & 0xff,
          rawIp & 0xff,
        ].join('.');
        return { ip, port };
      }
    } else if (attrType === ATTR_MAPPED_ADDRESS && attrLen >= 8) {
      const family = buf[offset + 1];
      if (family === 0x01) {
        const port = buf.readUInt16BE(offset + 2);
        const ip = `${buf[offset + 4]}.${buf[offset + 5]}.${buf[offset + 6]}.${buf[offset + 7]}`;
        mapped = { ip, port };
      }
    }

    // STUN attributes are padded to 4-byte boundaries
    offset += attrLen + ((4 - (attrLen % 4)) % 4);
  }

  return mapped;
}

function resolveIpv4(host) {
  return new Promise((resolve) => {
    dns.lookup(host, { family: 4 }, (err, address) => {
      if (err || !address) return resolve(null);
      resolve(address);
    });
  });
}

/**
 * Discovers the external NAT-mapped IPv4 + UDP port for an ALREADY-BOUND dgram udp4 socket.
 * Using the same socket guarantees the NAT mapping matches the port used for hole-punching.
 */
async function discoverStunEndpoint(socket, { servers = DEFAULT_STUN_SERVERS, timeoutMs = 2500 } = {}) {
  if (!socket) return null;

  const resolved = [];
  for (const s of servers) {
    const ip = await resolveIpv4(s.host);
    if (ip) resolved.push({ ip, port: s.port });
  }
  if (!resolved.length) return null;

  const txId = crypto.randomBytes(12);
  const reqPkt = buildStunBindingRequest(txId);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(retryTimer);
      socket.removeListener('message', onMessage);
      resolve(result);
    };

    const onMessage = (msg) => {
      const parsed = parseStunBindingResponse(msg, txId);
      if (parsed && parsed.ip && parsed.port) {
        finish(parsed);
      }
    };

    socket.on('message', onMessage);

    const sendAll = () => {
      for (const s of resolved) {
        try {
          socket.send(reqPkt, 0, reqPkt.length, s.port, s.ip);
        } catch {
          // ignore transient send errors
        }
      }
    };

    sendAll();
    const retryTimer = setInterval(sendAll, 600);
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

module.exports = {
  DEFAULT_STUN_SERVERS,
  buildStunBindingRequest,
  parseStunBindingResponse,
  discoverStunEndpoint,
};
