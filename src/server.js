'use strict';

if (!require('./nodeGuard').checkNode()) process.exit(1); // before anything that needs a newer Node.js

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SimpleWSServer } = require('./net/wsServer');
const { LanDiscovery } = require('./net/discovery');
const { DirectoryClient } = require('./net/directoryClient');
const { GlobalRelay } = require('./net/globalRelay');
const { RelayLobbyClient, RELAY_RESUME_PROTOCOL } = require('./net/relayLobby');
const { autoForwardPorts, removeForwardedPorts } = require('./net/upnp');
const { PortMapper } = require('./net/portMapper');
const { SC2Tunnel, decodeBinaryTcpFrame } = require('./net/sc2Tunnel');
const { TurnBarrier } = require('./net/turnBarrier');
const { TimingController } = require('./net/timingController');
const { RemoteResumePlayer, answerResumeCall } = require('./net/resumeLink');
const { LobbyHost } = require('./net/lobbyHost');
const { LobbyMove, LOBBY_MOVE_PROTOCOL } = require('./net/lobbyMove');
const { VIEWER_STREAM_PROTOCOL, LEAD_OBSERVER_PROTOCOL, streamBytes } = require('./net/observerStream');
const { LiveViewer } = require('./liveViewer');
const { describeProfile, getProfile, importBattleNetSettings } = require('./sc2/settingsProfile');
const { ConfigStore, normalizeHostMode } = require('./store/config');
const { buildDebugBundle } = require('./debugBundle');
const { AppWindow, profileDirFor } = require('./appWindow');
const {
  detectSC2Root,
  detectSC2Installation,
  listBaseVersions,
  pickPreferredBaseVersion,
  browseForFolder,
  listMaps,
  listMapFiles,
  pickDefaultMap,
  findFileByHash,
  hashFileSha256,
  getLocalNetworkInterfaces,
  detectPublicIp,
  listReplays,
  getReplaysDir,
  getHotkeysDir,
  listHotkeys,
  getInterfacesDir,
  listObserverInterfaces,
  listObserverInterfaceFiles,
} = require('./sc2/detector');
const {
  SC2MatchRunner,
  resolveSc2Version,
} = require('./sc2/launcher');
const { watchForReplay } = require('./sc2/viewerReplay');
const { ResumePlayer } = require('./sc2/resumePlayer');
const { LOOPS_PER_SECOND } = require('./replay/replayFile');
const { ResumeCoordinator, RESUME_PROTOCOL } = require('./sc2/resumeCoordinator');
const { ResumeViewer, RESUME_VIEWER_PROTOCOL } = require('./sc2/resumeViewer');
const { TURN_POLICIES } = require('./sc2/turnSettings');
const { probeGuestInputHelper, DEFAULT_UNLOCK_LOG_PATH } = require('./sc2/guestInputUnlock');
const {
  DEFAULT_TURN_MS, TURN_PROTOCOL, NATIVE_OBSERVER_PROTOCOL, isScaledTurn, summarizeRtt, describeTurn, checkTurnCapability,
} = require('./sc2/turnInterval');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const { version: APP_VERSION } = require('../package.json');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const UI_PORT = parseInt(process.env.SC2LAN_PORT || '7777', 10);

const RUNNER_STOP_LIMIT_MS = 6000; // on quitting, Stop, or a new match: then SC2 is ended by force
const TUNNEL_DRAIN_MS = 1000; // for the last thing our SC2 said: that it leaves
const UI_GONE_GRACE_MS = 2500; // a reload (F5) reconnects sooner; the launcher may be opening the next window
const UI_GONE_POLL_MS = 250;
const NETWORK_CLEANUP_LIMIT_MS = 1500; // closing the app must not wait for a slow relay or router
const GOODBYE_MS = 250; // lets 'lobby_closed' and the UDP goodbye leave this PC before the process ends

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/**
 * True only for a request made on this PC, by the app's own page or by a local tool that sends no
 * Origin. Checking Host too stops a website whose name was re-pointed at 127.0.0.1.
 */
function isLocalUiRequest(req) {
  const address = (req.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
  if (address !== '::1' && !/^127(\.\d{1,3}){3}$/.test(address)) return false;
  const { host, origin } = req.headers;
  const port = req.socket.localPort;
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) return false;
  return origin === undefined || origin === `http://${host}`;
}

/** Waits for `promise`, whether it succeeds or not, but never longer than `ms`. Resolves to false on timeout. */
function settleWithin(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(resolve, ms, false); }),
  ]).finally(() => clearTimeout(timer));
}

const LOBBY_PING_MS = 2000;
// Each relayed ping costs three Worker messages (ping, pong, report) from the free daily quota.
const RELAY_LOBBY_PING_MS = 15000;
// A relayed lobby whose host stays silent for this long after a match is left. Never during a match.
const HOST_SILENCE_MS = 60000;
const PUBLIC_IP_WAIT_MS = 4000;
const RELAY_OPEN_MS = 8000;

/** The promise's value, or undefined once `ms` have passed. */
function inTime(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
}

function matchRunning(lobbyState) {
  return Boolean(lobbyState?.status) && lobbyState.status !== 'waiting';
}

/** During a match a relayed guest sends no pings: the direct UDP connection measures them. */
function relayIsQuiet(ws, lobbyState) {
  return Boolean(ws?.isRelay) && matchRunning(lobbyState);
}

/** What whoever is in charge of the lobby decides: the Referee, or the lobby host. */
const CONTROL_ACTIONS = new Set(['configure_slot', 'add_slot', 'remove_slot', 'set_map', 'set_resume', 'set_interface']);

class LocalAppDaemon {
  constructor() {
    this._exitProcess = (code) => process.exit(code); // replaced in tests
    this._shutdownPromise = null;
    this.appWindow = new AppWindow({ profileDir: profileDirFor(UI_PORT), onClosed: () => this._onAppWindowClosed() });
    this.configStore = new ConfigStore(PROJECT_ROOT);
    this.discovery = new LanDiscovery();
    this.directory = new DirectoryClient(this.configStore.get().directoryUrl);
    this.globalRelay = new GlobalRelay(undefined, { relayUrl: this.configStore.get().relayUrl });
    this.uiWs = new SimpleWSServer();
    this.httpServer = null;
    this.upnpState = null; // { service, mapped }
    this.portMapper = null; // in Global lobbies: opens the tunnels' UDP ports on this PC's router
    this.connectionPath = null; // how the current match or live view is connected, see SC2Tunnel.pathLabel
    this._lastPath = null; // { label, at }, for the debug bundle

    // Active lobby state (either hosting OR joined as guest)
    this.role = null; // 'host' | 'guest' | null
    this.lobbyHost = null;
    this.lobbyMove = new LobbyMove(this);
    this.guestWs = null;
    this.guestPeerId = null;
    this.guestSlotIndex = null;
    this.guestSpectatorRole = null;
    this.guestLobbyState = null;
    this.guestRemoteBaseUrl = null;
    this.guestSyncedMapPath = null;
    this.guestSyncedModPath = null;
    this.guestTunnel = null;
    this.guestPendingTunnelMsgs = [];
    this.guestLibrary = null; // for a Referee: the replays and observer mods on the host's PC
    this._chosenMap = null; // the Referee's last choice, in case the host needs the file
    this.guestPingTimer = null;
    this.guestPingMs = null;
    this._hostSilenceTimer = null;
    this._globalListing = null; // the hosted lobby on the Global lists: { host, listed, list, removal }

    // Active SC2 match runner
    this.matchRunner = null;
    this.matchStatus = { phase: 'idle', message: 'Ready' };
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this.globalPublishStatus = null;
    this.publicIp = null;
    this._online = null; // null: not started; else see _syncOnline()
    this._showGlobal = false; // LAN mode, but the user asked for the Global games; until the app stops
    this._hostsGlobal = false;
    this.mayHostGlobal = false; // this user agreed to host the Global lobby they are in, if it moves here
    this._publicIpSearch = null;
    this._guestTurn = null; // this PC's part of the lobby host's launch: { launchId, prepareMsg, turnMs, aborted, native }
    this.guestHelperStatus = { allowed: false, canRunHelper: false, helperState: 'probing', sacState: 'unknown', checked: false };
    this._guestHelperProbePromise = null;
    this._closingOld = null; // while SC2s from before the current launch are being closed: a promise
    this.liveView = null; // this PC as a viewer: { state, behindMs }
    this.liveViewer = this._createLiveViewer();
  }

  async start() {
    this.discovery.on('update', () => {
      this._broadcastUi({ type: 'lan_lobbies', lobbies: this._getMergedLobbies() });
    });
    this.discovery.start();

    this.directory.on('update', () => {
      this._broadcastUi({
        type: 'lan_lobbies',
        lobbies: this._getMergedLobbies(),
        directoryConnected: this.directory.connected || this.globalRelay.connected,
      });
    });
    this.globalRelay.on('update', () => {
      this._broadcastUi({
        type: 'lan_lobbies',
        lobbies: this._getMergedLobbies(),
        directoryConnected: this.directory.connected || this.globalRelay.connected,
      });
    });
    this.globalRelay.on('status', () => {
      this._broadcastUi({
        type: 'lan_lobbies',
        lobbies: this._getMergedLobbies(),
        directoryConnected: this.directory.connected || this.globalRelay.connected,
      });
    });
    this.globalRelay.on('publish_status', (st) => {
      if (this._globalListing?.listed === false) return; // the late answer of a beacon from before the match
      this.globalPublishStatus = st;
      this._broadcastUi({ type: 'global_publish_status', status: st });
    });
    this._online = false;
    this._syncOnline();

    // Pre-flight check of the Guest unlock helper (installs/verifies portable Python on first run)
    this._guestHelperProbePromise = probeGuestInputHelper()
      .then((status) => {
        this.guestHelperStatus = { ...status, checked: true };
        console.log(
          `[SC2 LAN Client] Helper probe: helperState=${status.helperState}, canRunHelper=${status.canRunHelper}, blockedBySac=${status.blockedBySac}, sacState=${status.sacState}, signed=${Boolean(status.signature?.signed)}, errorCode=${status.errorCode || 'none'}, errno=${status.errno ?? 'none'}`
        );
        if (!status.canRunHelper) {
          console.warn(`[SC2 LAN Client] Guest unlock helper unavailable: ${status.error || 'unknown'}`);
        }
        // Propagate late probe completion into any active lobby so Auto-Swap is never missed
        if (this.role === 'host' && this.lobbyHost) {
          this.lobbyHost.setHostHelperStatus(this.guestHelperStatus);
        } else if (this.role === 'guest' && this.guestWs && this.guestWs.readyState === 1) {
          try {
            this.guestWs.send(JSON.stringify({
              type: 'unlock_status',
              guestHelperStatus: this.guestHelperStatus,
              guestUnlockBlocked: !this.guestHelperStatus.canRunHelper,
            }));
          } catch { /* ignore */ }
        }
        this._broadcastUi(this._getFullSnapshot());
        return this.guestHelperStatus;
      })
      .catch(() => this.guestHelperStatus);

    this.httpServer = http.createServer((req, res) => this._handleHttp(req, res));
    this.uiWs.attach(this.httpServer, '/ws');
    this.uiWs.on('connection', (ws) => {
      ws.send(this._getFullSnapshot());
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(UI_PORT, '127.0.0.1', () => resolve());
    });

    console.log(`[SC2 LAN Client] Running at http://127.0.0.1:${UI_PORT}`);
    return UI_PORT;
  }

  /**
   * The Global lists and the search for the public IP are the only things this app asks of the
   * internet by itself. It does so only in Global mode, for a hosted Global lobby, or once the user
   * wants to see the Global games. Safe to call at any time.
   */
  _syncOnline() {
    if (this._online === null) return;
    const online = this._showGlobal || this._hostsGlobal || this.configStore.get().hostMode === 'public';
    if (online === this._online) return;
    this._online = online;
    if (online) {
      this.directory.start();
      this.globalRelay.start();
      this._findPublicIp();
    } else {
      this.directory.stop();
      this.globalRelay.stop();
    }
    this._broadcastUi(this._getFullSnapshot());
  }

  /** Never rejects. An address set by the user needs no search. */
  _findPublicIp() {
    if (this.publicIp || this.configStore.get().customPublicIp) return Promise.resolve();
    this._publicIpSearch ??= detectPublicIp().catch(() => null).then((ip) => {
      this._publicIpSearch = null;
      if (!ip) return;
      this.publicIp = ip;
      this._broadcastUi(this._getFullSnapshot());
    });
    return this._publicIpSearch;
  }

  _getFullSnapshot() {
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root() || '';
    const versions = sc2Root ? listBaseVersions(sc2Root) : [];
    const preferredVersion = pickPreferredBaseVersion(versions);
    const maps = listMaps(sc2Root, PROJECT_ROOT);
    const interfaces = getLocalNetworkInterfaces();
    const replays = listReplays(PROJECT_ROOT);
    const hotkeysDir = getHotkeysDir(PROJECT_ROOT);
    const hotkeys = listHotkeys(PROJECT_ROOT, getProfile(PROJECT_ROOT).docsDir);
    const interfacesDir = getInterfacesDir(PROJECT_ROOT);
    const observerInterfaces = listObserverInterfaces(PROJECT_ROOT, sc2Root);
    const history = this.configStore.getHistory();

    return {
      type: 'snapshot',
      config,
      env: {
        sc2Root,
        sc2Found: Boolean(sc2Root && versions.length),
        sc2DetectSource: this.configStore.sc2DetectSource || null,
        preferredVersion: preferredVersion?.name || '',
        versions,
        maps,
        defaultMap: pickDefaultMap(maps)?.relativePath || '',
        interfaces,
        mapsDir: path.join(PROJECT_ROOT, 'maps'),
        interfacesDir,
        observerInterfaces,
        publicIp: this.publicIp,
        effectivePublicIp: config.customPublicIp || this.publicIp || null,
        directoryConnected: this.directory.connected || this.globalRelay.connected,
        directoryUrl: this.directory.directoryUrl,
        relayUrl: config.relayUrl || '',
        relayProvider: this.globalRelay.provider,
        online: this._online === true,
        replays,
        hotkeysDir,
        hotkeys,
        sc2Settings: describeProfile(PROJECT_ROOT),
        history,
        guestHelperStatus: this.guestHelperStatus,
      },
      lanLobbies: this._getMergedLobbies(),
      room: this._getRoomView(),
      matchStatus: this.matchStatus,
      lastUnlockResult: this.lastUnlockResult,
      activeIsSc2Guest: this.activeIsSc2Guest,
      globalPublishStatus: this.globalPublishStatus,
      liveView: this.liveView,
      connectionPath: this.connectionPath,
    };
  }

  _getMergedLobbies() {
    const byId = new Map();
    const offline = this._online === false; // then a late answer does not count
    for (const l of offline ? [] : this.globalRelay.getLobbies()) {
      byId.set(l.id, { ...l, source: 'global' });
    }
    for (const l of offline ? [] : this.directory.getLobbies()) {
      byId.set(l.id, { ...l, source: 'global' });
    }
    for (const l of this.discovery.getLobbies()) {
      // Prefer LAN entry if the host is on our same subnet (lower latency / works behind NAT)
      byId.set(l.id, { ...l, source: 'lan' });
    }
    return Array.from(byId.values());
  }

