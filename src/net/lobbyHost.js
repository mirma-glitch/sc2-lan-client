'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { SimpleWSServer } = require('./wsServer');
const { RelayLobbyHost } = require('./relayLobby');
const { LOBBY_MOVE_PROTOCOL } = require('./lobbyMove');
const { hashFileSha256 } = require('../sc2/detector');
const { buildPortConfig, findFreePort } = require('../sc2/launcher');
const { describeHelperFailure } = require('../sc2/guestInputUnlock');
const { SC2Tunnel, decodeBinaryTcpFrame } = require('./sc2Tunnel');
const { meshPortSets, playerPortConfig, localPortConfig, LocalPlayerRelay } = require('./nativeMesh');
const { TurnBarrier } = require('./turnBarrier');
const { TimingController } = require('./timingController');
const { VirtualObserver, LobbyWatcher } = require('./virtualObserver');
const { ResumeRecorder } = require('./resumeRecorder');
const { RESUME_VIEWER_PROTOCOL } = require('../sc2/resumeViewer');
const {
  VIEWER_STREAM_PROTOCOL, LEAD_OBSERVER_PROTOCOL, TOKEN_BYTES, webSocketLink, DirectPath, ViewerStream, decodeCameraMessage,
} = require('./observerStream');
const {
  DEFAULT_TURN_MS, TURN_PROTOCOL, NATIVE_OBSERVER_PROTOCOL, isScaledTurn, summarizeRtt, describeTurn, TurnCoordinator,
} = require('../sc2/turnInterval');
const { RESUME_PROTOCOL, COUNTDOWN_S, loopBlocker } = require('../sc2/resumeCoordinator');
const { readReplay, resumeBlocker } = require('../replay/replayFile');

