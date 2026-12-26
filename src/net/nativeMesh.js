'use strict';

const dgram = require('dgram');
const net = require('net');
const { parseOffer, withOfferPort } = require('./sc2Wire');

const LOCAL = '127.0.0.1';

/** Port sets by SC2 role. The first observer's set follows the Guest's. */
function meshPortSets(portConfig) {
  const guest = portConfig.clientPorts[0];
  return {
    host: portConfig.serverPorts,
    guest,
    observer: { gamePort: guest.gamePort + 2, basePort: guest.basePort + 2 },
  };
}

/** What both players' SC2s get in JoinGame: the Guest's client set only. */
function playerPortConfig(portConfig) {
  return { ...portConfig, clientPorts: [meshPortSets(portConfig).guest] };
}

/** Both players on one PC: what `role`'s SC2 gets in JoinGame when something stands between the two. */
function localPortConfig(portConfig, role) {
  const block = portConfig.sharedPort + 10;
  if (role === 'host') return { ...portConfig, clientPorts: [{ gamePort: block, basePort: block + 1 }] };
  return { ...portConfig, serverPorts: { gamePort: block + 2, basePort: block + 3 }, clientPorts: [meshPortSets(portConfig).guest] };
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
    this._portConfig = portConfig;
    this._sets = meshPortSets(portConfig);
    [this._asGuest] = localPortConfig(portConfig, 'host').clientPorts;
    this._asHost = localPortConfig(portConfig, 'guest').serverPorts;
    this._hooks = { onHostUdp, onGuestTcp };
    this._open = new Set(); // everything to close
    this._stopped = false;
  }

  portConfigFor(role) {
    return localPortConfig(this._portConfig, role);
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

module.exports = { meshPortSets, playerPortConfig, localPortConfig, LocalPlayerRelay };