  _getRoomView() {
    if (this.role === 'host' && this.lobbyHost) {
      const state = this.lobbyHost.getState();
      const hostSlot = state.slots.find((s) => s.peerId === 'host');
      const hostSpec = (state.spectators || []).find((s) => s.peerId === 'host');
      return {
        role: 'host',
        myPeerId: 'host',
        mySlotIndex: hostSlot ? hostSlot.index : null,
        mySpectatorRole: hostSpec ? hostSpec.role : null,
        isAdmin: this.lobbyHost._isAdmin('host'),
        canControl: this.lobbyHost._isAdmin('host'),
        state,
      };
    }
    if (this.role === 'guest' && this.guestLobbyState) {
      const state = this.guestLobbyState;
      const mySlot = state.slots.find((s) => s.peerId === this.guestPeerId);
      const mySpec = (state.spectators || []).find((s) => s.peerId === this.guestPeerId);
      const mySlotIndex = mySlot ? mySlot.index : null;
      const mySpectatorRole = mySpec ? mySpec.role : null;
      this.guestSlotIndex = mySlotIndex;
      this.guestSpectatorRole = mySpectatorRole;
      return {
        role: 'guest',
        myPeerId: this.guestPeerId,
        mySlotIndex,
        mySpectatorRole,
        isAdmin: mySpectatorRole === 'referee',
        // Player 1 would become the host of this Global lobby: ask before Ready
        askToHost: mySlotIndex === 0 && state.lanOnly === false && !this.mayHostGlobal && state.slots.filter((s) => s.type === 'human' && s.peerId && !s.isHost).length === 2,
        canControl: mySpectatorRole === 'referee' && Boolean(state.launchers?.includes(this.guestPeerId)), // not with an older host
        library: this.guestLibrary, // what the host's PC can offer
        state,
      };
    }
    return null;
  }

  _broadcastUi(payload) {
    this.uiWs.broadcast(payload);
  }

  _setConnectionPath(label) {
    if (this.connectionPath === label) return;
    this.connectionPath = label;
    if (label) this._lastPath = { label, at: new Date().toISOString() };
    this._broadcastUi({ type: 'connection_path', connectionPath: label });
  }

  /** The in-game line for one tunnel's stats. */
  _showTunnelStats({ path: label, pingMs, recoveredPackets }) {
    if (label) this._setConnectionPath(label);
    if (this.matchStatus.phase !== 'in_game' || this.matchStatus.connection) return;
    const pingTxt = pingMs != null ? `${pingMs}ms` : 'measuring...';
    const recTxt = recoveredPackets > 0 ? ` • ${recoveredPackets} lost pkt recovered` : '';
    this._setMatchStatus('in_game', `In-Game • ${label || 'Direct UDP'} (${pingTxt}${recTxt})`);
  }

  _debugBundle() {
    const config = this.configStore.get();
    let sc2 = 'not found';
    try {
      const { build, exePath } = resolveSc2Version(config.sc2Root || detectSC2Root(), config.sc2Version);
      sc2 = `Base${build} (${exePath})`;
    } catch { /* not installed */ }
    const helper = this.guestHelperStatus;
    const settings = describeProfile(PROJECT_ROOT);
    const tunnels = this.lobbyHost ? [...this.lobbyHost.tunnels.values()] : [this.guestTunnel].filter(Boolean);
    const viewers = this.lobbyHost ? [...this.lobbyHost._viewerPaths.values()] : [this.liveViewer.path].filter(Boolean);
    const now = [
      ...tunnels.map((t) => t.pathLabel || 'connecting'),
      ...viewers.map((p) => `live view: ${p.state === 'ok' ? p.label : p.state}`),
    ].join(', ');
    const last = this._lastPath ? `${this._lastPath.label} at ${this._lastPath.at}` : 'none since the app started';
    const lobbyLink = this.role === 'guest' ? (this.guestWs?.isRelay ? ', joined through the relay' : ', joined directly') : '';
    return buildDebugBundle({
      facts: [
        ['Created', new Date().toISOString()],
        ['App version', APP_VERSION],
        ['Node.js / Windows', `${process.version} / ${os.release()}`],
        ['SC2 build', sc2],
        ['SC2 settings folder', settings.fallbackReason
          ? `normal one, fallbackReason=${settings.fallbackReason}${settings.error ? ` (${settings.error})` : ''}`
          : 'separate (data/sc2-profile)'],
        ['Smart App Control', helper.sacState],
        ['Turn length', describeTurn(this.lobbyHost ? this.lobbyHost.turn?.view() : this.guestLobbyState?.turnInterval)],
        ['Timing', (this.lobbyHost?.timing ?? this.guestTunnel?.timing ?? this.liveViewer.session?.feed.timing)?.describe() ?? 'no match over a connection'],
        ['Memory helper', `${helper.helperState}${helper.error ? ` (${helper.error})` : ''}`],
        ['Role', `${this.role || 'not in a lobby'}${lobbyLink}`],
        ['Connection', now || 'not connected'],
        ['Last connection', last],
        ['Match status', `${this.matchStatus.phase}: ${this.matchStatus.message}`],
      ],
      dataDir: path.join(PROJECT_ROOT, 'data'),
      unlockLogPath: DEFAULT_UNLOCK_LOG_PATH,
    });
  }

  _setMatchStatus(phase, message, extra = {}) {
    this.matchStatus = { phase, message, ...extra };
    console.log(`[SC2 Match] [${phase}] ${message}`);
    this._broadcastUi({ type: 'match_status', matchStatus: this.matchStatus });
    if (phase === 'error') {
      this._broadcastUi({ type: 'toast', level: 'error', message });
    }
  }

  async _handleHttp(req, res) {
    const urlObj = new URL(req.url, `http://127.0.0.1:${UI_PORT}`);
    const pathname = urlObj.pathname;

    if (this._shutdownPromise && pathname !== '/api/shutdown') {
      return this._sendJson(res, 503, { error: 'SC2 LAN Client is shutting down.' });
    }

    if (pathname.startsWith('/api/')) {
      return this._handleApi(req, res, pathname);
    }

    // Serve static files from public/
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(PUBLIC_DIR, rel);
    if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  }

  _readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  _sendJson(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  async _handleApi(req, res, pathname) {
    try {
      if (req.method === 'GET' && pathname === '/api/state') {
        return this._sendJson(res, 200, this._getFullSnapshot());
      }

      if (pathname === '/api/shutdown') {
        if (!isLocalUiRequest(req)) return this._sendJson(res, 403, { error: 'Only the app on this PC can stop the server.' });
        if (req.method !== 'POST') return this._sendJson(res, 405, { error: 'Use POST.' });
        await this.shutdown();
        this._exitAfter(res);
        return this._sendJson(res, 200, { ok: true });
      }

      // From scripts/launch.js, just before it opens the window. The server finds the PID itself.
      if (req.method === 'POST' && pathname === '/api/app-window') {
        if (!isLocalUiRequest(req)) return this._sendJson(res, 403, { error: 'Only the launcher on this PC can do this.' });
        this.appWindow.expect().catch(() => {});
        return this._sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await this._readJsonBody(req);
        const patch = { ...body };
        if (patch.sc2Root !== undefined) {
          const trimmedRoot = String(patch.sc2Root || '').trim();
          patch.sc2Root = trimmedRoot;
          if (trimmedRoot) {
            const versions = listBaseVersions(trimmedRoot);
            if (versions.length) {
              this.configStore.setSc2DetectSource('custom');
              const validVer = patch.sc2Version && versions.some((v) => v.name === patch.sc2Version);
              if (!validVer) {
                const pref = pickPreferredBaseVersion(versions);
                if (pref) patch.sc2Version = pref.name;
              }
            } else {
              this.configStore.setSc2DetectSource(null);
            }
          }
        }
        const updated = this.configStore.update(patch);
        if (patch.directoryUrl !== undefined) {
          this.directory.setUrl(updated.directoryUrl);
        }
        if (patch.relayUrl !== undefined) {
          this.globalRelay.setRelayUrl(updated.relayUrl);
        }
        this._syncOnline();
        this._broadcastUi(this._getFullSnapshot());
        return this._sendJson(res, 200, { ok: true, config: updated });
      }

      if (req.method === 'POST' && pathname === '/api/sc2/detect') {
        const detected = detectSC2Installation();
        if (detected.sc2Root) {
          this.configStore.setSc2DetectSource(detected.source);
          this.configStore.update({
            sc2Root: detected.sc2Root,
            sc2Version: detected.preferredVersion?.name || '',
          });
          this._broadcastUi(this._getFullSnapshot());
          return this._sendJson(res, 200, {
            ok: true,
            found: true,
            sc2Root: detected.sc2Root,
            sc2Version: detected.preferredVersion?.name || '',
            source: detected.source,
            versions: detected.versions,
          });
        }
        this._broadcastUi(this._getFullSnapshot());
        return this._sendJson(res, 200, {
          ok: true,
          found: false,
          error: 'Could not auto-detect StarCraft II on any drive. Use Change Folder to select it manually.',
        });
      }

      if (req.method === 'POST' && pathname === '/api/sc2/browse') {
        const currentRoot = this.configStore.get().sc2Root || '';
        const picked = await browseForFolder(currentRoot);
        if (!picked) {
          return this._sendJson(res, 200, { ok: true, cancelled: true });
        }
        const versions = listBaseVersions(picked);
        if (!versions.length) {
          return this._sendJson(res, 400, {
            ok: false,
            cancelled: false,
            valid: false,
            picked,
            error: `No SC2_x64.exe found in "${picked}\\Versions\\Base*". Select the main StarCraft II folder.`,
          });
        }
        const preferred = pickPreferredBaseVersion(versions);
        this.configStore.setSc2DetectSource('custom');
        this.configStore.update({
          sc2Root: picked,
          sc2Version: preferred?.name || '',
        });
        this._broadcastUi(this._getFullSnapshot());
        return this._sendJson(res, 200, {
          ok: true,
          cancelled: false,
          valid: true,
          sc2Root: picked,
          sc2Version: preferred?.name || '',
          versions,
        });
      }

      if (req.method === 'POST' && pathname === '/api/hotkeys/refresh') {
        this._broadcastUi(this._getFullSnapshot());
        return this._sendJson(res, 200, { ok: true, hotkeys: listHotkeys(PROJECT_ROOT, getProfile(PROJECT_ROOT).docsDir) });
      }

      if (req.method === 'POST' && pathname === '/api/sc2-settings/import') {
        if (!isLocalUiRequest(req)) return this._sendJson(res, 403, { error: 'Only the app on this PC can do this.' });
        // SC2 writes its settings when it closes, which would undo the import.
        if (this._playingHere()) return this._sendJson(res, 409, { error: 'Close StarCraft II first, then import again.' });
        let result;
        try {
          result = importBattleNetSettings(PROJECT_ROOT);
        } catch (err) {
          return this._sendJson(res, 500, { error: `Could not copy the settings: ${err.message}` });
        }
        if (result.status === 'not_found') return this._sendJson(res, 404, { error: 'No Battle.net StarCraft II settings found on this PC.' });
        if (result.status === 'unavailable') {
          return this._sendJson(res, 409, {
            fallbackReason: result.fallbackReason,
            error: `Nothing imported: LAN games already use the normal StarCraft II settings folder (${result.fallbackReason}).`,
          });
        }
        this._broadcastUi(this._getFullSnapshot());
        return this._sendJson(res, 200, { ok: true, hotkeys: result.hotkeys });
      }

      if (req.method === 'POST' && pathname === '/api/lobbies/refresh') {
        if (this._online) {
          await this.globalRelay.requestDiscover();
          await this.directory.pollNow();
        }
        return this._sendJson(res, 200, { ok: true, lobbies: this._getMergedLobbies() });
      }

      if (req.method === 'POST' && pathname === '/api/lobbies/global') {
        const { show } = await this._readJsonBody(req);
        this._showGlobal = show === true;
        this._syncOnline();
        return this._sendJson(res, 200, { ok: true, online: this._online === true });
      }

      if (req.method === 'POST' && pathname === '/api/relay/test') {
        const body = await this._readJsonBody(req);
        const rawUrl = String(body.url !== undefined ? body.url : (this.configStore.get().relayUrl || '')).trim();
        const cleanUrl = rawUrl.replace(/\/+$/, '');
        if (!cleanUrl) {
          return this._sendJson(res, 200, {
            ok: true,
            provider: 'ntfy',
            message: 'Relay URL is empty — using built-in ntfy.sh fallback.',
          });
        }
        if (!/^https?:\/\/[^/\s]+/i.test(cleanUrl)) {
          return this._sendJson(res, 400, {
            ok: false,
            error: 'Relay URL must start with https:// or http://',
          });
        }
        const t0 = Date.now();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 6000);
        try {
          const resp = await fetch(`${cleanUrl}/health`, { signal: ctrl.signal });
          const latencyMs = Math.max(1, Date.now() - t0);
          let data = null;
          try { data = await resp.json(); } catch { data = null; }
          if (!resp.ok || !data?.ok) {
            return this._sendJson(res, 200, {
              ok: false,
              status: resp.status,
              latencyMs,
              error: data?.error || `Health check failed (HTTP ${resp.status})`,
            });
          }
          return this._sendJson(res, 200, {
            ok: true,
            provider: 'cloudflare',
            status: resp.status,
            latencyMs,
            service: data.service || 'sc2-lan-relay',
            version: data.version ?? 1,
            url: cleanUrl,
          });
        } catch (err) {
          return this._sendJson(res, 200, {
            ok: false,
            status: 0,
            latencyMs: Math.max(1, Date.now() - t0),
            error: err?.name === 'AbortError' ? 'Timed out reaching /health (6s)' : (err?.message || 'Network error'),
          });
        } finally {
          clearTimeout(timer);
        }
      }

      if (req.method === 'POST' && pathname === '/api/network/refresh-ip') {
        this.publicIp = await detectPublicIp(4000);
        this._broadcastUi(this._getFullSnapshot());
        return this._sendJson(res, 200, { ok: true, publicIp: this.publicIp });
      }

      if (req.method === 'POST' && pathname === '/api/lobby/host') {
        const body = await this._readJsonBody(req);
        await this._hostLobby(body);
        return this._sendJson(res, 200, { ok: true, room: this._getRoomView() });
      }

      if (req.method === 'POST' && pathname === '/api/lobby/join') {
        const body = await this._readJsonBody(req);
        await this._joinLobby(body);
        return this._sendJson(res, 200, { ok: true, room: this._getRoomView() });
      }

      if (req.method === 'POST' && ['/api/lobby/leave', '/api/match/stop'].includes(pathname) && this.matchRunner?.askToClose()) {
        return this._sendJson(res, 200, { ok: true, confirmInGame: true }); // 'ended' follows once SC2 has closed
      }

      if (req.method === 'POST' && pathname === '/api/lobby/leave') {
        this._leaveLobby();
        return this._sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/lobby/action') {
        const body = await this._readJsonBody(req);
        await this._handleLobbyAction(body);
        return this._sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/lobby/launch') {
        await this._startMatch();
        return this._sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/match/stop') {
        await this._stopMatch();
        return this._sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/match/reapply-unlock') {
        if (!this.matchRunner || !this.matchRunner.running) {
          return this._sendJson(res, 400, { error: 'No active SC2 match process is running.' });
        }
        const result = await this.matchRunner.reapplyGuestUnlock();
        return this._sendJson(res, 200, { ok: true, result });
      }

      if (req.method === 'GET' && pathname === '/api/unlock-log') {
        const logPath = DEFAULT_UNLOCK_LOG_PATH;
        if (!fs.existsSync(logPath)) {
          return this._sendJson(res, 200, {
            ok: true,
            exists: false,
            path: logPath,
            lineCount: 0,
            content: '',
          });
        }
        const raw = fs.readFileSync(logPath, 'utf8');
        const lines = raw.split(/\r?\n/).filter(Boolean);
        const tail = lines.slice(-200).join('\n');
        return this._sendJson(res, 200, {
          ok: true,
          exists: true,
          path: logPath,
          lineCount: lines.length,
          content: tail,
        });
      }

      if (req.method === 'GET' && pathname === '/api/debug-bundle') {
        if (!isLocalUiRequest(req)) return this._sendJson(res, 403, { error: 'Only the app itself can read this.' });
        return this._sendJson(res, 200, { ok: true, content: this._debugBundle() });
      }

      return this._sendJson(res, 404, { error: 'Unknown API endpoint' });
    } catch (err) {
      return this._sendJson(res, 400, { error: err.message || String(err) });
    }
  }