const MAX_SPECTATORS = 6;
const MAX_MAP_BYTES = 200 * 1024 * 1024;
const UPLOAD_MS = 60000;
const NO_DELAY = { medianMs: 0, p90Ms: 0 };
// After the match, the other player still needs the Virtual Observer's turns until their SC2 is
// done: under a second if we left properly, about 14 s if our SC2 crashed. A new launch cuts it short.
const LINGER_MS = 20000;
// After a match that was played, both players may stay on the result screen, and an SC2 that loses the
// connection there stops. The connection ends once both SC2s are closed or a new launch starts; this is
// only for a player's PC that never says so. A result screen itself stays open for 10 minutes at most.
const PLAYED_LINGER_MS = 11 * 60 * 1000;
const LEAD_NAME = 'LeadObs'; // as viewers see it in their SC2
const LEAD_SETTLE_MS = 300; // between its first turn and the next member's join, as tested
// A Caster further behind the match than this would show the others an old place on the map. The
// delay never shrinks, so this is final for their current view.
const MAX_CAMERA_DELAY_MS = 10000;
// A relayed guest who has to be heard from: after a match (they ping every 15 s then, and reconnect
// at least every 30 s), and while a launch still needs their answers.
const PEER_SILENCE_MS = 60000;
const LAUNCH_RESUME_MS = 10000;
const FILE_CHECKS = new Set(['ok', 'missing', 'different']);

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
 *  - LAN lobbies only: download .SC2Map (/map) and .SC2Interface observer mod (/interface) over HTTP.
 *    In Global lobbies every PC checks its own files by hash and reports the result (files_checked)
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
    mapPort = null, // see SC2Tunnel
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
    this.resume = null; // the replay to resume instead of starting a new match; see setResume()
    this.resumePeer = null; // RemoteResumePlayer while it is being resumed
    this.launchId = null; // of the newest launch
    this._sc2Open = new Set(); // the players of that launch whose SC2 is not known to be closed: 'host' and peer IDs
    this._lingering = null; // see _lingerAfterMatch(): { virtual }
    this._recorder = null; // ResumeRecorder of the current resumed match: what its viewers are sent
    this.slots = this._createInitialSlots(maxPlayers, hostName);
    this.spectators = []; // [{ peerId, name, role: 'observer'|'caster'|'referee', isHost, mapSynced, modSynced, pingMs, guestUnlockBlocked }]
    this.chat = [];
    this.moved = false; // taken over from an owner who does not play: the Referee is in charge
    this._moving = false;
    this._upload = null; // the map the Referee is sending, see expectUpload()
    this._seats = null; // ticket -> seat, while only those who move with the lobby may enter
    this.peers = new Map(); // peerId -> { ws, name, slotIndex, spectatorRole, files: { map, mod, replay } }
    this.tunnels = new Map(); // peerId -> SC2Tunnel
    this.timing = null; // this player's TimingController of the newest match; none against the AI or on one PC

    this.httpServer = null;
    this.wsServer = new SimpleWSServer();
    this.relayUrl = String(relayUrl || '').trim();
    this.lanOnly = Boolean(lanOnly); // no relay room, so the lobby is reachable by direct connection only
    this.relayHost = new RelayLobbyHost(this.id, { relayUrl: this.relayUrl });
    this.mapPort = mapPort;
    this.turn = null; // TurnCoordinator of the current launch
    this._turnFallbackReason = null; // set when a scaled launch failed; lasts as long as this lobby
    this.virtual = null; // the Virtual Observer of the current launch, see _prepareVirtualObserver()
    this._liveLaunch = null; // what a viewer needs to know about the current match; null: no live view
    this._viewers = new Map(); // peerId -> { id, stream, late }: who is being sent a match
    this._watching = new Map(); // peerId -> stream ID: whose SC2 still shows a match, also after its last record was sent
    this._steering = null; // { peerId, viewer }: whose camera the Lead Observer shows
    this._leadFallbackReason = null; // set when a launch with a Lead Observer failed; lasts as long as this lobby
    this._viewerPaths = new Map(); // peerId -> DirectPath, for spectators without a direct connection
    this._nextStreamId = 1;
    this._lingerTimer = null;
    this._lingering = null; // the one of the last match, until the other player is done
    this._nativeFallbackReason = null; // set when a launch with a Virtual Observer failed; same lifetime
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

  /** Hash and size as they are on disk now. An empty hash blocks the launch, see getLaunchReadiness(). */
  _readFile(file) {
    try {
      return { sha256: hashFileSha256(file.fullPath), size: fs.statSync(file.fullPath).size };
    } catch {
      return { sha256: '', size: file.size || 0 };
    }
  }

  /** `hostStatus`: 'missing' or 'different' when a Referee chose a map that this PC does not have (Global lobbies). */
  _buildMapMeta(mapObj) {
    if (mapObj.hostStatus) {
      const { name, fileName, sha256, size, hostStatus } = mapObj;
      return { name, fileName, relativePath: '', fullPath: '', sha256, size, hostStatus };
    }
    return {
      name: mapObj.name,
      fileName: mapObj.fileName,
      relativePath: mapObj.relativePath,
      fullPath: mapObj.fullPath,
      ...this._readFile(mapObj),
    };
  }

  _buildInterfaceMeta(modObj) {
    if (!modObj || !modObj.fileName) return null;
    return {
      name: modObj.name,
      fileName: modObj.fileName,
      fullPath: modObj.fullPath,
      ...this._readFile(modObj),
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
    this.relayHost.on('reconnected', () => this.relayHost.broadcast({ type: 'state', state: this.getState() }));
    if (!this.lanOnly) this.relayHost.start();

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, '0.0.0.0', () => resolve());
    });

    const lockNote = this.hasPassword ? ' (Password Protected)' : '';
    this._addSystemChat(`Lobby "${this.name}" created on ${this.hostIp}:${this.port}${lockNote}`);
    return this.port;
  }

  /**
   * Waits for one file from the Referee's PC, at PUT /upload with the ticket. Resolves to its bytes
   * once they match the hash. A newer choice of map cancels it.
   */
  expectUpload({ sha256, size }) {
    this.cancelUpload();
    if (!/^[0-9a-f]{16,64}$/.test(sha256) || !(size > 0 && size <= MAX_MAP_BYTES)) throw new Error('This map cannot be sent.');
    const upload = { ticket: crypto.randomBytes(16).toString('hex'), sha256, size };
    this._upload = upload;
    const data = new Promise((resolve, reject) => Object.assign(upload, { resolve, reject }));
    upload.timer = setTimeout(() => this.cancelUpload('The map did not arrive in time.'), UPLOAD_MS);
    return { ticket: upload.ticket, data };
  }

  /** Without a reason: nobody needs to hear about it. */
  cancelUpload(reason = null) {
    const upload = this._upload;
    if (!upload) return;
    this._upload = null;
    clearTimeout(upload.timer);
    upload.reject(Object.assign(new Error(reason || 'Another map was chosen.'), { silent: !reason }));
  }

  _receiveUpload(req, res) {
    const upload = this._upload;
    const answer = (code) => { res.writeHead(code, { Connection: 'close' }); res.end(); };
    if (!upload || upload.started || req.headers['x-ticket'] !== upload.ticket || Number(req.headers['content-length']) !== upload.size) {
      answer(403);
      req.resume();
      return;
    }
    upload.started = true;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('error', () => {});
    req.on('close', () => {
      if (this._upload !== upload) return answer(409);
      const data = Buffer.concat(chunks);
      if (data.length !== upload.size || !crypto.createHash('sha256').update(data).digest('hex').startsWith(upload.sha256)) {
        this.cancelUpload('The map arrived damaged. Choose it again.');
        return answer(400);
      }
      this._upload = null;
      clearTimeout(upload.timer);
      upload.resolve(data);
      return answer(200);
    });
  }

  _handleHttp(req, res) {
    if (req.method === 'PUT' && req.url === '/upload') {
      this._receiveUpload(req, res);
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.url === '/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.getSummary()));
      return;
    }
    if (!this.lanOnly && ['/map', '/interface', '/replay'].includes(req.url)) {
      res.writeHead(403);
      res.end('Files are only shared in LAN lobbies');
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
    if (req.url === '/replay' && this.resume && fs.existsSync(this.resume.fullPath)) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(this.resume.fullPath).size });
      fs.createReadStream(this.resume.fullPath).pipe(res);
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
    if (peerId === 'host') return !this.moved || !this._referees().length;
    const spec = this.spectators.find((s) => s.peerId === peerId);
    return Boolean(spec && spec.role === 'referee');
  }

  /** Those who can start a match. Older apps cannot, so a Referee with one does not count. */
  _referees() {
    return this.spectators.filter((s) => s.role === 'referee' && (s.peerId === 'host' || this.peers.get(s.peerId)?.lobbyMove === LOBBY_MOVE_PROTOCOL));
  }

  /** Only the Referee starts the match. Without one, the lobby host does. */
  mayLaunch(peerId) {
    const referees = this._referees();
    return referees.length ? referees.some((s) => s.peerId === peerId) : peerId === 'host';
  }

  sendTo(peerId, msg) {
    this.peers.get(peerId)?.ws.send(msg);
  }

  // --- Moving the lobby to Player 1's PC, see src/net/lobbyMove.js ---

  _twoOthersPlay() {
    const humans = this.slots.filter((s) => s.type === 'human' && s.peerId);
    return humans.length === 2 && humans.every((s) => s.peerId !== 'host');
  }

  /** Why the lobby cannot move, or null. */
  _moveBlocker() {
    if (!this.lanOnly && !this.relayHost.isCloudflare) return 'Without the Cloudflare relay, the lobby owner has to be one of the two players';
    if (this.slots[0].type !== 'human') return 'Put someone in Player 1: the match runs on that PC';
    if (this._sc2Open.size || this._watching.size) return 'Someone still has the last match open';
    for (const { name, lobbyMove } of this.peers.values()) {
      if (lobbyMove !== LOBBY_MOVE_PROTOCOL) return `${name} uses an app version that cannot follow the lobby to Player 1's PC`;
    }
    if (this.slots[0].ready && !this._oneMayHost()) return `${this.slots[0].name} has not agreed to host the lobby`;
    return null;
  }

  wantsMove() {
    return this.status === 'waiting' && !this._moving && Boolean(this.map?.sha256) && !this.map.hostStatus && this._twoOthersPlay()
      && this.slots[0].ready && this.slots[0].mapSynced && this._oneHasReplay() && !this._moveBlocker();
  }

  /** Hosting a Global lobby shows that PC's public IP address in the list, so Player 1 is asked first. */
  _oneMayHost() {
    return this.lanOnly || this.peers.get(this.slots[0].peerId)?.mayHost === true;
  }

  /** The replay to resume, if any, moves with the lobby: Player 1's PC needs it first. */
  _oneHasReplay() {
    return !this.resume || this.peers.get(this.slots[0].peerId)?.files.replay === 'ok';
  }

  setMoving(moving, failed = null) {
    this._moving = moving;
    if (failed) {
      if (this.slots[0].peerId !== 'host') this.slots[0].ready = false; // Ready again is the next try
      this._addSystemChat(`The lobby could not move to Player 1's PC: ${failed}. Nothing has changed.`);
    }
    this._broadcastState();
  }

  /** Changes with everything that is handed over. */
  rosterKey() {
    return JSON.stringify([
      this.slots.map((s) => [s.type, s.peerId, s.race, s.difficulty, s.ready]),
      this.spectators.map((s) => [s.peerId, s.role]),
      this.map?.sha256, this.observerInterface?.sha256, this.resume?.sha256, this.resume?.loop, this.resume?.countdownSeconds,
    ]);
  }

  /** `seats`: peer ID -> ticket, for everyone but Player 1. */
  snapshot() {
    const seats = new Map();
    const ticket = (peerId) => {
      seats.set(peerId, crypto.randomBytes(16).toString('hex'));
      return seats.get(peerId);
    };
    const { map, observerInterface: mod, resume } = this;
    const snapshot = {
      name: this.name,
      realtime: this.realtime,
      password: { salt: this._passwordSalt, hash: this._passwordHash },
      map: { name: map.name, fileName: map.fileName, sha256: map.sha256 },
      mod: mod && { name: mod.name, fileName: mod.fileName, sha256: mod.sha256 },
      resume: resume && { fileName: resume.fileName, sha256: resume.sha256, loop: resume.loop, countdownSeconds: resume.countdownSeconds },
      slots: this.slots.map((s, i) => ({ type: s.type, race: s.race, difficulty: s.difficulty, name: s.name, ready: s.ready, ticket: i && s.type === 'human' && s.peerId ? ticket(s.peerId) : null })),
      // The owner stays in charge, whatever kind of spectator they were, unless someone else already is
      spectators: this.spectators.map((s) => ({ name: s.name, role: s.peerId === 'host' && this.mayLaunch('host') ? 'referee' : s.role, ticket: ticket(s.peerId) })),
      chat: this.chat,
    };
    return { snapshot, seats };
  }

  /** On Player 1's PC, before start(): the new lobby with everyone's place kept for them. */
  takeOver(snapshot) {
    this.moved = true;
    this._passwordSalt = String(snapshot.password.salt || '');
    this._passwordHash = String(snapshot.password.hash || '');
    this._seats = new Map();
    snapshot.slots.forEach((from, i) => {
      const slot = this.slots[i];
      if (!slot) return;
      if (i === 0) Object.assign(slot, { race: from.race, ready: Boolean(from.ready) });
      else if (from.type === 'human') this._seats.set(from.ticket, { name: from.name, index: i, race: from.race, ready: from.ready });
      else Object.assign(slot, { type: from.type, name: from.name, race: from.race, difficulty: from.difficulty, ready: Boolean(from.ready) });
    });
    for (const { name, role, ticket } of snapshot.spectators) this._seats.set(ticket, { name, role });
  }

  /** Ends the move. If someone is missing: their names, and it does not end. */
  openToAll() {
    const here = new Set([...this.peers.values()].map((p) => p.ws));
    const missing = [...this._seats.values()].filter((s) => !here.has(s.taken)).map((s) => s.name);
    if (!missing.length) this._seats = null;
    return missing;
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
        const seat = this._seats?.get(msg.ticket);
        if (this._seats && (!seat || seat.taken)) {
          ws.send({ type: 'error', message: 'This lobby is still being moved.' });
          ws.close();
          return;
        }
        if (seat) {
          seat.taken = ws;
          msg.preferRole = seat.role || '';
        }
        if (!seat && !this.verifyPassword(msg.password)) {
          ws.send({ type: 'auth_error', message: 'Incorrect lobby password.' });
          ws.close();
          return;
        }

        const playerName = (msg.name || 'Guest').slice(0, 24);
        const wantSpectator = SPECTATOR_ROLES.has(msg.preferRole);
        const openSlot = wantSpectator ? null : seat ? this.slots[seat.index] : this.slots.find((s) => s.type === 'open');

        if (openSlot) {
          const hState = normalizeHelperState(msg.guestHelperStatus, msg.guestUnlockBlocked);
          const sState = normalizeSacState(msg.guestHelperStatus);
          const blocked = isHelperStateBlocked(hState);
          openSlot.type = 'human';
          openSlot.peerId = peerId;
          openSlot.name = playerName;
          openSlot.race = seat?.race || msg.race || 'Random';
          openSlot.ready = Boolean(seat?.ready);
          openSlot.mapSynced = Boolean(msg.hasMap);
          openSlot.helperState = hState;
          openSlot.sacState = sState;
          openSlot.helperSigned = Boolean(msg.guestHelperStatus?.signature?.signed);
          openSlot.guestUnlockBlocked = blocked;
          openSlot.lastUnlockResult = null;
          openSlot.pingMs = null;

          this.peers.set(peerId, { ws, name: playerName, files: { map: msg.hasMap ? 'ok' : null, mod: null }, slotIndex: openSlot.index, spectatorRole: null, turnScaling: msg.turnScaling, nativeObserver: msg.nativeObserver, viewerStream: msg.viewerStream, tellsClosed: msg.tellsClosed === true, leadObserver: msg.leadObserver, resume: msg.resume, resumeViewer: msg.resumeViewer, lobbyMove: msg.lobbyMove, helperFailure: describeHelperFailure(msg.guestHelperStatus) });
          ws.send({ type: 'welcome', peerId, slotIndex: openSlot.index, spectatorRole: null, state: this.getState() });
          if (!seat) this._addSystemChat(`${playerName} joined the lobby.`);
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
          modSynced: this._hasMod(peerId),
          pingMs: null,
          helperState: specHelperState,
          sacState: specSacState,
          helperSigned: Boolean(msg.guestHelperStatus?.signature?.signed),
          guestUnlockBlocked: isHelperStateBlocked(specHelperState),
        };
        this.spectators.push(spec);
        this.peers.set(peerId, { ws, name: playerName, files: { map: msg.hasMap ? 'ok' : null, mod: null }, slotIndex: null, spectatorRole: role, turnScaling: msg.turnScaling, nativeObserver: msg.nativeObserver, viewerStream: msg.viewerStream, tellsClosed: msg.tellsClosed === true, leadObserver: msg.leadObserver, resume: msg.resume, resumeViewer: msg.resumeViewer, lobbyMove: msg.lobbyMove, helperFailure: describeHelperFailure(msg.guestHelperStatus) });
        ws.send({ type: 'welcome', peerId, slotIndex: null, spectatorRole: role, state: this.getState() });
        if (!seat) this._addSystemChat(`${playerName} joined as ${role[0].toUpperCase() + role.slice(1)}.`);
        this._syncViewers();
        this._broadcastState();
        return;
      }

      const peer = this.peers.get(peerId);
      if (!peer) return;
      clearTimeout(peer.silenceTimer);

      if (msg.type === 'resume') {
        ws.send({ type: 'state', state: this.getState() });
        return;
      }

      if (typeof msg.type === 'string' && msg.type.startsWith('turn_')) {
        if (this.turn?.peerId === peerId) this.turn.handlePeer(msg);
        return;
      }

      if (msg.type === 'resume_reply' || msg.type === 'resume_lost') {
        if (this.resumePeer?.peerId === peerId) this.resumePeer.handle(msg);
        return;
      }

      if (msg.type === 'observer_signal') {
        this._viewerPaths.get(peerId)?.handle(msg.m);
        return;
      }

      if (msg.type === 'observer_ready' || msg.type === 'observer_left') {
        if (msg.type === 'observer_left') this._viewClosed(peerId, msg.stream);
        const viewer = this._viewers.get(peerId);
        if (!viewer || viewer.id !== msg.stream) return;
        if (msg.type === 'observer_ready') viewer.stream.start();
        else this._viewerLeft(peerId, msg);
        return;
      }

      if (msg.type === 'sc2_closed') {
        this.sc2Closed(peerId, msg.launchId);
        return;
      }

      if (msg.type === 'sc2_won') {
        if (this._sc2Open.has(peerId)) this.sc2Won(peerId, msg.launchId);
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
          this._broadcastQuietly();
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
        if (msg.mayHost === true) this.peers.get(peerId).mayHost = true;
        this._broadcastState();
      } else if (msg.type === 'lobby_control' && typeof msg.action === 'string') {
        if (this._isAdmin(peerId)) this.emit('control', { peerId, msg });
        else ws.send({ type: 'notice', level: 'error', message: 'Only the Referee can change this.' });
      } else if (msg.type === 'start_match') {
        if (this.mayLaunch(peerId)) this.emit('start_match', { peerId });
        else ws.send({ type: 'notice', level: 'error', message: 'Only the Referee can start the match.' });
      } else if (typeof msg.type === 'string' && msg.type.startsWith('lobby_move_')) {
        this.emit('move_message', { peerId, msg });
      } else if (msg.type === 'files_checked') {
        this._filesChecked(peerId, msg);
      } else if (msg.type === 'map_synced') {
        this._filesChecked(peerId, { map: 'ok' });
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
      } else if (msg.type === 'interface_synced') {
        this._filesChecked(peerId, { mod: 'ok' });
      } else if (msg.type === 'assign_role' && this._isAdmin(peerId)) {
        this.assignPeerRole(peerId, msg.targetPeerId, msg.targetRole);
      } else if (msg.type === 'sc2_game_created') {
        this.status = 'in_game';
        this._broadcastState();
        this._signalSpectators();
        this.emit('sc2_host_created', { peerId, name: peer.name });
      } else if (msg.type === 'chat' && typeof msg.text === 'string' && msg.text.trim()) {
        this.addChat(found.entry.name, msg.text.trim().slice(0, 300));
      }
    });

    // Relayed guests only. The match runs over direct UDP, so it does not need this connection.
    ws.on('drop', () => {
      const peer = this.peers.get(peerId);
      if (!peer) return;
      console.log(`[SC2 LAN Client] ${peer.name} lost the relay connection (lobby is ${this.status})`);
      if (this.status !== 'in_game') this._expectPeer(peerId, this.status === 'launching' ? LAUNCH_RESUME_MS : PEER_SILENCE_MS);
      this._broadcastQuietly();
    });
    ws.on('resume', () => this._broadcastQuietly());

    ws.on('close', () => {
      const peer = this.peers.get(peerId);
      if (!peer) return;
      clearTimeout(peer.silenceTimer);
      this.peers.delete(peerId);

      // Tear down ONLY this peer's tunnel (so a spectator disconnecting mid-game never disrupts P1 <-> P2!)
      const tunnel = this.tunnels.get(peerId);
      if (tunnel) {
        try { tunnel.stop(); } catch { /* ignore */ }
        this.tunnels.delete(peerId);
      }
      this.sc2Closed(peerId, this.launchId); // or nobody would ever say so

      this._watching.delete(peerId);
      this._forgetViewer(peerId);

      if (this.resumePeer?.peerId === peerId) this.resumePeer.lost(`${peer.name} disconnected`);
      if (this.turn?.peerId === peerId) this.turn.abort(`${peer.name} disconnected during launch`);

      const slot = this.slots.find((s) => s.peerId === peerId);
      if (slot) {
        this._addSystemChat(`${slot.name} left the lobby.`);
        slot.type = 'open';
        slot.peerId = null;
        slot.name = 'Open Slot';
        slot.ready = false;
        slot.mapSynced = false;
        slot.pingMs = null;
        slot.connectionPath = null;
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

  /** Removes a relayed guest who sends nothing for `ms`. A match that has begun is never touched. */
  _expectPeer(peerId, ms) {
    const peer = this.peers.get(peerId);
    clearTimeout(peer.silenceTimer);
    peer.silenceTimer = setTimeout(() => {
      if (this.status !== 'in_game' && this.peers.get(peerId) === peer) peer.ws.close();
    }, ms);
    peer.silenceTimer.unref?.();
  }

  /** `map`, `mod` and `replay`: ok, missing or different. The hashes say which files were meant. */
  _filesChecked(peerId, { map, mod, replay, mapSha256, modSha256, replaySha256 }) {
    const { files } = this.peers.get(peerId);
    const { entry } = this._findPeerEntry(peerId);
    const before = JSON.stringify([files, entry.mapSynced, entry.modSynced]);
    // An answer about a file that has been replaced since says nothing; the next one is on its way.
    const current = (sha, file) => sha === undefined || sha === (file?.sha256 || '');
    if (FILE_CHECKS.has(map) && current(mapSha256, this.map)) {
      files.map = map;
      entry.mapSynced = map === 'ok';
    }
    if (FILE_CHECKS.has(mod) && current(modSha256, this.observerInterface)) {
      files.mod = mod;
      if (entry.modSynced !== undefined) entry.modSynced = this._hasMod(peerId);
    }
    if (FILE_CHECKS.has(replay) && this.resume && replaySha256 === this.resume.sha256) files.replay = replay;
    if (JSON.stringify([files, entry.mapSynced, entry.modSynced]) === before) return;
    this._syncViewers();
    this._broadcastState();
  }

  /** Whether a spectator has the observer mod, or none is needed. */
  _hasMod(peerId) {
    return !this.observerInterface || peerId === 'host' || this.peers.get(peerId)?.files.mod === 'ok';
  }

  /** What is wrong with this person's copy of the map or mod, for the launch button. */
  _fileBlocker({ peerId, name }, kind) {
    const status = this.peers.get(peerId)?.files[kind];
    const { fileName } = { map: this.map, mod: this.observerInterface, replay: this.resume }[kind];
    if (status === 'missing') return `${name} is missing ${fileName}`;
    if (status === 'different') return `${name} has a different version of ${fileName}`;
    return `Waiting for ${name} to sync ${kind === 'mod' ? 'observer mod' : kind}`;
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
   * - The same for every spectator who can watch live, plus modSynced === true if an obs mod is set.
   *   Spectators who cannot watch never open the files, so theirs do not matter.
   * - The host's own files must have a hash, because names prove nothing.
   */
  getLaunchReadiness() {
    if (this.status !== 'waiting') {
      return { canLaunch: false, blocker: `Match is currently ${this.status}.` };
    }
    if (!this.map) {
      return { canLaunch: false, blocker: 'Select a map before launching.' };
    }
    if (!this.map.sha256) {
      return { canLaunch: false, blocker: `Cannot read ${this.map.fileName} on ${this.hostName}'s PC` };
    }
    if (this.map.hostStatus) {
      return { canLaunch: false, blocker: this.map.hostStatus === 'different' ? `${this.hostName} has a different version of ${this.map.fileName}` : `${this.hostName} is missing ${this.map.fileName}` };
    }
    const activePlayerSlots = this.slots.filter((s) => s.type === 'human' || s.type === 'ai');
    if (activePlayerSlots.length < 2) {
      return { canLaunch: false, blocker: 'At least 2 players (Human or AI) are required.' };
    }
    const humanPlayerSlots = this.slots.filter((s) => s.type === 'human' && s.peerId);
    if (humanPlayerSlots.length > 2) {
      return { canLaunch: false, blocker: '1v1 max (2 human players) — move extra peers to Spectators.' };
    }
    if (this._twoOthersPlay()) {
      // Guests are connected to the lobby host only, so the host has to be one of the two players
      const why = this._moving ? "Moving the lobby to Player 1's PC..." : this._moveBlocker();
      if (why) return { canLaunch: false, blocker: why };
      if (this.slots[0].mapSynced && !this._oneHasReplay()) return { canLaunch: false, blocker: this._fileBlocker(this.slots[0], 'replay') };
      if (this.slots[0].mapSynced) return { canLaunch: false, blocker: `Waiting for ${this.slots[0].name} to click Ready` };
    }
    for (const s of humanPlayerSlots) {
      if (this.peers.get(s.peerId)?.ws.dropped) {
        return { canLaunch: false, blocker: `Waiting for ${s.name} to reconnect` };
      }
      if (!s.isHost && !s.mapSynced) {
        return { canLaunch: false, blocker: this._fileBlocker(s, 'map') };
      }
      if (!s.ready) {
        return { canLaunch: false, blocker: `Waiting for ${s.name} to click Ready` };
      }
    }
    if (this.resume) {
      const blocker = this._resumeBlocker(activePlayerSlots);
      if (blocker) return { canLaunch: false, blocker };
    }
    const { reasons } = this._checkLiveViewing();
    const viewers = this.spectators.filter((sp) => !reasons.has(sp.peerId));
    if (viewers.length && this.observerInterface && !this.observerInterface.sha256) {
      return { canLaunch: false, blocker: `Cannot read ${this.observerInterface.fileName} on ${this.hostName}'s PC` };
    }
    for (const sp of viewers) {
      if (!sp.mapSynced) return { canLaunch: false, blocker: this._fileBlocker(sp, 'map') };
      if (!sp.modSynced) return { canLaunch: false, blocker: this._fileBlocker(sp, 'mod') };
      if (this.resume && this.peers.get(sp.peerId)?.files.replay !== 'ok') return { canLaunch: false, blocker: this._fileBlocker(sp, 'replay') };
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
        // One Referee in charge: naming another one hands the role over
        if (this.moved && targetRole === 'referee' && actorPeerId !== targetPeerId && actorEntry?.entry.role === 'referee') {
          actorEntry.entry.role = 'observer';
          const actor = this.peers.get(actorPeerId);
          if (actor) actor.spectatorRole = 'observer';
        }
      } else {
        if (this.spectators.length >= MAX_SPECTATORS) return;
        const s = found.entry;
        const spec = {
          peerId: s.peerId,
          name: s.name,
          role: targetRole,
          isHost: Boolean(s.isHost),
          mapSynced: Boolean(s.mapSynced),
          modSynced: this._hasMod(s.peerId),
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
            modSynced: this._hasMod(displaced.peerId),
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
    if (last.isHost) return;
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
    this.cancelUpload();
    const before = this.map?.sha256;
    this.map = this._buildMapMeta(mapObj);
    // The same content again: guests see no new hash, so they would not report it a second time.
    const changed = !before || before !== this.map.sha256;
    for (const slot of this.slots) {
      if (slot.type === 'human') {
        slot.ready = false;
        if (changed && !slot.isHost) slot.mapSynced = false;
      }
    }
    if (changed) {
      for (const spec of this.spectators) {
        if (!spec.isHost) spec.mapSynced = false;
      }
      for (const peer of this.peers.values()) peer.files.map = null;
    }
    this._addSystemChat(`Map changed to ${this.map.name}`);
    this._broadcastState();
  }

  /**
   * Makes the next launch resume a replay at a game loop. Null: a new match again. Throws with the
   * reason if this replay or this moment is not possible.
   */
  setResume(replay) {
    if (this.status !== 'waiting') throw new Error('A match is running.');
    if (!replay) {
      if (!this.resume) return;
      this.resume = null;
      this._addSystemChat('The next match starts from the beginning again.');
    } else {
      let info;
      try {
        info = readReplay(fs.readFileSync(replay.fullPath));
      } catch (err) {
        throw new Error(`This replay cannot be read: ${err.message}`);
      }
      const why = resumeBlocker(info) || loopBlocker(replay.loop, info.loops);
      if (why) throw new Error(`This replay cannot be resumed: ${why}.`);
      const before = this.resume?.sha256;
      this.resume = {
        fileName: replay.fileName,
        fullPath: replay.fullPath,
        ...this._readFile(replay),
        loop: replay.loop,
        loops: info.loops,
        mapFileName: info.mapFileName,
        players: info.players.map(({ name, race }) => ({ name, race })),
        countdownSeconds: Number(replay.countdownSeconds) > 0 ? COUNTDOWN_S : 0, // on or off
      };
      if (before !== this.resume.sha256) for (const peer of this.peers.values()) peer.files.replay = null;
      const [one, two] = info.players;
      this._addSystemChat(`The next match resumes a replay on ${info.mapFileName}. Player 1 takes over ${one.name} (${one.race}), Player 2 takes over ${two.name} (${two.race}).`);
    }
    this._resetAllHumanReady();
    this._broadcastState();
  }

  /** Why the chosen replay cannot be resumed with this lobby, or null. */
  _resumeBlocker(playerSlots) {
    const { mapFileName } = this.resume;
    if (playerSlots.length !== 2 || playerSlots.some((s) => s.type !== 'human' || !s.peerId)) return 'Resuming a replay needs two human players.';
    if (!playerSlots.some((s) => s.peerId === 'host')) return 'Resuming a replay needs the lobby host as a player.';
    if (this.map.fileName.toLowerCase() !== mapFileName.toLowerCase()) return `Choose the replay's map: ${mapFileName}`;
    for (const s of playerSlots) {
      if (s.helperState !== 'ok') return `Resuming needs the memory helper on ${s.name}'s PC`;
      if (s.peerId === 'host') continue;
      const peer = this.peers.get(s.peerId);
      if (peer?.resume !== RESUME_PROTOCOL) return `${s.name} uses an app version that cannot resume replays`;
      if (peer.files.replay !== 'ok') return this._fileBlocker(s, 'replay');
    }
    return null;
  }

  // --- Viewers of a resumed match: the players' link is recorded, see src/net/resumeRecorder.js ---

  _startResumeView(launchPayload) {
    this._liveLaunch = {
      type: 'observer_launch', turnMs: DEFAULT_TURN_MS, map: launchPayload.map, observerInterface: launchPayload.observerInterface, slots: launchPayload.slots, lead: false,
      resume: launchPayload.resume, marks: [],
    };
    this._syncViewers();
  }

  /** From the ResumeCoordinator. Not part of the history, whose record types older apps must know. */
  addResumeMark(mark) {
    if (!this._recorder || !this._liveLaunch) return;
    this._liveLaunch.marks = [...this._liveLaunch.marks, mark]; // also for those who come later
    for (const [peerId, { id }] of this._viewers) this.peers.get(peerId)?.ws.send({ type: 'resume_mark', stream: id, mark });
  }

  /** The players start over with new SC2s, so the viewers do too. */
  restartResumeView() {
    const launch = this._liveLaunch;
    if (!this._recorder || !launch) return;
    const watching = [...this._viewers.keys()];
    this._stopAllViewers('The players start over');
    for (const spec of this.spectators) if (watching.includes(spec.peerId)) this._setView(spec, 'checking', 'waiting for the match');
    this._startResumeView(launch);
    this._broadcastState();
  }

  /** Both players of a resumed match are in the game. */
  resumeIsLive() {
    this.status = 'in_game';
    this._broadcastState();
  }

  setObserverInterface(modObj) {
    const before = this.observerInterface?.sha256;
    this.observerInterface = modObj ? this._buildInterfaceMeta(modObj) : null;
    if (!before || before !== this.observerInterface?.sha256) {
      for (const peer of this.peers.values()) peer.files.mod = null;
    }
    for (const spec of this.spectators) spec.modSynced = this._hasMod(spec.peerId);
    this._addSystemChat(
      this.observerInterface
        ? `Observer mod set to ${this.observerInterface.name}`
        : 'Observer mod reset to SC2 Default'
    );
    this._broadcastState();
  }

  /** The host's own Check again: tries to read a file that had no hash. */
  recheckFiles() {
    if (this.map && !this.map.sha256 && this._readFile(this.map).sha256) this.setMap(this.map);
    const mod = this.observerInterface;
    if (mod && !mod.sha256 && this._readFile(mod).sha256) this.setObserverInterface(mod);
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
    if (this.resume) {
      // Recorded from the players' own connection, which _resumeBlocker() has checked.
    } else if (humans.length !== 2 || !humans.some((s) => s.peerId === 'host') || !playerPeer) {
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
      const lost = this.peers.get(spec.peerId)?.ws.dropped ? 'lost the connection to the lobby' : null;
      const reason = blocker || lost || this._viewerBlocker(spec);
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
    if (this.resume && peer.resumeViewer !== RESUME_VIEWER_PROTOCOL) return 'their app version cannot show resumed matches';
    if (this.virtual?.lead && peer.leadObserver !== LEAD_OBSERVER_PROTOCOL) return 'older app version';
    if (spec.helperState !== 'ok') return 'the memory helper is not available on their PC';
    if (this._viewerPaths.get(spec.peerId)?.state === 'blocked') return 'no connection to the lobby host, neither direct nor through a TURN relay';
    return null;
  }

  /** What a spectator who could watch live is still waiting for, or null. */
  _viewerWaitsFor(spec) {
    const files = this.peers.get(spec.peerId)?.files;
    const kind = !spec.mapSynced ? 'map' : !spec.modSynced ? 'mod' : this.resume && files?.replay !== 'ok' ? 'replay' : null;
    if (kind) {
      const { fileName } = { map: this.map, mod: this.observerInterface, replay: this.resume }[kind];
      if (['missing', 'different'].includes(files?.[kind])) return `needs the host's version of ${fileName}`;
      return kind === 'replay' ? 'getting the replay' : 'getting the map';
    }
    return this._viewerPaths.get(spec.peerId)?.state === 'checking' ? 'testing the connection to the lobby host' : null;
  }

  _setView(spec, mode, reason = null) {
    spec.view = { mode, reason }; // live | checking | unavailable | closed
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
  async negotiateTurnInterval(launchPayload, { localCheck, policy }) {
    const { turn, virtual } = this;
    const measure = async (peerId) => {
      if (isSamePc(this.peers.get(peerId).ws)) return NO_DELAY;
      return summarizeRtt((await this.tunnels.get(peerId)?.measureRtt()) || []);
    };
    launchPayload.turnMs = await turn.negotiate({
      measureLocal: () => measure(turn.peerId),
      prepareObserver: () => virtual.ready,
      localCheck,
      policy,
    });
    this.timing?.agree({ turnMs: launchPayload.turnMs });
    if (virtual) this._settleVirtualObserver(launchPayload);

    const rtt = turn.rttMs === null ? 'RTT unknown' : `RTT ${turn.rttMs} ms`;
    if (turn.peerId) console.log(`[SC2 LAN] ${describeTurn(turn.view())}`);
    if (isScaledTurn(turn.turnMs)) {
      this._addSystemChat(`Turn length ${turn.turnMs} ms agreed (${rtt}, host's choice: ${turn.policy}): ${turn.basis}.${turn.warning ? ` ${turn.warning}.` : ''}`);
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
    const configFor = (role) => (relay ? relay.portConfigFor(role) : playerPortConfig(portConfig));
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
      this._announceUnavailable(); // first, because _syncViewers() announces those it finds itself
      launchPayload.native = virtual.myNative;
      this._liveLaunch = {
        type: 'observer_launch', turnMs: turn.turnMs, map: launchPayload.map, observerInterface: launchPayload.observerInterface, slots: launchPayload.slots, lead: Boolean(virtual.lead),
      };
      this._syncViewers();
    } else {
      this._stopVirtualObserver();
      this._addSystemChat(`This match has no Virtual Observer: ${turn.observerReason}.`);
      for (const spec of this.spectators) this._setView(spec, 'unavailable', turn.observerReason);
      this._announceUnavailable();
    }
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
   * Keeps the observer and the players' connection after a match, because the other player's SC2
   * stops without them. False: nothing needs that. Only stopTunnels() ends it, whoever calls that.
   * @param {boolean} played  the match was played: also without an observer, and until both SC2s are closed
   */
  _lingerAfterMatch(played) {
    if (this._lingering) return true;
    const { virtual } = this;
    const observed = Boolean(virtual?.observer.started && !virtual.observer.stopped);
    if (!observed && !(played && this.tunnels.size)) return false;
    if (played && !this._sc2Open.size) return false;
    if (!observed) this._stopVirtualObserver();
    this.virtual = null;
    const lingering = { virtual: observed ? virtual : null };
    this._lingering = lingering;
    const done = () => { if (this._lingering === lingering) this.stopTunnels(); };
    this._lingerTimer = setTimeout(done, played ? PLAYED_LINGER_MS : LINGER_MS);
    this._lingerTimer.unref();
    if (observed) virtual.observer.once('closed', done);
    return true;
  }

  /** A player's SC2 of this launch is gone. Reports about an older launch change nothing. */
  sc2Closed(peerId, launchId) {
    if (!launchId || launchId !== this.launchId) return;
    const known = this._sc2Open.delete(peerId);
    if (known) this._recorder?.closed(peerId === 'host');
    if (this._lingering && !this._sc2Open.size) this.stopTunnels();
    if (known && this.status === 'waiting') this._broadcastState();
  }

  /** A player's SC2 of this launch says that they won. Only spectators of a resumed match need it. */
  sc2Won(peerId, launchId) {
    if (launchId && launchId === this.launchId) this._recorder?.won(peerId === 'host');
  }

  _viewClosed(peerId, stream) {
    if (this._watching.get(peerId) !== stream) return;
    this._watching.delete(peerId);
    if (this.status === 'waiting') this._broadcastState();
  }

  /** Who still has the last match open. Only shown: a launch waits for nobody and closes it. @returns {'watching'|'result'|null} */
  _stillOpen(peerId) {
    if (this.status !== 'waiting' || !peerId) return null;
    if (this._watching.has(peerId)) return 'watching';
    // An older app never says that its SC2 is closed.
    return this._sc2Open.has(peerId) && (peerId === 'host' || this.peers.get(peerId)?.tellsClosed) ? 'result' : null;
  }

  /** The match of this launch is over, so the lobby is open again, whether or not players still look at the result. */
  endMatch(launchId, reason) {
    if (launchId !== this.launchId || this.status === 'waiting') return;
    this.resetToWaiting(reason, { played: this.status === 'in_game' });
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
    const history = this._recorder?.history ?? (observer?.stopped ? null : observer?.history);
    if (this._liveLaunch && history) this._startViewers(history);
    this._syncSteering();
  }

  _startViewers(history) {
    for (const spec of this.spectators) {
      if (this._viewers.has(spec.peerId) || !['checking', undefined].includes(spec.view?.mode)) continue;
      const blocker = this._viewerBlocker(spec);
      const wait = this._viewerWaitsFor(spec);
      if (blocker) this._makeUnavailable(spec, blocker);
      else if (wait) this._setView(spec, 'checking', wait);
      else this._startViewer(spec, history);
    }
  }

  /** What a tunnel to a guest who came through the relay may use besides plain hole punching. */
  _tunnelNetwork(isRelay) {
    return {
      mapPort: this.mapPort,
      getTurn: isRelay && this.relayHost.isCloudflare ? () => this.relayHost.getTurnCredentials() : null,
    };
  }

  /** Shows how someone is connected to this PC: 'Direct IPv4', 'Direct IPv6' or 'Relayed (TURN)'. */
  _setConnectionPath(peerId, label) {
    const entry = this._findPeerEntry(peerId)?.entry;
    if (!entry || !label || entry.connectionPath === label) return;
    entry.connectionPath = label;
    this._broadcastQuietly();
  }

  _openViewerPath(peerId, peer) {
    const token = crypto.randomBytes(TOKEN_BYTES);
    if (!this._viewerPaths.has(peerId)) {
      this._addSystemChat(`Live view for ${peer.name}: the match goes to them from the lobby host's PC, so these two can see each other's IP address.`);
    }
    peer.ws.send({ type: 'observer_path', token: token.toString('hex') });
    this._viewerPaths.set(peerId, new DirectPath({
      role: 'host',
      token,
      network: this._tunnelNetwork(true),
      onPath: (label) => this._setConnectionPath(peerId, label),
      signal: (m) => peer.ws.send({ type: 'observer_signal', m }),
      onBytes: (bytes) => { // one message each, because they are small
        const camera = decodeCameraMessage(bytes);
        if (camera) this._moveLeadCamera(peerId, camera);
      },
      onChange: (state) => {
        const viewer = this._viewers.get(peerId);
        if (state === 'blocked' && viewer) this._viewerLeft(peerId, { failed: true, reason: 'the connection to the lobby host was lost' });
        this._syncViewers();
        this._broadcastState();
      },
      onPing: (pingMs) => { // while the lobby waits, the guest's own pings are enough
        const spec = this.spectators.find((s) => s.peerId === peerId);
        if (spec && this.status !== 'waiting') this._updatePing(spec, pingMs);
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
    this._watching.set(peerId, id);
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
    if (!tell) return;
    this._watching.delete(peerId);
    this.peers.get(peerId)?.ws.send({ type: 'observer_stop', stream: viewer.id, reason: tell });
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
    this._setView(spec, 'closed', why);
    if (failed) this._addSystemChat(`The live view of ${spec.name} ended: ${why}.`);
    this._broadcastState();
  }

  _makeUnavailable(spec, reason) {
    this._setView(spec, 'unavailable', reason);
    this._addSystemChat(`${spec.name} cannot watch this match live: ${reason}.`);
  }

  _announceUnavailable() {
    for (const spec of this.spectators) {
      if (!spec.isHost && spec.view?.mode === 'unavailable') this._makeUnavailable(spec, spec.view.reason);
    }
  }

  _updatePing(entry, pingMs) {
    if (typeof pingMs !== 'number' || (entry.pingMs !== null && Math.abs(entry.pingMs - pingMs) < 2)) return;
    entry.pingMs = pingMs;
    this._broadcastQuietly();
  }

  /** For pings and lost connections: during a match, nothing about them goes through the relay. */
  _broadcastQuietly() {
    if (this.status === 'waiting') this._broadcastState();
    else this._broadcastDirect();
  }

  prepareLaunch({ timingShadow = false, turnPolicy } = {}) {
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
    const { resume } = this;

    this.status = 'launching';
    this.relayHost.keepPeers = true;
    for (const peer of this.peers.values()) if (!peer.ws.dropped) clearTimeout(peer.silenceTimer);
    this._addSystemChat(`${resume ? 'Resuming the replay' : 'Launching match'} on ${this.map.name}...`);
    this._broadcastState();

    // Only remote Human Player peers get SC2 PortSet tunnels & launch signals
    const playerPeerIds = new Set(humanPlayerSlots.map((s) => s.peerId).filter((id) => id && id !== 'host'));
    const guestPlayerPeers = Array.from(this.peers.entries()).filter(([peerId]) => playerPeerIds.has(peerId));

    this.turn?.cancel('A new launch started');
    this._stopAllViewers('A new match is starting');
    this.stopTunnels();
    this.timing = null;
    for (const s of this.slots) s.connectionPath = null;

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
    this.launchId = launchId;
    this._sc2Open = new Set(humanPlayerSlots.map((s) => s.peerId));
    const wanUdpBase = basePort + 8; // 5685
    const { needed, reasons } = this._checkLiveViewing();
    for (const spec of this.spectators) {
      const reason = reasons.get(spec.peerId);
      this._setView(spec, reason ? 'unavailable' : 'checking', reason || 'waiting for the match');
    }
    const { lead: withLead, reason: noLead } = needed && !resume ? this._checkLeadObserver(reasons) : {};
    if (noLead) this._addSystemChat(`The Caster's camera cannot be shared in this match: ${noLead}.`);
    this.virtual = needed && !resume
      ? this._prepareVirtualObserver({
        portConfig, swapSc2Host, samePc: isSamePc(guestPlayerPeers[0][1].ws), withLead,
      })
      : null;
    if (!needed) this._announceUnavailable();
    const { virtual } = this;
    this._recorder = resume ? new ResumeRecorder({ side: swapSc2Host ? 'guest' : 'host' }) : null;
    const recorder = this._recorder;
    // A resumed match sets its turn length itself, once both PCs stand at the takeover.
    this.turn = resume ? null : this._createTurnCoordinator(humanPlayerSlots, guestPlayerPeers, { launchId, virtual, swapSc2Host });

    const launchPayload = {
      type: 'launch_prepare',
      launchId,
      negotiateTurn: Boolean(this.turn?.active), // the peer must wait for turn_commit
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
      resume: resume && {
        fileName: resume.fileName, sha256: resume.sha256, size: resume.size, loop: resume.loop, countdownSeconds: resume.countdownSeconds,
      },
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
      // Resuming needs the barrier in both tunnels, so also two players on one PC get tunnels then.
      const portsFor = (role) => (resume && samePc ? localPortConfig(portConfig, role) : portConfig);
      if (peerId === assignment.sc2MatchHostPeerId || peerId === assignment.sc2MatchGuestPeerId) launchPayload.myPortConfig = portsFor(lobbyHostSc2Role);
      if (!samePc || resume) {
        let announcedDirect = false;
        this.timing = new TimingController({
          side: 'player',
          kind: resume ? 'rehost' : 'normal',
          shadow: timingShadow,
          policy: turnPolicy,
          onReport: (text) => console.log(`[SC2 LAN Client] Timing: ${text}`),
        });
        const tunnel = new SC2Tunnel({
          role: 'host',
          sc2Role: lobbyHostSc2Role,
          portConfig: portsFor(lobbyHostSc2Role),
          barrier: resume ? new TurnBarrier({ recorder }) : null,
          timing: this.timing,
          rewriteOffer: samePc,
          clientIndex: idx,
          wanUdpPort,
          relayMode: isRelay,
          lanCandidates: isRelay, // both may be behind the same router
          ...(this.lanOnly ? { stun: null } : {}),
          ...this._tunnelNetwork(isRelay),
          sendControl: (m) => peer.ws.send(m),
          sendBinary: isRelay ? null : (buf) => peer.ws.send(buf),
          extraTcp: virtual?.tunnelOptions.extraTcp,
          onTcpData: virtual?.tunnelOptions.onTcpData,
          [lobbyHostSc2Role === 'host' ? 'onLocalUdp' : 'onRemoteUdp']: recorder ? (msg) => recorder.hostUdp(msg) : virtual?.tunnelOptions.onHostUdp,
          onStats: (stats) => {
            if (['direct_udp_fec', 'turn_fec'].includes(stats.mode) && !announcedDirect) {
              announcedDirect = true;
              const direct = `Direct UDP + Packet-Loss Recovery active with ${peer.name}!`;
              this._addSystemChat(stats.mode === 'turn_fec'
                ? `No direct connection with ${peer.name} is possible, so the match goes through a TURN relay.`
                : direct + (stats.path ? ` (${stats.path})` : ''));
            }
            this._setConnectionPath(peerId, stats.path);
            const found = this._findPeerEntry(peerId);
            // After the match the relayed guest's own rare pings are enough: every change here would go through the relay.
            if (found && !(isRelay && this.status === 'waiting')) this._updatePing(found.entry, stats.pingMs);
            this.emit('tunnel_stats', { peerId, peerName: peer.name, ...stats });
          },
        });
        this.tunnels.set(peerId, tunnel);
        tunnel.start().catch(() => {});
      }
      peer.ws.send({
        ...launchPayload,
        myPortConfig: undefined,
        portConfig: portsFor(peerSc2Role),
        samePc,
        sc2Role: peerSc2Role,
        clientIndex: idx,
        wanUdpPort,
        useTunnel: !samePc || Boolean(resume),
        relayMode: isRelay,
        ...(virtual ? { native: virtual.forPlayer } : {}),
      });
    });
    if (resume) this._startResumeView(launchPayload);

    return launchPayload;
  }

  signalJoinGame(launchPayload) {
    this.status = 'in_game';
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
  }

  _stopAllViewers(reason) {
    this._liveLaunch = null;
    for (const peerId of [...this._viewers.keys()]) this._stopViewer(peerId, reason);
  }

  stopTunnels() {
    clearTimeout(this._lingerTimer);
    if (this._lingering?.virtual) this._stopVirtualObserver(this._lingering.virtual);
    this._lingering = null;
    this._stopVirtualObserver();
    this._recorder?.end();
    this._recorder = null;
    for (const tunnel of this.tunnels.values()) {
      try { tunnel.stop(); } catch { /* ignore */ }
    }
    this.tunnels.clear();
  }

  /** @param {boolean} [o.played]  the match was played, see _lingerAfterMatch() */
  resetToWaiting(reason, { played = false } = {}) {
    // Otherwise every PC stops at once.
    // At the default turn length nobody confirms anything: there, being in the match has to do.
    const phase = this.turn?.phase;
    const launched = this._recorder || phase === 'default' ? this.status === 'in_game' : !this.turn || phase === 'verified';
    this.turn?.cancel(reason || 'Launch stopped');
    if (this.turn?.phase !== 'aborted') this.turn = null; // keep showing why a launch was aborted
    this.status = 'waiting';
    for (const spec of this.spectators) spec.view = null;
    this._liveLaunch = null; // viewers who are behind still get the rest
    if (!launched) this._stopAllViewers(reason || 'Launch stopped');
    this._syncViewers({ retryPaths: true });
    if (!launched || !this._lingerAfterMatch(played)) this.stopTunnels();
    if (!launched || !played) this._sc2Open.clear(); // there is no result to look at
    // Against the AI nobody else is pulled off their result: there, launching again is enough.
    else if (this.slots.filter((s) => s.type === 'human' && s.peerId).length > 1) this._resetAllHumanReady();
    for (const s of this.slots) {
      s.lastUnlockResult = null;
    }
    if (reason) this._addSystemChat(reason);
    this._broadcastState();
    // A connection that was silent for a whole match may be gone without anybody having noticed.
    for (const [peerId, peer] of this.peers) if (peer.ws.isRelay) this._expectPeer(peerId, PEER_SILENCE_MS);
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
      launchers: ['host', ...this.peers.keys()].filter((id) => this.mayLaunch(id)), // who may start the match
      status: this.status,
      hasPassword: this.hasPassword,
      lanOnly: this.lanOnly, // true: guests download files from the host; false: they check their own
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
      resume: this.resume
        ? {
            fileName: this.resume.fileName,
            sha256: this.resume.sha256,
            size: this.resume.size,
            loop: this.resume.loop,
            loops: this.resume.loops,
            mapFileName: this.resume.mapFileName,
            players: this.resume.players,
            countdownSeconds: this.resume.countdownSeconds,
          }
        : null,
      map: this.map
        ? {
            name: this.map.name,
            fileName: this.map.fileName,
            relativePath: this.map.relativePath,
            size: this.map.size,
            sha256: this.map.sha256,
            hostStatus: this.map.hostStatus, // not on the lobby host's PC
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
      slots: this.slots.map((s) => ({ ...s, stillOpen: this._stillOpen(s.peerId) })),
      spectators: this._spectatorsWithView().map((s) => ({ ...s, stillOpen: this._stillOpen(s.peerId) })),
      fileChecks: Object.fromEntries([...this.peers].map(([peerId, peer]) => [peerId, peer.files])),
      launchReadiness: this.getLaunchReadiness(),
      chat: this.chat,
    };
  }

  /** Before a launch, shows which view each spectator would get. */
  _spectatorsWithView() {
    if (this.status !== 'waiting' || !this.spectators.length) return this.spectators;
    const { reasons } = this._checkLiveViewing();
    const needsPlayer = this.slots.some((s) => s.type === 'open') && this.slots.filter((s) => s.type === 'human').length < 2;
    return this.spectators.map((s) => {
      const reason = needsPlayer ? this._viewerBlocker(s) : reasons.get(s.peerId);
      const wait = needsPlayer ? 'waiting for a second player' : this._viewerWaitsFor(s);
      if (reason) return { ...s, view: { mode: 'unavailable', reason } };
      return { ...s, view: wait ? { mode: 'checking', reason: wait } : { mode: 'live', reason: null } };
    });
  }

  _broadcastState() {
    this.relayHost.broadcast({ type: 'state', state: this.getState() });
    this._broadcastDirect();
  }

  /** To everyone except the guests behind a relay. */
  _broadcastDirect() {
    const state = this.getState();
    this.wsServer.broadcast({ type: 'state', state });
    this.emit('state', state);
  }

  /** @returns {Promise} settles once the relayed guests have been told */
  close() {
    this.cancelUpload();
    this.turn?.cancel('Host closed the lobby');
    for (const peer of this.peers.values()) clearTimeout(peer.silenceTimer);
    this._stopAllViewers();
    for (const path of this._viewerPaths.values()) path.close();
    this._viewerPaths.clear();
    this.stopTunnels();
    this.wsServer.broadcast({ type: 'lobby_closed', message: 'Host closed the lobby.' });
    this.relayHost.broadcast({ type: 'lobby_closed', message: 'Host closed the lobby.' });
    const told = this.relayHost.close();
    this.wsServer.closeAll();
    if (this.httpServer) {
      try { this.httpServer.close(); } catch { /* ignore */ }
      this.httpServer = null;
    }
    return told;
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
