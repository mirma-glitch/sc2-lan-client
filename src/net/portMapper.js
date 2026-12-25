'use strict';

const dgram = require('dgram');
const net = require('net');
const { execFile } = require('child_process');
const {
  discoverGatewayLocation, resolveControlService, addPortMapping, deletePortMapping, getExternalIp,
} = require('./upnp');

/**
 * Asks the router to forward one UDP port to this PC, by NAT-PMP (RFC 6886) or UPnP, whichever it
 * answers. Used on every PC in a Global lobby for the direct connection; failure is normal and silent.
 */
const NATPMP_PORT = 5351;
const NATPMP_TRIES = 3;
const NATPMP_RTO_MS = 250; // doubles with each resend
const LEASE_SECONDS = 7200; // longer than a match; an open connection does not need it any more

/** False for private, shared (CGNAT), loopback, link-local, multicast and reserved addresses. */
function isPublicIpv4(ip) {
  if (!net.isIPv4(String(ip))) return false;
  const [a, b] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}

/** The default route with the lowest metric in the output of `route print -4 0.0.0.0`, in any language. */
function parseDefaultRoute(text) {
  const routes = [...String(text).matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s*$/gm)]
    .map(([, gateway, localIp, metric]) => ({ gateway, localIp, metric: Number(metric) }))
    .filter((r) => net.isIPv4(r.gateway) && net.isIPv4(r.localIp))
    .sort((a, b) => a.metric - b.metric);
  return routes[0] ? { gateway: routes[0].gateway, localIp: routes[0].localIp } : null;
}

function findDefaultRoute() {
  return new Promise((resolve) => {
    execFile('route', ['print', '-4', '0.0.0.0'], { windowsHide: true, timeout: 3000 }, (err, stdout) => resolve(err ? null : parseDefaultRoute(stdout)));
  });
}

/** One NAT-PMP question. Resolves with the reply, or null. */
function askNatPmp(gateway, request, { port = NATPMP_PORT } = {}) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let timer = null;
    let tries = 0;
    const finish = (reply) => {
      clearTimeout(timer);
      try { socket.close(); } catch { /* closed already */ }
      resolve(reply);
    };
    socket.on('error', () => finish(null));
    socket.on('message', (msg) => {
      if (msg.length < 8 || msg[0] !== 0 || msg[1] !== request[1] + 128) return;
      finish(msg.readUInt16BE(2) === 0 ? msg : null);
    });
    const send = () => {
      if (tries === NATPMP_TRIES) {
        finish(null);
        return;
      }
      socket.send(request, () => {});
      timer = setTimeout(send, NATPMP_RTO_MS * 2 ** tries);
      tries += 1;
    };
    socket.connect(port, gateway, (err) => (err ? finish(null) : send()));
  });
}

async function natPmpRouter(gateway, options) {
  const reply = await askNatPmp(gateway, Buffer.from([0, 0]), options);
  if (!reply || reply.length < 12) return null;
  const map = async (internalPort, externalPort, seconds) => {
    const request = Buffer.alloc(12);
    request[1] = 1; // UDP
    request.writeUInt16BE(internalPort, 4);
    request.writeUInt16BE(externalPort, 6);
    request.writeUInt32BE(seconds, 8);
    const r = await askNatPmp(gateway, request, options);
    return r?.length >= 16 && r.readUInt16BE(8) === internalPort ? r.readUInt16BE(10) : null;
  };
  return {
    kind: 'NAT-PMP',
    ip: [...reply.subarray(8, 12)].join('.'),
    map: (port) => map(port, port, LEASE_SECONDS),
    unmap: (port) => map(port, 0, 0),
  };
}

async function upnpRouter(localIp) {
  const location = await discoverGatewayLocation(2500);
  const service = location && await resolveControlService(location);
  const ip = service && await getExternalIp(service);
  if (!ip) return null;
  return {
    kind: 'UPnP',
    ip,
    async map(port) {
      // Another PC behind this router may have the same port already.
      for (const externalPort of [port, 20000 + Math.floor(Math.random() * 40000)]) {
        const res = await addPortMapping(service, {
          port, externalPort, protocol: 'UDP', internalClient: localIp, leaseSeconds: LEASE_SECONDS,
        });
        if (res.ok) return externalPort;
      }
      return null;
    },
    unmap: (port, externalPort) => deletePortMapping(service, { port: externalPort, protocol: 'UDP' }),
  };
}

/** The first router that answers either way and has a public address of its own. */
async function findRouter(preferredIp) {
  const route = await findDefaultRoute();
  const localIp = route?.localIp || preferredIp;
  const gateway = route?.gateway || localIp.replace(/\d+$/, '1');
  const usable = async (found) => {
    const router = await found;
    if (!isPublicIpv4(router?.ip)) throw new Error('no router, or one behind another NAT');
    return router;
  };
  return Promise.any([usable(natPmpRouter(gateway)), usable(upnpRouter(localIp))]).catch(() => null);
}

class PortMapper {
  constructor({ localIp, find = () => findRouter(localIp) }) {
    this._find = find;
    this._router = null;
    this._open = new Set();
    this._closing = new Set();
  }

  /** Looks for the router ahead of time, because that can take seconds. */
  warmUp() {
    this._router ??= Promise.resolve().then(this._find).catch(() => null);
    return this._router;
  }

  /** @returns {Promise<{ ip: string, port: number, release: () => void }|null>} */
  async map(port) {
    const router = await this.warmUp();
    const external = router && await Promise.resolve(router.map(port)).catch(() => null);
    if (!external) return null;
    console.log(`[SC2 LAN Client] ${router.kind}: the router forwards a UDP port to this PC`);
    const mapping = {
      ip: router.ip,
      port: external,
      release: () => {
        if (!this._open.delete(mapping)) return;
        const done = Promise.resolve(router.unmap(port, external)).catch(() => {}).finally(() => this._closing.delete(done));
        this._closing.add(done);
      },
    };
    this._open.add(mapping);
    return mapping;
  }

  /** Resolves once every port is closed again. */
  async close() {
    for (const mapping of [...this._open]) mapping.release();
    await Promise.all(this._closing);
  }
}

module.exports = { PortMapper, isPublicIpv4, parseDefaultRoute, natPmpRouter };