  // --- Lobby Host Flow ---

  async _ensureGuestHelperProbed() {
    if (this.guestHelperStatus?.checked) return this.guestHelperStatus;
    if (!this._guestHelperProbePromise) return this.guestHelperStatus;
    try {
      await Promise.race([
        this._guestHelperProbePromise,
        new Promise((r) => setTimeout(r, 8000)),
      ]);
    } catch { /* ignore */ }
    return this.guestHelperStatus;
  }

  async _hostLobby({ name, mapRelativePath, maxPlayers = 2, realtime = true, hostMode, password = '', observerInterfaceName = '' }) {
    this._leaveLobby();
    await this._ensureGuestHelperProbed();
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) {
      throw new Error('StarCraft II installation not found. Set your SC2 folder in Settings.');
    }
    const maps = listMaps(sc2Root, PROJECT_ROOT);
    const chosenMap = maps.find((m) => m.relativePath === mapRelativePath) || pickDefaultMap(maps);
    const obsMods = listObserverInterfaces(PROJECT_ROOT);
    const chosenMod = observerInterfaceName
      ? obsMods.find((m) => m.name.toLowerCase() === String(observerInterfaceName).toLowerCase()) || null
      : null;
    const versions = listBaseVersions(sc2Root);
    const sc2Version = config.sc2Version || versions[0]?.name || '';

    const mode = normalizeHostMode(hostMode || config.hostMode);
    if (mode === 'public') {
      this._hostsGlobal = true; // until _leaveLobby()
      this._syncOnline();
      if (this._online) await this._findPublicIp(); // LAN mode has not looked for it before
    }
    const localIp = config.preferredIp || '127.0.0.1';
    const resolvedPublicIp = config.customPublicIp || this.publicIp; // may still be unknown
    const advertiseIp = mode === 'public' && resolvedPublicIp ? resolvedPublicIp : localIp;

    const host = new LobbyHost({
      name: name || `${config.playerName}'s Game`,
      hostName: config.playerName || 'Commander',
      hostIp: advertiseIp,
      localIp,
      lobbyPort: config.lobbyPort || 7780,
      baseGamePort: config.baseGamePort || 5677,
      map: chosenMap,
      observerInterface: chosenMod,
      password,
      sc2Version,
      maxPlayers: parseInt(maxPlayers, 10) || 2,
      realtime: realtime !== false,
      hostUnlockBlocked: this.guestHelperStatus?.canRunHelper === false,
      hostHelperStatus: this.guestHelperStatus,
      relayUrl: config.relayUrl || '',
      lanOnly: mode !== 'public',
      mapPort: mode === 'public' ? (port) => this._mapHostPort(port) : null,
    });

    try {
      await host.start();
    } catch (err) {
      this._hostsGlobal = false;
      this._syncOnline();
      throw err;
    }
    this.role = 'host';
    this.lobbyHost = host;

