'use strict';

const dgram = require('dgram');
const net = require('net');
const { parseOffer, withOfferPort } = require('./sc2Wire');

/**
 * Network side of a native Observer. The three SC2s form a mesh: Guest -> Host, Observer -> Host
 * and Observer -> Guest. Each PC impersonates the other two on 127.0.0.1 with the same port
 * numbers everywhere, so SC2's own packets need no rewriting.
 */
const ANNOUNCE = 0x01; // SC2 Host's UDP packet types
const LOBBY_CLOSED = 0x03;
const RESEND_MS = 400;
const LOCAL = '127.0.0.1';

/** Port sets by SC2 role. The Observer's set follows the Guest's. */
function meshPortSets(portConfig) {
  const guest = portConfig.clientPorts[0];
  return {
    host: portConfig.serverPorts,
    guest,
    observer: { gamePort: guest.gamePort + 2, basePort: guest.basePort + 2 },
  };
}

/** Tunnel ports on the PC with SC2 role `mine`, towards the PC with role `other`. */
function edgePorts(sets, mine, other) {
  return { bind: sets[other], target: sets[mine] };
}

/** What an SC2 with this role gets in JoinGame: its own (or, on Host, the Guest's) client set only. */
function portConfigFor(portConfig, role) {
  const sets = meshPortSets(portConfig);
  return { ...portConfig, clientPorts: [role === 'observer' ? sets.observer : sets.guest] };
}

/**
 * SC2 Host announces its lobby only to its first client port set, the Guest's. This passes a
 * copy on to the Observer and repeats the last one until the Observer's SC2 has answered.
 */
class LobbyAnnouncer {
  constructor(send) {
    this._send = send;
    this._last = null;
    this._answered = false;
    this._timer = null;
  }

  /** @param {Buffer} msg  any UDP packet from SC2 Host to the Guest's port */
  handle(msg) {
    if (msg[0] === LOBBY_CLOSED) return this.stop();
    if (msg[0] !== ANNOUNCE) return undefined;
    this._last = Buffer.from(msg);
    this._send(this._last);
    if (!this._timer && !this._answered) {
      this._timer = setInterval(() => this._send(this._last), RESEND_MS);
    }
    return undefined;
  }

  answered() {
    this._answered = true;
    this.stop();
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
  }
}

/**
 * All three SC2s on one PC. TCP needs no help there, but Host's announcement has to be copied,
 * so UDP between Host and the two joiners goes through this relay and its own ports.
 */
class LocalMeshRelay {
  constructor(portConfig) {
    const sets = meshPortSets(portConfig);
    const block = portConfig.sharedPort + 10;
    const pair = (n) => ({ gamePort: block + n, basePort: block + n + 1 });
    this._host = sets.host;
    this._joiners = {
      guest: { own: sets.guest, asJoiner: pair(0), asHost: pair(2) },
      observer: { own: sets.observer, asJoiner: pair(4), asHost: pair(6) },
    };
    this._portConfig = portConfig;
    this._sockets = [];
    this._announcer = null;
  }

  portConfigFor(role) {
    const { guest } = this._joiners;
    if (role === 'host') return { ...this._portConfig, clientPorts: [guest.asJoiner] };
    const joiner = this._joiners[role];
    return { ...this._portConfig, serverPorts: joiner.asHost, clientPorts: [joiner.own] };
  }

  async start() {
    const bind = (port) => new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      this._sockets.push(socket);
      socket.once('error', reject);
      socket.bind(port, LOCAL, () => {
        socket.off('error', reject);
        socket.on('error', () => {});
        resolve(socket);
      });
    });
    const send = (socket, msg, port) => {
      try { socket.send(msg, port, LOCAL); } catch { /* closing */ }
    };
    for (const [role, { own, asJoiner, asHost }] of Object.entries(this._joiners)) {
      const towardsHost = await bind(asJoiner.gamePort);
      const towardsJoiner = await bind(asHost.gamePort);
      towardsJoiner.on('message', (msg) => {
        if (role === 'observer') this._announcer?.answered();
        send(towardsHost, msg, this._host.gamePort);
      });
      towardsHost.on('message', (msg) => {
        send(towardsJoiner, msg, own.gamePort);
        if (role === 'guest') this._announcer?.handle(msg);
      });
      if (role === 'observer') this._announcer = new LobbyAnnouncer((msg) => send(towardsJoiner, msg, own.gamePort));
    }
  }

  stop() {
    this._announcer?.stop();
    for (const socket of this._sockets.splice(0)) {
      try { socket.close(); } catch { /* already closed */ }
    }
  }
}

