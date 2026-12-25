'use strict';

const dgram = require('dgram');
const os = require('os');
const { EventEmitter } = require('events');

const DISCOVERY_PORT = 41234;
const MAGIC = 'SC2LAN_V1';

function getBroadcastTargets() {
  const targets = new Set(['255.255.255.255', '127.0.0.1']);
  const ifaces = os.networkInterfaces();
  for (const addrs of Object.values(ifaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal || !addr.netmask) continue;
      const ipParts = addr.address.split('.').map(Number);
      const maskParts = addr.netmask.split('.').map(Number);
      if (ipParts.length === 4 && maskParts.length === 4) {
        const bcast = ipParts.map((p, i) => (p | (~maskParts[i] & 255))).join('.');
        targets.add(bcast);
      }
    }
  }
  return Array.from(targets);
}

/**
 * UDP Broadcast LAN Lobby Discovery.
 * - Hosts broadcast lobby beacons every 1.5s to 255.255.255.255:41234.
 * - All clients listen on UDP 41234 and maintain a live list of LAN lobbies.
 */
class LanDiscovery extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this.lobbies = new Map();
    this.beaconTimer = null;
    this.pruneTimer = null;
    this.advertisedLobby = null;
  }

  start() {
    try {
      this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

      this.socket.on('message', (msg, rinfo) => {
        try {
          const data = JSON.parse(msg.toString('utf8'));
          if (data.magic !== MAGIC || !data.id) return;

          if (data.type === 'lobby_closed') {
            if (this.lobbies.delete(data.id)) {
              this.emit('update', this.getLobbies());
            }
            return;
          }

          if (data.type === 'lobby_beacon') {
            const lobby = {
              id: data.id,
              name: data.name,
              hostName: data.hostName,
              hostIp: data.hostIp || rinfo.address,
              lobbyPort: data.lobbyPort,
              mapName: data.mapName,
              playerCount: data.playerCount,
              maxPlayers: data.maxPlayers,
              sc2Version: data.sc2Version || '',
              region: data.region || 'LAN',
              hostMode: data.hostMode || '',
              source: 'lan',
              status: data.status || 'waiting',
              lastSeen: Date.now(),
            };
            this.lobbies.set(lobby.id, lobby);
            this.emit('update', this.getLobbies());
          }
        } catch {
          // ignore malformed UDP packets
        }
      });

      this.socket.on('error', (err) => {
        this.emit('error', err);
      });

      this.socket.bind(DISCOVERY_PORT, () => {
        try {
          this.socket.setBroadcast(true);
        } catch {
          // ignore if broadcast not permitted in sandbox
        }
      });
    } catch (err) {
      this.emit('error', err);
    }

    this.pruneTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, lobby] of this.lobbies) {
        if (now - lobby.lastSeen > 5500) {
          this.lobbies.delete(id);
          changed = true;
        }
      }
      if (changed) {
        this.emit('update', this.getLobbies());
      }
    }, 2000);
  }

  advertise(getLobbySummaryFn) {
    this.stopAdvertising();
    this.advertisedLobby = getLobbySummaryFn;
    const sendBeacon = () => {
      if (!this.socket || !this.advertisedLobby) return;
      const summary = this.advertisedLobby();
      if (!summary) return;
      const payload = Buffer.from(JSON.stringify({
        magic: MAGIC,
        type: 'lobby_beacon',
        ...summary,
      }));
      for (const target of getBroadcastTargets()) {
        try {
          this.socket.send(payload, 0, payload.length, DISCOVERY_PORT, target);
        } catch {
          // ignore send errors on isolated interfaces
        }
      }
    };
    sendBeacon();
    this.beaconTimer = setInterval(sendBeacon, 1500);
  }

  stopAdvertising(lobbyId) {
    if (this.beaconTimer) {
      clearInterval(this.beaconTimer);
      this.beaconTimer = null;
    }
    if (lobbyId && this.socket) {
      const payload = Buffer.from(JSON.stringify({
        magic: MAGIC,
        type: 'lobby_closed',
        id: lobbyId,
      }));
      for (const target of getBroadcastTargets()) {
        try {
          this.socket.send(payload, 0, payload.length, DISCOVERY_PORT, target);
        } catch {
          // ignore
        }
      }
    }
    this.advertisedLobby = null;
  }

  getLobbies() {
    return Array.from(this.lobbies.values()).sort((a, b) => b.lastSeen - a.lastSeen);
  }

  stop() {
    this.stopAdvertising();
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
      this.socket = null;
    }
  }
}

module.exports = { LanDiscovery, DISCOVERY_PORT };
