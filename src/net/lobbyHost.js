'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { SimpleWSServer } = require('./wsServer');
const { RelayLobbyHost, uploadMapToRelay } = require('./relayLobby');
const { hashFileSha256 } = require('../sc2/detector');
const { buildPortConfig, findFreePort } = require('../sc2/launcher');
const { SC2Tunnel, decodeBinaryTcpFrame } = require('./sc2Tunnel');

/**
 * Authoritative LAN Lobby Host.
 * Runs a dedicated HTTP + WebSocket server on the host's LAN IP so guests can:
 *  - Join/leave lobby slots, pick race, toggle ready, chat
 *  - Download the .SC2Map file over HTTP (/map) if they don't have it locally
 *  - Receive synchronized PortConfig & launch signals (launch_prepare -> launch_join)
 */
class LobbyHost extends EventEmitter {
  constructor({
    name,
    hostName,
    hostIp,
    localIp,
    lobbyPort = 7780,
    baseGamePort = 5677,
    map,
    sc2Version,
    maxPlayers = 2,
    realtime = true,
    hostUnlockBlocked = false,
  }) {
    super();
    this.id = crypto.randomBytes(6).toString('hex');
    this.name = name || `${hostName}'s LAN Lobby`;
    this.hostName = hostName;
    this.hostIp = hostIp; // Advertised IP (Public IP for Global play, or Local/VPN IP)
    this.localIp = localIp || hostIp; // Host's local adapter IP (avoids NAT hairpinning)
    this.preferredPort = lobbyPort;
    this.baseGamePort = baseGamePort;
    this.sc2Version = sc2Version || '';
    this.realtime = realtime;
    this.hostUnlockBlocked = Boolean(hostUnlockBlocked);
    this.status = 'waiting'; // waiting | launching | in_game
    this.port = 0;
    this.upnpOk = null; // null | true | false

    this.map = map ? this._buildMapMeta(map) : null;
    this.slots = this._createInitialSlots(maxPlayers, hostName);
    this.chat = [];
    this.peers = new Map(); // peerId -> { ws, name, slotIndex, mapSynced }
    this.tunnels = new Map(); // peerId -> SC2Tunnel

    this.httpServer = null;
    this.wsServer = new SimpleWSServer();
    this.relayHost = new RelayLobbyHost(this.id);
    this._relayMapUrlCache = new Map(); // sha256 -> url
  }

  _buildMapMeta(mapObj) {
    let sha256 = '';
    if (mapObj.fullPath && fs.existsSync(mapObj.fullPath)) {
      try {
        sha256 = hashFileSha256(mapObj.fullPath);
      } catch {
        sha256 = '';
      }
    }
    return {
      name: mapObj.name,
      fileName: mapObj.fileName,
      relativePath: mapObj.relativePath,
      fullPath: mapObj.fullPath,
      size: mapObj.size || 0,
      sha256,
    };
  }

  _createInitialSlots(maxPlayers, hostName) {
    const count = Math.max(2, Math.min(8, maxPlayers));
    const slots = [];
    for (let i = 0; i < count; i++) {
      if (i === 0) {
        slots.push({
          index: 0,
          type: 'human', // human | ai | open | closed | observer
          peerId: 'host',
          name: hostName,
          race: 'Random',
          difficulty: 'Medium',
          ready: true,
          isHost: true,
          mapSynced: true,
        });
      } else {
        slots.push({
          index: i,
          type: 'open',
          peerId: null,
          name: 'Open Slot',
          race: 'Random',
          difficulty: 'Medium',
          ready: false,
          isHost: false,
          mapSynced: false,
        });
      }
    }
    return slots;
  }

