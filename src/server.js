'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { SimpleWSServer } = require('./net/wsServer');
const { LanDiscovery } = require('./net/discovery');
const { DirectoryClient } = require('./net/directoryClient');
const { GlobalRelay } = require('./net/globalRelay');
const { RelayLobbyClient } = require('./net/relayLobby');
const { autoForwardPorts, removeForwardedPorts } = require('./net/upnp');
const { SC2Tunnel, decodeBinaryTcpFrame } = require('./net/sc2Tunnel');
const { LobbyHost } = require('./net/lobbyHost');
const { LobbyAnnouncer } = require('./net/nativeMesh');
const { VIEWER_STREAM_PROTOCOL, LEAD_OBSERVER_PROTOCOL, streamBytes } = require('./net/observerStream');
const { LiveViewer } = require('./liveViewer');
const { ConfigStore } = require('./store/config');
const { AppWindow, profileDirFor } = require('./appWindow');
const {
  detectSC2Root,
  detectSC2Installation,
  listBaseVersions,
  pickPreferredBaseVersion,
  browseForFolder,
  listMaps,
  hashFileSha256,
  getLocalNetworkInterfaces,
  detectPublicIp,
  listReplays,
  getHotkeysDir,
  listHotkeys,
  applyHotkeyProfile,
  detectSC2DocsDir,
  getInterfacesDir,
  listObserverInterfaces,
} = require('./sc2/detector');
const {
  SC2MatchRunner,
  resolveSc2Version,
  DEFAULT_GOTV_BUFFER_SECONDS,
  GOTV_BUFFER_OPTIONS,
  evaluateInitialGotvBuffer,
} = require('./sc2/launcher');
const { probeGuestInputHelper, DEFAULT_UNLOCK_LOG_PATH } = require('./sc2/guestInputUnlock');
const {
  DEFAULT_TURN_MS, TURN_PROTOCOL, NATIVE_OBSERVER_PROTOCOL, isScaledTurn, summarizeRtt, checkTurnCapability,
} = require('./sc2/turnInterval');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const UI_PORT = parseInt(process.env.SC2LAN_PORT || '7777', 10);