/**
 * Both players on one PC, with a Virtual Observer. There is no tunnel between them then, so this
 * passes their UDP and the Guest's TCP link through ports of its own, to see when the Guest has joined.
 */
class LocalPlayerRelay {
  /**
   * @param {(msg: Buffer) => void} hooks.onHostUdp  UDP from Host to the Guest
   * @param {(connId: number, chunk: Buffer) => void} hooks.onGuestTcp  TCP from the Guest to Host
   */
  constructor(portConfig, { onHostUdp, onGuestTcp }) {
    const block = portConfig.sharedPort + 10;
    this._portConfig = portConfig;
    this._sets = meshPortSets(portConfig);
    this._asGuest = { gamePort: block, basePort: block + 1 };
    this._asHost = { gamePort: block + 2, basePort: block + 3 };
    this._hooks = { onHostUdp, onGuestTcp };
    this._open = new Set(); // everything to close
    this._stopped = false;
  }

  portConfigFor(role) {
    if (role === 'host') return { ...this._portConfig, clientPorts: [this._asGuest] };
    return { ...this._portConfig, serverPorts: this._asHost, clientPorts: [this._sets.guest] };
  }

  async start() {
    const { host, guest } = this._sets;
    try {
      const towardsHost = await this._udp(this._asGuest.gamePort);
      const towardsGuest = await this._udp(this._asHost.gamePort);
      const send = (socket, msg, port) => {
        try { socket.send(msg, port, LOCAL); } catch { /* closing */ }
      };
      towardsGuest.on('message', (msg) => send(towardsHost, msg, host.gamePort));
      towardsHost.on('message', (msg) => {
        this._hooks.onHostUdp(msg);
        send(towardsGuest, parseOffer(msg) ? withOfferPort(msg, this._asHost.basePort) : msg, guest.gamePort);
      });
      await this._tcp(this._asHost.basePort, host.basePort);
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  _udp(port) {
    return new Promise((resolve, reject) => {
      if (this._stopped) return reject(new Error('stopped'));
      const socket = dgram.createSocket('udp4');
      this._open.add(socket);
      socket.once('error', reject);
      return socket.bind(port, LOCAL, () => {
        socket.off('error', reject);
        socket.on('error', () => {});
        resolve(socket);
      });
    });
  }

  _tcp(port, target) {
    let connId = 0;
    const track = (socket) => {
      this._open.add(socket);
      socket.setNoDelay(true);
      socket.on('error', () => {}); // 'close' follows
      socket.on('close', () => this._open.delete(socket));
    };
    return new Promise((resolve, reject) => {
      if (this._stopped) return reject(new Error('stopped'));
      const server = net.createServer((guest) => {
        const id = ++connId;
        const host = net.connect(target, LOCAL);
        track(guest);
        track(host);
        guest.on('data', (chunk) => {
          this._hooks.onGuestTcp(id, chunk);
          host.write(chunk);
        });
        host.on('data', (chunk) => guest.write(chunk));
        guest.on('close', () => host.destroy());
        host.on('close', () => guest.destroy());
      });
      this._open.add(server);
      server.once('error', reject);
      return server.listen(port, LOCAL, () => {
        server.off('error', reject);
        server.on('error', () => {});
        resolve();
      });
    });
  }

  stop() {
    this._stopped = true;
    for (const x of [...this._open]) {
      try { if (x.destroy) x.destroy(); else x.close(); } catch { /* already closed */ }
    }
    this._open.clear();
  }
}

module.exports = { meshPortSets, edgePorts, portConfigFor, LobbyAnnouncer, LocalMeshRelay, LocalPlayerRelay };