    this._followLobby(host);
    this._announceLobby(host);
  }

  _announceLobby(host) {
    const config = this.configStore.get();
    const { localIp } = host;
    this._advertiseLobby(host, { mode: host.lanOnly ? 'lan' : 'public', localIp, region: config.region || 'Global' });
    this._broadcastUi({ type: 'room_update', room: this._getRoomView() });

    // Automatically forward ports on the host's router via UPnP when hosting globally
    if (!host.lanOnly && localIp && localIp !== '127.0.0.1') {
      this._openPortMapper(localIp);
      autoForwardPorts({
        localIp,
        lobbyPort: host.port,
        baseGamePort: config.baseGamePort || 5677,
        gamePortCount: 10,
      })
        .then((res) => {
          if (this.lobbyHost !== host) return;
          if (res.ok || res.partial) {
            this.upnpState = { service: res.service, mapped: res.mapped };
            host.upnpOk = true;
            host.addChat('SYSTEM', `UPnP: Auto-forwarded ${res.mapped.length} ports on router (${host.port} + 5677-5686). Friends can join directly!`, true);
          } else {
            host.upnpOk = false;
            host.addChat('SYSTEM', `UPnP unavailable (${res.reason}). Zero-Port-Forward Relay + STUN UDP Hole-Punching is active — friends can join from the Global Lobby list without port forwarding!`, true);
          }
        })
        .catch(() => {});
    }
  }

  _followLobby(host) {
    host.on('state', () => {
      this._syncMatchTraffic();
      this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
      this.lobbyMove.check(host);
    });
    host.on('tunnel_stats', (st) => this._showTunnelStats(st));
    host.on('move_message', ({ peerId, msg }) => this.lobbyMove.fromMember(host, peerId, msg));
    host.on('control', ({ peerId, msg }) => {
      if (this.lobbyHost !== host) return;
      try {
        if (msg.action === 'library') host.sendTo(peerId, { type: 'lobby_library', library: this._library() });
        else if (msg.action === 'set_map') {
          this._refereesMap(host, peerId, msg.file).catch((err) => {
            if (!err.silent) host.sendTo(peerId, { type: 'notice', level: 'error', message: err.message });
          });
        }
        else if (CONTROL_ACTIONS.has(msg.action)) this._controlLobby(msg, { remote: true });
      } catch (err) {
        host.sendTo(peerId, { type: 'notice', level: 'error', message: err.message });
      }
    });
    host.on('start_match', ({ peerId }) => {
      if (this.lobbyHost !== host) return;
      this._hostLaunchMatch().catch((err) => host.sendTo(peerId, { type: 'notice', level: 'error', message: err.message }));
    });
  }

  /** What a Referee on another PC can choose from besides their own maps. Names only. */
  _library() {
    const { sc2Root: configured } = this.configStore.get();
    const sc2Root = configured || detectSC2Root();
    return {
      observerInterfaces: listObserverInterfaces(PROJECT_ROOT, sc2Root).map(({ name, source }) => ({ name, source })),
      replays: listReplays(PROJECT_ROOT).map(({ name }) => ({ name })),
    };
  }

  /** The Referee chose one of their own maps. This PC uses its own copy, or gets it from them (LAN lobbies). */
  async _refereesMap(host, peerId, file) {
    const wanted = { fileName: path.basename(String(file?.fileName || '')), sha256: String(file?.sha256 || ''), size: Number(file?.size) };
    if (!/\.SC2Map$/i.test(wanted.fileName) || !wanted.sha256) throw new Error('Selected map not found.');
    if (host.status !== 'waiting') throw new Error('A match is running.');
    const { sc2Root: configured } = this.configStore.get();
    const sc2Root = configured || detectSC2Root();
    const own = () => findFileByHash(listMaps(sc2Root, PROJECT_ROOT), wanted);
    let { file: found, status } = own();
    if (!found) {
      if (!host.lanOnly) { // no files are sent; everyone, this PC too, has to have the map
        if (!/^[0-9a-f]{16,64}$/.test(wanted.sha256)) throw new Error('Selected map not found.');
        host.setMap({ ...wanted, name: path.parse(wanted.fileName).name, hostStatus: status });
        return;
      }
      const { ticket, data } = host.expectUpload(wanted);
      host.sendTo(peerId, { type: 'lobby_upload', ticket, sha256: wanted.sha256 });
      const bytes = await data;
      if (this.lobbyHost !== host || host.status !== 'waiting' || !host._isAdmin(peerId)) return;
      const dir = path.join(sc2Root || PROJECT_ROOT, sc2Root ? 'Maps' : 'maps', 'SC2LAN');
      fs.mkdirSync(dir, { recursive: true });
      let target = path.join(dir, wanted.fileName);
      // Another map with this name stays as it is
      if (fs.existsSync(target)) target = path.join(dir, `${path.parse(wanted.fileName).name} ${wanted.sha256.slice(0, 8)}.SC2Map`);
      fs.writeFileSync(target, bytes);
      found = own().file || { name: path.parse(target).name, fileName: path.basename(target), relativePath: `SC2LAN/${path.basename(target)}`, fullPath: target };
    }
    host.setMap(found);
  }

  /** Check again on the host's PC, for a map the Referee chose and this PC did not have. */
  _recheckMap() {
    const { map } = this.lobbyHost;
    if (!map?.hostStatus) return;
    const { sc2Root } = this.configStore.get();
    const { file, status } = findFileByHash(listMaps(sc2Root || detectSC2Root(), PROJECT_ROOT), map);
    if (file) this.lobbyHost.setMap(file);
    else if (status !== map.hostStatus) this.lobbyHost.setMap({ ...map, hostStatus: status });
  }

  /** On the Referee's PC: the lobby host does not have the map just chosen here. */
  async _sendMap({ ticket, sha256 }) {
    if (!this.guestRemoteBaseUrl || this._chosenMap?.sha256 !== sha256) return;
    const res = await fetch(`${this.guestRemoteBaseUrl}/upload`, {
      method: 'PUT', headers: { 'X-Ticket': ticket }, body: fs.readFileSync(this._chosenMap.fullPath), signal: AbortSignal.timeout(60000),
    });
    if (!res.ok && res.status !== 409) throw new Error(`HTTP ${res.status}`);
  }

  /** The Launch button. Only the Referee has it, or the lobby host if there is none. */
  async _startMatch() {
    if (this.role === 'guest') {
      if (!this.guestLobbyState?.launchers?.includes(this.guestPeerId)) throw new Error('Only the Referee or the lobby host can start the match.');
      this._sendToHost({ type: 'start_match' });
      return;
    }
    if (this.lobbyHost && !this.lobbyHost.mayLaunch('host')) throw new Error('Only the Referee can start the match.');
    await this._hostLaunchMatch();
  }

  // --- Moving a lobby to Player 1's PC, see src/net/lobbyMove.js ---

  /** On Player 1's PC: the lobby as it was, on this PC's own files, not open to anyone else yet. */
  async openMovedLobby(snapshot) {
    if (this.role !== 'guest' || this.matchRunner?.running || this.liveViewer.active) throw new Error('a match is still open');
    const isGlobal = this.guestLobbyState.lanOnly === false;
    if (isGlobal && !this.mayHostGlobal) throw new Error('this has not been agreed to');
    if (isGlobal) await inTime(this._findPublicIp(), PUBLIC_IP_WAIT_MS);
    const config = this.configStore.get();
    const localIp = config.preferredIp || '127.0.0.1';
    const own = (meta, fullPath, what) => {
      if (!meta) return null;
      if (!fullPath) throw new Error(`it does not have the ${what}`);
      return { name: meta.name, fileName: path.basename(String(meta.fileName)), relativePath: `SC2LAN/${path.basename(String(meta.fileName))}`, fullPath };
    };
    // As this PC lists it, so that the map picker shows it as chosen
    const listed = findFileByHash(listMaps(config.sc2Root || detectSC2Root(), PROJECT_ROOT), snapshot.map).file;
    const host = new LobbyHost({
      name: snapshot.name,
      hostName: config.playerName || 'Commander',
      hostIp: (isGlobal && (config.customPublicIp || this.publicIp)) || localIp,
      localIp,
      lobbyPort: config.lobbyPort || 7780,
      baseGamePort: config.baseGamePort || 5677,
      map: listed || own(snapshot.map, this.guestSyncedMapPath, 'map'),
      observerInterface: own(snapshot.mod, this.guestSyncedModPath, 'observer interface'),
      sc2Version: config.sc2Version || listBaseVersions(config.sc2Root || detectSC2Root())[0]?.name || '',
      maxPlayers: snapshot.slots.length,
      realtime: snapshot.realtime,
      hostUnlockBlocked: this.guestHelperStatus?.canRunHelper === false,
      hostHelperStatus: this.guestHelperStatus,
      relayUrl: config.relayUrl || '',
      lanOnly: !isGlobal,
      mapPort: isGlobal ? (port) => this._mapHostPort(port) : null,
    });
    if (host.map.sha256 !== snapshot.map.sha256) throw new Error('its map is a different version');
    if (snapshot.resume) host.setResume({ ...snapshot.resume, ...own(snapshot.resume, this.guestSyncedReplayPath, 'replay') });
    host.takeOver(snapshot);
    await host.start();
    host.chat = [...snapshot.chat].slice(-90);
    if (isGlobal && !(await inTime(host.relayHost.opened.then(() => true), RELAY_OPEN_MS))) {
      host.close();
      throw new Error('it cannot reach the relay');
    }
    return host;
  }

  /** On Player 1's PC: everyone is connected to the new lobby. */
  becomeLobbyHost(host) {
    const old = this.guestWs;
    old.left = true;
    setTimeout(() => { try { old.close(); } catch { /* ignore */ } }, 2000).unref?.(); // the old host closes it first
    this._forgetGuestLobby();
    this.role = 'host';
    this.lobbyHost = host;
    this._followLobby(host);
    this._hostsGlobal = !host.lanOnly;
    this._syncOnline();
    this._announceLobby(host);
    host._addSystemChat(`The lobby moved to ${host.hostName}'s PC, so that the players are connected directly.`);
    host._broadcastState();
  }

  /** On the PC that hosted the lobby until now. Everyone has been told to switch. */
  leaveMovedLobby(host) {
    this._stopAdvertisingLobby(host);
    this.lobbyHost = null;
    host.close();
    if (this.upnpState) {
      const { service, mapped } = this.upnpState;
      this.upnpState = null;
      removeForwardedPorts(service, mapped);
    }
    this.globalPublishStatus = null;
    this._broadcastUi({ type: 'global_publish_status', status: null });
    this._hostsGlobal = false;
    this._syncOnline();
  }

  /** The lobby moved. Its last match is over on every PC, or it would not have. */
  _forgetGuestLobby() {
    this._stopGuestTunnels();
    this._guestTurn = null; // else leaving the new lobby could abort a match that is not from this launch
    clearInterval(this.guestPingTimer);
    this.guestPingTimer = null;
    this._heardFromHost();
    this.guestWs = null;
    this.guestPeerId = null;
    this.guestSlotIndex = null;
    this.guestSpectatorRole = null;
    this.guestLobbyState = null;
    this.guestRemoteBaseUrl = null;
    this.guestSyncedMapPath = null;
    this.guestSyncedModPath = null;
    this.guestSyncedReplayPath = null;
    this.guestPingMs = null;
    this.guestLibrary = null;
    this.mayHostGlobal = false;
  }

  /** Joins a lobby next to the present one. adoptGuestLobby() makes it the present one. */
  connectHeld({ ip, port, room }, ticket, timeoutMs) {
    const config = this.configStore.get();
    return this._connectGuestTransport(() => {
      if (room) return new RelayLobbyClient(room, { relayUrl: config.relayUrl || '' });
      const ws = new WebSocket(`ws://${ip}:${port}`);
      ws.binaryType = 'arraybuffer';
      return ws;
    }, config, timeoutMs, ip || 'relay', port || 0, { ticket, hold: true });
  }

  adoptGuestLobby(ws, { ip, port, room }) {
    const old = this.guestWs;
    if (old) {
      old.left = true;
      try { old.close(); } catch { /* ignore */ }
    }
    this._forgetGuestLobby();
    if (ws.readyState !== 1) {
      this._broadcastUi({ type: 'toast', level: 'warn', message: "Lost the connection to Player 1's PC." });
      this._leaveLobby();
      return;
    }
    this.guestRemoteBaseUrl = room ? null : `http://${ip}:${port}`;
    const { held } = ws;
    ws.held = null;
    this._enterGuestLobby(ws, held, this.configStore.get());
  }

  _enterGuestLobby(ws, msg, config) {
    this.role = 'guest';
    this.guestWs = ws;
    this.guestPeerId = msg.peerId;
    this.guestSlotIndex = msg.slotIndex ?? null;
    this.guestSpectatorRole = msg.spectatorRole || null;
    this._setGuestLobbyState(ws, msg.state);
    this.guestPingMs = null;
    this._startGuestLobbyPing(ws);
    if (!msg.state.lanOnly && config.preferredIp && config.preferredIp !== '127.0.0.1') this._openPortMapper(config.preferredIp);
    this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
    this._syncGuestFiles();
  }

  _openPortMapper(localIp) {
    if (this.portMapper) return; // from before the lobby moved
    this.portMapper = new PortMapper({ localIp });
    this.portMapper.warmUp();
  }

  /** The lobby's own port forwarding may cover this one already; the guest knows that address. */
  async _mapHostPort(port) {
    if (this.upnpState?.mapped.some((m) => m.protocol === 'UDP' && m.port === port)) return null;
    return this.portMapper?.map(port) ?? null;
  }

  /** LAN-only lobbies are announced by UDP broadcast alone: nothing about them leaves the local network. */
  _advertiseLobby(host, { mode, localIp, region }) {
    this.discovery.advertise(() => ({ ...host.getSummary(), hostIp: localIp, hostMode: mode }));
    if (host.lanOnly) return;
    const list = () => {
      this.directory.advertise(() => ({ ...host.getSummary(), region }));
      this.globalRelay.advertise(() => ({
        ...host.getSummary(),
        hostMode: mode,
        relayMode: host.upnpOk === false,
        region,
      }));
    };
    this._globalListing = { host, listed: true, list, removal: [] };
    list();
  }

  /**
   * No Global list traffic from launch until the lobby waits again: the hosted lobby is taken off
   * the lists, and this PC stops reading them. LAN discovery goes on. Safe to call at any time.
   */
  _syncMatchTraffic() {
    const running = matchRunning(this.role === 'host' ? this.lobbyHost : this.guestLobbyState);
    this.globalRelay.setPaused(running);
    this.directory.setPaused(running);
    const listing = this._globalListing;
    if (!listing || listing.host !== this.lobbyHost || listing.listed !== running) return;
    listing.listed = !running;
    if (running) {
      listing.removal = [this.directory.stopAdvertising(listing.host.id), this.globalRelay.stopAdvertising(listing.host.id)];
      this.globalPublishStatus = null;
      this._broadcastUi({ type: 'global_publish_status', status: null });
    } else {
      listing.list();
    }
  }

  /** @returns {Promise[]} the removals still under way */
  _stopAdvertisingLobby(host) {
    this.discovery.stopAdvertising(host.id);
    if (host.lanOnly) return []; // never listed, so do not send its id for removal either
    const listing = this._globalListing;
    this._globalListing = null;
    if (listing?.host === host && !listing.listed) return listing.removal; // off the lists since the launch
    return [this.directory.stopAdvertising(host.id), this.globalRelay.stopAdvertising(host.id)];
  }

  // --- Lobby Guest Flow ---

  /**
   * Does a join request point at the lobby this app hosts? An ID decides by itself, because another
   * PC may advertise the same address. Without one: an address of this PC plus the lobby's own port,
   * so a second app instance here (always on another port) can still be joined.
   */
  _isOwnLobby({ ip, port, lobbyId }) {
    const host = this.role === 'host' ? this.lobbyHost : null;
    if (!host) return false;
    if (lobbyId) return lobbyId === host.id;
    if (!ip || port !== host.port) return false;
    const address = ip.toLowerCase();
    return address === 'localhost' || address.startsWith('127.')
      || address === host.localIp || address === host.hostIp
      || Object.values(os.networkInterfaces()).flat().some((a) => a.address === address);
  }

  async _joinLobby({ hostIp, lobbyPort, lobbyId, password = '', preferRole = '' }) {
    const ip = String(hostIp || '').trim();
    const port = parseInt(lobbyPort, 10);
    // Before leaving: _leaveLobby() would close the very lobby this request is for
    if (this._isOwnLobby({ ip, port, lobbyId: String(lobbyId || '').trim() })) {
      throw new Error('You are already hosting this lobby.');
    }
    this._leaveLobby();
    await this._ensureGuestHelperProbed();

    // Resolve lobbyId from discovered lobbies if caller only passed IP + port
    let resolvedLobbyId = lobbyId ? String(lobbyId).trim() : '';
    if (!resolvedLobbyId && ip && port) {
      const matched = this._getMergedLobbies().find(
        (l) => l.hostIp === ip && Number(l.lobbyPort) === port
      );
      if (matched?.id) resolvedLobbyId = matched.id;
    }
    // A LAN-only host has no relay room to fall back to
    const lanOnly = this.discovery.getLobbies().some((l) => l.id === resolvedLobbyId && l.hostMode === 'lan');
    if (lanOnly && ip && port) resolvedLobbyId = '';

    if ((!ip || !port) && !resolvedLobbyId) {
      throw new Error('Host IP and port are required.');
    }

    const config = this.configStore.get();
    this.guestRemoteBaseUrl = ip && port ? `http://${ip}:${port}` : null;
    const joinOpts = { password: String(password || ''), preferRole: String(preferRole || '') };

    // 1. Try direct WebSocket connection first (fast 3s timeout if relay fallback is available)
    if (ip && port) {
      const directTimeout = resolvedLobbyId ? 3000 : 8000;
      try {
        await this._connectGuestTransport(() => {
          const ws = new WebSocket(`ws://${ip}:${port}`);
          ws.binaryType = 'arraybuffer';
          return ws;
        }, config, directTimeout, ip, port, joinOpts);
        return;
      } catch (directErr) {
        if (!resolvedLobbyId || directErr.isAuthError) {
          throw directErr;
        }
        // Direct port blocked by host router/CGNAT — fall back seamlessly to Zero-Port-Forward Relay!
        console.log(`[SC2 LAN] Direct join to ${ip}:${port} failed; falling back to Zero-Port-Forward Relay (${resolvedLobbyId})...`);
      }
    }

    // 2. Zero-Port-Forward Relay fallback (Cloudflare Worker /ws/room when relayUrl is set, else ntfy.sh)
    await this._connectGuestTransport(
      () => new RelayLobbyClient(resolvedLobbyId, { relayUrl: config.relayUrl || '' }),
      config,
      10000,
      ip || 'relay',
      port || 0,
      joinOpts
    );
    this._broadcastUi({
      type: 'toast',
      level: 'info',
      message: 'Connected via Zero-Port-Forward Relay + UDP Hole-Punching!',
    });
  }

  _connectGuestTransport(createSocketFn, config, timeoutMs, ip, port, joinOpts = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = createSocketFn();
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`Timed out connecting to ${ip}:${port} — host's router/CGNAT or firewall is blocking port ${port}.`));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({
          type: 'hello',
          name: config.playerName || 'Guest',
          race: config.defaultRace || 'Random',
          password: joinOpts.password || '',
          preferRole: joinOpts.preferRole || '',
          ticket: joinOpts.ticket,
          lobbyMove: LOBBY_MOVE_PROTOCOL,
          hasMap: false,
          turnScaling: TURN_PROTOCOL,
          nativeObserver: NATIVE_OBSERVER_PROTOCOL,
          viewerStream: VIEWER_STREAM_PROTOCOL,
          tellsClosed: true, // sends sc2_closed after a match
          leadObserver: LEAD_OBSERVER_PROTOCOL,
          resume: RESUME_PROTOCOL,
          resumeViewer: RESUME_VIEWER_PROTOCOL,
          relayResume: RELAY_RESUME_PROTOCOL,
          guestHelperStatus: this.guestHelperStatus,
          guestUnlockBlocked: this.guestHelperStatus?.canRunHelper === false,
        }));
      });

      ws.addEventListener('message', async (ev) => {
        if (ws.left) return; // the lobby moved to another PC
        if (this.guestWs === ws) this._heardFromHost();
        if (ev.data instanceof ArrayBuffer || Buffer.isBuffer(ev.data)) {
          const bytes = Buffer.from(ev.data);
          const stream = streamBytes(bytes);
          if (stream) {
            if (this.guestWs === ws) this.liveViewer.receive(stream);
            return;
          }
          const frame = decodeBinaryTcpFrame(bytes);
          if (frame && this.guestTunnel) {
            this.guestTunnel.handleBinaryTcpData(frame.connId, frame.data);
          }
          return;
        }

        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }

        if (joinOpts.hold && !settled && msg.type === 'lobby_closed') { // the move was given up meanwhile
          settled = true;
          clearTimeout(timer);
          reject(new Error('The lobby was not moved.'));
          return;
        }
        if (ws.held) { // joined, but still in the other lobby
          if (msg.type === 'state') ws.held.state = msg.state;
          else if (msg.type === 'lobby_move_open') this.lobbyMove.opened(ws, msg.id);
          else if (msg.type === 'chat_message') ws.held.state.chat = [...(ws.held.state.chat || []), msg.entry];
          return;
        }

        if (joinOpts.hold && this.guestWs !== ws && !['welcome', 'auth_error', 'error'].includes(msg.type)) return; // came before the welcome

        if (msg.type && msg.type.startsWith('tunnel_')) {
          if (this.guestTunnel) {
            this.guestTunnel.handleMessage(msg);
          } else {
            this.guestPendingTunnelMsgs.push(msg);
          }
          return;
        }

        if (msg.type === 'lobby_pong' && typeof msg.ts === 'number') {
          const rtt = Math.max(1, Date.now() - msg.ts);
          this.guestPingMs = this.guestPingMs === null ? rtt : Math.round(this.guestPingMs * 0.6 + rtt * 0.4);
          if (ws.readyState === 1 && !relayIsQuiet(ws, this.guestLobbyState)) {
            ws.send(JSON.stringify({ type: 'ping_report', pingMs: this.guestPingMs }));
          }
          return;
        }

        if (msg.type === 'welcome') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (joinOpts.hold) ws.held = msg;
          else this._enterGuestLobby(ws, msg, config);
          resolve(ws);
        } else if (msg.type === 'state') {
          const prevSha = this.guestLobbyState?.map?.sha256;
          const prevModSha = this.guestLobbyState?.observerInterface?.sha256;
          const prevReplaySha = this.guestLobbyState?.resume?.sha256;
          this._setGuestLobbyState(ws, msg.state);
          this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
          this._syncGuestFiles({
            map: Boolean(msg.state.map && msg.state.map.sha256 !== prevSha),
            mod: Boolean(msg.state.observerInterface && msg.state.observerInterface.sha256 !== prevModSha),
            replay: Boolean(msg.state.resume && msg.state.resume.sha256 !== prevReplaySha),
          });
        } else if (msg.type === 'auth_error') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const err = new Error(msg.message || 'Incorrect lobby password.');
            err.isAuthError = true;
            reject(err);
          }
        } else if (msg.type === 'chat_message') {
          if (this.guestLobbyState) {
            this.guestLobbyState.chat = [...(this.guestLobbyState.chat || []), msg.entry];
            this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
          }
        } else if (msg.type === 'lobby_upload') {
          this._sendMap(msg).catch((err) => this._broadcastUi({ type: 'toast', level: 'error', message: `Could not send the map: ${err.message}` }));
        } else if (msg.type === 'lobby_library') {
          this.guestLibrary = msg.library;
          this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
        } else if (msg.type === 'notice') {
          this._broadcastUi({ type: 'toast', level: msg.level === 'error' ? 'error' : 'info', message: String(msg.message).slice(0, 300) });
        } else if (msg.type?.startsWith('lobby_move_')) {
          this.lobbyMove.fromHost(ws, msg);
        } else if (msg.type === 'turn_propose') {
          this._guestAnswerTurnProposal(msg);
        } else if (msg.type === 'turn_commit') {
          this._guestCommitTurn(msg);
        } else if (msg.type === 'launch_abort') {
          this._guestAbortLaunch(msg);
        } else if (msg.type === 'resume_call') {
          this._guestResumeCall(msg);
        } else if (msg.type === 'resume_abort') {
          this._guestAbortLaunch(msg);
        } else if (msg.type === 'observer_path') {
          this.liveViewer.openPath(msg);
        } else if (msg.type === 'observer_signal') {
          this.liveViewer.signal(msg.m);
        } else if (msg.type === 'observer_launch') {
          this._watchLive(msg);
        } else if (msg.type === 'resume_mark') {
          this.liveViewer.mark(msg);
        } else if (msg.type === 'observer_steer') {
          this.liveViewer.steer(msg);
        } else if (msg.type === 'observer_stop') {
          this.liveViewer.stopped(msg);
        } else if (msg.type === 'launch_prepare') {
          this.liveViewer.leave('A new match is starting');
          this._closeOldSc2(); // starting SC2 waits for it, the next messages must not
          this._stopGuestTunnels();
          this._setConnectionPath(null);
          this._guestTurn = { launchId: msg.launchId, prepareMsg: null, turnMs: DEFAULT_TURN_MS, aborted: false, native: null };
          this._setMatchStatus('preparing', `Host is ${msg.resume ? 'resuming the replay on' : 'launching'} ${msg.map.name}...`);
          // Pre-warm Direct UDP hole-punching while Host creates the game!
          if (msg.useTunnel && msg.portConfig) {
            this._ensureGuestTunnel(msg).catch(() => {});
          }
          if (msg.resume) { // the lobby host leads through every step from here on
            this._guestTurn.prepareMsg = msg;
            return;
          }
          if (msg.negotiateTurn) {
            // SC2 starts on this PC only after the lobby host has sent the final turn length.
            this._guestTurn.prepareMsg = msg;
            this._guestReportRtt(msg).catch(() => {});
            await this._syncGuestMap(msg.map).catch(() => {});
            return;
          }
          await this._syncGuestMap(msg.map).catch(() => {});
          // Decoupled SC2 Match Host: if this remote peer is assigned sc2Role === 'host'
          // (due to SAC Auto-Swap OR being placed in Player 1), run RequestCreateGame here!
          if (msg.sc2Role === 'host' || msg.swapSc2Host) {
            this._guestLaunchAsSc2Host(msg).catch((err) => {
              if (!err.outdated) this._setMatchStatus('error', err.message || 'Failed to launch SC2 as match host');
            });
          }
        } else if (msg.type === 'launch_join') {
          this._guestLaunchMatch(msg).catch((err) => this._guestLaunchFailed(msg, err, 'Failed to join match'));
        } else if (msg.type === 'kicked' || msg.type === 'lobby_closed') {
          this._broadcastUi({ type: 'toast', level: 'warn', message: msg.message || 'Disconnected from lobby.' });
          this._leaveLobby({ keepWatching: msg.type === 'lobby_closed' });
        } else if (msg.type === 'error') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(msg.message || 'Failed to join lobby'));
          }
        }
      });

      ws.addEventListener('uncertain', () => this._expectHost(ws)); // RelayLobbyClient only

      ws.addEventListener('close', () => {
        if (this.guestWs === ws) {
          this._leaveLobby({ keepWatching: true });
        }
      });

      ws.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Could not reach ${ip}:${port} — host's router/CGNAT or firewall is blocking port ${port}.`));
      });
    });
  }

  _setGuestLobbyState(ws, state) {
    const before = this.guestLobbyState;
    this.guestLobbyState = state;
    // A Referee needs the host's lists; after a match there are new replays
    const inCharge = (s) => Boolean(s?.launchers?.includes(this.guestPeerId));
    if (inCharge(state) && (!inCharge(before) || (state.status === 'waiting' && before.status !== 'waiting'))) {
      ws.send(JSON.stringify({ type: 'lobby_control', action: 'library' }));
    }
    // From the first launch on, a lost relay connection must not end anything by itself.
    if (ws.isRelay && matchRunning(state)) ws.persistent = true;
    this._syncMatchTraffic();
  }

  _heardFromHost() {
    clearTimeout(this._hostSilenceTimer);
    this._hostSilenceTimer = null;
  }

  /**
   * Leaves the relayed lobby unless the host is heard from in time. A match on this PC goes on
   * either way, over direct UDP; when it ends, _askHost() checks again.
   */
  _expectHost(ws) {
    if (this.guestWs !== ws || !ws.persistent || this._hostSilenceTimer) return;
    this._hostSilenceTimer = setTimeout(() => {
      this._hostSilenceTimer = null;
      if (this.guestWs !== ws || this._playingHere()) return;
      this._broadcastUi({ type: 'toast', level: 'warn', message: 'Lost the connection to the lobby host.' });
      this._leaveLobby({ keepWatching: true });
    }, HOST_SILENCE_MS);
    this._hostSilenceTimer.unref?.();
  }

  _playingHere() {
    return Boolean(this.matchRunner?.running || this.liveViewer.active);
  }

  /** The match is over here but not in the lobby: finds out whether the relay connection still works. */
  _askHost() {
    if (relayIsQuiet(this.guestWs, this.guestLobbyState) && this.guestWs.persistent) this.guestWs.probe();
  }

  _sendToHost(msg) {
    if (this.guestWs?.readyState === 1) this.guestWs.send(JSON.stringify(msg));
  }

  /** Gets the lobby's files ready: LAN lobbies download what is missing, Global ones only check. */
  _syncGuestFiles({ map = true, mod = true, replay = true } = {}) {
    const state = this.guestLobbyState;
    if (replay) this._syncGuestReplay(state.resume).catch((err) => console.warn(`[SC2 LAN Client] Could not get the replay: ${err.message}`));
    if (!map && !mod) return;
    if (this._checksOwnFiles()) {
      try {
        this._checkGuestFiles(state);
      } catch (err) {
        console.warn(`[SC2 LAN Client] Could not check the map files: ${err.message}`);
      }
      return;
    }
    if (map) this._syncGuestMap(state.map).catch(() => {});
    if (mod) this._syncGuestInterface(state.observerInterface).catch(() => {});
  }

  /** Global lobbies never send files. A host with an older app version does not say which kind it is. */
  _checksOwnFiles() {
    return this.guestLobbyState?.lanOnly === false;
  }

  /** Global lobby: compares this PC's files with the host's hashes and tells the host the result. */
  _checkGuestFiles({ map, observerInterface }) {
    const { sc2Root: configured } = this.configStore.get();
    const sc2Root = configured || detectSC2Root();
    // Without a hash from the host there is nothing to compare, and the host blocks the launch itself.
    const check = (wanted, list) => (wanted?.sha256 ? findFileByHash(list(), wanted) : { status: wanted ? null : 'ok', file: null });
    const mapCheck = check(map, () => listMapFiles(sc2Root, PROJECT_ROOT));
    const modCheck = check(observerInterface, () => listObserverInterfaceFiles(PROJECT_ROOT, sc2Root));
    this.guestSyncedMapPath = mapCheck.file ? this._stageMap(mapCheck.file.fullPath, map.fileName, sc2Root) : null;
    this.guestSyncedModPath = modCheck.file?.fullPath || null;
    this._sendToHost({
      type: 'files_checked',
      map: mapCheck.status,
      mod: modCheck.status,
      mapSha256: map?.sha256 || '',
      modSha256: observerInterface?.sha256 || '',
    });
  }

  /** Copies a map to where SC2 looks for it. Returns the path to use. */
  _stageMap(sourcePath, fileName, sc2Root) {
    if (!sc2Root) return sourcePath;
    const stagePath = path.join(sc2Root, 'Maps', 'SC2LAN', path.basename(fileName));
    try {
      fs.mkdirSync(path.dirname(stagePath), { recursive: true });
      if (path.resolve(sourcePath).toLowerCase() !== path.resolve(stagePath).toLowerCase()) {
        fs.copyFileSync(sourcePath, stagePath);
      }
      return stagePath;
    } catch {
      return sourcePath;
    }
  }

  /** The map for a launch. Never starts SC2 with a file that is not the host's. */
  async _guestMapPath(mapMeta) {
    const mapPath = this.guestSyncedMapPath || (await this._syncGuestMap(mapMeta));
    if (!mapPath) throw new Error(`${mapMeta.fileName} is not on this PC, or it is a different version`);
    return mapPath;
  }

  async _syncGuestMap(mapMeta) {
    if (!mapMeta || !mapMeta.fileName) return null;
    if (this._checksOwnFiles()) {
      this._checkGuestFiles({ map: mapMeta, observerInterface: this.guestLobbyState.observerInterface });
      return this.guestSyncedMapPath;
    }
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) return null;

    const safeFileName = path.basename(mapMeta.fileName);
    const sc2StageDir = path.join(sc2Root, 'Maps', 'SC2LAN');
    const sc2StagePath = path.join(sc2StageDir, safeFileName);

    // 1. Use an identical local copy, whatever its name
    const { file } = findFileByHash(listMapFiles(sc2Root, PROJECT_ROOT), mapMeta);
    if (file) {
      this.guestSyncedMapPath = this._stageMap(file.fullPath, safeFileName, sc2Root);
      this._sendToHost({ type: 'map_synced' });
      return this.guestSyncedMapPath;
    }

    // 2. LAN lobby: download it from the host, directly
    if (!this.guestRemoteBaseUrl || this.guestWs?.isRelay) return null;
    const fallbackDir = path.join(PROJECT_ROOT, 'maps', 'SC2LAN');
    let destPath = sc2StagePath;
    try {
      if (!fs.existsSync(sc2StageDir)) fs.mkdirSync(sc2StageDir, { recursive: true });
    } catch {
      if (!fs.existsSync(fallbackDir)) fs.mkdirSync(fallbackDir, { recursive: true });
      destPath = path.join(fallbackDir, safeFileName);
    }

    this._setMatchStatus('syncing', `Downloading map ${safeFileName}...`);
    const resp = await fetch(`${this.guestRemoteBaseUrl}/map`);
    if (!resp.ok) {
      throw new Error(`Failed to download map (${resp.status})`);
    }
    const arrayBuf = await resp.arrayBuffer();
    fs.writeFileSync(destPath, Buffer.from(arrayBuf));
    this.guestSyncedMapPath = destPath;
    this._setMatchStatus('idle', `Map synced: ${safeFileName}`);

    this._sendToHost({ type: 'map_synced' });
    return destPath;
  }

  /** The replay to resume: a copy on this PC, whatever its name, or in LAN lobbies the host's. */
  async _syncGuestReplay(meta) {
    this.guestSyncedReplayPath = null;
    if (!/^[0-9a-f]{16}$/.test(meta?.sha256 || '')) return; // it becomes part of a file name
    const own = listReplays(PROJECT_ROOT).map((r) => ({ ...r, fileName: r.name }));
    let { status, file } = findFileByHash(own, meta);
    if (!file && !this._checksOwnFiles() && this.guestRemoteBaseUrl && !this.guestWs?.isRelay) {
      const resp = await fetch(`${this.guestRemoteBaseUrl}/replay`, { signal: AbortSignal.timeout(30000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = Buffer.from(await resp.arrayBuffer());
      if (!crypto.createHash('sha256').update(data).digest('hex').startsWith(meta.sha256)) throw new Error('it arrived with other contents');
      const fullPath = path.join(getReplaysDir(PROJECT_ROOT), `resume-${meta.sha256}.SC2Replay`);
      fs.writeFileSync(fullPath, data);
      [status, file] = ['ok', { fullPath }];
    }
    if (this.guestLobbyState?.resume?.sha256 !== meta.sha256) return; // another one was chosen meanwhile
    this.guestSyncedReplayPath = file?.fullPath || null;
    this._sendToHost({ type: 'files_checked', replay: status, replaySha256: meta.sha256 });
  }

  _startGuestLobbyPing(ws) {
    if (this.guestPingTimer) {
      clearInterval(this.guestPingTimer);
      this.guestPingTimer = null;
    }
    const sendPing = () => {
      if (this.guestWs !== ws || ws.readyState !== 1) return;
      if (relayIsQuiet(ws, this.guestLobbyState)) return;
      // Over a direct connection, only pause lobby WS pings when Direct UDP tunnel is actively measuring live in-game RTT
      if (this.guestLobbyState?.status === 'in_game' && this.guestTunnel?.directUdpReady) return;
      try {
        ws.send(JSON.stringify({ type: 'lobby_ping', ts: Date.now() }));
      } catch { /* ignore */ }
      if (ws.persistent) this._expectHost(ws);
    };
    sendPing();
    this.guestPingTimer = setInterval(sendPing, ws.isRelay ? RELAY_LOBBY_PING_MS : LOBBY_PING_MS);
  }

  async _syncGuestInterface(modMeta) {
    if (!modMeta || !modMeta.fileName) return null;
    const safeFileName = path.basename(modMeta.fileName);

    if (this._checksOwnFiles()) {
      this._checkGuestFiles({ map: this.guestLobbyState.map, observerInterface: modMeta });
      return this.guestSyncedModPath;
    }

    // 1. Use an identical local copy, whatever its name
    const sc2Root = this.configStore.get().sc2Root || detectSC2Root();
    const { file } = findFileByHash(listObserverInterfaceFiles(PROJECT_ROOT, sc2Root), modMeta);
    if (file) {
      this.guestSyncedModPath = file.fullPath;
      this._sendToHost({ type: 'interface_synced' });
      return file.fullPath;
    }

    // 2. LAN lobby: download it from the host, directly
    if (!this.guestRemoteBaseUrl || this.guestWs?.isRelay) return null;
    const destPath = path.join(getInterfacesDir(PROJECT_ROOT), safeFileName);

    const resp = await fetch(`${this.guestRemoteBaseUrl}/interface`);
    if (!resp.ok) return null;
    const arrayBuf = await resp.arrayBuffer();
    fs.writeFileSync(destPath, Buffer.from(arrayBuf));
    this.guestSyncedModPath = destPath;
    this._sendToHost({ type: 'interface_synced' });
    return destPath;
  }

  /**
   * Leaves at once. The returned promise never rejects; it settles when lists and router are cleaned up too.
   * `keepWatching`: the lobby is gone, but a live view here still plays what it has received.
   * `dropped`: a relayed host sees a lost connection, not a guest who left.
   */
  _leaveLobby({ keepWatching = false, dropped = false } = {}) {
    const cleanup = [];
    this.lobbyMove.reset();
    if (keepWatching) this.liveViewer.disconnected();
    else this.liveViewer.close();
    if (this.matchRunner?.live === false) { // a ResumePlayer: needs the lobby until its match is live
      const player = this.matchRunner;
      this.matchRunner = null;
      cleanup.push(player.stop());
      this._setMatchStatus('idle', 'Launch stopped');
    }
    // Without the lobby host nobody can confirm that both PCs use the same turn length.
    if (isScaledTurn(this._guestTurn?.turnMs) && this.guestLobbyState?.turnInterval?.phase !== 'verified') {
      this._guestAbortLaunch({ launchId: this._guestTurn.launchId, reason: 'Lost the lobby connection during launch' });
    }
    this._guestTurn = null;
    this._heardFromHost(); // stops waiting for it
    if (this.guestPingTimer) {
      clearInterval(this.guestPingTimer);
      this.guestPingTimer = null;
    }
    if (this.role === 'host' && this.lobbyHost) {
      cleanup.push(...this._stopAdvertisingLobby(this.lobbyHost));
      cleanup.push(this.lobbyHost.close());
      this.lobbyHost = null;
    }
    if (this.upnpState) {
      const { service, mapped } = this.upnpState;
      this.upnpState = null;
      cleanup.push(removeForwardedPorts(service, mapped));
    }
    this._stopGuestTunnels();
    if (this.portMapper) cleanup.push(this.portMapper.close());
    this.portMapper = null;
    this._setConnectionPath(null);
    if (this.guestWs) {
      try {
        cleanup.push(dropped && this.guestWs.isRelay ? this.guestWs.close(false) : this.guestWs.close());
      } catch { /* ignore */ }
      this.guestWs = null;
    }
    this.role = null;
    this.guestPeerId = null;
    this.guestSlotIndex = null;
    this.guestSpectatorRole = null;
    this.guestLobbyState = null;
    this.guestLibrary = null;
    this.mayHostGlobal = false;
    this._syncMatchTraffic();
    this._hostsGlobal = false;
    this._syncOnline();
    this.guestRemoteBaseUrl = null;
    this.guestSyncedMapPath = null;
    this.guestSyncedModPath = null;
    this.guestSyncedReplayPath = null;
    this.guestPingMs = null;
    this.globalPublishStatus = null;
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this._broadcastUi({ type: 'global_publish_status', status: null });
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
    this._broadcastUi({ type: 'room_update', room: null });
    return Promise.allSettled(cleanup);
  }

  async _handleLobbyAction(body) {
    if (this.role === 'host' && this.lobbyHost) {
      const { action } = body;
      if ((CONTROL_ACTIONS.has(action) || action === 'assign_role') && !this.lobbyHost._isAdmin('host')) throw new Error('Only the Referee can change this.');
      if (CONTROL_ACTIONS.has(action)) {
        this._controlLobby(body);
      } else if (action === 'set_race') {
        this.lobbyHost.updateHostSlot({ race: body.race });
      } else if (action === 'set_ready' || action === 'player_ready' || action === 'toggle_ready') {
        const hostSlot = this.lobbyHost.slots.find((s) => s.peerId === 'host');
        const nextReady = action === 'toggle_ready' || body.ready === undefined ? !hostSlot?.ready : Boolean(body.ready);
        this.lobbyHost.updateHostSlot({ ready: nextReady });
      } else if (action === 'assign_role') {
        this.lobbyHost.assignPeerRole('host', body.targetPeerId, body.targetRole);
      } else if (action === 'check_files') {
        this._recheckMap();
        this.lobbyHost.recheckFiles();
      } else if (action === 'chat' && body.text) {
        const hostName = this.configStore.get().playerName || 'Host';
        this.lobbyHost.addChat(hostName, String(body.text).slice(0, 300));
      }
      return;
    }

    if (this.role === 'guest' && this.guestWs && this.guestWs.readyState === 1) {
      const { action } = body;
      if (action === 'set_race') {
        this.guestWs.send(JSON.stringify({ type: 'set_race', race: body.race }));
      } else if (action === 'set_ready' || action === 'player_ready' || action === 'toggle_ready') {
        if (action === 'toggle_ready' || body.ready === undefined) {
          this.guestWs.send(JSON.stringify({ type: 'toggle_ready' }));
        } else {
          if (body.mayHost === true) {
            this.mayHostGlobal = true;
            this._findPublicIp();
          }
          this.guestWs.send(JSON.stringify({ type: 'set_ready', ready: Boolean(body.ready), mayHost: this.mayHostGlobal || undefined }));
        }
      } else if (CONTROL_ACTIONS.has(action)) {
        if (!this._getRoomView().canControl) throw new Error('Only the Referee or the lobby host can change this.');
        if (action === 'set_map') {
          const { sc2Root } = this.configStore.get();
          const map = listMaps(sc2Root || detectSC2Root(), PROJECT_ROOT).find((m) => m.relativePath === body.mapRelativePath);
          if (!map) throw new Error('Selected map not found.');
          this._chosenMap = { fileName: map.fileName, fullPath: map.fullPath, sha256: hashFileSha256(map.fullPath), size: fs.statSync(map.fullPath).size };
          const { fileName, sha256, size } = this._chosenMap;
          this._sendToHost({ type: 'lobby_control', action, file: { fileName, sha256, size } });
        } else {
          this._sendToHost({ ...body, type: 'lobby_control', slotType: body.type });
        }
      } else if (action === 'check_files') {
        this._syncGuestFiles();
      } else if (action === 'assign_role') {
        this.guestWs.send(JSON.stringify({
          type: 'assign_role',
          targetPeerId: body.targetPeerId,
          targetRole: body.targetRole,
        }));
      } else if (action === 'chat' && body.text) {
        this.guestWs.send(JSON.stringify({ type: 'chat', text: body.text }));
      }
      return;
    }

    throw new Error('Not currently in a lobby.');
  }

  /** `remote`: asked for by the Referee's app, already checked. */
  _controlLobby(body, { remote = false } = {}) {
    const { action } = body;
    if (action === 'configure_slot') {
      this.lobbyHost.configureSlot(body.index, remote ? { ...body, type: body.slotType } : body);
    } else if (action === 'add_slot') {
      this.lobbyHost.addSlot();
    } else if (action === 'remove_slot') {
      this.lobbyHost.removeSlot();
    } else if (action === 'set_map') {
      const config = this.configStore.get();
      const maps = listMaps(config.sc2Root || detectSC2Root(), PROJECT_ROOT);
      const found = maps.find((m) => m.relativePath === body.mapRelativePath);
      if (!found) throw new Error('Selected map not found.');
      this.lobbyHost.setMap(found);
    } else if (action === 'set_resume') {
      this._setResume(body, { remote });
    } else if (action === 'set_interface') {
      const name = String(body.observerInterfaceName || '').trim();
      if (!name) {
        this.lobbyHost.setObserverInterface(null);
      } else {
        const cfg = this.configStore.get();
        const mods = listObserverInterfaces(PROJECT_ROOT, cfg.sc2Root || detectSC2Root());
        const found = mods.find((m) => m.name.toLowerCase() === name.toLowerCase());
        if (!found) throw new Error('Selected observer interface mod not found.');
        this.lobbyHost.setObserverInterface(found);
      }
    }
  }

  /** The replay and the moment the next match starts from. No replay name: a new match again. */
  _setResume({ replayName, seconds, countdownSeconds }, { remote = false } = {}) {
    if (!replayName) {
      this.lobbyHost.setResume(null);
      return;
    }
    const config = this.configStore.get();
    const replay = listReplays(PROJECT_ROOT).find((r) => r.name === replayName);
    if (!replay) throw new Error('Selected replay not found.');
    const countdown = countdownSeconds === undefined ? config.resumeCountdownSeconds : Number(countdownSeconds);
    this.lobbyHost.setResume({
      fileName: replay.name,
      fullPath: replay.fullPath,
      loop: Math.round(Number(seconds) * LOOPS_PER_SECOND),
      countdownSeconds: countdown,
    });
    if (!remote && countdown !== config.resumeCountdownSeconds) this.configStore.update({ resumeCountdownSeconds: this.lobbyHost.resume.countdownSeconds });
  }

  // --- Match Launch Orchestration ---

  /** Ends a match on this PC: by force if its SC2 does not go in time. Never rejects. */
  async _endRunner(runner) {
    if (!await settleWithin(runner.stop(), RUNNER_STOP_LIMIT_MS)) await settleWithin(runner.abortLaunch(), 1000);
  }

  /**
   * Closes an SC2 that is still open from before, usually on the result screen, so that a new match
   * never runs next to it. From here on that SC2 only reports into the match history.
   * Every start of an SC2 waits for the returned promise. It never rejects and takes a few seconds at most.
   */
  _closeOldSc2() {
    const runner = this.matchRunner;
    if (runner && !this.liveViewer.active) {
      this.matchRunner = null;
      const closing = Promise.all([this._closingOld, this._endRunner(runner)]).then(() => {
        if (this._closingOld === closing) this._closingOld = null;
      });
      this._closingOld = closing;
    }
    return Promise.all([this._closingOld, this.liveViewer.closing]);
  }

  /** For a launch on the guest's PC. Throws if another launch, Stop or leaving the lobby came in between. */
  async _makeRoomForSc2() {
    const turn = this._guestTurn;
    await this._closeOldSc2();
    if (this._guestTurn !== turn) throw Object.assign(new Error('Launch was cancelled'), { outdated: true });
  }

  /** The Stop button. */
  async _stopMatch() {
    const runner = this.matchRunner;
    const turn = this._guestTurn;
    const wasOver = Boolean(runner?.matchOver);
    if (runner) {
      await this._endRunner(runner);
      if (this.matchRunner === runner) this.matchRunner = null;
      if (turn?.launchId) this._sendToHost({ type: 'sc2_closed', launchId: turn.launchId });
      if (turn && this._guestTurn === turn) this._drainGuestTunnel(this.guestTunnel); // else it is a new launch's
      if (this.matchRunner || (this._guestTurn && this._guestTurn !== turn)) return; // a new launch is not ours to end
      if (this.liveViewer.active) this.liveViewer.leave();
    }
    this._guestTurn = null;
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
    if (!wasOver || this.matchStatus.phase !== 'idle') this._setMatchStatus('idle', 'Match stopped'); // else it says the result
    if (this.role === 'host' && this.lobbyHost && this.lobbyHost.status !== 'waiting') {
      const lobby = this.lobbyHost;
      lobby.sc2Closed('host', lobby.launchId);
      lobby.resetToWaiting('Match ended by host.', { played: lobby.status === 'in_game' });
    }
  }

  async _hostLaunchMatch() {
    const { lobbyHost } = this;
    if (this.role === 'host' && lobbyHost?.getLaunchReadiness().canLaunch) {
      await this._closeOldSc2();
      if (this.lobbyHost !== lobbyHost) throw new Error('The lobby was closed.');
    }
    if (this.role !== 'host' || !this.lobbyHost) {
      throw new Error('Only the lobby host can launch the match.');
    }
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) throw new Error('StarCraft II installation not found.');

    const launchPayload = this.lobbyHost.prepareLaunch({ timingShadow: config.timingShadow, turnPolicy: config.turnPolicy });
    this._setConnectionPath(null);
    if (launchPayload.resume) {
      this._hostResumeMatch(launchPayload, { sc2Root, config }); // the UI follows the rest over WS
      return;
    }
    const runner = new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    this.matchRunner = runner;
    this.activeIsSc2Guest = Boolean(launchPayload.swapSc2Host);
    this.lastUnlockResult = this.activeIsSc2Guest ? { ok: null, status: 'pending', exitCode: null, slot: null, bytesWritten: 0, error: null, ts: Date.now() } : null;
    this._broadcastUi({ type: 'unlock_result', unlockResult: this.lastUnlockResult, activeIsSc2Guest: this.activeIsSc2Guest });

    const lobby = this.lobbyHost;
    runner.on('unlock_result', (res) => {
      if (this.matchRunner !== runner) return;
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      this.lobbyHost?.setHostUnlockResult(res);
    });
    this._followMatch(runner, launchPayload);
    this._followForLobby(runner, lobby, launchPayload);
    runner.on('error', (err) => {
      if (this.matchRunner !== runner) return;
      this._setMatchStatus('error', err.message || 'SC2 launch error');
      this.lobbyHost?.resetToWaiting(`Launch error: ${err.message}`);
    });

    const hostMySlot = launchPayload.slots.find((s) => s.peerId === 'host') || launchPayload.slots[0];

    runner.on('turn_result', (res) => lobby.turn?.report('host', res));
    const launchFailed = (err) => {
      if (this.matchRunner !== runner) return; // already stopped or aborted
      this._setMatchStatus('error', err.message || 'Failed to launch SC2');
      this.lobbyHost?.resetToWaiting(`Launch failed: ${err.message}`);
    };
    lobby.removeAllListeners('turn_abort');
    lobby.once('turn_abort', ({ reason }) => {
      if (this.matchRunner !== runner) return;
      this.matchRunner = null;
      this.lastUnlockResult = null;
      this.activeIsSc2Guest = false;
      this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
      this._setMatchStatus('error', `Launch stopped: ${reason}`);
      lobby.resetToWaiting(`Launch stopped on both PCs: ${reason}`);
      runner.abortLaunch().catch(() => {});
    });

    // The HTTP response returns now; the UI follows the rest over WS.
    this._hostStartSc2({ lobby, runner, launchPayload, hostMySlot, config, launchFailed }).catch(launchFailed);
  }

  async _hostStartSc2({ lobby, runner, launchPayload, hostMySlot, config, launchFailed }) {
    if (launchPayload.negotiateTurn) {
      this._setMatchStatus('preparing', 'Measuring the connection to the other player...');
    }
    const negotiated = lobby.negotiateTurnInterval(launchPayload, {
      localCheck: () => this._checkTurnCapability(),
      policy: config.turnPolicy,
    });

    runner.timing = lobby.timing ?? null;
    runner.link = [...(lobby.tunnels?.values() ?? [])][0] ?? null; // there is only one other player

    if (launchPayload.swapSc2Host) {
      // Decoupled SC2 Match Host: remote peer calls CreateGame, Lobby Host joins as SC2 Guest + unlocks input!
      lobby.removeAllListeners('sc2_host_created');
      lobby.once('sc2_host_created', () => {
        if (this.matchRunner !== runner) return;
        runner
          .launchMatch({
            isHost: false,
            mapFullPath: this.lobbyHost.map.fullPath,
            mapName: this.lobbyHost.map.name,
            slots: launchPayload.slots,
            mySlot: hostMySlot,
            hostIp: '127.0.0.1',
            portConfig: launchPayload.portConfig,
            realtime: launchPayload.realtime,
            autoSaveReplay: config.autoSaveReplay,
            turnMs: launchPayload.turnMs,
            native: launchPayload.native,
          })
          .catch(launchFailed);
      });
      await negotiated; // turn_commit then makes the other PC create the game
      if (this.matchRunner === runner && this.matchStatus.phase === 'preparing') {
        this._setMatchStatus('preparing', 'Waiting for SC2 Match Host to create game...');
      }
      return;
    }

    runner.on('created', () => {
      // Now that Host SC2 has created the game, signal all LAN guests to JoinGame!
      this.lobbyHost?.signalJoinGame(launchPayload);
    });

    // Ensure the SC2 Match Host's slot is first in playerSetup so SC2 Player 1 matches this instance
    const orderedHostSlots = [
      hostMySlot,
      ...launchPayload.slots.filter((s) => s !== hostMySlot),
    ];

    await negotiated;
    if (this.matchRunner !== runner) return;
    await runner
      .launchMatch({
        isHost: true,
        mapFullPath: this.lobbyHost.map.fullPath,
        mapName: this.lobbyHost.map.name,
        slots: orderedHostSlots,
        mySlot: hostMySlot,
        // Always bind SC2 to 127.0.0.1; remote guests are bridged via SC2Tunnel over the Lobby WS!
        hostIp: '127.0.0.1',
        portConfig: launchPayload.portConfig,
        realtime: launchPayload.realtime,
        autoSaveReplay: config.autoSaveReplay,
        turnMs: launchPayload.turnMs,
        native: launchPayload.native,
      });
  }

  // --- Resuming a replay (src/sc2/resumeCoordinator.js leads, a ResumePlayer on each PC follows) ---

  _createResumePlayer({ sc2Root, config, tunnel, portConfig, replayPath, mapPath, isSc2Host, targetLoop, map, slots, sendUnlock }) {
    const player = new ResumePlayer({
      createRunner: () => new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config }),
      tunnel,
      portConfig,
      replayPath,
      mapPath,
      mapName: map.name,
      playerId: isSc2Host ? 1 : 2,
      playerName: config.playerName,
      targetLoop,
      unlockInput: config.guestNativeInput !== false,
    });
    this.matchRunner = player;
    this.activeIsSc2Guest = !isSc2Host;
    this.lastUnlockResult = null;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: this.activeIsSc2Guest });
    player.on('unlock_result', (res) => {
      if (this.matchRunner !== player) return;
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      sendUnlock(res);
    });
    this._followMatch(player, { map, slots });
    return player;
  }

  _hostResumeMatch(launchPayload, { sc2Root, config }) {
    const lobby = this.lobbyHost;
    const { launchId, resume, map, slots } = launchPayload;
    const other = slots.find((s) => s.type === 'human' && s.peerId !== 'host');
    const { ws } = lobby.peers.get(other.peerId);
    const tunnel = lobby.tunnels.get(other.peerId);
    const player = this._createResumePlayer({
      sc2Root, config, tunnel, map, slots,
      portConfig: launchPayload.myPortConfig,
      replayPath: lobby.resume.fullPath,
      mapPath: lobby.map.fullPath,
      isSc2Host: !launchPayload.swapSc2Host,
      targetLoop: resume.loop,
      sendUnlock: (res) => lobby.setHostUnlockResult(res),
    });
    const remote = new RemoteResumePlayer({ launchId, name: other.name, send: (m) => ws.send(m), onLost: (err) => coordinator.cancel(err) });
    remote.peerId = other.peerId;
    lobby.resumePeer = remote;
    const coordinator = new ResumeCoordinator({
      players: [player, remote],
      loadOrder: launchPayload.swapSc2Host ? [remote, player] : [player, remote],
      targetLoop: resume.loop,
      countdown: resume.countdownSeconds > 0,
      measureRtt: async () => summarizeRtt((await tunnel.measureRtt()) || []),
      onMark: (mark) => lobby.addResumeMark(mark),
      onRetry: () => lobby.restartResumeView(),
      log: (line) => console.log(`[SC2 LAN Client] ${line}`),
    });
    player.on('lost', (err) => coordinator.cancel(err));
    player.on('cancelled', (err) => coordinator.cancel(err));
    const done = () => {
      remote.close();
      if (lobby.resumePeer === remote) lobby.resumePeer = null;
    };
    player.on('ended', done);
    this._followForLobby(player, lobby, launchPayload);

    coordinator.run().then(() => {
      done(); // each PC now watches its own SC2, as in a normal match
      if (this.matchRunner === player) lobby.resumeIsLive();
    }, (err) => {
      done();
      const reason = err.message || 'unknown error';
      ws.send({ type: 'resume_abort', launchId, reason });
      player.abortLaunch().catch(() => {});
      if (this.matchRunner !== player) return; // stopped by the user
      this.matchRunner = null;
      this.lastUnlockResult = null;
      this.activeIsSc2Guest = false;
      this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
      this._setMatchStatus('error', `The replay was not resumed: ${reason}`);
      if (this.lobbyHost === lobby) lobby.resetToWaiting(`The replay was not resumed: ${reason}`);
    });
  }

  /** One step for the lobby host. The first one creates this PC's player. */
  async _guestResumeCall(msg) {
    const turn = this._guestTurn;
    if (!turn || turn.aborted || turn.launchId !== msg.launchId || !turn.prepareMsg?.resume) return;
    turn.player ??= this._guestResumePlayer(turn.prepareMsg);
    turn.player.catch(() => {}); // reported by the call below
    const player = { call: async (step, args) => (await turn.player).call(step, args) };
    await answerResumeCall(player, msg, (reply) => this._sendToHost(reply));
  }

  async _guestResumePlayer(msg) {
    const { launchId, map, slots, resume } = msg;
    const fatal = (message) => Object.assign(new Error(message), { fatal: true });
    const capability = this._checkTurnCapability();
    if (!capability.ok) throw fatal(capability.reason);
    if (!this.guestSyncedReplayPath || this.guestLobbyState?.resume?.sha256 !== resume.sha256) throw fatal(`${resume.fileName} is not on this PC`);
    const config = this.configStore.get();
    const mapPath = await this._guestMapPath(map);
    await this._makeRoomForSc2().catch((err) => { throw fatal(err.message); });
    const tunnel = await this._ensureGuestTunnel(msg);
    if (this._guestTurn?.launchId !== launchId || this._guestTurn.aborted || !tunnel) throw fatal('Launch was cancelled');
    const player = this._createResumePlayer({
      sc2Root: config.sc2Root || detectSC2Root(),
      config, tunnel, map, slots, mapPath,
      portConfig: msg.portConfig,
      replayPath: this.guestSyncedReplayPath,
      isSc2Host: msg.sc2Role === 'host',
      targetLoop: resume.loop,
      sendUnlock: (res) => this._sendToHost({ type: 'unlock_result', ...res }),
    });
    const lost = (err) => {
      this._sendToHost({ type: 'resume_lost', launchId, reason: err.message });
      this._guestAbortLaunch({ launchId, reason: err.message });
    };
    player.on('lost', lost);
    player.on('cancelled', lost);
    this._followForGuest(player, msg);
    return player;
  }

  // --- Turn length (both PCs must use the same one; see src/sc2/turnInterval.js) ---

  _checkTurnCapability() {
    try {
      const config = this.configStore.get();
      const { build, exePath } = resolveSc2Version(config.sc2Root || detectSC2Root(), config.sc2Version);
      return checkTurnCapability({ helperStatus: this.guestHelperStatus, baseBuild: build, sc2ExePath: exePath });
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  _sendTurn(type, launchId, fields) {
    if (!this.guestWs || this.guestWs.readyState !== 1) return;
    try { this.guestWs.send(JSON.stringify({ type, launchId, ...fields })); } catch { /* the host will time out */ }
  }

  async _guestReportRtt({ launchId, native }) {
    const rtt = summarizeRtt((await this.guestTunnel?.measureRtt()) || []);
    const samePc = native?.samePc ? { medianMs: 0, p90Ms: 0 } : null;
    this._sendTurn('turn_rtt', launchId, { rtt: rtt || samePc });
  }

  _guestAnswerTurnProposal({ launchId, turnMs, nativeObserver }) {
    const turn = this._guestTurn;
    if (!turn || turn.aborted || turn.launchId !== launchId) return;
    const known = isScaledTurn(turnMs) || (nativeObserver === true && turnMs === DEFAULT_TURN_MS);
    // At the default turn length, only the start gate needs the helper.
    const needsHelper = isScaledTurn(turnMs) || turn.prepareMsg?.sc2Role !== 'guest';
    let check = { ok: true };
    if (!known) check = { ok: false, reason: 'unknown turn length' };
    else if (needsHelper) check = this._checkTurnCapability();
    this._sendTurn('turn_accept', launchId, { turnMs, ok: check.ok, reason: check.reason || null });
  }

  _guestCommitTurn({ launchId, turnMs, nativeObserver }) {
    const turn = this._guestTurn;
    if (!turn?.prepareMsg || turn.aborted || turn.launchId !== launchId) return;
    const msg = { ...turn.prepareMsg, turnMs };
    turn.turnMs = turnMs;
    turn.prepareMsg = null;
    turn.native = nativeObserver ? msg.native : null;
    if (msg.sc2Role !== 'host') return; // launch_join follows once the game exists
    this._guestLaunchAsSc2Host(msg).catch((err) => this._guestLaunchFailed(msg, err, 'Failed to launch SC2 as match host'));
  }

  _guestLaunchFailed({ launchId, turnMs }, err, fallbackText) {
    const turn = this._guestTurn;
    if (turn?.launchId === launchId && turn.aborted) return; // already reported
    if (err.outdated) return; // and whatever came in between has its own status
    const message = err.message || fallbackText;
    if (isScaledTurn(turnMs) || turn?.native) this._sendTurn('turn_result', launchId, { ok: false, turnMs: null, error: message });
    this._setMatchStatus('error', message);
  }

  /** Throws unless this PC may still start SC2 for this launch with this turn length. */
  _assertGuestLaunch({ launchId, turnMs = DEFAULT_TURN_MS }) {
    const turn = this._guestTurn;
    if (launchId && turn?.launchId === launchId && turn.aborted) throw new Error('Launch was cancelled');
    if (turnMs !== DEFAULT_TURN_MS && (!isScaledTurn(turnMs) || turn?.launchId !== launchId || turn.turnMs !== turnMs)) {
      throw new Error(`Unexpected turn length ${turnMs} ms`);
    }
  }

  _watchGuestTurn(runner, { launchId }) {
    runner.on('turn_result', ({ ok, turnMs, error, cancelled }) => {
      this._sendTurn('turn_result', launchId, { ok, turnMs, error, cancelled });
    });
  }

  _guestAbortLaunch({ launchId, reason }) {
    const turn = this._guestTurn;
    if (!turn || turn.launchId !== launchId || turn.aborted) return;
    turn.aborted = true;
    turn.prepareMsg = null;
    const runner = this.matchRunner;
    this.matchRunner = null;
    runner?.abortLaunch().catch(() => {});
    this._stopGuestTunnels();
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
    this._setMatchStatus('error', `Launch stopped: ${String(reason || 'cancelled').slice(0, 300)}`);
  }

  _stopGuestTunnels() {
    try { this.guestTunnel?.stop(); } catch { /* ignore */ }
    this.guestTunnel = null;
    this.guestPendingTunnelMsgs = [];
  }

  /** What this PC's tunnels may use besides plain hole punching. */
  _guestNetwork() {
    const { guestWs: ws, portMapper } = this;
    return {
      mapPort: portMapper && ((port) => portMapper.map(port)),
      getTurn: ws?.isRelay && ws.isCloudflare ? () => ws.getTurnCredentials() : null,
    };
  }

  _guestTiming({ resume }) {
    const label = this.guestLobbyState?.turnInterval?.policy; // the lobby host's choice, as shown
    return new TimingController({
      side: 'player',
      kind: resume ? 'rehost' : 'normal',
      shadow: this.configStore.get().timingShadow,
      policy: Object.keys(TURN_POLICIES).find((name) => TURN_POLICIES[name].label === label),
      onReport: (text) => console.log(`[SC2 LAN Client] Timing: ${text}`),
    });
  }

  /** The turn length is agreed: this PC's tunnel and SC2 share one TimingController from here on. */
  _shareGuestTiming(runner, { turnMs = DEFAULT_TURN_MS }) {
    const timing = this.guestTunnel?.closed === false ? this.guestTunnel.timing : null; // none on the same PC
    timing?.agree({ turnMs });
    runner.timing = timing;
    runner.link = this.guestTunnel; // null on the same PC
  }

  async _ensureGuestTunnel(launchMsg) {
    if (this.guestTunnel && !this.guestTunnel.closed) {
      return this.guestTunnel;
    }
    if (!launchMsg.useTunnel || !launchMsg.portConfig || !this.guestWs) return null;
    const isRelay = Boolean(launchMsg.relayMode || this.guestWs?.isRelay);
    const isSc2Host = launchMsg.sc2Role === 'host' || Boolean(launchMsg.swapSc2Host);
    this.guestTunnel = new SC2Tunnel({
      role: 'guest',
      sc2Role: isSc2Host ? 'host' : 'guest',
      portConfig: launchMsg.portConfig,
      clientIndex: launchMsg.clientIndex || 0,
      remoteHostIp: launchMsg.hostIp,
      wanUdpPort: launchMsg.wanUdpPort || 5685,
      relayMode: isRelay,
      lanCandidates: isRelay, // both may be behind the same router
      ...(this.guestLobbyState?.lanOnly === true ? { stun: null } : {}),
      ...this._guestNetwork(),
      barrier: launchMsg.resume ? new TurnBarrier() : null,
      timing: this._guestTiming(launchMsg),
      rewriteOffer: Boolean(launchMsg.samePc),
      extraTcp: launchMsg.native?.extraTcp, // our SC2's link to the lobby host's Virtual Observer
      sendControl: (m) => {
        if (this.guestWs && this.guestWs.readyState === 1) {
          this.guestWs.send(JSON.stringify(m));
        }
      },
      sendBinary: isRelay
        ? null
        : (buf) => {
            if (this.guestWs && this.guestWs.readyState === 1) {
              this.guestWs.send(buf);
            }
          },
      onStats: (st) => {
        if (isRelay) {
          this._showOwnPing(st.pingMs);
        } else if (typeof st.pingMs === 'number' && this.guestWs && this.guestWs.readyState === 1) {
          if (this.guestPingMs === null || Math.abs(this.guestPingMs - st.pingMs) >= 2) {
            this.guestPingMs = st.pingMs;
            try {
              this.guestWs.send(JSON.stringify({ type: 'ping_report', pingMs: st.pingMs }));
            } catch { /* ignore */ }
          }
        }
        this._showTunnelStats(st);
      },
    });
    await this.guestTunnel.start();
    if (this.guestPendingTunnelMsgs.length) {
      const queued = this.guestPendingTunnelMsgs.splice(0, this.guestPendingTunnelMsgs.length);
      for (const m of queued) {
        this.guestTunnel.handleMessage(m);
      }
    }
    return this.guestTunnel;
  }

  /** Relay lobby: this PC's RTT to the lobby host, measured over direct UDP, shown here and not sent. */
  _showOwnPing(pingMs) {
    if (typeof pingMs !== 'number' || !relayIsQuiet(this.guestWs, this.guestLobbyState)) return;
    this.guestPingMs = pingMs;
    const { slots, spectators = [] } = this.guestLobbyState;
    const me = [...slots, ...spectators].find((s) => s.peerId === this.guestPeerId);
    if (!me || (me.pingMs != null && Math.abs(me.pingMs - pingMs) < 2)) return;
    me.pingMs = pingMs;
    this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
  }

  async _guestLaunchAsSc2Host(launchMsg) {
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) throw new Error('StarCraft II installation not found.');

    const mapPath = await this._guestMapPath(launchMsg.map);
    const mySlot =
      launchMsg.slots.find((s) => s.peerId === this.guestPeerId) ||
      (this.guestSlotIndex !== null ? launchMsg.slots[this.guestSlotIndex] : null) || {
        type: 'human',
        name: config.playerName,
        race: config.defaultRace || 'Random',
      };
    // Put mySlot first in playerSetup so SC2 Player 1 matches this SC2 Match Host instance
    const orderedSlots = [
      mySlot,
      ...launchMsg.slots.filter((s) => s !== mySlot),
    ];

    await this._makeRoomForSc2();
    await this._ensureGuestTunnel(launchMsg);
    this._assertGuestLaunch(launchMsg);

    const runner = new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    this._watchGuestTurn(runner, launchMsg);
    this._shareGuestTiming(runner, launchMsg);
    this.matchRunner = runner;
    this.activeIsSc2Guest = false;
    this.lastUnlockResult = null;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });

    runner.on('unlock_result', (res) => {
      if (this.matchRunner !== runner) return;
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      if (this.guestWs && this.guestWs.readyState === 1) {
        try {
          this.guestWs.send(JSON.stringify({ type: 'unlock_result', ...res }));
        } catch { /* ignore */ }
      }
    });
    this._followMatch(runner, launchMsg);
    this._followForGuest(runner, launchMsg);
    runner.on('created', () => {
      if (this.guestWs && this.guestWs.readyState === 1) {
        this.guestWs.send(JSON.stringify({ type: 'sc2_game_created' }));
      }
    });
    runner.on('error', (err) => {
      if (this.matchRunner !== runner) return;
      this._stopGuestTunnels();
      this._setMatchStatus('error', err.message || 'SC2 error');
    });

    await runner.launchMatch({
      isHost: true,
      mapFullPath: mapPath,
      mapName: launchMsg.map.name,
      slots: orderedSlots,
      mySlot,
      hostIp: '127.0.0.1',
      portConfig: launchMsg.portConfig,
      realtime: launchMsg.realtime,
      turnMs: launchMsg.turnMs,
      native: this._guestTurn?.native,
      autoSaveReplay: config.autoSaveReplay,
    });
  }

  async _guestLaunchMatch(launchMsg) {
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) throw new Error('StarCraft II installation not found.');

    const mapPath = await this._guestMapPath(launchMsg.map);
    const mySlot =
      launchMsg.slots.find((s) => s.peerId === this.guestPeerId) ||
      (this.guestSlotIndex !== null ? launchMsg.slots[this.guestSlotIndex] : null) || {
        type: this.guestSpectatorRole ? 'observer' : 'human',
        name: config.playerName,
        race: config.defaultRace || 'Random',
      };

    await this._makeRoomForSc2();
    // Reuse pre-warmed direct UDP tunnel (or start it now if not already running)
    await this._ensureGuestTunnel(launchMsg);
    this._assertGuestLaunch(launchMsg);

    const runner = new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    this._watchGuestTurn(runner, launchMsg);
    this._shareGuestTiming(runner, launchMsg);
    this.matchRunner = runner;
    this.activeIsSc2Guest = true;
    this.lastUnlockResult = { ok: null, status: 'pending', exitCode: null, slot: null, bytesWritten: 0, error: null, ts: Date.now() };
    this._broadcastUi({ type: 'unlock_result', unlockResult: this.lastUnlockResult, activeIsSc2Guest: true });

    runner.on('unlock_result', (res) => {
      if (this.matchRunner !== runner) return;
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      if (this.guestWs && this.guestWs.readyState === 1) {
        try {
          this.guestWs.send(JSON.stringify({ type: 'unlock_result', ...res }));
        } catch { /* ignore */ }
      }
    });
    this._followMatch(runner, launchMsg);
    this._followForGuest(runner, launchMsg);
    runner.on('error', (err) => {
      if (this.matchRunner !== runner) return;
      this._stopGuestTunnels();
      this._setMatchStatus('error', err.message || 'SC2 error');
    });

    await runner.launchMatch({
      isHost: false,
      mapFullPath: mapPath,
      mapName: launchMsg.map.name,
      slots: launchMsg.slots,
      mySlot,
      // Always bind SC2 to 127.0.0.1; SC2Tunnel bridges it to the remote host!
      hostIp: '127.0.0.1',
      portConfig: launchMsg.portConfig,
      realtime: launchMsg.realtime,
      turnMs: launchMsg.turnMs,
      native: this._guestTurn?.native,
      autoSaveReplay: config.autoSaveReplay,
      observerInterfaceName: launchMsg.observerInterface?.name || '',
    });
  }

  // --- Watching live: this PC's own SC2 plays the match history of the lobby host's observer ---

  _createLiveViewer() {
    const createRunner = () => {
      const config = this.configStore.get();
      const sc2Root = config.sc2Root || detectSC2Root();
      return new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    };
    return new LiveViewer({
      send: (msg) => {
        if (this.guestWs?.readyState !== 1) return;
        try { this.guestWs.send(JSON.stringify(msg)); } catch { /* the connection is closing */ }
      },
      onPing: (pingMs) => this._showOwnPing(pingMs),
      onPath: (label) => this._setConnectionPath(label),
      network: () => this._guestNetwork(),
      directLink: () => {
        const ws = this.guestWs;
        if (ws?.readyState !== 1 || ws.isRelay) return null;
        return { send: (bytes) => ws.send(bytes), queued: () => ws.bufferedAmount || 0 };
      },
      createRunner,
      createResumeViewer: () => new ResumeViewer({ createRunner }),
      prepareFiles: async ({ map, observerInterface, resume }) => {
        await Promise.all([this._closingOld, this.liveViewer.closing]); // one SC2 at a time
        if (resume && (!this.guestSyncedReplayPath || this.guestLobbyState?.resume?.sha256 !== resume.sha256)) throw new Error(`${resume.fileName} is not on this PC`);
        const observerInterfacePath = observerInterface ? await this._syncGuestInterface(observerInterface).catch(() => null) : null;
        return { mapFullPath: await this._guestMapPath(map), observerInterfacePath, replayPath: resume ? this.guestSyncedReplayPath : null };
      },
      watchForReplay: ({ map }) => {
        const save = watchForReplay({ projectRoot: PROJECT_ROOT, mapName: map.name });
        return () => this._saveViewerReplay(save);
      },
      onView: (view) => {
        this.liveView = view;
        this._broadcastUi({ type: 'live_view', liveView: view });
      },
      onInterrupted: (message) => {
        this._setMatchStatus('ended', message);
        this._broadcastUi({ type: 'toast', level: 'warn', message });
      },
      onRunner: (runner, message, failed) => {
        this.matchRunner = runner;
        runner?.on('status', (st) => this._setMatchStatus(st.phase, st.message, st));
        this._setMatchStatus(runner ? 'preparing' : failed ? 'error' : 'idle', message);
        if (!runner) this._askHost();
      },
    });
  }

  _saveViewerReplay(save) {
    if (this.configStore.get().autoSaveReplay === false) return;
    try {
      if (save()) this._broadcastUi(this._getFullSnapshot());
    } catch (err) {
      console.warn(`[SC2 LAN Client] The replay of the live view was not saved: ${err.message}`);
      this._broadcastUi({ type: 'toast', level: 'warn', message: `The replay could not be saved: ${err.message}` });
    }
  }

  _watchLive(msg) {
    if (this.matchRunner?.matchOver) this._closeOldSc2(); // they played the last match and watch this one
    if (this.matchRunner && !this.liveViewer.active) {
      this.liveViewer.send({ type: 'observer_left', stream: msg.stream, failed: true, reason: 'StarCraft II is already in use on their PC' });
      return;
    }
    this.liveViewer.launch(msg);
  }

  // --- The end of a match (events: see SC2MatchRunner) ---

  /** Its status and result, for a match that this PC plays. One that a newer match has replaced only reaches the history. */
  _followMatch(runner, { map, slots }) {
    const current = () => this.matchRunner === runner;
    let recordId = null;
    const mine = this.role === 'host' ? 'host' : this.guestPeerId;
    runner.peerName = slots.find((s) => s.type === 'human' && s.peerId !== mine)?.name;
    runner.on('status', (st) => { if (current()) this._setMatchStatus(st.phase, st.message, st); });
    runner.on('connection', (state) => {
      if (!current() || this.matchStatus.phase !== 'in_game') return;
      if (state) {
        const status = ['in_game', state.lines.join(' '), { connection: state }];
        if (this.matchStatus.connection?.kind !== state.kind) this._setMatchStatus(...status);
        else { // only the seconds: not worth a line in the log
          this.matchStatus = { phase: status[0], message: status[1], ...status[2] };
          this._broadcastUi({ type: 'match_status', matchStatus: this.matchStatus });
        }
      }
      else if (this.matchStatus.connection) this._setMatchStatus('in_game', 'In-Game');
    });
    runner.on('decided', (info) => {
      recordId = this._recordMatch(map.name, slots, info);
      if (current() && this.role === 'guest') this._askHost();
      this._broadcastUi(this._getFullSnapshot());
    });
    runner.on('replay', ({ replayPath, error }) => {
      if (error) {
        console.warn(`[SC2 LAN Client] The replay was not saved: ${error}`);
        this._broadcastUi({ type: 'toast', level: 'warn', message: `The replay could not be saved: ${error}` });
        return;
      }
      this._writeHistory(() => this.configStore.updateMatchRecord(recordId, { replayPath }));
      this._broadcastUi(this._getFullSnapshot());
    });
    runner.on('ended', (info) => {
      if (current()) this._onMatchEnded(map.name, slots, info, recordId !== null);
      else if (recordId === null) this._recordMatch(map.name, slots, info);
    });
  }

  /** The lobby is open again as soon as the match is decided. The players' connection stays, see LobbyHost. */
  _followForLobby(runner, lobby, { launchId }) {
    const over = (reason) => { if (this.lobbyHost === lobby) lobby.endMatch(launchId, reason); };
    runner.on('decided', (info) => {
      if (this._outcomeOf(info) === 'Victory') lobby.sc2Won('host', launchId);
      over('Match finished. Returned to lobby.');
    });
    runner.on('ended', () => {
      lobby.sc2Closed('host', launchId);
      over(`${this.configStore.get().playerName}'s StarCraft II closed before the match was decided. Returned to lobby.`);
    });
  }

  /** The guest's SC2 is gone: the lobby host hears it, and this PC's end of the connection closes. */
  _followForGuest(runner, { launchId }) {
    const tunnel = this.guestTunnel;
    runner.on('decided', (info) => { if (this._outcomeOf(info) === 'Victory') this._sendToHost({ type: 'sc2_won', launchId }); });
    runner.on('ended', () => {
      this._sendToHost({ type: 'sc2_closed', launchId });
      this._drainGuestTunnel(tunnel);
    });
  }

  /** Closes it once what our SC2 sent last has arrived. */
  _drainGuestTunnel(tunnel) {
    tunnel?.drain(TUNNEL_DRAIN_MS).then(() => {
      if (this.guestTunnel === tunnel) this._stopGuestTunnels(); // else a new launch has replaced it already
    });
  }

  /** @returns {string} the record's ID */
  _recordMatch(mapName, slots, info) {
    const id = crypto.randomUUID();
    this._writeHistory(() => this.configStore.addMatchRecord({
      id,
      mapName,
      outcome: this._outcomeOf(info),
      players: slots
        .filter((s) => s.type === 'human' || s.type === 'ai')
        .map((s) => ({ name: s.name, race: s.race, type: s.type })),
      replayPath: info.replayPath || null,
    }));
    return id;
  }

  _writeHistory(write) {
    try {
      write();
    } catch (err) {
      console.error('[SC2 LAN Client] The match history was not written:', err);
      this._broadcastUi({ type: 'toast', level: 'warn', message: `The match history could not be saved: ${err.message}` });
    }
  }

  _outcomeOf(info) {
    const myResult = (info.results || []).find((r) => r.playerId === info.myPlayerId);
    return myResult?.resultName || (info.reason === 'process_exit' ? 'Closed' : 'Completed');
  }

  /** This PC's SC2 is gone. */
  _onMatchEnded(mapName, slots, info, recorded = false) {
    this.matchRunner = null;
    this._guestTurn = null;
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
    if (!recorded) this._recordMatch(mapName, slots, info);
    this._setMatchStatus('idle', `Match ended (${this._outcomeOf(info)})`);
    if (this.role === 'guest') this._askHost();
    this._broadcastUi(this._getFullSnapshot());
  }

  /** Ends the match, the lobby and the tunnels before the process exits. Runs once; later calls share it. */
  shutdown() {
    this._shutdownPromise ??= this._shutdown();
    return this._shutdownPromise;
  }

  async _shutdown() {
    console.log('[SC2 LAN Client] Shutting down...');
    try {
      const runner = this.matchRunner;
      if (runner) {
        // SC2 goes first: the tunnels must still be up for it to leave the match properly.
        await this._endRunner(runner);
        this.matchRunner = null;
        if (this.liveViewer.active) this.liveViewer.leave();
      }
      await settleWithin(this._closingOld, RUNNER_STOP_LIMIT_MS); // it may still be saving a replay
      await this._leaveLobbyForExit();
    } catch (err) {
      console.error('[SC2 LAN Client] Shutdown cleanup failed:', err); // the app must still quit
    }
    this._broadcastUi({ type: 'server_stopped' }); // also lifts the page's own "leave?" question
    await this.appWindow.close();
  }

  /** Leaves or closes the lobby, and gives the goodbye and the unlisting a short time to go out. */
  async _leaveLobbyForExit() {
    const inLobby = Boolean(this.role);
    const left = this._leaveLobby();
    if (!inLobby) return;
    await Promise.all([
      settleWithin(left, NETWORK_CLEANUP_LIMIT_MS),
      new Promise((resolve) => setTimeout(resolve, GOODBYE_MS)),
    ]);
  }

  /**
   * Ctrl+C, SIGTERM, or the console window was closed; Windows then ends the process after a few
   * seconds, so this does not wait for the app window. While SC2 runs here the process ends at once,
   * and a relayed host sees a lost connection, as after a crash: nobody chose to leave the lobby.
   */
  exitOnSignal(signal) {
    if (this._shutdownPromise) return this._shutdownPromise; // Quit App, or a second Ctrl+C
    console.log(`[SC2 LAN Client] ${signal}: shutting down...`);
    const { matchRunner: runner } = this;
    // A result screen is closed first, because its replay may still be being saved.
    const finishing = runner?.matchOver ? runner.stop() : this._closingOld;
    const dropped = !finishing && this._playingHere();
    this._shutdownPromise = (async () => {
      try {
        if (finishing) await settleWithin(finishing, RUNNER_STOP_LIMIT_MS);
        if (!dropped) await this._leaveLobbyForExit();
        this._broadcastUi({ type: 'server_stopped' });
        this.stop({ dropped });
      } catch (err) {
        console.error('[SC2 LAN Client] Shutdown cleanup failed:', err); // the app must still quit
      }
      this._exitProcess(0);
    })();
    return this._shutdownPromise;
  }

  /** SC2 runs on this PC, or is about to: this PC is taking part in a launch. */
  _inMatchHere() {
    if (this._playingHere()) return true;
    if (this.role === 'host') return matchRunning(this.lobbyHost);
    return Boolean(this._guestTurn) && matchRunning(this.guestLobbyState);
  }

  /**
   * The user closed the app window: leaves the lobby and stops the server, once no match runs here and
   * no page has been connected for `graceMs`. So a page that reloads, or the UI in another tab, keeps it.
   */
  async _onAppWindowClosed(graceMs = UI_GONE_GRACE_MS, pollMs = Math.min(graceMs, UI_GONE_POLL_MS)) {
    if (this._inMatchHere()) console.log('[SC2 LAN Client] App window closed during a match: the server runs until it is over.');
    const mayStop = () => !this.uiWs.clients.size && !this._inMatchHere();
    let uiSeenAt = performance.now();
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      if (this._shutdownPromise || this.appWindow.open) return; // the launcher opened the next window
      if (this.uiWs.clients.size) uiSeenAt = performance.now();
      if (!mayStop() || performance.now() - uiSeenAt < graceMs) continue;
      if (await this.appWindow.refresh() || this._shutdownPromise) return;
      if (mayStop()) break; // the search for the window takes a moment
    }
    console.log('[SC2 LAN Client] App window closed and no match running.');
    await this.shutdown();
    this.stop();
    this._exitProcess(0);
  }

  /** Stops the server and ends the process once `res` has been sent, or the browser is gone. */
  _exitAfter(res) {
    let done = false;
    const exit = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this.stop();
      this._exitProcess(0);
    };
    const timer = setTimeout(exit, 1000);
    res.once('finish', exit);
    res.once('close', exit);
    if (res.destroyed) exit(); // the app window has closed already
  }

  stop({ dropped = false } = {}) {
    this._leaveLobby({ dropped });
    this.discovery.stop();
    this.directory.stop();
    this.globalRelay.stop();
    if (this.matchRunner) {
      this.matchRunner.stop().catch(() => {});
    }
    this.uiWs.closeAll();
    if (this.httpServer) {
      try { this.httpServer.close(); } catch { /* ignore */ }
    }
  }
}

if (require.main === module) {
  const daemon = new LocalAppDaemon();
  daemon.start().catch((err) => {
    console.error('[SC2 LAN Client] Fatal startup error:', err);
    process.exit(1);
  });

  // SIGHUP: Windows closes the console window. SIGBREAK: Ctrl+Break.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(signal, () => daemon.exitOnSignal(signal));
  }
}

module.exports = { LocalAppDaemon, isLocalUiRequest };