  async start() {
    this.port = await findFreePort(this.preferredPort || 7780);
    this.httpServer = http.createServer((req, res) => this._handleHttp(req, res));
    this.wsServer.attach(this.httpServer);

    this.wsServer.on('connection', (ws) => this._handleWsConnection(ws));
    this.relayHost.on('connection', (ws) => this._handleWsConnection(ws));
    this.relayHost.start();

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, '0.0.0.0', () => resolve());
    });

    this._addSystemChat(`Lobby "${this.name}" created on ${this.hostIp}:${this.port}`);
    return this.port;
  }

  _handleHttp(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.url === '/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.getSummary()));
      return;
    }
    if (req.url === '/map') {
      if (!this.map?.fullPath || !fs.existsSync(this.map.fullPath)) {
        res.writeHead(404);
        res.end('Map file not found on host');
        return;
      }
      const stat = fs.statSync(this.map.fullPath);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'X-Map-FileName': encodeURIComponent(this.map.fileName),
      });
      fs.createReadStream(this.map.fullPath).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  }

  _handleWsConnection(ws) {
    const peerId = crypto.randomBytes(4).toString('hex');

    ws.on('message', (raw) => {
      if (Buffer.isBuffer(raw)) {
        const frame = decodeBinaryTcpFrame(raw);
        if (frame) {
          const tunnel = this.tunnels.get(peerId);
          if (tunnel) tunnel.handleBinaryTcpData(frame.connId, frame.data);
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        const openSlot = this.slots.find((s) => s.type === 'open');
        if (!openSlot) {
          ws.send({ type: 'error', message: 'Lobby is full.' });
          ws.close();
          return;
        }
        const playerName = (msg.name || 'Guest').slice(0, 24);
        openSlot.type = 'human';
        openSlot.peerId = peerId;
        openSlot.name = playerName;
        openSlot.race = msg.race || 'Random';
        openSlot.ready = false;
        openSlot.mapSynced = Boolean(msg.hasMap);
        openSlot.guestUnlockBlocked = Boolean(msg.guestUnlockBlocked);

        this.peers.set(peerId, { ws, name: playerName, slotIndex: openSlot.index });
        ws.send({ type: 'welcome', peerId, slotIndex: openSlot.index, state: this.getState() });
        this._addSystemChat(`${playerName} joined the lobby.`);
        if (openSlot.guestUnlockBlocked && !this.hostUnlockBlocked) {
          this._addSystemChat(`Smart App Control detected on ${playerName} — Auto-Swap enabled: ${playerName} will run as SC2 Match Host so both players get full native controls!`);
        } else if (openSlot.guestUnlockBlocked && this.hostUnlockBlocked) {
          this._addSystemChat(`Warning: Smart App Control is blocking GuestInputUnlock.exe on BOTH PCs. The Guest player won't be able to click units until GuestInputUnlock.exe is code-signed.`);
        }
        this._broadcastState();
        return;
      }

      const peer = this.peers.get(peerId);
      if (!peer) return;
      const slot = this.slots[peer.slotIndex];
      if (!slot) return;

      if (msg.type && msg.type.startsWith('tunnel_')) {
        const tunnel = this.tunnels.get(peerId);
        if (tunnel) tunnel.handleMessage(msg);
        return;
      }

      if (msg.type === 'set_race' && ['Terran', 'Zerg', 'Protoss', 'Random'].includes(msg.race)) {
        slot.race = msg.race;
        this._broadcastState();
      } else if (msg.type === 'set_ready') {
        slot.ready = Boolean(msg.ready);
        this._broadcastState();
      } else if (msg.type === 'map_synced') {
        slot.mapSynced = true;
        this._broadcastState();
      } else if (msg.type === 'request_map_relay') {
        this._handleMapRelayRequest(ws).catch(() => {
          ws.send({ type: 'map_relay_url', error: 'Failed to upload map to relay' });
        });
      } else if (msg.type === 'sc2_game_created') {
        this.status = 'in_game';
        this._broadcastState();
        this.emit('sc2_host_created', { peerId, name: peer.name });
      } else if (msg.type === 'chat' && typeof msg.text === 'string' && msg.text.trim()) {
        this.addChat(slot.name, msg.text.trim().slice(0, 300));
      }
    });

    ws.on('close', () => {
      const peer = this.peers.get(peerId);
      if (!peer) return;
      this.peers.delete(peerId);
      const slot = this.slots[peer.slotIndex];
      if (slot && slot.peerId === peerId) {
        this._addSystemChat(`${slot.name} left the lobby.`);
        slot.type = 'open';
        slot.peerId = null;
        slot.name = 'Open Slot';
        slot.ready = false;
        slot.mapSynced = false;
        this._broadcastState();
      }
    });
  }

  // --- Host Controls ---

  updateHostSlot({ race, ready }) {
    const slot = this.slots[0];
    if (race) slot.race = race;
    if (ready !== undefined) slot.ready = Boolean(ready);
    this._broadcastState();
  }

  configureSlot(index, { type, race, difficulty }) {
    if (index <= 0 || index >= this.slots.length) return;
    const slot = this.slots[index];
    if (slot.type === 'human' && slot.peerId && type !== 'human') {
      // Kick current peer
      const peer = this.peers.get(slot.peerId);
      if (peer) {
        peer.ws.send({ type: 'kicked', message: 'Removed from slot by host.' });
        peer.ws.close();
        this.peers.delete(slot.peerId);
      }
      slot.peerId = null;
    }

    if (type === 'ai') {
      slot.type = 'ai';
      slot.name = `AI (${difficulty || slot.difficulty || 'Medium'})`;
      slot.race = race || slot.race || 'Random';
      slot.difficulty = difficulty || slot.difficulty || 'Medium';
      slot.ready = true;
      slot.mapSynced = true;
    } else if (type === 'open') {
      slot.type = 'open';
      slot.name = 'Open Slot';
      slot.ready = false;
      slot.mapSynced = false;
    } else if (type === 'closed') {
      slot.type = 'closed';
      slot.name = 'Closed';
      slot.ready = true;
      slot.mapSynced = true;
    } else if (type === 'human' && race) {
      slot.race = race;
    }
    this._broadcastState();
  }

  addSlot() {
    if (this.slots.length >= 8) return;
    this.slots.push({
      index: this.slots.length,
      type: 'open',
      peerId: null,
      name: 'Open Slot',
      race: 'Random',
      difficulty: 'Medium',
      ready: false,
      isHost: false,
      mapSynced: false,
    });
    this._broadcastState();
  }

  removeSlot() {
    if (this.slots.length <= 2) return;
    const last = this.slots[this.slots.length - 1];
    if (last.type === 'human' && last.peerId) {
      const peer = this.peers.get(last.peerId);
      if (peer) {
        peer.ws.send({ type: 'kicked', message: 'Slot removed by host.' });
        peer.ws.close();
        this.peers.delete(last.peerId);
      }
    }
    this.slots.pop();
    this._broadcastState();
  }

  setMap(mapObj) {
    this.map = this._buildMapMeta(mapObj);
    // Guests need to re-verify map sync
    for (const slot of this.slots) {
      if (!slot.isHost && slot.type === 'human') {
        slot.mapSynced = false;
      }
    }
    this._addSystemChat(`Map changed to ${this.map.name}`);
    this._broadcastState();
  }

  async _handleMapRelayRequest(ws) {
    if (!this.map?.fullPath || !fs.existsSync(this.map.fullPath)) {
      ws.send({ type: 'map_relay_url', error: 'Map file not found on host' });
      return;
    }
    const cacheKey = this.map.sha256 || this.map.fileName;
    let url = this._relayMapUrlCache.get(cacheKey);
    if (!url) {
      const buf = fs.readFileSync(this.map.fullPath);
      url = await uploadMapToRelay(this.id, this.map.fileName, buf);
      if (url) this._relayMapUrlCache.set(cacheKey, url);
    }
    if (url) {
      ws.send({ type: 'map_relay_url', url, fileName: this.map.fileName, sha256: this.map.sha256 });
    } else {
      ws.send({ type: 'map_relay_url', error: 'Relay map upload failed' });
    }
  }

  addChat(sender, text, isSystem = false) {
    const entry = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      sender,
      text,
      isSystem,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    };
    this.chat.push(entry);
    if (this.chat.length > 100) this.chat.shift();
    this.wsServer.broadcast({ type: 'chat_message', entry });
    this.relayHost.broadcast({ type: 'chat_message', entry });
    this.emit('state', this.getState());
  }

  _addSystemChat(text) {
    this.addChat('SYSTEM', text, true);
  }

  prepareLaunch() {
    if (!this.map) {
      throw new Error('Select a map before launching.');
    }
    const activeSlots = this.slots.filter((s) => s.type === 'human' || s.type === 'ai' || s.type === 'observer');
    if (activeSlots.length < 2) {
      throw new Error('At least 2 players (Human or AI) are required to start a match.');
    }
    const humanCount = this.slots.filter((s) => s.type === 'human' || s.type === 'observer').length;
    const basePort = this.baseGamePort || 5677;
    const portConfig = buildPortConfig(basePort, humanCount);

    this.status = 'launching';
    this._addSystemChat(`Launching match on ${this.map.name}...`);
    this._broadcastState();

    const guestPeers = Array.from(this.peers.entries());
    // Auto-Swap SC2 Match Host when 1v1 Guest has Smart App Control blocking GuestInputUnlock.exe
    // and Lobby Host does NOT — Guest runs SC2 CreateGame (no unlock needed), Lobby Host runs JoinGame + unlock!
    const singlePeerSlot = guestPeers.length === 1 ? this.slots[guestPeers[0][1].slotIndex] : null;
    const swapSc2Host = Boolean(
      humanCount === 2 &&
      singlePeerSlot &&
      singlePeerSlot.guestUnlockBlocked &&
      !this.hostUnlockBlocked
    );

    const launchPayload = {
      type: 'launch_prepare',
      hostIp: this.hostIp,
      lobbyPort: this.port,
      portConfig,
      map: {
        name: this.map.name,
        fileName: this.map.fileName,
        sha256: this.map.sha256,
        size: this.map.size,
      },
      slots: this.slots,
      realtime: this.realtime,
      useTunnel: true,
      swapSc2Host,
    };

    if (swapSc2Host) {
      this._addSystemChat(`Auto-Swap: ${singlePeerSlot.name} is creating the SC2 match (Smart App Control safe), ${this.hostName} will join as SC2 Guest.`);
    }

    // Start host-side localhost SC2 tunnels (with direct WAN UDP hole-punching on 5685+idx!)
    this.stopTunnels();
    const wanUdpBase = (this.baseGamePort || 5677) + 8; // 5685 (already UPnP-forwarded!)
    guestPeers.forEach(([peerId, peer], idx) => {
      const isSamePc = peer.ws.remoteAddress === '127.0.0.1' || peer.ws.remoteAddress === '::1';
      const isRelay = Boolean(peer.ws.isRelay);
      const wanUdpPort = wanUdpBase + idx;
      if (!isSamePc) {
        let announcedDirect = false;
        const tunnel = new SC2Tunnel({
          role: 'host',
          sc2Role: swapSc2Host ? 'guest' : 'host',
          portConfig,
          clientIndex: idx,
          wanUdpPort,
          relayMode: isRelay,
          sendControl: (m) => peer.ws.send(m),
          sendBinary: isRelay ? null : (buf) => peer.ws.send(buf),
          onStats: (stats) => {
            if (stats.mode === 'direct_udp_fec' && !announcedDirect) {
              announcedDirect = true;
              this._addSystemChat(`Direct UDP + Packet-Loss Recovery active with ${peer.name}!`);
            }
            this.emit('tunnel_stats', { peerName: peer.name, ...stats });
          },
        });
        this.tunnels.set(peerId, tunnel);
        tunnel.start().catch(() => {});
      }
      peer.ws.send({ ...launchPayload, clientIndex: idx, wanUdpPort, useTunnel: !isSamePc, relayMode: isRelay });
    });

    return launchPayload;
  }

  signalJoinGame(launchPayload) {
    this.status = 'in_game';
    this._broadcastState();
    const guestPeers = Array.from(this.peers.entries());
    const wanUdpBase = (this.baseGamePort || 5677) + 8;
    guestPeers.forEach(([, peer], idx) => {
      const isSamePc = peer.ws.remoteAddress === '127.0.0.1' || peer.ws.remoteAddress === '::1';
      const isRelay = Boolean(peer.ws.isRelay);
      peer.ws.send({
        type: 'launch_join',
        hostIp: launchPayload.hostIp,
        portConfig: launchPayload.portConfig,
        slots: launchPayload.slots,
        map: launchPayload.map,
        realtime: launchPayload.realtime,
        clientIndex: idx,
        wanUdpPort: wanUdpBase + idx,
        useTunnel: !isSamePc,
        relayMode: isRelay,
      });
    });
  }

  stopTunnels() {
    for (const tunnel of this.tunnels.values()) {
      try { tunnel.stop(); } catch { /* ignore */ }
    }
    this.tunnels.clear();
  }

  resetToWaiting(reason) {
    this.stopTunnels();
    this.status = 'waiting';
    if (reason) this._addSystemChat(reason);
    this._broadcastState();
  }

  getSummary() {
    const activePlayers = this.slots.filter((s) => s.type === 'human' || s.type === 'ai').length;
    return {
      id: this.id,
      name: this.name,
      hostName: this.hostName,
      hostIp: this.hostIp,
      lobbyPort: this.port,
      mapName: this.map?.name || 'No Map Selected',
      playerCount: activePlayers,
      maxPlayers: this.slots.length,
      sc2Version: this.sc2Version,
      status: this.status,
      upnpOk: this.upnpOk,
    };
  }

  getState() {
    const anyGuestBlocked = this.slots.some((s) => !s.isHost && s.type === 'human' && s.guestUnlockBlocked);
    return {
      id: this.id,
      name: this.name,
      hostName: this.hostName,
      hostIp: this.hostIp,
      lobbyPort: this.port,
      sc2Version: this.sc2Version,
      realtime: this.realtime,
      status: this.status,
      hostUnlockBlocked: this.hostUnlockBlocked,
      bothUnlockBlocked: Boolean(this.hostUnlockBlocked && anyGuestBlocked),
      map: this.map
        ? {
            name: this.map.name,
            fileName: this.map.fileName,
            relativePath: this.map.relativePath,
            size: this.map.size,
            sha256: this.map.sha256,
          }
        : null,
      slots: this.slots,
      chat: this.chat,
    };
  }

  _broadcastState() {
    const state = this.getState();
    this.wsServer.broadcast({ type: 'state', state });
    this.relayHost.broadcast({ type: 'state', state });
    this.emit('state', state);
  }

  close() {
    this.stopTunnels();
    this.wsServer.broadcast({ type: 'lobby_closed', message: 'Host closed the lobby.' });
    this.relayHost.broadcast({ type: 'lobby_closed', message: 'Host closed the lobby.' });
    this.relayHost.close();
    this.wsServer.closeAll();
    if (this.httpServer) {
      try { this.httpServer.close(); } catch { /* ignore */ }
      this.httpServer = null;
    }
  }
}

module.exports = { LobbyHost };