const RUNNER_STOP_LIMIT_MS = 6000; // on quitting: then SC2 is ended by force
const WINDOW_CLOSED_GRACE_MS = 1500; // the launcher may be opening the next window already
const NETWORK_CLEANUP_LIMIT_MS = 4000;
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

    // Active lobby state (either hosting OR joined as guest)
    this.role = null; // 'host' | 'guest' | null
    this.lobbyHost = null;
    this.guestWs = null;
    this.guestPeerId = null;
    this.guestSlotIndex = null;
    this.guestSpectatorRole = null;
    this.guestLobbyState = null;
    this.guestRemoteBaseUrl = null;
    this.guestSyncedMapPath = null;
    this.guestTunnel = null;
    this.guestPendingTunnelMsgs = [];
    this.meshTunnel = null; // between the two peers of the lobby host, if one of them observes natively
    this._pendingMeshMsgs = [];
    this.guestPingTimer = null;
    this.guestPingMs = null;
    this._pendingRelayMapResolver = null;
    this._pendingRelayInterfaceResolver = null;
    this._pendingRelayLiveReplayResolver = null;
    this._liveReplayInitialTimer = null;
    this._liveReplayTimer = null;
    this._observerAutoLaunchPending = false;
    this._observerMatchStartedAt = null;
    this._observerLatestSnapshotMeta = null;
    this._observerBufferTimer = null;
    this.observerBufferStatus = null;
    this.observerProgress = null;
    this.observerBufferSeconds = DEFAULT_GOTV_BUFFER_SECONDS;

    // Active SC2 match runner
    this.matchRunner = null;
    this.matchStatus = { phase: 'idle', message: 'Ready' };
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this.globalPublishStatus = null;
    this.publicIp = null;
    this._guestTurn = null; // this PC's part of the lobby host's launch: { launchId, prepareMsg, turnMs, aborted, native }
    this.guestHelperStatus = { allowed: false, canRunHelper: false, helperState: 'probing', sacState: 'unknown', checked: false };
    this._guestHelperProbePromise = null;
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
    this.directory.start();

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
      this.globalPublishStatus = st;
      this._broadcastUi({ type: 'global_publish_status', status: st });
    });
    this.globalRelay.start();

    // Detect global/public IPv4 asynchronously (non-blocking if offline)
    detectPublicIp().then((ip) => {
      if (ip) {
        this.publicIp = ip;
        this._broadcastUi(this._getFullSnapshot());
      }
    }).catch(() => {});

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

  _getFullSnapshot() {
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root() || '';
    const versions = sc2Root ? listBaseVersions(sc2Root) : [];
    const preferredVersion = pickPreferredBaseVersion(versions);
    const maps = listMaps(sc2Root, PROJECT_ROOT);
    const interfaces = getLocalNetworkInterfaces();
    const replays = listReplays(PROJECT_ROOT);
    const hotkeysDir = getHotkeysDir(PROJECT_ROOT);
    const hotkeys = listHotkeys(PROJECT_ROOT);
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
        interfaces,
        interfacesDir,
        observerInterfaces,
        publicIp: this.publicIp,
        effectivePublicIp: config.customPublicIp || this.publicIp || null,
        directoryConnected: this.directory.connected || this.globalRelay.connected,
        directoryUrl: this.directory.directoryUrl,
        relayUrl: config.relayUrl || '',
        relayProvider: this.globalRelay.provider,
        replays,
        hotkeysDir,
        hotkeys,
        history,
        guestHelperStatus: this.guestHelperStatus,
      },
      lanLobbies: this._getMergedLobbies(),
      room: this._getRoomView(),
      matchStatus: this.matchStatus,
      lastUnlockResult: this.lastUnlockResult,
      activeIsSc2Guest: this.activeIsSc2Guest,
      globalPublishStatus: this.globalPublishStatus,
      observerBufferStatus: this.observerBufferStatus,
      observerBufferSeconds: this.observerBufferSeconds,
      observerProgress: this.observerProgress,
      liveView: this.liveView,
    };
  }

  _getMergedLobbies() {
    const byId = new Map();
    for (const l of this.globalRelay.getLobbies()) {
      byId.set(l.id, { ...l, source: 'global' });
    }
    for (const l of this.directory.getLobbies()) {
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
        isAdmin: true,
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
        state,
      };
    }
    return null;
  }

  _broadcastUi(payload) {
    this.uiWs.broadcast(payload);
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
        if (patch.hotkeyProfile) {
          try {
            applyHotkeyProfile(patch.hotkeyProfile, PROJECT_ROOT);
          } catch {
            // ignore
          }
        }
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
        return this._sendJson(res, 200, { ok: true, hotkeys: listHotkeys(PROJECT_ROOT) });
      }

      if (req.method === 'POST' && pathname === '/api/lobbies/refresh') {
        await this.globalRelay.requestDiscover();
        await this.directory.pollNow();
        return this._sendJson(res, 200, { ok: true, lobbies: this._getMergedLobbies() });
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
        await this._hostLaunchMatch();
        return this._sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/match/stop') {
        this._stopHostLiveReplayProducer();
        if (this.matchRunner) {
          const runner = this.matchRunner;
          await runner.stop();
          this.matchRunner = null;
          if (this.liveViewer.active) this.liveViewer.leave();
          else if (runner.nativeObserver) this._leaveNativeMatch('The observer left');
        }
        this._guestTurn = null;
        this.lastUnlockResult = null;
        this.activeIsSc2Guest = false;
        this.observerProgress = null;
        this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
        this._broadcastUi({ type: 'observer_progress', observerProgress: null });
        this._setMatchStatus('idle', 'Match stopped');
        if (this.role === 'host' && this.lobbyHost) {
          this.lobbyHost.resetToWaiting('Match ended by host.');
        }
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

      if (req.method === 'POST' && pathname === '/api/observer/watch') {
        const body = await this._readJsonBody(req).catch(() => ({}));
        this._stopObserverInitialBufferCountdown();
        this._observerAutoLaunchPending = false;
        await this._guestStartLiveObserver({ forceImmediate: Boolean(body?.immediate) });
        return this._sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/observer/control') {
        const body = await this._readJsonBody(req);
        if (body.action === 'buffer') {
          const sec = GOTV_BUFFER_OPTIONS.includes(Number(body.bufferSeconds))
            ? Number(body.bufferSeconds)
            : DEFAULT_GOTV_BUFFER_SECONDS;
          this.observerBufferSeconds = sec;
          if (this.matchRunner?._observerState) {
            this.matchRunner.setBufferSeconds(sec);
          } else if (this._observerAutoLaunchPending) {
            this._tickObserverInitialBuffer();
          }
          return this._sendJson(res, 200, { ok: true, bufferSeconds: sec });
        }
        if (!this.matchRunner || !this.matchRunner._observerState) {
          return this._sendJson(res, 400, { error: 'No replay is being watched.' });
        }
        if (body.action === 'speed') {
          this.matchRunner.setObserverSpeed(body.speed);
        } else if (body.action === 'jump_live') {
          this.matchRunner.jumpToLive();
        }
        return this._sendJson(res, 200, { ok: true });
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
    const chosenMap = maps.find((m) => m.relativePath === mapRelativePath) || maps[0] || null;
    const obsMods = listObserverInterfaces(PROJECT_ROOT);
    const chosenMod = observerInterfaceName
      ? obsMods.find((m) => m.name.toLowerCase() === String(observerInterfaceName).toLowerCase()) || null
      : null;
    const versions = listBaseVersions(sc2Root);
    const sc2Version = config.sc2Version || versions[0]?.name || '';

    const mode = hostMode || config.hostMode || 'public';
    const localIp = config.preferredIp || '127.0.0.1';
    const resolvedPublicIp = config.customPublicIp || this.publicIp;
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
    });

    await host.start();
    this.role = 'host';
    this.lobbyHost = host;

    host.on('state', () => {
      this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
    });
    host.on('tunnel_stats', (st) => {
      if (this.matchStatus.phase === 'in_game') {
        const pingTxt = st.pingMs != null ? `${st.pingMs}ms` : 'measuring...';
        const recTxt = st.recoveredPackets > 0 ? ` • ${st.recoveredPackets} lost pkt recovered` : '';
        this._setMatchStatus('in_game', `In-Game • Direct UDP+FEC (${pingTxt}${recTxt})`);
      }
    });

    this._advertiseLobby(host, { mode, localIp, region: config.region || 'Global' });
    this._broadcastUi({ type: 'room_update', room: this._getRoomView() });

    // Automatically forward ports on the host's router via UPnP when hosting globally
    if (mode === 'public' && localIp && localIp !== '127.0.0.1') {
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

  /** LAN-only lobbies are announced by UDP broadcast alone: nothing about them leaves the local network. */
  _advertiseLobby(host, { mode, localIp, region }) {
    this.discovery.advertise(() => ({ ...host.getSummary(), hostIp: localIp, hostMode: mode }));
    if (host.lanOnly) return;
    this.directory.advertise(() => ({ ...host.getSummary(), region }));
    this.globalRelay.advertise(() => ({
      ...host.getSummary(),
      hostMode: mode,
      relayMode: host.upnpOk === false,
      region,
    }));
  }

  /** @returns {Promise[]} the removals still under way */
  _stopAdvertisingLobby(host) {
    this.discovery.stopAdvertising(host.id);
    if (host.lanOnly) return []; // never listed, so do not send its id for removal either
    return [this.directory.stopAdvertising(host.id), this.globalRelay.stopAdvertising(host.id)];
  }

  // --- Lobby Guest Flow ---

  async _joinLobby({ hostIp, lobbyPort, lobbyId, password = '', preferRole = '' }) {
    this._leaveLobby();
    await this._ensureGuestHelperProbed();
    const ip = String(hostIp || '').trim();
    const port = parseInt(lobbyPort, 10);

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
          hasMap: false,
          turnScaling: TURN_PROTOCOL,
          nativeObserver: NATIVE_OBSERVER_PROTOCOL,
          viewerStream: VIEWER_STREAM_PROTOCOL,
          leadObserver: LEAD_OBSERVER_PROTOCOL,
          guestHelperStatus: this.guestHelperStatus,
          guestUnlockBlocked: this.guestHelperStatus?.canRunHelper === false,
        }));
      });

      ws.addEventListener('message', async (ev) => {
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

        if (msg.type && msg.type.startsWith('tunnel_')) {
          if (this.guestTunnel) {
            this.guestTunnel.handleMessage(msg);
          } else {
            this.guestPendingTunnelMsgs.push(msg);
          }
          return;
        }

        if (msg.type === 'mesh_signal') {
          if (msg.launchId !== this._guestTurn?.launchId || !msg.m) return;
          if (this.meshTunnel) this.meshTunnel.handleMessage(msg.m);
          else if (this._pendingMeshMsgs.length < 16) this._pendingMeshMsgs.push(msg.m);
          return;
        }

        if (msg.type === 'map_relay_url') {
          if (this._pendingRelayMapResolver) {
            const fn = this._pendingRelayMapResolver;
            this._pendingRelayMapResolver = null;
            fn(msg);
          }
          return;
        }

        if (msg.type === 'interface_relay_url') {
          if (this._pendingRelayInterfaceResolver) {
            const fn = this._pendingRelayInterfaceResolver;
            this._pendingRelayInterfaceResolver = null;
            fn(msg);
          }
          return;
        }

        if (msg.type === 'live_replay_relay_url') {
          if (this._pendingRelayLiveReplayResolver) {
            const fn = this._pendingRelayLiveReplayResolver;
            this._pendingRelayLiveReplayResolver = null;
            fn(msg);
          }
          return;
        }

        if (msg.type === 'lobby_pong' && typeof msg.ts === 'number') {
          const rtt = Math.max(1, Date.now() - msg.ts);
          this.guestPingMs = this.guestPingMs === null ? rtt : Math.round(this.guestPingMs * 0.6 + rtt * 0.4);
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'ping_report', pingMs: this.guestPingMs }));
          }
          return;
        }

        if (msg.type === 'welcome') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.role = 'guest';
          this.guestWs = ws;
          this.guestPeerId = msg.peerId;
          this.guestSlotIndex = msg.slotIndex ?? null;
          this.guestSpectatorRole = msg.spectatorRole || null;
          this.guestLobbyState = msg.state;
          this.guestPingMs = null;
          this._startGuestLobbyPing(ws);
          this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
          this._syncGuestMap(msg.state.map).catch(() => {});
          if (msg.state.observerInterface) {
            this._syncGuestInterface(msg.state.observerInterface).catch(() => {});
          }
          resolve();
        } else if (msg.type === 'state') {
          const prevSha = this.guestLobbyState?.map?.sha256;
          const prevModSha = this.guestLobbyState?.observerInterface?.sha256;
          this.guestLobbyState = msg.state;
          this._broadcastUi({ type: 'room_update', room: this._getRoomView() });
          if (msg.state.map && msg.state.map.sha256 !== prevSha) {
            this._syncGuestMap(msg.state.map).catch(() => {});
          }
          if (msg.state.observerInterface && msg.state.observerInterface.sha256 !== prevModSha) {
            this._syncGuestInterface(msg.state.observerInterface).catch(() => {});
          }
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
        } else if (msg.type === 'turn_propose') {
          this._guestAnswerTurnProposal(msg);
        } else if (msg.type === 'turn_commit') {
          this._guestCommitTurn(msg);
        } else if (msg.type === 'launch_abort') {
          this._guestAbortLaunch(msg);
        } else if (msg.type === 'observer_path') {
          this.liveViewer.openPath(msg);
        } else if (msg.type === 'observer_signal') {
          this.liveViewer.signal(msg.m);
        } else if (msg.type === 'observer_launch') {
          this._watchLive(msg);
        } else if (msg.type === 'observer_steer') {
          this.liveViewer.steer(msg);
        } else if (msg.type === 'observer_stop') {
          this.liveViewer.stopped(msg);
        } else if (msg.type === 'native_stop') {
          this._guestNativeStop(msg);
        } else if (msg.type === 'launch_prepare') {
          this.liveViewer.leave('A new match is starting');
          this._stopGuestTunnels();
          this._guestTurn = { launchId: msg.launchId, prepareMsg: null, turnMs: DEFAULT_TURN_MS, aborted: false, native: null };
          this._setMatchStatus('preparing', `Host is launching ${msg.map.name}...`);
          // Pre-warm Direct UDP hole-punching while Host creates the game!
          if (msg.useTunnel && msg.portConfig) {
            this._ensureGuestTunnel(msg).catch(() => {});
          }
          if (msg.native?.mesh) this._startMeshTunnel(msg);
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
              this._setMatchStatus('error', err.message || 'Failed to launch SC2 as match host');
            });
          }
        } else if (msg.type === 'launch_join') {
          this._guestLaunchMatch(msg).catch((err) => this._guestLaunchFailed(msg, err, 'Failed to join match'));
        } else if (msg.type === 'observer_match_started') {
          if (this.guestSpectatorRole) {
            this._observerAutoLaunchPending = true;
            this._observerMatchStartedAt = typeof msg.matchStartedAt === 'number' ? msg.matchStartedAt : Date.now();
            this._observerLatestSnapshotMeta = null;
            this._startObserverInitialBufferCountdown();
            this._setMatchStatus(
              'preparing',
              `Delayed replay: buffering 0 / ${this.observerBufferSeconds} s (${msg.map?.name || 'map'})`
            );
            this._syncGuestMap(msg.map).catch(() => {});
            if (msg.observerInterface) {
              this._syncGuestInterface(msg.observerInterface).catch(() => {});
            }
          }
        } else if (msg.type === 'live_replay_ready') {
          this._observerLatestSnapshotMeta = {
            seq: msg.seq || 1,
            durationSec: typeof msg.durationSec === 'number' ? msg.durationSec : 0,
            matchEnded: Boolean(msg.matchEnded),
            updatedAt: msg.updatedAt || Date.now(),
          };
          if (this.matchRunner && this.matchRunner._observerState) {
            this.matchRunner.notifyLiveReplayAvailable(msg);
          } else if (this._observerAutoLaunchPending && this.guestSpectatorRole) {
            this._tickObserverInitialBuffer();
          }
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

  async _syncGuestMap(mapMeta) {
    if (!mapMeta || !mapMeta.fileName) return null;
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) return null;

    const safeFileName = path.basename(mapMeta.fileName);
    const sc2StageDir = path.join(sc2Root, 'Maps', 'SC2LAN');
    const sc2StagePath = path.join(sc2StageDir, safeFileName);

    const stageIntoSC2Maps = (sourcePath) => {
      try {
        if (!fs.existsSync(sc2StageDir)) fs.mkdirSync(sc2StageDir, { recursive: true });
        if (path.resolve(sourcePath).toLowerCase() !== path.resolve(sc2StagePath).toLowerCase()) {
          fs.copyFileSync(sourcePath, sc2StagePath);
        }
        return sc2StagePath;
      } catch {
        return sourcePath;
      }
    };

    // 1. Check if we already have a matching map locally (in app maps/ or SC2/Maps/)
    const localMaps = listMaps(sc2Root, PROJECT_ROOT);
    for (const m of localMaps) {
      if (m.fileName.toLowerCase() === safeFileName.toLowerCase()) {
        if (!mapMeta.sha256 || hashFileSha256(m.fullPath) === mapMeta.sha256) {
          this.guestSyncedMapPath = stageIntoSC2Maps(m.fullPath);
          if (this.guestWs && this.guestWs.readyState === 1) {
            this.guestWs.send(JSON.stringify({ type: 'map_synced' }));
          }
          return this.guestSyncedMapPath;
        }
      }
    }

    // 2. Download .SC2Map from Host (over HTTP directly, or via Relay upload if host is behind NAT)
    const fallbackDir = path.join(PROJECT_ROOT, 'maps', 'SC2LAN');
    let destPath = sc2StagePath;
    try {
      if (!fs.existsSync(sc2StageDir)) fs.mkdirSync(sc2StageDir, { recursive: true });
    } catch {
      if (!fs.existsSync(fallbackDir)) fs.mkdirSync(fallbackDir, { recursive: true });
      destPath = path.join(fallbackDir, safeFileName);
    }

    let downloadUrl = this.guestRemoteBaseUrl ? `${this.guestRemoteBaseUrl}/map` : null;
    if (this.guestWs?.isRelay) {
      this._setMatchStatus('syncing', `Requesting map ${safeFileName} via relay...`);
      const relayInfo = await new Promise((resolve) => {
        const t = setTimeout(() => {
          this._pendingRelayMapResolver = null;
          resolve({ error: 'Timed out waiting for host map upload' });
        }, 30000);
        this._pendingRelayMapResolver = (msg) => {
          clearTimeout(t);
          resolve(msg);
        };
        this.guestWs.send(JSON.stringify({ type: 'request_map_relay' }));
      });
      if (!relayInfo?.url) {
        throw new Error(relayInfo?.error || 'Failed to obtain relay map URL');
      }
      downloadUrl = relayInfo.url;
    }

    if (!downloadUrl) return null;
    this._setMatchStatus('syncing', `Downloading map ${safeFileName}...`);
    const resp = await fetch(downloadUrl);
    if (!resp.ok) {
      throw new Error(`Failed to download map (${resp.status})`);
    }
    const arrayBuf = await resp.arrayBuffer();
    fs.writeFileSync(destPath, Buffer.from(arrayBuf));
    this.guestSyncedMapPath = destPath;
    this._setMatchStatus('idle', `Map synced: ${safeFileName}`);

    if (this.guestWs && this.guestWs.readyState === 1) {
      this.guestWs.send(JSON.stringify({ type: 'map_synced' }));
    }
    return destPath;
  }

  _startGuestLobbyPing(ws) {
    if (this.guestPingTimer) {
      clearInterval(this.guestPingTimer);
      this.guestPingTimer = null;
    }
    const sendPing = () => {
      if (this.guestWs !== ws || ws.readyState !== 1) return;
      // Only pause lobby WS pings when Direct UDP tunnel is actively measuring live in-game RTT
      if (this.guestLobbyState?.status === 'in_game' && this.guestTunnel?.directUdpReady) return;
      try {
        ws.send(JSON.stringify({ type: 'lobby_ping', ts: Date.now() }));
      } catch { /* ignore */ }
    };
    sendPing();
    this.guestPingTimer = setInterval(sendPing, ws.isRelay ? RELAY_LOBBY_PING_MS : LOBBY_PING_MS);
  }

  async _syncGuestInterface(modMeta) {
    if (!modMeta || !modMeta.fileName) return null;
    const safeFileName = path.basename(modMeta.fileName);

    // 1. Check if we already have this .SC2Interface locally
    const localMods = listObserverInterfaces(PROJECT_ROOT);
    for (const m of localMods) {
      if (m.fileName.toLowerCase() === safeFileName.toLowerCase()) {
        if (!modMeta.sha256 || hashFileSha256(m.fullPath) === modMeta.sha256) {
          if (this.guestWs && this.guestWs.readyState === 1) {
            this.guestWs.send(JSON.stringify({ type: 'interface_synced' }));
          }
          return m.fullPath;
        }
      }
    }

    // 2. Download .SC2Interface from Host (over HTTP directly, or via Relay upload if host is behind NAT)
    let downloadUrl = this.guestRemoteBaseUrl ? `${this.guestRemoteBaseUrl}/interface` : null;
    if (this.guestWs?.isRelay) {
      const relayInfo = await new Promise((resolve) => {
        const t = setTimeout(() => {
          this._pendingRelayInterfaceResolver = null;
          resolve({ error: 'Timed out waiting for host observer mod upload' });
        }, 30000);
        this._pendingRelayInterfaceResolver = (msg) => {
          clearTimeout(t);
          resolve(msg);
        };
        this.guestWs.send(JSON.stringify({ type: 'request_interface_relay' }));
      });
      if (!relayInfo?.url) return null;
      downloadUrl = relayInfo.url;
    }

    if (!downloadUrl) return null;
    const docsDir = detectSC2DocsDir();
    const targetDir = docsDir ? path.join(docsDir, 'Interfaces') : getInterfacesDir(PROJECT_ROOT);
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const destPath = path.join(targetDir, safeFileName);

    const resp = await fetch(downloadUrl);
    if (!resp.ok) return null;
    const arrayBuf = await resp.arrayBuffer();
    fs.writeFileSync(destPath, Buffer.from(arrayBuf));
    if (this.guestWs && this.guestWs.readyState === 1) {
      this.guestWs.send(JSON.stringify({ type: 'interface_synced' }));
    }
    return destPath;
  }

  /** Leaves at once. The returned promise never rejects; it settles when lists and router are cleaned up too. */
  /** `keepWatching`: the lobby is gone, but a live view here still plays what it has received. */
  _leaveLobby({ keepWatching = false } = {}) {
    const cleanup = [];
    const watching = this.liveViewer.active;
    if (keepWatching) this.liveViewer.disconnected();
    else this.liveViewer.close();
    // Without the lobby host nobody can confirm that both PCs use the same turn length.
    if (isScaledTurn(this._guestTurn?.turnMs) && this.guestLobbyState?.turnInterval?.phase !== 'verified') {
      this._guestAbortLaunch({ launchId: this._guestTurn.launchId, reason: 'Lost the lobby connection during launch' });
    }
    if (this.role === 'guest' && !watching && this.matchRunner?.nativeObserver) this._leaveNativeMatch('The observer left the lobby');
    this._guestTurn = null;
    this._stopHostLiveReplayProducer();
    this._stopObserverInitialBufferCountdown();
    if (this.guestPingTimer) {
      clearInterval(this.guestPingTimer);
      this.guestPingTimer = null;
    }
    if (this.role === 'host' && this.lobbyHost) {
      cleanup.push(...this._stopAdvertisingLobby(this.lobbyHost));
      this.lobbyHost.close();
      this.lobbyHost = null;
    }
    if (this.upnpState) {
      const { service, mapped } = this.upnpState;
      this.upnpState = null;
      cleanup.push(removeForwardedPorts(service, mapped));
    }
    this._stopGuestTunnels();
    if (this.guestWs) {
      try { this.guestWs.close(); } catch { /* ignore */ }
      this.guestWs = null;
    }
    this.role = null;
    this.guestPeerId = null;
    this.guestSlotIndex = null;
    this.guestSpectatorRole = null;
    this.guestLobbyState = null;
    this.guestRemoteBaseUrl = null;
    this.guestSyncedMapPath = null;
    this.guestPingMs = null;
    this._pendingRelayMapResolver = null;
    this._pendingRelayInterfaceResolver = null;
    this._pendingRelayLiveReplayResolver = null;
    this._observerAutoLaunchPending = false;
    this._observerMatchStartedAt = null;
    this._observerLatestSnapshotMeta = null;
    this.observerBufferStatus = null;
    this.observerProgress = null;
    this.globalPublishStatus = null;
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this._broadcastUi({ type: 'global_publish_status', status: null });
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
    this._broadcastUi({ type: 'observer_buffer_status', observerBufferStatus: null });
    this._broadcastUi({ type: 'observer_progress', observerProgress: null });
    this._broadcastUi({ type: 'room_update', room: null });
    return Promise.allSettled(cleanup);
  }

  async _handleLobbyAction(body) {
    if (this.role === 'host' && this.lobbyHost) {
      const { action } = body;
      if (action === 'set_race') {
        this.lobbyHost.updateHostSlot({ race: body.race });
      } else if (action === 'set_ready' || action === 'player_ready' || action === 'toggle_ready') {
        const hostSlot = this.lobbyHost.slots.find((s) => s.peerId === 'host');
        const nextReady = action === 'toggle_ready' || body.ready === undefined ? !hostSlot?.ready : Boolean(body.ready);
        this.lobbyHost.updateHostSlot({ ready: nextReady });
      } else if (action === 'configure_slot') {
        this.lobbyHost.configureSlot(body.index, body);
      } else if (action === 'assign_role') {
        this.lobbyHost.assignPeerRole('host', body.targetPeerId, body.targetRole);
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
          this.guestWs.send(JSON.stringify({ type: 'set_ready', ready: Boolean(body.ready) }));
        }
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

  // --- Match Launch Orchestration ---

  async _hostLaunchMatch() {
    if (this.role !== 'host' || !this.lobbyHost) {
      throw new Error('Only the lobby host can launch the match.');
    }
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) throw new Error('StarCraft II installation not found.');

    const launchPayload = this.lobbyHost.prepareLaunch();
    const runner = new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    this.matchRunner = runner;
    this.activeIsSc2Guest = Boolean(launchPayload.swapSc2Host);
    this.lastUnlockResult = this.activeIsSc2Guest ? { ok: null, status: 'pending', exitCode: null, slot: null, bytesWritten: 0, error: null, ts: Date.now() } : null;
    this._broadcastUi({ type: 'unlock_result', unlockResult: this.lastUnlockResult, activeIsSc2Guest: this.activeIsSc2Guest });

    runner.on('unlock_result', (res) => {
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      this.lobbyHost?.setHostUnlockResult(res);
    });
    runner.on('status', (st) => {
      this._setMatchStatus(st.phase, st.message, st);
      if (st.phase === 'in_game') {
        this._startHostLiveReplayProducer(runner);
      }
    });
    runner.on('ended', (info) => {
      this._stopHostLiveReplayProducer();
      if (info.replayPath && fs.existsSync(info.replayPath) && this.lobbyHost?.replayViewers().length) {
        try {
          const finalBuf = fs.readFileSync(info.replayPath);
          this.lobbyHost.publishLiveReplay(finalBuf, { matchEnded: true });
        } catch { /* ignore */ }
      }
      this._onMatchEnded(launchPayload.map.name, launchPayload.slots, info);
      this.lobbyHost?.resetToWaiting('Match finished. Returned to lobby.');
    });
    runner.on('error', (err) => {
      this._stopHostLiveReplayProducer();
      this._setMatchStatus('error', err.message || 'SC2 launch error');
      this.lobbyHost?.resetToWaiting(`Launch error: ${err.message}`);
    });

    const hostMySlot = launchPayload.slots.find((s) => s.peerId === 'host') || launchPayload.slots[0];

    const lobby = this.lobbyHost;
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
      this._stopHostLiveReplayProducer();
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
    const negotiated = lobby.negotiateTurnInterval(launchPayload, { localCheck: () => this._checkTurnCapability() });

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
    const measure = async (tunnel) => summarizeRtt((await tunnel?.measureRtt()) || []);
    const [rtt, meshRtt] = await Promise.all([measure(this.guestTunnel), measure(this.meshTunnel)]);
    const samePc = native?.samePc ? { medianMs: 0, p90Ms: 0 } : null;
    this._sendTurn('turn_rtt', launchId, { rtt: rtt || samePc, ...(native ? { meshRtt: meshRtt || samePc } : {}) });
  }

  _guestAnswerTurnProposal({ launchId, turnMs, nativeObserver }) {
    const turn = this._guestTurn;
    if (!turn || turn.aborted || turn.launchId !== launchId) return;
    const known = isScaledTurn(turnMs) || (nativeObserver === true && turnMs === DEFAULT_TURN_MS);
    // At the default turn length, only the start gate and the Observer need the helper.
    const needsHelper = isScaledTurn(turnMs) || turn.prepareMsg?.sc2Role !== 'guest';
    let check = { ok: true };
    if (!known) check = { ok: false, reason: 'unknown turn length' };
    else if (needsHelper) check = this._checkTurnCapability();
    this._sendTurn('turn_accept', launchId, { turnMs, ok: check.ok, reason: check.reason || null });
  }

  _guestCommitTurn({ launchId, turnMs, nativeObserver, observerReason }) {
    const turn = this._guestTurn;
    if (!turn?.prepareMsg || turn.aborted || turn.launchId !== launchId) return;
    const msg = { ...turn.prepareMsg, turnMs };
    turn.turnMs = turnMs;
    turn.prepareMsg = null;
    turn.native = nativeObserver ? msg.native : null;
    if (msg.native && !nativeObserver) this._stopMeshTunnel();
    if (msg.sc2Role === 'observer') {
      if (nativeObserver) return; // launch_join follows once the game exists
      this._stopGuestTunnels();
      this._guestTurn = null;
      this._setMatchStatus('preparing', `Waiting for the delayed replay (no live view: ${observerReason || 'not available'})`);
      return;
    }
    if (msg.sc2Role !== 'host') return; // launch_join follows once the game exists
    this._guestLaunchAsSc2Host(msg).catch((err) => this._guestLaunchFailed(msg, err, 'Failed to launch SC2 as match host'));
  }

  _guestLaunchFailed({ launchId, turnMs }, err, fallbackText) {
    const turn = this._guestTurn;
    if (turn?.launchId === launchId && turn.aborted) return; // already reported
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

  // --- Native Observer: this PC observes, or plays while another peer of the lobby host does ---

  /** The direct edge between the two peers. The lobby host passes on both sides' addresses. */
  _startMeshTunnel({ launchId, native }) {
    this._stopMeshTunnel({ keepPending: true });
    const { mesh } = native;
    const tunnel = new SC2Tunnel({
      role: mesh.role,
      ports: mesh.ports,
      wanUdpPort: mesh.wanUdpPort,
      relayMode: true,
      lanCandidates: true,
      silenceMs: mesh.silenceMs,
      onSilent: () => this._sendTurn('native_left', launchId, { failed: true, reason: 'The observer and the other player lost their connection' }),
      onRemoteUdp: () => this._announcer?.answered(),
      sendControl: (m) => this._sendTurn('mesh_signal', launchId, { m }),
    });
    this.meshTunnel = tunnel;
    this._announcer = native.role === 'host' ? new LobbyAnnouncer((msg) => tunnel.sendLocalUdp(msg)) : null;
    for (const m of this._pendingMeshMsgs.splice(0)) tunnel.handleMessage(m);
    tunnel.start().catch(() => {});
  }

  _stopMeshTunnel({ keepPending = false } = {}) {
    this._announcer?.stop();
    this._announcer = null;
    if (!keepPending) this._pendingMeshMsgs = [];
    try { this.meshTunnel?.stop(); } catch { /* ignore */ }
    this.meshTunnel = null;
  }

  _stopGuestTunnels() {
    this._stopMeshTunnel();
    try { this.guestTunnel?.stop(); } catch { /* ignore */ }
    this.guestTunnel = null;
    this.guestPendingTunnelMsgs = [];
  }

  _guestObserverLostHost() {
    if (!this.matchRunner?.nativeObserver) return;
    this._leaveNativeMatch('The observer lost the connection to the lobby host', { failed: true });
    this._setMatchStatus('error', 'Observing ended: lost the connection to the lobby host');
  }

  /** The lobby host ended the native view; for the other player only the extra edge closes. */
  _guestNativeStop({ launchId, reason }) {
    if (this._guestTurn?.launchId !== launchId) return;
    if (!this.guestSpectatorRole) {
      this._stopMeshTunnel();
      return;
    }
    const wasRunning = this._closeNativeObserver();
    if (wasRunning) this._setMatchStatus('idle', `Observing ended: ${String(reason || 'match over').slice(0, 200)}`);
  }

  _closeNativeObserver() {
    const runner = this.matchRunner?.nativeObserver ? this.matchRunner : null;
    if (runner) {
      this.matchRunner = null;
      runner.abortLaunch().catch(() => {}); // it answers no API request, so end the process
    }
    this._stopGuestTunnels();
    this._guestTurn = null;
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
    return Boolean(runner);
  }

  /** This PC stops observing; the players must close their edges, or the match would stall. */
  _leaveNativeMatch(reason, { failed = false } = {}) {
    if (this._guestTurn) this._sendTurn('native_left', this._guestTurn.launchId, { failed, reason });
    this._closeNativeObserver();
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
      ...(launchMsg.sc2Role === 'observer'
        ? { ports: launchMsg.native.ports, lanCandidates: true, silenceMs: launchMsg.native.silenceMs, onSilent: () => this._guestObserverLostHost() }
        : {}),
      onLocalUdp: (msg) => this._announcer?.handle(msg),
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
        if (typeof st.pingMs === 'number' && this.guestWs && this.guestWs.readyState === 1) {
          if (this.guestPingMs === null || Math.abs(this.guestPingMs - st.pingMs) >= 2) {
            this.guestPingMs = st.pingMs;
            try {
              this.guestWs.send(JSON.stringify({ type: 'ping_report', pingMs: st.pingMs }));
            } catch { /* ignore */ }
          }
        }
        if (this.matchStatus.phase === 'in_game') {
          const pingTxt = st.pingMs != null ? `${st.pingMs}ms` : 'measuring...';
          const recTxt = st.recoveredPackets > 0 ? ` • ${st.recoveredPackets} lost pkt recovered` : '';
          this._setMatchStatus('in_game', `In-Game • Direct UDP+FEC (${pingTxt}${recTxt})`);
        }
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

  async _guestLaunchAsSc2Host(launchMsg) {
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) throw new Error('StarCraft II installation not found.');

    const mapPath = this.guestSyncedMapPath || (await this._syncGuestMap(launchMsg.map));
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

    await this._ensureGuestTunnel(launchMsg);
    this._assertGuestLaunch(launchMsg);

    const runner = new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    this._watchGuestTurn(runner, launchMsg);
    this.matchRunner = runner;
    this.activeIsSc2Guest = false;
    this.lastUnlockResult = null;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });

    runner.on('unlock_result', (res) => {
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      if (this.guestWs && this.guestWs.readyState === 1) {
        try {
          this.guestWs.send(JSON.stringify({ type: 'unlock_result', ...res }));
        } catch { /* ignore */ }
      }
    });
    runner.on('status', (st) => this._setMatchStatus(st.phase, st.message, st));
    runner.on('created', () => {
      if (this.guestWs && this.guestWs.readyState === 1) {
        this.guestWs.send(JSON.stringify({ type: 'sc2_game_created' }));
      }
    });
    runner.on('ended', (info) => {
      this._stopGuestTunnels();
      this._onMatchEnded(launchMsg.map.name, launchMsg.slots, info);
    });
    runner.on('error', (err) => {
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

    const mapPath = this.guestSyncedMapPath || (await this._syncGuestMap(launchMsg.map));
    const mySlot =
      launchMsg.slots.find((s) => s.peerId === this.guestPeerId) ||
      (this.guestSlotIndex !== null ? launchMsg.slots[this.guestSlotIndex] : null) || {
        type: this.guestSpectatorRole ? 'observer' : 'human',
        name: config.playerName,
        race: config.defaultRace || 'Random',
      };

    // Reuse pre-warmed direct UDP tunnel (or start it now if not already running)
    await this._ensureGuestTunnel(launchMsg);
    this._assertGuestLaunch(launchMsg);

    const runner = new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    this._watchGuestTurn(runner, launchMsg);
    this.matchRunner = runner;
    this.activeIsSc2Guest = true;
    this.lastUnlockResult = { ok: null, status: 'pending', exitCode: null, slot: null, bytesWritten: 0, error: null, ts: Date.now() };
    this._broadcastUi({ type: 'unlock_result', unlockResult: this.lastUnlockResult, activeIsSc2Guest: true });

    runner.on('unlock_result', (res) => {
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      if (this.guestWs && this.guestWs.readyState === 1) {
        try {
          this.guestWs.send(JSON.stringify({ type: 'unlock_result', ...res }));
        } catch { /* ignore */ }
      }
    });
    runner.on('status', (st) => this._setMatchStatus(st.phase, st.message, st));
    runner.on('ended', (info) => {
      if (runner.nativeObserver) {
        const failed = info.reason === 'observer_failed';
        this._leaveNativeMatch(failed ? `The observer's view failed: ${info.error}` : 'The observer closed SC2', { failed });
        this._setMatchStatus(failed ? 'error' : 'idle', failed ? `Observing ended: ${info.error}` : 'Observing ended');
        return;
      }
      this._stopGuestTunnels();
      this._onMatchEnded(launchMsg.map.name, launchMsg.slots, info);
    });
    runner.on('error', (err) => {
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

  _startHostLiveReplayProducer(runner) {
    this._stopHostLiveReplayProducer();
    const captureOnce = async () => {
      if (this.role !== 'host' || !this.lobbyHost || this.matchRunner !== runner) return;
      if (!this.lobbyHost.replayViewers().length) return; // nobody needs a replay
      const snap = await runner.saveReplaySnapshot();
      if (snap?.data?.length && this.lobbyHost) {
        this.lobbyHost.publishLiveReplay(snap.data, { matchEnded: false });
      }
    };
    // First snapshot 6s into match (ensures non-zero game loops), then every 10s
    this._liveReplayInitialTimer = setTimeout(() => {
      this._liveReplayInitialTimer = null;
      captureOnce().catch(() => {});
      this._liveReplayTimer = setInterval(() => {
        captureOnce().catch(() => {});
      }, 10000);
    }, 6000);
  }

  _stopHostLiveReplayProducer() {
    if (this._liveReplayInitialTimer) {
      clearTimeout(this._liveReplayInitialTimer);
      this._liveReplayInitialTimer = null;
    }
    if (this._liveReplayTimer) {
      clearInterval(this._liveReplayTimer);
      this._liveReplayTimer = null;
    }
  }

  async _fetchLiveReplayFromHost() {
    if (!this.guestWs) throw new Error('Not connected to lobby host.');

    if (this.guestWs.isRelay) {
      const relayInfo = await new Promise((resolve) => {
        const t = setTimeout(() => {
          this._pendingRelayLiveReplayResolver = null;
          resolve({ error: 'Timed out waiting for host live replay upload' });
        }, 25000);
        this._pendingRelayLiveReplayResolver = (msg) => {
          clearTimeout(t);
          resolve(msg);
        };
        this.guestWs.send(JSON.stringify({ type: 'request_live_replay_relay' }));
      });
      if (!relayInfo?.url) {
        throw new Error(relayInfo?.error || 'Live replay snapshot not available yet.');
      }
      const resp = await fetch(relayInfo.url);
      if (!resp.ok) throw new Error(`Failed to fetch relay live replay (${resp.status})`);
      const data = Buffer.from(await resp.arrayBuffer());
      return {
        data,
        seq: relayInfo.seq || 1,
        matchEnded: Boolean(relayInfo.matchEnded),
      };
    }

    if (!this.guestRemoteBaseUrl) {
      throw new Error('Host HTTP URL is unavailable.');
    }
    const resp = await fetch(`${this.guestRemoteBaseUrl}/live-replay`);
    if (!resp.ok) {
      throw new Error(resp.status === 404 ? 'Waiting for host to publish first live snapshot...' : `Live replay fetch failed (${resp.status})`);
    }
    const data = Buffer.from(await resp.arrayBuffer());
    const seq = parseInt(resp.headers.get('x-replay-seq') || '1', 10) || 1;
    const matchEnded = resp.headers.get('x-match-ended') === '1';
    return { data, seq, matchEnded };
  }

  // --- Watching live: this PC's own SC2 plays the match history of the lobby host's observer ---

  _createLiveViewer() {
    return new LiveViewer({
      send: (msg) => {
        if (this.guestWs?.readyState !== 1) return;
        try { this.guestWs.send(JSON.stringify(msg)); } catch { /* the connection is closing */ }
      },
      directLink: () => {
        const ws = this.guestWs;
        if (ws?.readyState !== 1 || ws.isRelay) return null;
        return { send: (bytes) => ws.send(bytes), queued: () => ws.bufferedAmount || 0 };
      },
      createRunner: () => {
        const config = this.configStore.get();
        const sc2Root = config.sc2Root || detectSC2Root();
        return new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
      },
      prepareFiles: async ({ map, observerInterface }) => {
        if (observerInterface) await this._syncGuestInterface(observerInterface).catch(() => {});
        return this.guestSyncedMapPath || this._syncGuestMap(map);
      },
      onView: (view) => {
        this.liveView = view;
        this._broadcastUi({ type: 'live_view', liveView: view });
      },
      onRunner: (runner, message, failed) => {
        this.matchRunner = runner;
        runner?.on('status', (st) => this._setMatchStatus(st.phase, st.message, st));
        this._setMatchStatus(runner ? 'preparing' : failed ? 'error' : 'idle', message);
      },
    });
  }

  _watchLive(msg) {
    if (this.matchRunner && !this.liveViewer.active) {
      this.liveViewer.send({ type: 'observer_left', stream: msg.stream, failed: true, reason: 'StarCraft II is already in use on their PC' });
      return;
    }
    this._stopObserverInitialBufferCountdown();
    this._observerAutoLaunchPending = false;
    this.liveViewer.launch(msg);
  }

  _startObserverInitialBufferCountdown() {
    this._stopObserverInitialBufferCountdown();
    this._tickObserverInitialBuffer();
    this._observerBufferTimer = setInterval(() => {
      if (!this._observerAutoLaunchPending || this.matchRunner?.running) {
        this._stopObserverInitialBufferCountdown();
        return;
      }
      this._tickObserverInitialBuffer();
    }, 1000);
  }

  _stopObserverInitialBufferCountdown() {
    if (this._observerBufferTimer) {
      clearInterval(this._observerBufferTimer);
      this._observerBufferTimer = null;
    }
    if (this.observerBufferStatus !== null) {
      this.observerBufferStatus = null;
      this._broadcastUi({ type: 'observer_buffer_status', observerBufferStatus: null });
    }
  }

  _tickObserverInitialBuffer() {
    if (!this._observerAutoLaunchPending || !this.guestSpectatorRole || this.matchRunner?.running) return;
    const snap = this._observerLatestSnapshotMeta;
    const elapsedSec = this._observerMatchStartedAt
      ? Math.max(0, Math.floor((Date.now() - this._observerMatchStartedAt) / 1000))
      : 0;
    const durationSec = Math.max(snap?.durationSec || 0, elapsedSec);
    const gate = evaluateInitialGotvBuffer({
      durationSec,
      initialBufferSec: this.observerBufferSeconds,
      matchEnded: Boolean(snap?.matchEnded),
      forceImmediate: false,
    });

    this.observerBufferStatus = {
      buffering: true,
      bufferedSec: gate.bufferedSec,
      targetSec: gate.targetSec,
      remainingSec: gate.remainingSec,
      hasSnapshot: Boolean(snap && snap.seq > 0),
      seq: snap?.seq || 0,
      matchEnded: Boolean(snap?.matchEnded),
    };
    this._broadcastUi({ type: 'observer_buffer_status', observerBufferStatus: this.observerBufferStatus });

    // Only spawn Active SC2 once we have BOTH a real snapshot from Host AND >= initialBufferSec accumulated
    if (gate.readyToLaunch && snap && snap.seq > 0) {
      this._stopObserverInitialBufferCountdown();
      this._observerAutoLaunchPending = false;
      this._guestStartLiveObserver({ forceImmediate: false }).catch((err) => {
        this._setMatchStatus('error', err.message || 'Failed to open the delayed replay');
      });
    } else if (this.matchStatus.phase === 'preparing') {
      this._setMatchStatus(
        'preparing',
        `Delayed replay: buffering ${gate.bufferedSec} / ${gate.targetSec} s`
      );
    }
  }

  async _guestStartLiveObserver({ forceImmediate = false } = {}) {
    if (this.role !== 'guest' || !this.guestLobbyState) {
      throw new Error('Join a lobby as a Spectator to watch live.');
    }
    if (this.matchRunner?.running) {
      return;
    }
    this._stopObserverInitialBufferCountdown();
    const config = this.configStore.get();
    const sc2Root = config.sc2Root || detectSC2Root();
    if (!sc2Root) throw new Error('StarCraft II installation not found.');

    const mapMeta = this.guestLobbyState.map;
    if (mapMeta) {
      await this._syncGuestMap(mapMeta).catch(() => {});
    }
    if (this.guestLobbyState.observerInterface) {
      await this._syncGuestInterface(this.guestLobbyState.observerInterface).catch(() => {});
    }

    this._setMatchStatus('syncing', 'Downloading the replay so far...');
    const initial = await this._fetchLiveReplayFromHost();

    const runner = new SC2MatchRunner({ sc2Root, projectRoot: PROJECT_ROOT, config });
    this.matchRunner = runner;
    this.activeIsSc2Guest = false;
    this.lastUnlockResult = null;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });

    runner.on('unlock_result', (res) => {
      this.lastUnlockResult = res;
      this._broadcastUi({ type: 'unlock_result', unlockResult: res, activeIsSc2Guest: this.activeIsSc2Guest });
      if (this.guestWs && this.guestWs.readyState === 1) {
        try {
          this.guestWs.send(JSON.stringify({ type: 'unlock_result', ...res }));
        } catch { /* ignore */ }
      }
    });
    runner.on('status', (st) => this._setMatchStatus(st.phase, st.message, st));
    runner.on('observer_progress', (prog) => {
      this.observerProgress = prog;
      this._broadcastUi({ type: 'observer_progress', observerProgress: prog });
    });
    runner.on('ended', () => {
      if (this.matchRunner === runner) this.matchRunner = null;
      this.observerProgress = null;
      this._broadcastUi({ type: 'observer_progress', observerProgress: null });
      this._setMatchStatus('idle', 'Observer session closed');
    });
    runner.on('error', (err) => {
      if (this.matchRunner === runner) this.matchRunner = null;
      this.observerProgress = null;
      this._broadcastUi({ type: 'observer_progress', observerProgress: null });
      this._setMatchStatus('error', err.message || 'SC2 Observer error');
    });

    await runner.launchLiveObserver({
      mapName: mapMeta?.name || 'Live Match',
      observerInterfaceName: this.guestLobbyState.observerInterface?.name || '',
      initialReplayData: initial.data,
      initialSeq: initial.seq,
      initialMatchEnded: initial.matchEnded,
      fetchLatestReplay: () => this._fetchLiveReplayFromHost(),
      bufferSeconds: this.observerBufferSeconds,
    });
  }

  _onMatchEnded(mapName, slots, info) {
    this.matchRunner = null;
    this._guestTurn = null;
    this.lastUnlockResult = null;
    this.activeIsSc2Guest = false;
    this._broadcastUi({ type: 'unlock_result', unlockResult: null, activeIsSc2Guest: false });
    const myResult = (info.results || []).find((r) => r.playerId === info.myPlayerId);
    const outcome = myResult?.resultName || (info.reason === 'process_exit' ? 'Closed' : 'Completed');

    this.configStore.addMatchRecord({
      mapName,
      outcome,
      players: slots
        .filter((s) => s.type === 'human' || s.type === 'ai')
        .map((s) => ({ name: s.name, race: s.race, type: s.type })),
      replayPath: info.replayPath || null,
    });

    this._setMatchStatus('idle', `Match ended (${outcome})`);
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
      this._stopHostLiveReplayProducer();
      const runner = this.matchRunner;
      if (runner) {
        // SC2 goes first: the tunnels must still be up for it to leave the match properly.
        if (!await settleWithin(runner.stop(), RUNNER_STOP_LIMIT_MS)) await settleWithin(runner.abortLaunch(), 1000);
        this.matchRunner = null;
        if (this.liveViewer.active) this.liveViewer.leave();
        else if (runner.nativeObserver) this._leaveNativeMatch('The observer left');
      }
      const inLobby = Boolean(this.role);
      const left = this._leaveLobby();
      if (inLobby) {
        await Promise.all([
          settleWithin(left, NETWORK_CLEANUP_LIMIT_MS),
          new Promise((resolve) => setTimeout(resolve, GOODBYE_MS)),
        ]);
      }
    } catch (err) {
      console.error('[SC2 LAN Client] Shutdown cleanup failed:', err); // the app must still quit
    }
    this._broadcastUi({ type: 'server_stopped' }); // also lifts the page's own "leave?" question
    await this.appWindow.close();
  }

  /** The user closed the app window. When idle the server goes too; a lobby or match keeps it alive. */
  async _onAppWindowClosed(graceMs = WINDOW_CLOSED_GRACE_MS) {
    const active = () => Boolean(this.role || this.matchRunner);
    await new Promise((resolve) => setTimeout(resolve, graceMs));
    if (this._shutdownPromise || this.appWindow.open) return;
    if (active()) {
      console.log('[SC2 LAN Client] App window closed during a lobby or match: the server keeps running.');
      return;
    }
    if (await this.appWindow.refresh() || active() || this._shutdownPromise) return;
    console.log('[SC2 LAN Client] App window closed while idle.');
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

  stop() {
    this._leaveLobby();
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

  process.on('SIGINT', () => {
    daemon.stop();
    process.exit(0);
  });
}

module.exports = { LocalAppDaemon, isLocalUiRequest };
