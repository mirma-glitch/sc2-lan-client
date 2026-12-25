'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { SimpleWSServer } = require('./wsServer');
const { RelayLobbyHost, uploadMapToRelay } = require('./relayLobby');
const { hashFileSha256 } = require('../sc2/detector');
const { buildPortConfig, findFreePort } = require('../sc2/launcher');
const { describeHelperFailure } = require('../sc2/guestInputUnlock');
const { SC2Tunnel, decodeBinaryTcpFrame } = require('./sc2Tunnel');
const { meshPortSets, edgePorts, portConfigFor, LobbyAnnouncer, LocalMeshRelay, LocalPlayerRelay } = require('./nativeMesh');
const { VirtualObserver, LobbyWatcher } = require('./virtualObserver');
const {
  VIEWER_STREAM_PROTOCOL, LEAD_OBSERVER_PROTOCOL, TOKEN_BYTES, webSocketLink, DirectPath, ViewerStream, decodeCameraMessage,
} = require('./observerStream');
const {
  DEFAULT_TURN_MS, TURN_PROTOCOL, NATIVE_OBSERVER_PROTOCOL, isScaledTurn, summarizeRtt, TurnCoordinator,
} = require('../sc2/turnInterval');

const MAX_SPECTATORS = 6;
const NO_DELAY = { medianMs: 0, p90Ms: 0 };
// SC2 starts its own ~15 s countdown for a vanished Observer only once the connection is closed
// (measured). So closing late makes the players' freeze longer, and closing early turns a short
// network gap into a full one.
const EDGE_SILENCE_MS = 5000;
// After the match, the other player still needs the Virtual Observer's turns until their SC2 is
// done: under a second if we left properly, about 14 s if our SC2 crashed. A new launch cuts it short.
const LINGER_MS = 20000;
const LEAD_NAME = 'LeadObs'; // as viewers see it in their SC2
const LEAD_SETTLE_MS = 300; // between its first turn and the next member's join, as tested
// A Caster further behind the match than this would show the others an old place on the map. The
// delay never shrinks, so this is final for their current view.
const MAX_CAMERA_DELAY_MS = 10000;
// The Worker deletes an uploaded file after 15 min. Counted from the start of the upload, so a
// peer that gets the URL at the last moment still has about 3 min to download.
const RELAY_URL_REUSE_MS = 12 * 60 * 1000;

function isSamePc(ws) {
  return ws.remoteAddress === '127.0.0.1' || ws.remoteAddress === '::1';
}
const SPECTATOR_ROLES = new Set(['observer', 'caster', 'referee']);

function normalizeHelperState(helperStatus, legacyBlocked) {
  if (helperStatus && typeof helperStatus === 'object') {
    if (helperStatus.checked === false) return 'probing';
    if (helperStatus.helperState && ['ok', 'blocked_sac', 'blocked_other', 'probing'].includes(helperStatus.helperState)) {
      return helperStatus.helperState;
    }
    if (helperStatus.canRunHelper === true || helperStatus.allowed === true) return 'ok';
    if (helperStatus.blockedBySac === true) return 'blocked_sac';
    if (helperStatus.canRunHelper === false || helperStatus.allowed === false) return 'blocked_other';
  }
  if (legacyBlocked === true) return 'blocked_other'; // the flag does not say why
  if (legacyBlocked === false) return 'ok';
  return 'probing';
}

function normalizeSacState(helperStatus) {
  if (helperStatus && typeof helperStatus === 'object') {
    const raw = String(helperStatus.sacState || '').toLowerCase();
    if (['off', 'on', 'eval', 'unknown'].includes(raw)) return raw;
    if (helperStatus.blockedBySac === true) return 'on';
  }
  return 'unknown';
}

function isHelperStateBlocked(state) {
  return state === 'blocked_sac' || state === 'blocked_other';
}

/**
 * Authoritative LAN / WAN Custom Game Lobby Host.
 * Runs a dedicated HTTP + WebSocket server on the host's LAN IP so peers can:
 *  - Authenticate with optional salted SHA-256 lobby password
 *  - Join/leave player slots or spectator roster (Caster / Observer / Referee)
 *  - Download .SC2Map (/map) and .SC2Interface observer mod (/interface) over HTTP
 *  - Exchange live pre-game lobby RTT pings and in-game UDP RTT telemetry
 *  - Receive synchronized multi-client PortConfig & launch signals (launch_prepare -> launch_join)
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
    observerInterface = null,
    password = '',
    sc2Version,
    maxPlayers = 2,
    realtime = true,
    hostUnlockBlocked = false,
    hostHelperStatus = null,
    relayUrl = '',
    lanOnly = false,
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
    this.hostHelperState = normalizeHelperState(
      hostHelperStatus,
      hostHelperStatus ? undefined : hostUnlockBlocked
    );
    this.hostSacState = normalizeSacState(hostHelperStatus);
    this.hostHelperFailure = describeHelperFailure(hostHelperStatus);
    this.hostHelperSigned = Boolean(hostHelperStatus?.signature?.signed);
    this.hostUnlockBlocked = isHelperStateBlocked(this.hostHelperState);
    this.status = 'waiting'; // waiting | launching | in_game
    this.port = 0;
    this.upnpOk = null; // null | true | false

    // Salted SHA-256 password hash (never broadcast in plaintext!)
    this._passwordSalt = '';
    this._passwordHash = '';
    this.setPassword(password);

    this.map = map ? this._buildMapMeta(map) : null;
    this.observerInterface = observerInterface ? this._buildInterfaceMeta(observerInterface) : null;
    this.slots = this._createInitialSlots(maxPlayers, hostName);
    this.spectators = []; // [{ peerId, name, role: 'observer'|'caster'|'referee', isHost, mapSynced, modSynced, pingMs, guestUnlockBlocked }]
    this.chat = [];
    this.peers = new Map(); // peerId -> { ws, name, slotIndex, spectatorRole }
    this.tunnels = new Map(); // peerId -> SC2Tunnel

    this.httpServer = null;
    this.wsServer = new SimpleWSServer();
    this.relayUrl = String(relayUrl || '').trim();
    this.lanOnly = Boolean(lanOnly); // no relay room, so the lobby is reachable by direct connection only
    this.relayHost = new RelayLobbyHost(this.id, { relayUrl: this.relayUrl });
    this._relayMapUrlCache = new Map(); // sha256 -> { promise, expiresAt }
    this.liveReplay = null; // { seq, data, size, updatedAt, matchEnded, durationSec }
    this._liveReplaySeq = 0;
    this._matchStartedAt = null;
    this._relayLiveReplayUrlCache = new Map(); // seq -> { promise, expiresAt }
    this.turn = null; // TurnCoordinator of the current launch
    this._turnFallbackReason = null; // set when a scaled launch failed; lasts as long as this lobby
    this.virtual = null; // the Virtual Observer of the current launch, see _prepareVirtualObserver()
    this._liveLaunch = null; // what a viewer needs to know about the current match; null: no live view
    this._viewers = new Map(); // peerId -> { id, stream, late }: who is being sent a match
    this._steering = null; // { peerId, viewer }: whose camera the Lead Observer shows
    this._leadFallbackReason = null; // set when a launch with a Lead Observer failed; lasts as long as this lobby
    this._viewerPaths = new Map(); // peerId -> DirectPath, for spectators without a direct connection
    this._nextStreamId = 1;
    this._lingerTimer = null;
    this._lingering = null; // the one of the last match, until the other player is done
    this.native = null; // always null since the Virtual Observer; its code goes in plan Phase 4b
    this._nativeFallbackReason = null; // set when a launch with an Observer failed; same lifetime
  }

  setPassword(rawPassword) {
    const pwd = String(rawPassword || '').trim();
    if (!pwd) {
      this._passwordSalt = '';
      this._passwordHash = '';
      return;
    }
    this._passwordSalt = crypto.randomBytes(8).toString('hex');
    this._passwordHash = crypto
      .createHash('sha256')
      .update(`${this._passwordSalt}:${pwd}`)
      .digest('hex');
  }

  get hasPassword() {
    return Boolean(this._passwordHash);
  }

  verifyPassword(candidate) {
    if (!this._passwordHash) return true;
    const pwd = String(candidate || '').trim();
    const digest = crypto
      .createHash('sha256')
      .update(`${this._passwordSalt}:${pwd}`)
      .digest('hex');
    const a = Buffer.from(digest, 'hex');
    const b = Buffer.from(this._passwordHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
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

  _buildInterfaceMeta(modObj) {
    if (!modObj || !modObj.fileName) return null;
    let sha256 = '';
    if (modObj.fullPath && fs.existsSync(modObj.fullPath)) {
      try {
        sha256 = hashFileSha256(modObj.fullPath);
      } catch {
        sha256 = '';
      }
    }
    return {
      name: modObj.name,
      fileName: modObj.fileName,
      fullPath: modObj.fullPath,
      size: modObj.size || 0,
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
          type: 'human', // human | ai | open | closed
          peerId: 'host',
          name: hostName,
          race: 'Random',
          difficulty: 'Medium',
          ready: true,
          isHost: true,
          mapSynced: true,
          pingMs: 0,
          helperState: this.hostHelperState,
          sacState: this.hostSacState,
          helperSigned: this.hostHelperSigned,
          guestUnlockBlocked: this.hostUnlockBlocked,
          lastUnlockResult: null,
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
          pingMs: null,
          helperState: 'probing',
          sacState: 'unknown',
          helperSigned: false,
          guestUnlockBlocked: false,
          lastUnlockResult: null,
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
    if (!this.lanOnly) this.relayHost.start();

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, '0.0.0.0', () => resolve());
    });

    const lockNote = this.hasPassword ? ' (Password Protected)' : '';
    this._addSystemChat(`Lobby "${this.name}" created on ${this.hostIp}:${this.port}${lockNote}`);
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
    if (req.url === '/interface') {
      if (!this.observerInterface?.fullPath || !fs.existsSync(this.observerInterface.fullPath)) {
        res.writeHead(404);
        res.end('Observer interface mod not found on host');
        return;
      }
      const stat = fs.statSync(this.observerInterface.fullPath);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'X-Interface-FileName': encodeURIComponent(this.observerInterface.fileName),
      });
      fs.createReadStream(this.observerInterface.fullPath).pipe(res);
      return;
    }
    if (req.url === '/live-replay') {
      if (!this.liveReplay?.data?.length) {
        res.writeHead(404);
        res.end('No live replay snapshot available yet');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': this.liveReplay.data.length,
        'X-Replay-Seq': String(this.liveReplay.seq),
        'X-Match-Ended': this.liveReplay.matchEnded ? '1' : '0',
        'X-Replay-Duration-Sec': String(this.liveReplay.durationSec || 0),
      });
      res.end(this.liveReplay.data);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  }

  _findPeerEntry(peerId) {
    const slot = this.slots.find((s) => s.peerId === peerId);
    if (slot) return { kind: 'slot', entry: slot };
    const spec = this.spectators.find((s) => s.peerId === peerId);
    if (spec) return { kind: 'spectator', entry: spec };
    return null;
  }

  _isAdmin(peerId) {
    if (peerId === 'host') return true;
    const spec = this.spectators.find((s) => s.peerId === peerId);
    return Boolean(spec && spec.role === 'referee');
  }

  _handleWsConnection(ws) {
    const peerId = crypto.randomBytes(4).toString('hex');

    ws.on('message', (raw) => {
      if (Buffer.isBuffer(raw)) {
        const camera = !ws.isRelay && decodeCameraMessage(raw);
        if (camera) {
          this._moveLeadCamera(peerId, camera);
          return;
        }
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
        if (!this.verifyPassword(msg.password)) {
          ws.send({ type: 'auth_error', message: 'Incorrect lobby password.' });
          ws.close();
          return;
        }

        const playerName = (msg.name || 'Guest').slice(0, 24);
        const wantSpectator = SPECTATOR_ROLES.has(msg.preferRole);
        const openSlot = wantSpectator ? null : this.slots.find((s) => s.type === 'open');

        if (openSlot) {
          const hState = normalizeHelperState(msg.guestHelperStatus, msg.guestUnlockBlocked);
          const sState = normalizeSacState(msg.guestHelperStatus);
          const blocked = isHelperStateBlocked(hState);
          openSlot.type = 'human';
          openSlot.peerId = peerId;
          openSlot.name = playerName;
          openSlot.race = msg.race || 'Random';
          openSlot.ready = false;
          openSlot.mapSynced = Boolean(msg.hasMap);
          openSlot.helperState = hState;
          openSlot.sacState = sState;
          openSlot.helperSigned = Boolean(msg.guestHelperStatus?.signature?.signed);
          openSlot.guestUnlockBlocked = blocked;
          openSlot.lastUnlockResult = null;
          openSlot.pingMs = null;

          this.peers.set(peerId, { ws, name: playerName, slotIndex: openSlot.index, spectatorRole: null, turnScaling: msg.turnScaling, nativeObserver: msg.nativeObserver, viewerStream: msg.viewerStream, leadObserver: msg.leadObserver, helperFailure: describeHelperFailure(msg.guestHelperStatus) });
          ws.send({ type: 'welcome', peerId, slotIndex: openSlot.index, spectatorRole: null, state: this.getState() });
          this._addSystemChat(`${playerName} joined the lobby.`);
          this._logPlayerHelperStates('join');
          const assign = this.computeSc2MatchHost();
          if (assign.autoSwapped) {
            this._addAutoSwapChat(assign);
          } else if (assign.bothBlocked) {
            this._addSystemChat(`Warning: the Guest unlock helper can't run on EITHER PC. The SC2 Guest won't be able to click 3D units until it works on one PC (see Details on the home screen).`);
          }
          this._broadcastState();
          return;
        }

        // No open player slot (or peer requested spectator): add to Spectators roster
        if (this.spectators.length >= MAX_SPECTATORS) {
          ws.send({ type: 'error', message: 'Lobby and spectator slots are full.' });
          ws.close();
          return;
        }
        const role = SPECTATOR_ROLES.has(msg.preferRole) ? msg.preferRole : 'observer';
        const specHelperState = normalizeHelperState(msg.guestHelperStatus, msg.guestUnlockBlocked);
        const specSacState = normalizeSacState(msg.guestHelperStatus);
        const spec = {
          peerId,
          name: playerName,
          role,
          isHost: false,
          mapSynced: Boolean(msg.hasMap),
          modSynced: !this.observerInterface,
          pingMs: null,
          helperState: specHelperState,
          sacState: specSacState,
          helperSigned: Boolean(msg.guestHelperStatus?.signature?.signed),
          guestUnlockBlocked: isHelperStateBlocked(specHelperState),
        };
        this.spectators.push(spec);
        this.peers.set(peerId, { ws, name: playerName, slotIndex: null, spectatorRole: role, turnScaling: msg.turnScaling, nativeObserver: msg.nativeObserver, viewerStream: msg.viewerStream, leadObserver: msg.leadObserver, helperFailure: describeHelperFailure(msg.guestHelperStatus) });
        ws.send({ type: 'welcome', peerId, slotIndex: null, spectatorRole: role, state: this.getState() });
        this._addSystemChat(`${playerName} joined as ${role[0].toUpperCase() + role.slice(1)}.`);
        this._syncViewers();
        this._broadcastState();
        return;
      }

      const peer = this.peers.get(peerId);
      if (!peer) return;

      if (typeof msg.type === 'string' && msg.type.startsWith('turn_')) {
        if (this.turn?.peerId === peerId) this.turn.handlePeer(msg);
        else if (this.turn?.observerId === peerId) this.turn.handlePeer(msg, 'observer');
        return;
      }

      if (msg.type === 'mesh_signal') {
        this._routeMeshSignal(peerId, msg);
        return;
      }

      if (msg.type === 'native_left') {
        this._handleNativeLeft(peerId, msg);
        return;
      }

      if (msg.type === 'observer_signal') {
        this._viewerPaths.get(peerId)?.handle(msg.m);
        return;
      }

      if (msg.type === 'observer_ready' || msg.type === 'observer_left') {
        const viewer = this._viewers.get(peerId);
        if (!viewer || viewer.id !== msg.stream) return;
        if (msg.type === 'observer_ready') viewer.stream.start();
        else this._viewerLeft(peerId, msg);
        return;
      }

      if (msg.type === 'lobby_ping') {
        ws.send({ type: 'lobby_pong', ts: msg.ts });
        return;
      }

      if (msg.type === 'ping_report' && typeof msg.pingMs === 'number' && Number.isFinite(msg.pingMs)) {
        const rounded = Math.max(1, Math.round(msg.pingMs));
        const found = this._findPeerEntry(peerId);
        if (found && (found.entry.pingMs === null || Math.abs(found.entry.pingMs - rounded) >= 2)) {
          found.entry.pingMs = rounded;
          this._broadcastState();
        }
        return;
      }

      if (msg.type && msg.type.startsWith('tunnel_')) {
        const tunnel = this.tunnels.get(peerId);
        if (tunnel) tunnel.handleMessage(msg);
        return;
      }

      const found = this._findPeerEntry(peerId);
      if (!found) return;

      if (msg.type === 'set_race' && found.kind === 'slot' && ['Terran', 'Zerg', 'Protoss', 'Random'].includes(msg.race)) {
        if (found.entry.race !== msg.race) {
          found.entry.race = msg.race;
          this._resetAllHumanReady();
          this._broadcastState();
        }
      } else if ((msg.type === 'set_ready' || msg.type === 'player_ready' || msg.type === 'toggle_ready') && found.kind === 'slot') {
        if (msg.type === 'toggle_ready' || msg.ready === undefined) {
          found.entry.ready = !found.entry.ready;
        } else {
          found.entry.ready = Boolean(msg.ready);
        }
        this._broadcastState();
      } else if (msg.type === 'map_synced') {
        found.entry.mapSynced = true;
        this._syncViewers();
        this._broadcastState();
      } else if (msg.type === 'unlock_result' && found.kind === 'slot') {
        found.entry.lastUnlockResult = {
          ok: msg.ok === true ? true : msg.ok === false ? false : null,
          status: String(msg.status || (msg.ok ? 'unlocked' : 'failed')).slice(0, 40),
          exitCode: typeof msg.exitCode === 'number' ? msg.exitCode : null,
          slot: typeof msg.slot === 'number' ? msg.slot : null,
          bytesWritten: typeof msg.bytesWritten === 'number' ? msg.bytesWritten : 0,
          error: msg.error ? String(msg.error).slice(0, 200) : null,
          ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
        };
        this._broadcastState();
      } else if (msg.type === 'unlock_status') {
        const nextState = normalizeHelperState(msg.guestHelperStatus, msg.guestUnlockBlocked);
        const nextSac = normalizeSacState(msg.guestHelperStatus);
        const nextSigned = Boolean(msg.guestHelperStatus?.signature?.signed);
        const blocked = isHelperStateBlocked(nextState);
        const nextFailure = describeHelperFailure(msg.guestHelperStatus);
        const failureChanged = blocked && peer.helperFailure !== nextFailure;
        peer.helperFailure = nextFailure;
        if (
          failureChanged ||
          found.entry.helperState !== nextState ||
          found.entry.sacState !== nextSac ||
          found.entry.helperSigned !== nextSigned ||
          found.entry.guestUnlockBlocked !== blocked
        ) {
          found.entry.helperState = nextState;
          found.entry.sacState = nextSac;
          found.entry.helperSigned = nextSigned;
          found.entry.guestUnlockBlocked = blocked;
          this._logPlayerHelperStates('unlock_status');
          this._syncViewers();
          if (blocked && found.kind === 'slot') {
            const assign = this.computeSc2MatchHost();
            if (assign.bothBlocked) {
              this._addSystemChat(`Warning: the Guest unlock helper can't run on EITHER PC. The SC2 Guest won't be able to click 3D units until it works on one PC (see Details on the home screen).`);
            } else if (assign.autoSwapped) {
              this._addAutoSwapChat(assign);
            }
          }
          this._broadcastState();
        }
      } else if (msg.type === 'interface_synced' && found.kind === 'spectator') {
        found.entry.modSynced = true;
        this._syncViewers();
        this._broadcastState();
      } else if (msg.type === 'request_map_relay') {
        this._handleMapRelayRequest(ws).catch(() => {
          ws.send({ type: 'map_relay_url', error: 'Failed to upload map to relay' });
        });
      } else if (msg.type === 'request_interface_relay') {
        this._handleInterfaceRelayRequest(ws).catch(() => {
          ws.send({ type: 'interface_relay_url', error: 'Failed to upload observer mod to relay' });
        });
      } else if (msg.type === 'request_live_replay_relay') {
        this._handleLiveReplayRelayRequest(ws).catch(() => {
          ws.send({ type: 'live_replay_relay_url', error: 'Failed to upload live replay snapshot to relay' });
        });
      } else if (msg.type === 'assign_role' && this._isAdmin(peerId)) {
        this.assignPeerRole(peerId, msg.targetPeerId, msg.targetRole);
      } else if (msg.type === 'sc2_game_created') {
        this.status = 'in_game';
        this._matchStartedAt = Date.now();
        this._broadcastState();
        this._signalSpectators();
        this.emit('sc2_host_created', { peerId, name: peer.name });
      } else if (msg.type === 'chat' && typeof msg.text === 'string' && msg.text.trim()) {
        this.addChat(found.entry.name, msg.text.trim().slice(0, 300));
      }
    });

    ws.on('close', () => {
      const peer = this.peers.get(peerId);
      if (!peer) return;
      this.peers.delete(peerId);

      // Tear down ONLY this peer's tunnel (so a spectator disconnecting mid-game never disrupts P1 <-> P2!)
      const tunnel = this.tunnels.get(peerId);
      if (tunnel) {
        try { tunnel.stop(); } catch { /* ignore */ }
        this.tunnels.delete(peerId);
      }

      this._forgetViewer(peerId);

      if ([this.turn?.peerId, this.turn?.observerId].includes(peerId)) this.turn.abort(`${peer.name} disconnected during launch`);
      if (this.native?.peerId === peerId) this.dropNativeObserver(`${peer.name} disconnected`);

      const slot = this.slots.find((s) => s.peerId === peerId);
      if (slot) {
        this._addSystemChat(`${slot.name} left the lobby.`);
        slot.type = 'open';
        slot.peerId = null;
        slot.name = 'Open Slot';
        slot.ready = false;
        slot.mapSynced = false;
        slot.pingMs = null;
        slot.helperState = 'probing';
        slot.guestUnlockBlocked = false;
        slot.lastUnlockResult = null;
        this._resetAllHumanReady();
        this._broadcastState();
        return;
      }

      const specIdx = this.spectators.findIndex((s) => s.peerId === peerId);
      if (specIdx !== -1) {
        const removed = this.spectators.splice(specIdx, 1)[0];
        this._addSystemChat(`${removed.name} (${removed.role}) left the lobby.`);
        this._broadcastState();
      }
    });
  }

  setHostHelperStatus(helperStatus) {
    const nextState = normalizeHelperState(helperStatus);
    const nextSac = normalizeSacState(helperStatus);
    const nextSigned = Boolean(helperStatus?.signature?.signed);
    const blocked = isHelperStateBlocked(nextState);
    this.hostHelperState = nextState;
    this.hostSacState = nextSac;
    this.hostHelperFailure = describeHelperFailure(helperStatus);
    this.hostHelperSigned = nextSigned;
    this.hostUnlockBlocked = blocked;
    const found = this._findPeerEntry('host');
    if (found) {
      found.entry.helperState = nextState;
      found.entry.sacState = nextSac;
      found.entry.helperSigned = nextSigned;
      found.entry.guestUnlockBlocked = blocked;
    }
    this._logPlayerHelperStates('host_probe');
    this._broadcastState();
  }

  setHostUnlockResult(result) {
    const found = this._findPeerEntry('host');
    if (!found || found.kind !== 'slot') return;
    found.entry.lastUnlockResult = result
      ? {
          ok: result.ok === true ? true : result.ok === false ? false : null,
          status: String(result.status || (result.ok ? 'unlocked' : 'failed')).slice(0, 40),
          exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
          slot: typeof result.slot === 'number' ? result.slot : null,
          bytesWritten: typeof result.bytesWritten === 'number' ? result.bytesWritten : 0,
          error: result.error ? String(result.error).slice(0, 200) : null,
          ts: typeof result.ts === 'number' ? result.ts : Date.now(),
        }
      : null;
    this._broadcastState();
  }

  _resetAllHumanReady() {
    for (const s of this.slots) {
      if (s.type === 'human') {
        s.ready = false;
      }
    }
  }

  /**
   * Authoritative launch gating rule:
   * - Map must be selected and lobby must be in 'waiting' state.
   * - At least 2 active players (Human or AI) and at most 2 human players.
   * - EVERY occupied human Player slot must have ready === true AND mapSynced === true.
   * - Every spectator must have mapSynced === true (and modSynced === true if an obs mod is set).
   */
  getLaunchReadiness() {
    if (this.status !== 'waiting') {
      return { canLaunch: false, blocker: `Match is currently ${this.status}.` };
    }
    if (!this.map) {
      return { canLaunch: false, blocker: 'Select a map before launching.' };
    }
    const activePlayerSlots = this.slots.filter((s) => s.type === 'human' || s.type === 'ai');
    if (activePlayerSlots.length < 2) {
      return { canLaunch: false, blocker: 'At least 2 players (Human or AI) are required.' };
    }
    const humanPlayerSlots = this.slots.filter((s) => s.type === 'human' && s.peerId);
    if (humanPlayerSlots.length > 2) {
      return { canLaunch: false, blocker: '1v1 max (2 human players) — move extra peers to Spectators.' };
    }
    for (const s of humanPlayerSlots) {
      if (!s.isHost && !s.mapSynced) {
        return { canLaunch: false, blocker: `Waiting for ${s.name} to sync map` };
      }
      if (!s.ready) {
        return { canLaunch: false, blocker: `Waiting for ${s.name} to click Ready` };
      }
    }
    for (const sp of this.spectators) {
      if (!sp.isHost && !sp.mapSynced) {
        return { canLaunch: false, blocker: `Waiting for ${sp.name} to sync map` };
      }
      if (!sp.isHost && this.observerInterface && !sp.modSynced) {
        return { canLaunch: false, blocker: `Waiting for ${sp.name} to sync observer mod` };
      }
    }
    return { canLaunch: true, blocker: null };
  }

  /**
   * Computes which Player peer actually runs SC2 `RequestCreateGame` (`sc2MatchHostPeerId`)
   * vs `RequestJoinGame` + the Guest unlock helper (`sc2MatchGuestPeerId`), completely
   * decoupled from who owns the Lobby WebSocket server (`peerId === 'host'`).
   *
   * Rules for 2 human players (p1, p2):
   *  1. If exactly one has a blocked helper (SAC or any other failure), ALWAYS assign that blocked peer as SC2 Match Host.
   *  2. If both can run the helper (or both are probing), default SC2 Match Host to Player 1.
   *  3. If both are blocked, assign Player 1 as SC2 Match Host and flag `bothBlocked = true`.
   */
  computeSc2MatchHost() {
    const humanSlots = this.slots.filter((s) => s.type === 'human' && s.peerId);
    if (humanSlots.length === 0) {
      return {
        sc2MatchHostPeerId: 'host',
        sc2MatchGuestPeerId: null,
        swapSc2Host: false,
        autoSwapped: false,
        bothBlocked: false,
        swapReason: null,
      };
    }
    if (humanSlots.length === 1) {
      const only = humanSlots[0];
      return {
        sc2MatchHostPeerId: only.peerId,
        sc2MatchGuestPeerId: null,
        swapSc2Host: only.peerId !== 'host',
        autoSwapped: false,
        bothBlocked: false,
        swapReason: null,
      };
    }

    const p1 = humanSlots[0];
    const p2 = humanSlots[1];
    const p1State = p1.helperState || (p1.guestUnlockBlocked ? 'blocked_other' : 'probing');
    const p2State = p2.helperState || (p2.guestUnlockBlocked ? 'blocked_other' : 'probing');
    const p1Blocked = isHelperStateBlocked(p1State);
    const p2Blocked = isHelperStateBlocked(p2State);

    if (p1Blocked && p2Blocked) {
      return {
        sc2MatchHostPeerId: p1.peerId,
        sc2MatchGuestPeerId: p2.peerId,
        swapSc2Host: p1.peerId !== 'host',
        autoSwapped: false,
        bothBlocked: true,
        swapReason: 'both_blocked',
      };
    }
    if (p2Blocked && !p1Blocked) {
      return {
        sc2MatchHostPeerId: p2.peerId,
        sc2MatchGuestPeerId: p1.peerId,
        swapSc2Host: p2.peerId !== 'host',
        autoSwapped: true,
        bothBlocked: false,
        ...this._autoSwapReason(p2),
      };
    }
    if (p1Blocked && !p2Blocked) {
      return {
        sc2MatchHostPeerId: p1.peerId,
        sc2MatchGuestPeerId: p2.peerId,
        swapSc2Host: p1.peerId !== 'host',
        autoSwapped: p1.peerId !== 'host',
        bothBlocked: false,
        ...this._autoSwapReason(p1),
      };
    }

    // Both can run helper (or probing): Player 1 is SC2 Match Host
    return {
      sc2MatchHostPeerId: p1.peerId,
      sc2MatchGuestPeerId: p2.peerId,
      swapSc2Host: p1.peerId !== 'host',
      autoSwapped: false,
      bothBlocked: false,
      swapReason: p1.peerId !== 'host' ? 'slot1_assignment' : null,
    };
  }

  /** Why `slot`'s PC has to be the SC2 Match Host. Names Smart App Control only if it did the blocking. */
  _autoSwapReason(slot) {
    if (slot.helperState === 'blocked_sac') {
      return { swapReason: 'sac_auto_swap', swapCause: `Smart App Control blocked the unlock helper on ${slot.name}'s PC` };
    }
    const failure = slot.peerId === 'host' ? this.hostHelperFailure : this.peers.get(slot.peerId)?.helperFailure;
    return {
      swapReason: 'helper_auto_swap',
      swapCause: `the unlock helper can't run on ${slot.name}'s PC (${failure || describeHelperFailure(null)})`,
    };
  }

  _addAutoSwapChat(assign) {
    const name = this._findPeerEntry(assign.sc2MatchHostPeerId)?.entry.name;
    this._addSystemChat(`Auto-Swap active: ${assign.swapCause}. ${name} will run as SC2 Match Host (CreateGame) so both players get full native 3D controls!`);
  }

  _logPlayerHelperStates(eventName) {
    const humans = this.slots.filter((s) => s.type === 'human' && s.peerId);
    const assign = this.computeSc2MatchHost();
    const summary = humans
      .map((s) => `P${s.index + 1}=${s.name}(peerId=${s.peerId},helper=${s.helperState || 'probing'})`)
      .join(', ');
    console.log(
      `[LobbyHost:${eventName}] ${summary || 'no humans'} -> sc2MatchHost=${assign.sc2MatchHostPeerId}, swapSc2Host=${assign.swapSc2Host}, reason=${assign.swapReason || 'default'}`
    );
  }

  // --- Host & Referee Controls ---

  updateHostSlot({ race, ready }) {
    const slot = this.slots.find((s) => s.peerId === 'host');
    if (!slot) return;
    if (race && race !== slot.race) {
      slot.race = race;
      this._resetAllHumanReady();
    }
    if (ready !== undefined) {
      slot.ready = Boolean(ready);
    }
    this._broadcastState();
  }

  configureSlot(index, { type, race, difficulty }) {
    if (index < 0 || index >= this.slots.length) return;
    const slot = this.slots[index];
    if (slot.isHost) {
      if (race && race !== slot.race) {
        slot.race = race;
        this._resetAllHumanReady();
      }
      this._broadcastState();
      return;
    }
    if (slot.type === 'human' && slot.peerId && type !== 'human') {
      // Kick current peer
      const peer = this.peers.get(slot.peerId);
      if (peer) {
        peer.ws.send({ type: 'kicked', message: 'Removed from slot by host.' });
        peer.ws.close();
        this.peers.delete(slot.peerId);
      }
      slot.peerId = null;
      slot.pingMs = null;
    }

    if (type === 'ai') {
      slot.type = 'ai';
      slot.name = `AI (${difficulty || slot.difficulty || 'Medium'})`;
      slot.race = race || slot.race || 'Random';
      slot.difficulty = difficulty || slot.difficulty || 'Medium';
      slot.ready = true;
      slot.mapSynced = true;
      slot.pingMs = null;
    } else if (type === 'open') {
      slot.type = 'open';
      slot.name = 'Open Slot';
      slot.ready = false;
      slot.mapSynced = false;
      slot.pingMs = null;
    } else if (type === 'closed') {
      slot.type = 'closed';
      slot.name = 'Closed';
      slot.ready = true;
      slot.mapSynced = true;
      slot.pingMs = null;
    } else if (type === 'human' && race) {
      slot.race = race;
    }
    this._broadcastState();
  }

  /**
   * Assigns any peer (including Host) to a Player slot ('player:0', 'player:1', ...),
   * a Spectator role ('caster', 'observer', 'referee'), or kicks them ('kick').
   * Callable by Host or any promoted Referee.
   */
  assignPeerRole(actorPeerId, targetPeerId, targetRole) {
    if (!this._isAdmin(actorPeerId) || !targetPeerId || !targetRole) return;
    const found = this._findPeerEntry(targetPeerId);
    if (!found) return;

    const actorEntry = this._findPeerEntry(actorPeerId);
    const actorName = actorEntry?.entry?.name || 'Host';

    if (targetRole === 'kick') {
      if (targetPeerId === 'host') return;
      const peer = this.peers.get(targetPeerId);
      if (peer) {
        peer.ws.send({ type: 'kicked', message: `Removed from lobby by ${actorName}.` });
        peer.ws.close();
        this.peers.delete(targetPeerId);
      }
      if (found.kind === 'slot') {
        const s = found.entry;
        s.type = 'open';
        s.peerId = null;
        s.name = 'Open Slot';
        s.ready = false;
        s.mapSynced = false;
        s.pingMs = null;
        s.guestUnlockBlocked = false;
      } else {
        this.spectators = this.spectators.filter((s) => s.peerId !== targetPeerId);
      }
      this._addSystemChat(`${found.entry.name} was removed by ${actorName}.`);
      this._syncViewers();
      this._broadcastState();
      return;
    }

    // Move to Spectator role (caster / observer / referee)
    if (SPECTATOR_ROLES.has(targetRole)) {
      if (found.kind === 'spectator') {
        found.entry.role = targetRole;
      } else {
        if (this.spectators.length >= MAX_SPECTATORS) return;
        const s = found.entry;
        const spec = {
          peerId: s.peerId,
          name: s.name,
          role: targetRole,
          isHost: Boolean(s.isHost),
          mapSynced: Boolean(s.mapSynced),
          modSynced: !this.observerInterface || Boolean(s.isHost),
          pingMs: s.pingMs ?? null,
          helperState: s.helperState || 'probing',
          sacState: s.sacState || 'unknown',
          helperSigned: Boolean(s.helperSigned),
          guestUnlockBlocked: Boolean(s.guestUnlockBlocked),
        };
        s.type = 'open';
        s.peerId = null;
        s.name = 'Open Slot';
        s.isHost = false;
        s.ready = false;
        s.mapSynced = false;
        s.pingMs = null;
        s.helperState = 'probing';
        s.sacState = 'unknown';
        s.helperSigned = false;
        s.guestUnlockBlocked = false;
        s.lastUnlockResult = null;
        this.spectators.push(spec);
        this._resetAllHumanReady();
      }
      const peer = this.peers.get(targetPeerId);
      if (peer) {
        peer.slotIndex = null;
        peer.spectatorRole = targetRole;
      }
      const label = targetRole[0].toUpperCase() + targetRole.slice(1);
      this._addSystemChat(`${actorName} assigned ${found.entry.name} as ${label}.`);
      this._syncViewers();
      this._broadcastState();
      return;
    }

    // Move to Player slot ('player:0', 'player:1', ...)
    const m = /^player:(\d+)$/.exec(String(targetRole));
    if (m) {
      const destIdx = parseInt(m[1], 10);
      if (destIdx < 0 || destIdx >= this.slots.length) return;
      const dest = this.slots[destIdx];
      if (dest.peerId === targetPeerId) return;

      const srcName = found.entry.name;
      const srcIsHost = Boolean(found.entry.isHost);
      const srcMapSynced = Boolean(found.entry.mapSynced);
      const srcPing = found.entry.pingMs ?? null;
      const srcHelperState = found.entry.helperState || (found.entry.guestUnlockBlocked ? 'blocked_other' : 'probing');
      const srcSacState = found.entry.sacState || 'unknown';
      const srcHelperSigned = Boolean(found.entry.helperSigned);
      const srcBlocked = Boolean(found.entry.guestUnlockBlocked);
      const srcRace = found.kind === 'slot' ? found.entry.race : 'Random';
      const srcReady = found.kind === 'slot' ? found.entry.ready : srcIsHost;

      // Snapshot occupant of dest slot if another human is there (to swap cleanly)
      const displaced = dest.type === 'human' && dest.peerId ? { ...dest } : null;

      // Clear source
      if (found.kind === 'slot') {
        const s = found.entry;
        if (displaced) {
          s.type = 'human';
          s.peerId = displaced.peerId;
          s.name = displaced.name;
          s.race = displaced.race;
          s.ready = displaced.ready;
          s.isHost = displaced.isHost;
          s.mapSynced = displaced.mapSynced;
          s.pingMs = displaced.pingMs;
          s.helperState = displaced.helperState || 'probing';
          s.sacState = displaced.sacState || 'unknown';
          s.helperSigned = Boolean(displaced.helperSigned);
          s.guestUnlockBlocked = displaced.guestUnlockBlocked;
          const dp = this.peers.get(displaced.peerId);
          if (dp) dp.slotIndex = s.index;
        } else {
          s.type = 'open';
          s.peerId = null;
          s.name = 'Open Slot';
          s.isHost = false;
          s.ready = false;
          s.mapSynced = false;
          s.pingMs = null;
          s.helperState = 'probing';
          s.guestUnlockBlocked = false;
        }
      } else {
        this.spectators = this.spectators.filter((s) => s.peerId !== targetPeerId);
        if (displaced) {
          this.spectators.push({
            peerId: displaced.peerId,
            name: displaced.name,
            role: 'observer',
            isHost: Boolean(displaced.isHost),
            mapSynced: Boolean(displaced.mapSynced),
            modSynced: !this.observerInterface || Boolean(displaced.isHost),
            pingMs: displaced.pingMs ?? null,
            helperState: displaced.helperState || 'probing',
            guestUnlockBlocked: Boolean(displaced.guestUnlockBlocked),
          });
          const dp = this.peers.get(displaced.peerId);
          if (dp) {
            dp.slotIndex = null;
            dp.spectatorRole = 'observer';
          }
        }
      }

      // Place target into dest slot
      dest.type = 'human';
      dest.peerId = targetPeerId;
      dest.name = srcName;
      dest.race = srcRace;
      dest.ready = false;
      dest.isHost = srcIsHost;
      dest.mapSynced = srcMapSynced;
      dest.pingMs = srcPing;
      dest.helperState = srcHelperState;
      dest.sacState = srcSacState;
      dest.helperSigned = srcHelperSigned;
      dest.guestUnlockBlocked = srcBlocked;
      dest.lastUnlockResult = null;

      // Reset all human player ready states whenever player slot assignments change
      this._resetAllHumanReady();

      const tp = this.peers.get(targetPeerId);
      if (tp) {
        tp.slotIndex = destIdx;
        tp.spectatorRole = null;
      }

      this._addSystemChat(`${actorName} moved ${srcName} to Player ${destIdx + 1}.`);
      this._logPlayerHelperStates('assign_role');
      this._syncViewers();
      this._broadcastState();
    }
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
      pingMs: null,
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
    for (const slot of this.slots) {
      if (slot.type === 'human') {
        slot.ready = false;
        if (!slot.isHost) {
          slot.mapSynced = false;
        }
      }
    }
    for (const spec of this.spectators) {
      if (!spec.isHost) spec.mapSynced = false;
    }
    this._addSystemChat(`Map changed to ${this.map.name}`);
    this._broadcastState();
  }

  setObserverInterface(modObj) {
    this.observerInterface = modObj ? this._buildInterfaceMeta(modObj) : null;
    for (const spec of this.spectators) {
      spec.modSynced = !this.observerInterface || Boolean(spec.isHost);
    }
    this._addSystemChat(
      this.observerInterface
        ? `Observer mod set to ${this.observerInterface.name}`
        : 'Observer mod reset to SC2 Default'
    );
    this._broadcastState();
  }

  /** Uploads once per key: peers asking at the same time share the upload, later ones its URL. */
  _relayUploadUrl(cache, key, fileName, readData) {
    const now = Date.now();
    const cached = cache.get(key);
    if (cached && now < cached.expiresAt) return cached.promise;
    const entry = { promise: null, expiresAt: now + RELAY_URL_REUSE_MS };
    entry.promise = uploadMapToRelay(this.id, fileName, readData(), { relayUrl: this.relayUrl }).then((url) => {
      if (!url && cache.get(key) === entry) cache.delete(key); // failed, so the next request retries
      return url;
    });
    cache.set(key, entry);
    return entry.promise;
  }

  async _handleMapRelayRequest(ws) {
    if (!this.map?.fullPath || !fs.existsSync(this.map.fullPath)) {
      ws.send({ type: 'map_relay_url', error: 'Map file not found on host' });
      return;
    }
    const { fullPath, fileName, sha256 } = this.map; // the host may pick another map during the upload
    const url = await this._relayUploadUrl(this._relayMapUrlCache, sha256 || fileName, fileName, () => fs.readFileSync(fullPath));
    if (url) {
      ws.send({ type: 'map_relay_url', url, fileName, sha256 });
    } else {
      ws.send({ type: 'map_relay_url', error: 'Relay map upload failed' });
    }
  }

  async _handleInterfaceRelayRequest(ws) {
    if (!this.observerInterface?.fullPath || !fs.existsSync(this.observerInterface.fullPath)) {
      ws.send({ type: 'interface_relay_url', error: 'Observer interface mod not found on host' });
      return;
    }
    const { fullPath, fileName, sha256 } = this.observerInterface;
    const url = await this._relayUploadUrl(this._relayMapUrlCache, `if:${sha256 || fileName}`, fileName, () => fs.readFileSync(fullPath));
    if (url) {
      ws.send({
        type: 'interface_relay_url',
        url,
        fileName,
        sha256,
      });
    } else {
      ws.send({ type: 'interface_relay_url', error: 'Relay observer mod upload failed' });
    }
  }

  /**
   * Publishes a fresh mid-game .SC2Replay snapshot for GOTV-style delayed Observers/Casters/Referees.
   * Zero impact on P1 <-> P2 lockstep.
   */
  publishLiveReplay(buffer, { matchEnded = false, durationSec = null } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
    const seq = ++this._liveReplaySeq;
    const updatedAt = Date.now();
    const computedDurationSec = typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec >= 0
      ? Math.floor(durationSec)
      : (this._matchStartedAt ? Math.max(0, Math.floor((updatedAt - this._matchStartedAt) / 1000)) : 0);
    this.liveReplay = {
      seq,
      data: buffer,
      size: buffer.length,
      updatedAt,
      matchEnded: Boolean(matchEnded),
      durationSec: computedDurationSec,
    };
    // Trim relay URL cache to last 2 snapshots
    for (const k of this._relayLiveReplayUrlCache.keys()) {
      if (k < seq - 1) this._relayLiveReplayUrlCache.delete(k);
    }

    const notifyMsg = {
      type: 'live_replay_ready',
      seq,
      size: buffer.length,
      updatedAt,
      matchEnded: Boolean(matchEnded),
      durationSec: computedDurationSec,
    };
    for (const spec of this.replayViewers()) {
      const peer = this.peers.get(spec.peerId);
      if (peer?.ws) {
        try { peer.ws.send(notifyMsg); } catch { /* ignore */ }
      }
    }
    this._broadcastState();
    return { seq, size: buffer.length, updatedAt, matchEnded: Boolean(matchEnded), durationSec: computedDurationSec };
  }

  async _handleLiveReplayRelayRequest(ws) {
    if (!this.liveReplay?.data?.length) {
      ws.send({ type: 'live_replay_relay_url', error: 'No live replay snapshot available yet' });
      return;
    }
    const { seq, data, size, matchEnded, durationSec } = this.liveReplay;
    const url = await this._relayUploadUrl(this._relayLiveReplayUrlCache, seq, `live_${seq}.SC2Replay`, () => data);
    if (url) {
      ws.send({ type: 'live_replay_relay_url', url, seq, size, matchEnded, durationSec: durationSec || 0 });
    } else {
      ws.send({ type: 'live_replay_relay_url', error: 'Relay live replay upload failed' });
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

  /**
   * Why this match cannot have a Virtual Observer, or null, and the same for each spectator by
   * peerId. One observer serves any number of viewers, so they do not compete for a place.
   */
  _checkLiveViewing() {
    const humans = this.slots.filter((s) => s.type === 'human' && s.peerId);
    const player = humans.find((s) => s.peerId !== 'host');
    const playerPeer = this.peers.get(player?.peerId);
    const matchHost = this._findPeerEntry(this.computeSc2MatchHost().sc2MatchHostPeerId)?.entry;
    let blocker = null;
    if (humans.length !== 2 || !humans.some((s) => s.peerId === 'host') || !playerPeer) {
      blocker = 'needs a match between the lobby host and one other player';
    } else if (this._nativeFallbackReason) {
      blocker = `an earlier launch in this lobby failed (${this._nativeFallbackReason})`;
    } else if (playerPeer.nativeObserver !== NATIVE_OBSERVER_PROTOCOL) {
      blocker = `${player.name} uses an older app version`;
    } else if (matchHost?.helperState !== 'ok') {
      blocker = `the memory helper is not available on ${matchHost?.name}'s PC`;
    }

    const reasons = new Map();
    for (const spec of this.spectators) {
      const reason = blocker || this._viewerBlocker(spec);
      if (reason) reasons.set(spec.peerId, reason);
    }
    return { needed: this.spectators.some((s) => !reasons.has(s.peerId)), reasons };
  }

  /**
   * Whether the match gets a Lead Observer: someone who can watch live is Caster, and everybody
   * involved can handle one. `reasons` as from _checkLiveViewing().
   */
  _checkLeadObserver(reasons) {
    const viewers = this.spectators.filter((s) => !reasons.has(s.peerId));
    if (!viewers.some((s) => s.role === 'caster')) return { lead: false, reason: null };
    const others = [...this.slots.filter((s) => s.type === 'human' && s.peerId !== 'host'), ...viewers];
    const old = others.find((s) => this.peers.get(s.peerId)?.leadObserver !== LEAD_OBSERVER_PROTOCOL);
    if (this._leadFallbackReason) return { lead: false, reason: `an earlier launch in this lobby failed (${this._leadFallbackReason})` };
    if (old) return { lead: false, reason: `${old.name} uses an older app version` };
    return { lead: true, reason: null };
  }

  /** Why this spectator cannot watch live, or null. */
  _viewerBlocker(spec) {
    const peer = this.peers.get(spec.peerId);
    if (!peer) return 'the lobby host cannot observe their own lobby';
    if (peer.nativeObserver !== NATIVE_OBSERVER_PROTOCOL || peer.viewerStream !== VIEWER_STREAM_PROTOCOL) return 'older app version';
    if (this.virtual?.lead && peer.leadObserver !== LEAD_OBSERVER_PROTOCOL) return 'older app version';
    if (spec.helperState !== 'ok') return 'the memory helper is not available on their PC';
    if (this._viewerPaths.get(spec.peerId)?.state === 'blocked') return 'no direct connection to the lobby host';
    return null;
  }

  /** What a spectator who could watch live is still waiting for, or null. */
  _viewerWaitsFor(spec) {
    if (!spec.mapSynced || !spec.modSynced) return 'getting the map';
    return this._viewerPaths.get(spec.peerId)?.state === 'checking' ? 'testing the direct connection' : null;
  }

  _setView(spec, mode, reason = null) {
    spec.view = { mode, reason }; // live | native | checking | replay | closed
  }

  /** Spectators for whom replay snapshots must be captured and sent. */
  replayViewers() {
    return this.spectators.filter((s) => !s.isHost && !['live', 'native', 'checking', 'closed'].includes(s.view?.mode));
  }

  _createTurnCoordinator(humanSlots, remotePlayers, { launchId, virtual, swapSc2Host }) {
    const [peerId, peer] = remotePlayers[0] || [];
    if (humanSlots.length !== 2 || !peer) return new TurnCoordinator({ launchId });

    const samePc = isSamePc(peer.ws);
    const noHelper = humanSlots.find((s) => s.helperState !== 'ok');
    let reason = null;
    if (samePc) reason = null; // never needed
    else if (this._turnFallbackReason) reason = `an earlier launch in this lobby failed (${this._turnFallbackReason})`;
    else if (peer.turnScaling !== TURN_PROTOCOL) reason = `${peer.name} uses an older app version`;
    else if (noHelper) reason = `the memory helper is not available on ${noHelper.name}'s PC`;
    return new TurnCoordinator({
      launchId,
      peerId,
      reason,
      negotiable: !samePc && !reason,
      virtualObserver: Boolean(virtual),
      gateSide: swapSc2Host ? 'peer' : 'host',
      send: (m) => peer.ws.send(m),
      onChange: () => this._broadcastState(),
      onAbort: ({ reason: why, fallback, observer }) => {
        if (fallback && observer && virtual.lead) this._leadFallbackReason = why; // next: without that one
        else if (fallback && observer) this._nativeFallbackReason = why;
        else if (fallback) this._turnFallbackReason = why;
        this.emit('turn_abort', { reason: why });
      },
    });
  }

  /**
   * Call after prepareLaunch() and before any SC2 starts. Sets launchPayload.turnMs, and
   * launchPayload.native if the match has a Virtual Observer. Rejects if the launch was
   * cancelled meanwhile.
   */
  async negotiateTurnInterval(launchPayload, { localCheck }) {
    const { turn, virtual } = this;
    const measure = async (peerId) => {
      if (isSamePc(this.peers.get(peerId).ws)) return NO_DELAY;
      return summarizeRtt((await this.tunnels.get(peerId)?.measureRtt()) || []);
    };
    launchPayload.turnMs = await turn.negotiate({
      measureLocal: () => measure(turn.peerId),
      prepareObserver: () => virtual.ready,
      localCheck,
    });
    if (virtual) this._settleVirtualObserver(launchPayload);

    const rtt = turn.rttMs === null ? 'RTT unknown' : `RTT ${turn.rttMs} ms`;
    if (isScaledTurn(turn.turnMs)) {
      this._addSystemChat(`Turn length ${turn.turnMs} ms agreed (${rtt}).${turn.warning ? ` ${turn.warning}.` : ''}`);
    } else if (turn.reason) {
      this._addSystemChat(`Turn length stays at ${DEFAULT_TURN_MS} ms (${rtt}): ${turn.reason}.`);
    }
    return launchPayload.turnMs;
  }

  // --- Virtual Observer: a third lobby member without an SC2 (see src/net/virtualObserver.js) ---

  /** Opens its ports. It always runs on this PC, also when the other player creates the game. */
  _prepareVirtualObserver({ portConfig, swapSc2Host, samePc, withLead }) {
    const myRole = swapSc2Host ? 'guest' : 'host';
    const playerRole = swapSc2Host ? 'host' : 'guest';
    const sets = meshPortSets(portConfig);
    const hostPort = sets.host.basePort;
    // The first member to join gets the first port. The Lead Observer joins first and never says it
    // is ready, which the start gate accepts; the other one has to be in the last slot.
    const ports = [sets.observer.basePort, ...(withLead ? [sets.observer.basePort + 2] : [])];
    const observer = new VirtualObserver({ hostPort, listenPort: ports.at(-1), slot: withLead ? 3 : 2 });
    const lead = withLead
      ? new VirtualObserver({
        hostPort, listenPort: ports[0], name: LEAD_NAME, ready: null, history: { append() {} }, // the other one's is enough
        onTurn: (turn, frame) => observer.recordTurn('lead', turn, frame),
      })
      : null;
    const members = lead ? [lead, observer] : [observer];
    const watcher = new LobbyWatcher((offer) => {
      lead?.once('joined', () => setTimeout(() => observer.join(offer), LEAD_SETTLE_MS));
      members[0].join(offer);
    });
    const links = (key) => (lead ? ports.map((port) => ({ [key]: port })) : { [key]: ports[0] });
    const relay = samePc
      ? new LocalPlayerRelay(portConfig, {
        onHostUdp: (msg) => watcher.hostUdp(msg),
        onGuestTcp: (connId, chunk) => watcher.guestTcp(connId, chunk),
      })
      : null;
    const configFor = (role) => (relay ? relay.portConfigFor(role) : portConfigFor(portConfig, role));
    const virtual = {
      observer, lead, watcher, relay,
      myNative: { role: myRole, portConfig: configFor(myRole) },
      forPlayer: {
        role: playerRole,
        portConfig: configFor(playerRole),
        samePc,
        // The Match Guest dials the observers; from another PC each takes one more link in the tunnel.
        extraTcp: !samePc && playerRole === 'guest' ? links('bind') : null,
      },
      tunnelOptions: {
        extraTcp: myRole === 'host' ? links('target') : null,
        onHostUdp: (msg) => watcher.hostUdp(msg),
        // Guest to Host is inbound if the Match Host is here
        onTcpData: (connId, chunk, inbound) => { if (inbound === (myRole === 'host')) watcher.guestTcp(connId, chunk); },
      },
      ready: Promise.all([...members.map((m) => m.listen()), relay?.start()]),
    };
    virtual.ready.catch((err) => { if (lead) this._leadFallbackReason = err.message; }); // negotiateTurnInterval() reports it
    for (const m of members) {
      m.on('started', () => {
        if (this.virtual === virtual && members.every((x) => x.started)) this.turn?.report('observer', { ok: true, turnMs: this.turn.turnMs });
      });
      m.on('failed', (err) => {
        if (this.virtual === virtual) this._virtualObserverFailed(err.message);
      });
      m.on('warning', (err) => console.warn(`[SC2 LAN Client] Virtual Observer (${m.name}): ${err.message}`));
    }
    return virtual;
  }

  _settleVirtualObserver(launchPayload) {
    const { turn, virtual } = this;
    if (turn.observer) {
      launchPayload.native = virtual.myNative;
      this._liveLaunch = {
        type: 'observer_launch', turnMs: turn.turnMs, map: launchPayload.map, observerInterface: launchPayload.observerInterface, slots: launchPayload.slots, lead: Boolean(virtual.lead),
      };
      this._syncViewers();
    } else {
      this._stopVirtualObserver();
      this._addSystemChat(`This match has no Virtual Observer: ${turn.observerReason}.`);
      for (const spec of this.spectators) this._setView(spec, 'replay', turn.observerReason);
    }
    this._announceReplayViewers();
    this._broadcastState();
  }

  /** The players cannot load without it, so the launch stops. The next one here goes without. */
  _virtualObserverFailed(reason) {
    this.turn?.abort(`The Virtual Observer could not join: ${reason}`, { fallback: true });
  }

  _stopVirtualObserver(virtual = this.virtual) {
    virtual?.watcher.stop();
    virtual?.observer.stop();
    virtual?.lead?.stop();
    virtual?.relay?.stop();
    if (virtual === this.virtual) this.virtual = null;
  }

  /**
   * Keeps the observer and the players' connection for a moment after a match, because the other
   * player's SC2 stops without the observer's turns. False: nothing needs that.
   */
  _lingerAfterMatch() {
    if (this._lingering) return true;
    const { virtual } = this;
    if (!virtual?.observer.started || virtual.observer.stopped) return false;
    this.virtual = null;
    this._lingering = virtual;
    const done = () => { if (this._lingering === virtual) this.stopTunnels(); };
    this._lingerTimer = setTimeout(done, LINGER_MS);
    this._lingerTimer.unref();
    virtual.observer.once('closed', done);
    return true;
  }

  // --- Viewers: spectators whose own SC2 plays the Virtual Observer's match history ---

  /**
   * Brings the viewers in line with the lobby: a direct path for spectators who need one, and a
   * stream for everyone who can watch the current match and is not yet. Safe to call at any time.
   */
  _syncViewers({ retryPaths = false } = {}) {
    const watching = new Set(this.spectators.map((s) => s.peerId));
    for (const peerId of new Set([...this._viewers.keys(), ...this._viewerPaths.keys()])) {
      if (!watching.has(peerId)) this._forgetViewer(peerId, 'You are not a spectator any more');
    }
    for (const peerId of watching) {
      const peer = this.peers.get(peerId);
      const path = this._viewerPaths.get(peerId);
      if (peer?.ws.isRelay && peer.viewerStream === VIEWER_STREAM_PROTOCOL && (!path || (retryPaths && path.state === 'blocked'))) {
        this._openViewerPath(peerId, peer);
      }
    }

    const observer = this.virtual?.observer;
    if (this._liveLaunch && observer && !observer.stopped) this._startViewers(observer);
    this._syncSteering();
  }

  _startViewers(observer) {
    for (const spec of this.spectators) {
      if (this._viewers.has(spec.peerId) || !['checking', undefined].includes(spec.view?.mode)) continue;
      const blocker = this._viewerBlocker(spec);
      const wait = this._viewerWaitsFor(spec);
      if (blocker) this._fallBackToReplay(spec, blocker);
      else if (wait) this._setView(spec, 'checking', wait);
      else this._startViewer(spec, observer.history);
    }
  }

  _openViewerPath(peerId, peer) {
    const token = crypto.randomBytes(TOKEN_BYTES);
    if (!this._viewerPaths.has(peerId)) {
      this._addSystemChat(`Live view for ${peer.name}: the match goes to them directly from the lobby host, so these two can see each other's IP address.`);
    }
    peer.ws.send({ type: 'observer_path', token: token.toString('hex') });
    this._viewerPaths.set(peerId, new DirectPath({
      role: 'host',
      token,
      signal: (m) => peer.ws.send({ type: 'observer_signal', m }),
      onBytes: (bytes) => { // one message each, because they are small
        const camera = decodeCameraMessage(bytes);
        if (camera) this._moveLeadCamera(peerId, camera);
      },
      onChange: (state) => {
        const viewer = this._viewers.get(peerId);
        if (state === 'blocked' && viewer) this._viewerLeft(peerId, { failed: true, reason: 'the direct connection was lost' });
        this._syncViewers();
        this._broadcastState();
      },
    }));
  }

  /** The match starts for them at its first record, whenever they come. */
  _startViewer(spec, history) {
    const { peerId } = spec;
    const { ws } = this.peers.get(peerId);
    const id = this._nextStreamId++;
    const stream = new ViewerStream({
      id,
      history,
      link: ws.isRelay ? this._viewerPaths.get(peerId) : webSocketLink(ws),
      onDone: (reason) => {
        if (reason) this._viewerLeft(peerId, { failed: true, reason });
        else this._viewers.delete(peerId);
      },
    });
    this._viewers.set(peerId, { id, stream, late: false });
    this._setView(spec, 'live');
    ws.send({ ...this._liveLaunch, stream: id }); // they answer observer_ready
  }

  /** @param {string} [tell] sent to the viewer, who then closes their SC2 */
  _stopViewer(peerId, tell) {
    const viewer = this._viewers.get(peerId);
    if (!viewer) return;
    viewer.stream.stop();
    this._viewers.delete(peerId);
    this._syncSteering();
    if (tell) this.peers.get(peerId)?.ws.send({ type: 'observer_stop', stream: viewer.id, reason: tell });
  }

  // --- Lead Observer: the Caster's camera, which every viewer's SC2 can follow ---

  /**
   * A Caster who watches live, and is not too far behind, steers until that changes; then the next
   * one does. Without one the camera
   * rests; its turns go on all the same, so neither the players nor the viewers wait for anybody.
   */
  _syncSteering() {
    const lead = this._liveLaunch && this.virtual?.lead;
    const canSteer = (s) => s.role === 'caster' && this._viewers.get(s.peerId)?.late === false;
    const before = this._steering;
    const casters = lead ? this.spectators.filter(canSteer) : [];
    const spec = casters.find((s) => s.peerId === before?.peerId) || casters[0];
    const viewer = spec ? this._viewers.get(spec.peerId) : null;
    if (viewer === (before?.viewer ?? null)) return;
    const tell = ({ peerId, viewer: v }, on) => this.peers.get(peerId)?.ws.send({ type: 'observer_steer', stream: v.id, on });
    this._steering = viewer && { peerId: spec.peerId, viewer };
    if (before) tell(before, false);
    if (viewer) tell(this._steering, true);
    for (const s of this.spectators) s.steersCamera = s === spec;
    if (!lead) return; // the match is over
    lead.releaseCamera();
    this._addSystemChat(spec
      ? `Viewers can follow ${spec.name}'s camera: press 3 in StarCraft II, and C to stop or go on.`
      : 'Nobody steers the shared camera now. Viewers who follow it press C for their own.');
  }

  /** A camera move from a viewer's PC. Only the steering one counts. */
  _moveLeadCamera(peerId, { streamId, turn, fields }) {
    const lead = this.virtual?.lead;
    const viewer = this._steering?.viewer;
    if (!lead || !viewer || this._steering.peerId !== peerId || viewer.id !== streamId) return;
    if (lead.turnsSince(turn) * this._liveLaunch.turnMs <= MAX_CAMERA_DELAY_MS) {
      lead.moveCamera(fields);
      return;
    }
    viewer.late = true;
    this._addSystemChat(`${this.peers.get(peerId)?.name}'s view is too far behind the match to share its camera.`);
    this._syncSteering();
    this._broadcastState();
  }

  _forgetViewer(peerId, tell) {
    this._stopViewer(peerId, tell);
    this._viewerPaths.get(peerId)?.close();
    this._viewerPaths.delete(peerId);
  }

  /** One viewer is done. The match and the other viewers go on as if nothing had happened. */
  _viewerLeft(peerId, { failed, reason }) {
    const why = String(reason || 'closed StarCraft II').slice(0, 200);
    this._stopViewer(peerId, failed ? why : undefined);
    const spec = this.spectators.find((s) => s.peerId === peerId);
    if (!spec || this.status === 'waiting') return;
    if (failed) this._fallBackToReplay(spec, why);
    else this._setView(spec, 'closed', why);
    this._broadcastState();
  }

  _fallBackToReplay(spec, reason) {
    this._setView(spec, 'replay', reason);
    this._addSystemChat(`${spec.name} will watch the delayed replay: ${reason}.`);
    if (this.status === 'in_game') this._sendReplayStart(spec);
  }

  // --- Native Observer: a third SC2 in the match (see src/net/nativeMesh.js) ---
  // Not used any more: the Virtual Observer replaced it. To be removed in Phase 4b of
  // docs/VIRTUAL_OBSERVER_PLAN.md, which comes only after Phase 3 has passed.

  /** Opens this PC's side of the Observer's connections and describes the other two sides. */
  _prepareNativeObserver({ spec, peer, samePc }, { launchId, portConfig, swapSc2Host, playerPeerId, wanUdpBase }) {
    const myRole = swapSc2Host ? 'guest' : 'host';
    const playerRole = swapSc2Host ? 'host' : 'guest';
    const sets = meshPortSets(portConfig);
    const native = {
      launchId, peerId: spec.peerId, name: spec.name, peer, playerPeerId, samePc, myRole, relay: null, relayReady: null, announcer: null,
    };
    let config = (role) => portConfigFor(portConfig, role);
    if (samePc) {
      native.relay = new LocalMeshRelay(portConfig);
      native.relayReady = native.relay.start();
      native.relayReady.catch(() => {});
      config = (role) => native.relay.portConfigFor(role);
    } else {
      const tunnel = new SC2Tunnel({
        role: 'host',
        ports: edgePorts(sets, myRole, 'observer'),
        wanUdpPort: wanUdpBase + 1,
        relayMode: true, // SC2 traffic goes over direct UDP only; without it there is no native view
        lanCandidates: true,
        silenceMs: EDGE_SILENCE_MS,
        onSilent: () => this._endNativeObserver(`Lost the connection to ${spec.name}`, { failed: true }),
        sendControl: (m) => peer.ws.send(m),
        onStats: ({ pingMs }) => this._updatePing(spec, pingMs),
        onRemoteUdp: () => native.announcer?.answered(),
      });
      if (myRole === 'host') native.announcer = new LobbyAnnouncer((msg) => tunnel.sendLocalUdp(msg));
      this.tunnels.set(spec.peerId, tunnel);
      tunnel.start().catch(() => {});
    }
    native.portConfig = config(myRole);
    const edge = { wanUdpPort: wanUdpBase + 2, silenceMs: EDGE_SILENCE_MS };
    native.forPlayer = {
      role: playerRole,
      portConfig: config(playerRole),
      mesh: samePc ? null : { ...edge, role: 'host', ports: edgePorts(sets, playerRole, 'observer') },
    };
    native.forObserver = {
      role: 'observer',
      portConfig: config('observer'),
      silenceMs: EDGE_SILENCE_MS,
      ports: edgePorts(sets, 'observer', myRole),
      mesh: samePc ? null : { ...edge, role: 'guest', ports: edgePorts(sets, 'observer', playerRole) },
    };
    return native;
  }

  _settleNativeObserver(launchPayload) {
    const { turn, native } = this;
    const spec = this.spectators.find((s) => s.peerId === native.peerId);
    if (turn.observer) {
      launchPayload.native = { role: native.myRole, portConfig: native.portConfig };
      if (spec) this._setView(spec, 'native');
      this._addSystemChat(`${native.name} will observe natively: live, with sound and full frame rate.`);
    } else {
      this._closeNativeEdges();
      this.native = null;
      if (spec) this._setView(spec, 'replay', turn.observerReason);
      this._announceReplayViewers();
    }
    this._broadcastState();
  }

  _announceReplayViewers() {
    for (const spec of this.replayViewers()) {
      this._addSystemChat(`${spec.name} will watch the delayed replay: ${spec.view?.reason || 'the live view is not available'}.`);
    }
  }

  /** The two peers have no direct channel yet, so the lobby host passes on their addresses. */
  _routeMeshSignal(fromPeerId, { launchId, m }) {
    const { native } = this;
    if (!native || native.launchId !== launchId || !['tunnel_stun', 'tunnel_candidates'].includes(m?.type)) return;
    const pair = [native.playerPeerId, native.peerId];
    if (!pair.includes(fromPeerId)) return;
    const target = this.peers.get(pair.find((id) => id !== fromPeerId));
    target?.ws.send({ type: 'mesh_signal', launchId, from: fromPeerId, m });
  }

  /** From the Observer (SC2 closed or failed) or the other player (their edge went silent). */
  _handleNativeLeft(fromPeerId, { launchId, failed, reason }) {
    const { native } = this;
    if (!native || native.launchId !== launchId || ![native.peerId, native.playerPeerId].includes(fromPeerId)) return;
    this._endNativeObserver(String(reason || `${native.name} stopped observing`).slice(0, 200), { failed: Boolean(failed) });
  }

  _endNativeObserver(reason, { failed }) {
    // Before every PC has confirmed the start, the match cannot go on without the Observer.
    if (this.turn && !this.turn.done) this.turn.abort(reason, { fallback: failed });
    else this.dropNativeObserver(reason, { replay: failed });
  }

  /** The match goes on without the Observer: both players close their connections to them. */
  dropNativeObserver(reason, { replay = false } = {}) {
    const { native } = this;
    if (!native) return;
    this._closeNativeEdges({ keepRelay: true });
    this.native = null;
    this._idleRelay = native.relay; // the players still use it
    for (const id of [native.playerPeerId, native.peerId]) {
      try { this.peers.get(id)?.ws.send({ type: 'native_stop', launchId: native.launchId, reason }); } catch { /* gone */ }
    }
    const spec = this.spectators.find((s) => s.peerId === native.peerId);
    if (spec) {
      this._setView(spec, replay ? 'replay' : 'closed', reason);
      if (replay && this.status === 'in_game') this._sendReplayStart(spec);
    }
    if (this.status === 'in_game') this._addSystemChat(`Native observing ended: ${reason}.`);
    this._broadcastState();
  }

  _closeNativeEdges({ keepRelay = false } = {}) {
    const { native } = this;
    if (!native) return;
    native.announcer?.stop();
    if (!keepRelay) native.relay?.stop();
    const tunnel = this.tunnels.get(native.peerId);
    if (tunnel) {
      try { tunnel.stop(); } catch { /* ignore */ }
      this.tunnels.delete(native.peerId);
    }
  }

  _sendReplayStart(spec) {
    try {
      this.peers.get(spec.peerId)?.ws.send({
        type: 'observer_match_started',
        map: this.map ? { name: this.map.name, fileName: this.map.fileName, sha256: this.map.sha256, size: this.map.size } : null,
        observerInterface: this.observerInterface ? { name: this.observerInterface.name, fileName: this.observerInterface.fileName, sha256: this.observerInterface.sha256, size: this.observerInterface.size } : null,
        hostIp: this.hostIp,
        lobbyPort: this.port,
        matchStartedAt: this._matchStartedAt,
      });
    } catch { /* ignore */ }
  }

  /** The game exists: the native Observer joins it now, the others wait for the replay. */
  _signalSpectators() {
    for (const spec of this.replayViewers()) this._sendReplayStart(spec);
    if (this.native) {
      this.native.peer.ws.send({ ...this.native.launchMsg, type: 'launch_join', turnMs: this.turn.turnMs });
    }
  }

  _updatePing(entry, pingMs) {
    if (typeof pingMs !== 'number' || (entry.pingMs !== null && Math.abs(entry.pingMs - pingMs) < 2)) return;
    entry.pingMs = pingMs;
    this._broadcastState();
  }

  prepareLaunch() {
    const readiness = this.getLaunchReadiness();
    if (!readiness.canLaunch) {
      throw new Error(readiness.blocker || 'Lobby is not ready to launch.');
    }
    const humanPlayerSlots = this.slots.filter((s) => s.type === 'human');

    // SC2's API caps CreateGame at 2 agents ("Only 1v1 is supported when using multiple agents").
    // So the game is always created for the two players; the Virtual Observer takes one
    // of the lobby's own observer slots.
    const basePort = this.baseGamePort || 5677;
    const portConfig = buildPortConfig(basePort, humanPlayerSlots.length);

    this.status = 'launching';
    this.liveReplay = null;
    this._liveReplaySeq = 0;
    this._relayLiveReplayUrlCache.clear();
    this._addSystemChat(`Launching match on ${this.map.name}...`);
    this._broadcastState();

    // Only remote Human Player peers get SC2 PortSet tunnels & launch signals
    const playerPeerIds = new Set(humanPlayerSlots.map((s) => s.peerId).filter((id) => id && id !== 'host'));
    const guestPlayerPeers = Array.from(this.peers.entries()).filter(([peerId]) => playerPeerIds.has(peerId));

    this.turn?.cancel('A new launch started');
    this._stopAllViewers('A new match is starting');
    this.stopTunnels();

    // Decoupled SC2 Match-Host assignment (respects SAC blocks AND Player 1 slot placement)
    this._logPlayerHelperStates('prepareLaunch');
    const assignment = this.computeSc2MatchHost();
    for (const s of this.slots) {
      if (s.type === 'human' && s.peerId && s.peerId === assignment.sc2MatchGuestPeerId && humanPlayerSlots.length >= 2) {
        s.lastUnlockResult = {
          ok: null,
          status: 'pending',
          exitCode: null,
          slot: null,
          bytesWritten: 0,
          error: null,
          ts: Date.now(),
        };
      } else {
        s.lastUnlockResult = null;
      }
    }
    this._broadcastState();
    const swapSc2Host = Boolean(
      humanPlayerSlots.length === 2 &&
      assignment.sc2MatchHostPeerId &&
      assignment.sc2MatchHostPeerId !== 'host'
    );
    const sc2HostSlot = this.slots.find((s) => s.peerId === assignment.sc2MatchHostPeerId);

    const launchId = crypto.randomBytes(6).toString('hex');
    const wanUdpBase = basePort + 8; // 5685
    const { needed, reasons } = this._checkLiveViewing();
    for (const spec of this.spectators) {
      const reason = reasons.get(spec.peerId);
      this._setView(spec, reason ? 'replay' : 'checking', reason || 'waiting for the match');
    }
    const { lead: withLead, reason: noLead } = needed ? this._checkLeadObserver(reasons) : {};
    if (noLead) this._addSystemChat(`The Caster's camera cannot be shared in this match: ${noLead}.`);
    this.virtual = needed
      ? this._prepareVirtualObserver({
        portConfig, swapSc2Host, samePc: isSamePc(guestPlayerPeers[0][1].ws), withLead,
      })
      : null;
    if (!needed) this._announceReplayViewers();
    const { virtual } = this;
    this.turn = this._createTurnCoordinator(humanPlayerSlots, guestPlayerPeers, { launchId, virtual, swapSc2Host });

    const launchPayload = {
      type: 'launch_prepare',
      launchId,
      negotiateTurn: this.turn.active, // the peer must wait for turn_commit
      turnMs: DEFAULT_TURN_MS,
      hostIp: this.hostIp,
      lobbyPort: this.port,
      portConfig,
      map: {
        name: this.map.name,
        fileName: this.map.fileName,
        sha256: this.map.sha256,
        size: this.map.size,
      },
      observerInterface: this.observerInterface
        ? {
            name: this.observerInterface.name,
            fileName: this.observerInterface.fileName,
            sha256: this.observerInterface.sha256,
            size: this.observerInterface.size,
          }
        : null,
      slots: this.slots,
      realtime: this.realtime,
      useTunnel: true,
      swapSc2Host,
      sc2MatchHostPeerId: assignment.sc2MatchHostPeerId,
      sc2MatchGuestPeerId: assignment.sc2MatchGuestPeerId,
      autoSwapped: assignment.autoSwapped,
      swapReason: assignment.swapReason,
    };

    if (swapSc2Host && sc2HostSlot) {
      const reasonTxt = assignment.autoSwapped
        ? `Auto-Swap (${assignment.swapCause})`
        : 'Player 1 SC2 Host';
      this._addSystemChat(`${reasonTxt}: ${sc2HostSlot.name} is creating the SC2 match (CreateGame), ${this.hostName} will join as SC2 Guest.`);
    }

    // Start host-side localhost SC2 tunnels for active remote player peers
    guestPlayerPeers.forEach(([peerId, peer], idx) => {
      const samePc = isSamePc(peer.ws);
      const isRelay = Boolean(peer.ws.isRelay);
      const wanUdpPort = wanUdpBase + idx;
      const peerSc2Role = peerId === assignment.sc2MatchHostPeerId ? 'host' : 'guest';
      const lobbyHostSc2Role = peerSc2Role === 'host' ? 'guest' : 'host';
      if (!samePc) {
        let announcedDirect = false;
        const tunnel = new SC2Tunnel({
          role: 'host',
          sc2Role: lobbyHostSc2Role,
          portConfig,
          clientIndex: idx,
          wanUdpPort,
          relayMode: isRelay,
          sendControl: (m) => peer.ws.send(m),
          sendBinary: isRelay ? null : (buf) => peer.ws.send(buf),
          extraTcp: virtual?.tunnelOptions.extraTcp,
          onTcpData: virtual?.tunnelOptions.onTcpData,
          [lobbyHostSc2Role === 'host' ? 'onLocalUdp' : 'onRemoteUdp']: virtual?.tunnelOptions.onHostUdp,
          onStats: (stats) => {
            if (stats.mode === 'direct_udp_fec' && !announcedDirect) {
              announcedDirect = true;
              this._addSystemChat(`Direct UDP + Packet-Loss Recovery active with ${peer.name}!`);
            }
            const found = this._findPeerEntry(peerId);
            if (found) this._updatePing(found.entry, stats.pingMs);
            this.emit('tunnel_stats', { peerId, peerName: peer.name, ...stats });
          },
        });
        this.tunnels.set(peerId, tunnel);
        tunnel.start().catch(() => {});
      }
      peer.ws.send({
        ...launchPayload,
        sc2Role: peerSc2Role,
        clientIndex: idx,
        wanUdpPort,
        useTunnel: !samePc,
        relayMode: isRelay,
        ...(virtual ? { native: virtual.forPlayer } : {}),
      });
    });

    return launchPayload;
  }

  signalJoinGame(launchPayload) {
    this.status = 'in_game';
    this._matchStartedAt = Date.now();
    this._broadcastState();
    const playerPeerIds = new Set(
      this.slots.filter((s) => s.type === 'human' && s.peerId && s.peerId !== 'host').map((s) => s.peerId)
    );
    const guestPlayerPeers = Array.from(this.peers.entries()).filter(([peerId]) => playerPeerIds.has(peerId));
    const wanUdpBase = (this.baseGamePort || 5677) + 8;
    guestPlayerPeers.forEach(([, peer], idx) => {
      const samePc = isSamePc(peer.ws);
      const isRelay = Boolean(peer.ws.isRelay);
      peer.ws.send({
        type: 'launch_join',
        launchId: launchPayload.launchId,
        turnMs: launchPayload.turnMs,
        hostIp: launchPayload.hostIp,
        portConfig: launchPayload.portConfig,
        slots: launchPayload.slots,
        map: launchPayload.map,
        observerInterface: launchPayload.observerInterface,
        realtime: launchPayload.realtime,
        clientIndex: idx,
        wanUdpPort: wanUdpBase + idx,
        useTunnel: !samePc,
        relayMode: isRelay,
      });
    });

    this._signalSpectators();
  }

  _stopAllViewers(reason) {
    this._liveLaunch = null;
    for (const peerId of [...this._viewers.keys()]) this._stopViewer(peerId, reason);
  }

  stopTunnels() {
    clearTimeout(this._lingerTimer);
    if (this._lingering) this._stopVirtualObserver(this._lingering);
    this._lingering = null;
    this._stopVirtualObserver();
    for (const tunnel of this.tunnels.values()) {
      try { tunnel.stop(); } catch { /* ignore */ }
    }
    this.tunnels.clear();
    this.native?.announcer?.stop();
    this.native?.relay?.stop();
    this._idleRelay?.stop();
    this._idleRelay = null;
  }

  resetToWaiting(reason) {
    const launched = !this.turn || this.turn.phase === 'verified'; // else every PC stops at once
    this.turn?.cancel(reason || 'Launch stopped');
    if (this.turn?.phase !== 'aborted') this.turn = null; // keep showing why a launch was aborted
    this.status = 'waiting';
    this.dropNativeObserver(reason || 'Match ended');
    for (const spec of this.spectators) spec.view = null;
    this._liveLaunch = null; // viewers who are behind still get the rest
    if (!launched) this._stopAllViewers(reason || 'Launch stopped');
    this._syncViewers({ retryPaths: true });
    if (!launched || !this._lingerAfterMatch()) this.stopTunnels();
    if (!this.liveReplay?.matchEnded) {
      this.liveReplay = null;
      this._liveReplaySeq = 0;
      this._relayLiveReplayUrlCache.clear();
    }
    for (const s of this.slots) {
      s.lastUnlockResult = null;
    }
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
      observerInterfaceName: this.observerInterface?.name || '',
      hasPassword: this.hasPassword,
      playerCount: activePlayers,
      maxPlayers: this.slots.length,
      spectatorCount: this.spectators.length,
      sc2Version: this.sc2Version,
      status: this.status,
      upnpOk: this.upnpOk,
    };
  }

  getState() {
    const assignment = this.computeSc2MatchHost();
    return {
      id: this.id,
      name: this.name,
      hostName: this.hostName,
      hostIp: this.hostIp,
      lobbyPort: this.port,
      sc2Version: this.sc2Version,
      realtime: this.realtime,
      status: this.status,
      hasPassword: this.hasPassword,
      hostHelperState: this.hostHelperState,
      hostUnlockBlocked: this.hostUnlockBlocked,
      bothUnlockBlocked: assignment.bothBlocked,
      sc2MatchHostPeerId: assignment.sc2MatchHostPeerId,
      sc2MatchGuestPeerId: assignment.sc2MatchGuestPeerId,
      swapSc2Host: assignment.swapSc2Host,
      autoSwapped: assignment.autoSwapped,
      swapReason: assignment.swapReason,
      swapCause: assignment.swapCause || null,
      turnInterval: this.turn?.view() || null,
      map: this.map
        ? {
            name: this.map.name,
            fileName: this.map.fileName,
            relativePath: this.map.relativePath,
            size: this.map.size,
            sha256: this.map.sha256,
          }
        : null,
      observerInterface: this.observerInterface
        ? {
            name: this.observerInterface.name,
            fileName: this.observerInterface.fileName,
            size: this.observerInterface.size,
            sha256: this.observerInterface.sha256,
          }
        : null,
      slots: this.slots,
      spectators: this._spectatorsWithView(),
      launchReadiness: this.getLaunchReadiness(),
      liveObserver: this.liveReplay
        ? {
            active: true,
            seq: this.liveReplay.seq,
            size: this.liveReplay.size,
            updatedAt: this.liveReplay.updatedAt,
            matchEnded: this.liveReplay.matchEnded,
            durationSec: this.liveReplay.durationSec || 0,
            matchStartedAt: this._matchStartedAt,
          }
        : {
            active: false,
            seq: 0,
            size: 0,
            updatedAt: null,
            matchEnded: false,
            durationSec: this._matchStartedAt && this.status === 'in_game'
              ? Math.max(0, Math.floor((Date.now() - this._matchStartedAt) / 1000))
              : 0,
            matchStartedAt: this._matchStartedAt,
          },
      chat: this.chat,
    };
  }

  /** Before a launch, shows which view each spectator would get. */
  _spectatorsWithView() {
    if (this.status !== 'waiting' || !this.spectators.length) return this.spectators;
    const { reasons } = this._checkLiveViewing();
    return this.spectators.map((s) => {
      const reason = reasons.get(s.peerId);
      const wait = this._viewerWaitsFor(s);
      if (reason) return { ...s, view: { mode: 'replay', reason } };
      return { ...s, view: wait ? { mode: 'checking', reason: wait } : { mode: 'live', reason: null } };
    });
  }

  _broadcastState() {
    const state = this.getState();
    this.wsServer.broadcast({ type: 'state', state });
    this.relayHost.broadcast({ type: 'state', state });
    this.emit('state', state);
  }

  close() {
    this.turn?.cancel('Host closed the lobby');
    this._stopAllViewers();
    for (const path of this._viewerPaths.values()) path.close();
    this._viewerPaths.clear();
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

module.exports = {
  LobbyHost,
  MAX_SPECTATORS,
  SPECTATOR_ROLES,
  normalizeHelperState,
  normalizeSacState,
  isHelperStateBlocked,
};
