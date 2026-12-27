'use strict';

const state = {
  config: null,
  env: null,
  lanLobbies: [],
  room: null,
  matchStatus: { phase: 'idle', message: 'Ready' },
  lastUnlockResult: null,
  activeIsSc2Guest: false,
  globalPublishStatus: null,
  connectionPath: null, // 'Direct IPv4' | 'Direct IPv6' | 'Relayed (TURN)'
  liveView: null, // this PC watching live: { state, behindMs }
  activeView: 'lobbies',
  serverStopped: false,
  quitting: false,
  mapFilter: '',
};

// --- Helpers ---

async function api(path, body) {
  const opts = body !== undefined
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { method: 'GET' };
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function toast(message, level = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// --- Navigation ---

const VIEW_TITLES = {
  lobbies: 'Lobbies',
  host: 'Host Game',
  room: 'Active Lobby',
  maps: 'Maps',
  replays: 'Replays & History',
  settings: 'Settings',
};

function switchView(viewName) {
  state.activeView = viewName;
  document.getElementById('view-title').textContent = VIEW_TITLES[viewName] || 'DirectLock';
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${viewName}`);
  });
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

// --- WebSocket Connection to Local Daemon ---

function connectWs() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.addEventListener('message', (ev) => {
    if (state.serverStopped) return; // the page it would update is gone
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    if (msg.type === 'snapshot') {
      state.config = msg.config;
      state.env = msg.env;
      state.lanLobbies = msg.lanLobbies || [];
      state.room = msg.room;
      state.matchStatus = msg.matchStatus || { phase: 'idle', message: 'Ready' };
      state.lastUnlockResult = msg.lastUnlockResult || null;
      state.activeIsSc2Guest = Boolean(msg.activeIsSc2Guest);
      state.globalPublishStatus = msg.globalPublishStatus || null;
      state.liveView = msg.liveView || null;
      state.connectionPath = msg.connectionPath || null;
      renderAll();
    } else if (msg.type === 'lan_lobbies') {
      state.lanLobbies = msg.lobbies || [];
      if (msg.directoryConnected !== undefined && state.env) {
        state.env.directoryConnected = msg.directoryConnected;
      }
      renderLobbies();
    } else if (msg.type === 'global_publish_status') {
      state.globalPublishStatus = msg.status || null;
      renderGlobalPublishStatus();
    } else if (msg.type === 'unlock_result') {
      state.lastUnlockResult = msg.unlockResult || null;
      if (msg.activeIsSc2Guest !== undefined) {
        state.activeIsSc2Guest = Boolean(msg.activeIsSc2Guest);
      }
      renderMatchStatus();
      renderRoom();
    } else if (msg.type === 'room_update') {
      const wasInRoom = Boolean(state.room);
      const prevHostedId = hostedLobbyId();
      state.room = msg.room;
      if (hostedLobbyId() !== prevHostedId) renderLobbies(); // "Your lobby" instead of Join, or back
      renderRoomNav();
      renderRoom();
      renderMatchStatus();
      if (!wasInRoom && state.room) {
        switchView('room');
      } else if (wasInRoom && !state.room && state.activeView === 'room') {
        switchView('lobbies');
      }
    } else if (msg.type === 'match_status') {
      state.matchStatus = msg.matchStatus;
      renderMatchStatus();
    } else if (msg.type === 'live_view') {
      state.liveView = msg.liveView || null;
      renderViewBar();
    } else if (msg.type === 'connection_path') {
      state.connectionPath = msg.connectionPath || null;
      renderMatchStatus();
    } else if (msg.type === 'server_stopped') {
      showServerStopped();
    } else if (msg.type === 'toast') {
      toast(msg.message, msg.level || 'info');
    }
  });

  ws.addEventListener('close', () => {
    if (!state.serverStopped) setTimeout(connectWs, 2000);
  });
}

// --- Renderers ---

function renderAll() {
  renderSidebarAndHeader();
  renderLobbies();
  renderHostForm();
  renderRoomNav();
  renderRoom();
  renderMaps();
  renderReplaysAndHistory();
  renderSettings();
  renderMatchStatus();
}

const SC2_SOURCE_LABELS = {
  registry: 'Windows Registry',
  'battlenet-config': 'Battle.net Config',
  'product-db': 'Battle.net Agent DB',
  'drive-scan': 'All-Drive Scan',
  env: 'SC2PATH Env',
  custom: 'Custom Folder',
  saved: 'Saved Config',
  auto: 'Auto-Detected',
};

function renderSidebarAndHeader() {
  if (!state.config || !state.env) return;
  const name = state.config.playerName || 'Commander';
  document.getElementById('profile-name').textContent = name;
  document.getElementById('profile-avatar').textContent = name[0].toUpperCase();
  const pubIp = state.env.effectivePublicIp;
  document.getElementById('profile-public-ip').textContent = pubIp ? `Global: ${pubIp}` : state.env.online ? 'Global: Offline / Unknown' : 'Global: Off (LAN mode)';
  document.getElementById('profile-ip').textContent = `Local: ${state.config.preferredIp || '127.0.0.1'}`;

  const pill = document.getElementById('sc2-status-pill');
  if (state.env.sc2Found) {
    const ver = state.config.sc2Version || state.env.preferredVersion || state.env.versions[0]?.name || 'Detected';
    const srcLabel = SC2_SOURCE_LABELS[state.env.sc2DetectSource] || 'Auto-Detected';
    pill.textContent = `SC2 Detected (${ver})`;
    pill.className = 'pill pill-ok';
    pill.title = `${state.env.sc2Root} • ${srcLabel} (click to change folder)`;
  } else {
    pill.textContent = 'SC2 Not Found — Set Folder';
    pill.className = 'pill pill-danger';
    pill.title = 'StarCraft II installation not found — click to select folder in Settings';
  }
}

function formatSacStatusPillHtml(slot) {
  const sac = String(slot.sacState || 'unknown').toLowerCase();
  const hs = slot.helperState || (slot.guestUnlockBlocked ? 'blocked_other' : 'probing');
  const signedTxt = slot.helperSigned ? 'Signed' : 'Not verified';
  const detail = `Windows Smart App Control: ${sac.toUpperCase()} | Helper probe: ${hs} | Portable Python: ${signedTxt}`;
  if (sac === 'off') {
    return `<span class="mini-tag ready" title="${escapeHtml(detail)}">SAC: OFF</span>`;
  }
  if (sac === 'on') {
    return `<span class="mini-tag sac-blocked" title="${escapeHtml(detail)}">SAC: ON</span>`;
  }
  if (sac === 'eval') {
    return `<span class="mini-tag syncing" title="${escapeHtml(detail)}">SAC: EVAL</span>`;
  }
  return `<span class="mini-tag" title="${escapeHtml(detail)}">SAC: UNKNOWN</span>`;
}

async function copyUnlockLogToClipboard() {
  try {
    const res = await api('/api/unlock-log');
    if (!res.exists || !res.content) {
      toast('data/guest-unlock.log is empty (no Guest unlock runs recorded yet)', 'warn');
      return;
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(res.content);
      toast(`Copied guest-unlock.log (${res.lineCount} entries) to clipboard!`);
    } else {
      window.prompt('Copy guest-unlock.log:', res.content);
    }
  } catch (err) {
    toast(err.message || 'Failed to read unlock log', 'error');
  }
}

async function copyDebugBundleToClipboard() {
  try {
    const { content } = await api('/api/debug-bundle');
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(content);
      toast('Copied the debug bundle to the clipboard. Nothing was sent anywhere.');
    } else {
      window.prompt('Copy the debug bundle:', content);
    }
  } catch (err) {
    toast(err.message || 'Failed to build the debug bundle', 'error');
  }
}

const CONNECTION_PATHS = {
  'Direct IPv4': ['ready', 'The two PCs are connected directly over IPv4'],
  'Direct IPv6': ['ready', 'The two PCs are connected directly over IPv6'],
  'Relayed (TURN)': ['syncing', 'No direct connection was possible, so the traffic goes through a TURN relay. This adds some delay'],
};

function formatPathBadgeHtml(label) {
  const [cls, title] = CONNECTION_PATHS[label] || [];
  return cls ? `<span class="mini-tag ${cls}" title="${escapeHtml(title)}">${escapeHtml(label)}</span>` : '';
}

function renderPathBadge(visible) {
  const el = document.getElementById('match-path-badge');
  const [cls, title] = (visible && CONNECTION_PATHS[state.connectionPath]) || [];
  el.className = `mini-tag ${cls || 'hidden'}`;
  el.textContent = cls ? state.connectionPath : '';
  el.title = title || '';
}

function formatUnlockLiveBadgeHtml(res, inMatch) {
  if (!res && !inMatch) return '';
  if (!res || res.ok === null || res.status === 'pending') {
    return '<span class="mini-tag syncing" title="Waiting for the Guest unlock after JoinGame">UNLOCK PENDING</span>';
  }
  if (res.ok === true) {
    const title = `Guest native 3D input unlocked (${res.status || 'ok'}, ${res.bytesWritten || 0}B written)`;
    return `<span class="mini-tag ready" title="${escapeHtml(title)}">UNLOCK APPLIED</span>`;
  }
  const codeTxt = res.exitCode !== null && res.exitCode !== undefined ? `code ${res.exitCode}` : 'error';
  const title = res.error ? `Unlock failed: ${res.error}` : `Unlock failed (${codeTxt})`;
  return `<span class="mini-tag sac-blocked" title="${escapeHtml(title)}">UNLOCK FAILED (${escapeHtml(codeTxt)})</span>`;
}

/** Shows the lockstep turn length both PCs agreed on, or why SC2's default is used. */
function renderTurnBadge(el, visible) {
  if (!el) return;
  const t = state.room?.state?.turnInterval;
  // Nothing to say for AI and same-PC matches.
  const show = Boolean(visible && t && (t.phase !== 'default' || t.reason || t.basis));
  el.classList.toggle('hidden', !show);
  if (!show) return;
  const rtt = Number.isFinite(t.rttMs) ? ` • RTT ${t.rttMs}` : '';
  const why = `${t.basis ? `. Reason: ${t.basis}` : ''}${t.policy ? `. Host's choice: ${t.policy}` : ''}`;
  const [cls, text, title] = {
    measuring: ['syncing', 'MEASURING RTT', 'Measuring the connection before SC2 starts'],
    agreed: ['syncing', `TURN ${t.turnMs} ms PENDING${rtt}`, 'Waiting for both PCs to confirm the turn length'],
    verified: ['ready', `TURN ${t.turnMs} ms${rtt}`, `Both PCs confirmed ${t.turnMs} ms turns${why}`],
    default: t.reason
      ? ['sac-blocked', `TURN ${t.turnMs} ms (DEFAULT)${rtt}`, `Longer turns are not used: ${t.reason}${why}`]
      : ['ready', `TURN ${t.turnMs} ms${rtt}`, `StarCraft II's own turn length${why}`],
  }[t.phase] || ['sac-blocked', 'LAUNCH STOPPED', t.reason || ''];
  el.className = `mini-tag ${cls}`;
  el.textContent = text;
  el.title = t.warning ? `${title}. ${t.warning}.` : title;
}

function renderMatchStatus() {
  renderTurnBadge(document.getElementById('match-turn-badge'), (state.matchStatus?.phase || 'idle') !== 'idle');
  renderPathBadge((state.matchStatus?.phase || 'idle') !== 'idle');
  const banner = document.getElementById('match-status-banner');
  const text = document.getElementById('match-status-text');
  const unlockBadge = document.getElementById('match-unlock-badge');
  const reapplyBtn = document.getElementById('btn-reapply-unlock');
  const phase = state.matchStatus?.phase || 'idle';
  if (phase === 'idle') {
    banner.classList.add('hidden');
    unlockBadge?.classList.add('hidden');
    reapplyBtn?.classList.add('hidden');
  } else {
    banner.classList.remove('hidden');
    text.textContent = state.matchStatus.message || phase;
    const showGuestUnlock = Boolean(state.activeIsSc2Guest && (phase === 'in_game' || phase === 'joining' || phase === 'warning'));
    if (unlockBadge) {
      unlockBadge.classList.toggle('hidden', !showGuestUnlock);
      if (showGuestUnlock) {
        const res = state.lastUnlockResult;
        if (!res || res.ok === null || res.status === 'pending') {
          unlockBadge.textContent = 'UNLOCK PENDING';
          unlockBadge.className = 'mini-tag syncing';
          unlockBadge.title = 'Waiting for Guest native 3D input unlock';
        } else if (res.ok === true) {
          unlockBadge.textContent = 'UNLOCK APPLIED';
          unlockBadge.className = 'mini-tag ready';
          unlockBadge.title = `Unlocked (${res.status || 'ok'}, ${res.bytesWritten || 0}B written)`;
        } else {
          const codeTxt = res.exitCode !== null && res.exitCode !== undefined ? `code ${res.exitCode}` : 'err';
          unlockBadge.textContent = `UNLOCK FAILED (${codeTxt})`;
          unlockBadge.className = 'mini-tag sac-blocked';
          unlockBadge.title = res.error || 'Guest native 3D input unlock failed';
        }
      }
    }
    if (reapplyBtn) {
      reapplyBtn.classList.toggle('hidden', !showGuestUnlock);
    }
  }
}

function renderGlobalPublishStatus() {
  const pill = document.getElementById('room-global-publish-pill');
  if (!pill) return;
  const isHost = state.room?.role === 'host';
  const st = state.globalPublishStatus;
  if (!isHost || !st) {
    pill.classList.add('hidden');
    return;
  }
  pill.classList.remove('hidden');
  if (st.publishOk) {
    const provLabel = st.provider === 'cloudflare' ? ' (Cloudflare)' : '';
    pill.textContent = `Listed on Global Browser ✓${provLabel}`;
    pill.className = 'pill pill-ok';
    pill.title = st.provider === 'cloudflare'
      ? 'Your lobby is live on your Cloudflare Relay Global Browser'
      : 'Your lobby beacon is live on the Global Lobby Browser';
  } else if (st.privateIpBlocked) {
    pill.textContent = 'NOT listed on Global Browser (Private IP) — refresh Public IP or use LAN mode';
    pill.className = 'pill pill-warn';
    pill.title = st.error || 'Private IP cannot be broadcast publicly';
  } else if (st.statusCode === 429) {
    const retryNote = st.retryAfterSec ? ` (retrying in ${st.retryAfterSec}s)` : '';
    pill.textContent = `NOT visible on Global list (HTTP 429) — share your IP:Port${retryNote}`;
    pill.className = 'pill pill-danger';
    pill.title = st.error || 'Global relay rate limit (HTTP 429)';
  } else {
    pill.textContent = `NOT visible on Global list (${st.statusCode ? `HTTP ${st.statusCode}` : 'offline'}) — share your IP:Port`;
    pill.className = 'pill pill-warn';
    pill.title = st.error || 'Failed to publish to Global Lobby Browser';
  }
}

function renderRoomNav() {
  const navRoom = document.getElementById('nav-room');
  navRoom.classList.toggle('hidden', !state.room);
}

function formatPingBadge(pingMs, isHost = false) {
  if (isHost) return '<span class="ping-pill ping-good">HOST</span>';
  if (pingMs == null || !Number.isFinite(pingMs)) {
    return '<span class="ping-pill ping-muted">… ms</span>';
  }
  const cls = pingMs < 50 ? 'ping-good' : pingMs <= 150 ? 'ping-warn' : 'ping-bad';
  return `<span class="ping-pill ${cls}">${Math.round(pingMs)} ms</span>`;
}

/** Replays and observer mods to choose from: those on the host's PC, also for a Referee elsewhere. */
function roomLibrary() {
  return state.room?.role === 'guest' ? state.room.library : state.env;
}

function buildObserverInterfaceOptionsHtml(mods = state.env?.observerInterfaces || []) {
  return '<option value="">SC2 Default Observer UI</option>' +
    mods
      .map((m) => `<option value="${escapeHtml(m.name)}">${escapeHtml(m.name)} [${escapeHtml(m.source)}]</option>`)
      .join('');
}

/** ID of the lobby this app hosts; lobby listings, LAN and Global, carry the same ID. */
function hostedLobbyId() {
  return state.room?.role === 'host' ? state.room.state.id : null;
}

function renderLobbies() {
  const badge = document.getElementById('badge-lobbies');
  if (state.lanLobbies.length > 0) {
    badge.textContent = String(state.lanLobbies.length);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  const statusEl = document.getElementById('directory-status-text');
  if (statusEl && state.env) {
    const prov = state.env.relayProvider === 'cloudflare' ? 'Cloudflare Relay' : 'Global Relay (ntfy.sh)';
    if (!state.env.online) statusEl.textContent = 'LAN games only. Global games are off.';
    else {
      statusEl.textContent = state.env.directoryConnected
        ? `${prov} + LAN auto-discovery active (no IP needed)`
        : `Connecting to ${prov}... • LAN auto-discovery active`;
    }
    const globalBtn = document.getElementById('btn-show-global');
    globalBtn.classList.toggle('hidden', state.config?.hostMode === 'public' || state.room?.role === 'host');
    globalBtn.textContent = state.env.online ? 'Hide Global Games' : 'Show Global Games';
  }

  const list = document.getElementById('lobbies-list');
  if (!state.lanLobbies.length) {
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">No open games right now</div>
        <p>Click <strong>Host Game</strong> to create a match. ${state.env?.online ? 'Others on your network, and everyone if you host a Global lobby, see it' : 'Others on your network see it'} here and can click <strong>Join</strong>.</p>
      </div>`;
    return;
  }

  const ownId = hostedLobbyId();
  list.innerHTML = state.lanLobbies
    .map((l) => `
      <div class="lobby-row">
        <div>
          <div class="lobby-title">
            ${l.hasPassword ? '<span title="Password Protected" style="margin-right:5px;">🔒</span>' : ''}
            <span class="mini-tag ${l.source === 'global' ? 'syncing' : 'ready'}" style="margin-right:6px;">${l.source === 'global' ? 'GLOBAL' : 'LAN'}</span>
            ${l.upnpOk === true ? '<span class="mini-tag ready" style="margin-right:6px;">OPEN</span>' : ''}
            ${l.upnpOk === false ? '<span class="mini-tag host" style="margin-right:6px;" title="Host behind NAT — Zero-Port-Forward Relay + UDP Hole-Punch enabled">NAT-RELAY</span>' : ''}
            ${escapeHtml(l.name)}
          </div>
          <div class="lobby-sub">Host: ${escapeHtml(l.hostName)}${l.region ? ` • ${escapeHtml(l.region)}` : ''}${l.observerInterfaceName ? ` • Mod: ${escapeHtml(l.observerInterfaceName)}` : ''}</div>
        </div>
        <div>
          <div>${escapeHtml(l.mapName)}</div>
          <div class="lobby-sub">${escapeHtml(l.sc2Version || 'Any Base')}</div>
        </div>
        <div>
          <strong>${l.playerCount} / ${l.maxPlayers}</strong>
          ${l.spectatorCount ? `<div class="lobby-sub">+${l.spectatorCount} obs</div>` : ''}
        </div>
        <div><span class="pill ${l.status === 'waiting' ? 'pill-ok' : 'pill-warn'}">${escapeHtml(l.status)}</span></div>
        <div style="display:flex;gap:6px;">
          ${l.id && l.id === ownId ? '<span class="mini-tag host" title="You are hosting this lobby">Your lobby</span>' : `
          <button class="btn btn-primary btn-sm" data-join-ip="${escapeHtml(l.hostIp)}" data-join-port="${l.lobbyPort}" data-join-id="${escapeHtml(l.id || '')}" data-has-pwd="${l.hasPassword ? '1' : '0'}" data-prefer-role="">
            Join
          </button>
          <button class="btn btn-secondary btn-sm" data-join-ip="${escapeHtml(l.hostIp)}" data-join-port="${l.lobbyPort}" data-join-id="${escapeHtml(l.id || '')}" data-has-pwd="${l.hasPassword ? '1' : '0'}" data-prefer-role="observer" title="Join as Spectator / Observer">
            Obs
          </button>`}
        </div>
      </div>
    `)
    .join('');

  list.querySelectorAll('[data-join-ip]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      let password = '';
      if (btn.dataset.hasPwd === '1') {
        const entered = window.prompt('This lobby is password-protected. Enter lobby password:');
        if (entered === null) return;
        password = entered;
      }
      const payload = {
        hostIp: btn.dataset.joinIp,
        lobbyPort: parseInt(btn.dataset.joinPort, 10),
        lobbyId: btn.dataset.joinId || '',
        password,
        preferRole: btn.dataset.preferRole || '',
      };
      try {
        await api('/api/lobby/join', payload);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  renderSacBanner();
}

let pendingSacJoinPayload = null;

function renderSacBanner() {
  const banner = document.getElementById('sac-warning-banner');
  if (!banner) return;
  const blocked = state.env?.guestHelperStatus?.allowed === false;
  banner.classList.toggle('hidden', !blocked);
}

function openSacModal(joinPayload = null) {
  pendingSacJoinPayload = joinPayload;
  const modal = document.getElementById('sac-modal');
  const joinBtn = document.getElementById('btn-sac-modal-join');
  const errEl = document.getElementById('sac-error-detail');
  if (!modal) return;
  joinBtn.classList.toggle('hidden', !joinPayload);
  errEl.textContent = state.env?.guestHelperStatus?.error
    ? `Details: ${state.env.guestHelperStatus.error}`
    : '';
  modal.classList.remove('hidden');
}

function closeSacModal() {
  pendingSacJoinPayload = null;
  document.getElementById('sac-modal')?.classList.add('hidden');
}

function renderHostForm() {
  if (!state.env) return;
  const select = document.getElementById('host-map');
  const hint = document.getElementById('host-map-hint');
  const maps = state.env.maps || [];

  if (!maps.length) {
    select.innerHTML = '<option value="">No .SC2Map files found</option>';
    hint.dataset.found = '';
    hint.textContent = 'Add a .SC2Map file to the maps folder next to Launch-DirectLock.bat, then press F5.';
  } else {
    const prev = select.value;
    select.innerHTML = maps
      .map((m) => `<option value="${escapeHtml(m.relativePath)}">${escapeHtml(m.name)} (${escapeHtml(m.folder)} • ${formatBytes(m.size)})</option>`)
      .join('');
    const keep = prev && maps.some((m) => m.relativePath === prev);
    select.value = keep ? prev : state.env.defaultMap || maps[0].relativePath;
    hint.dataset.found = `${maps.length} map(s) detected.`;
  }

  const nameInput = document.getElementById('host-name');
  if (!nameInput.value && state.config?.playerName) {
    nameInput.value = `${state.config.playerName}'s Game`;
  }
  const modeSel = document.getElementById('host-mode');
  if (modeSel && state.config?.hostMode && modeSel.dataset.saved !== state.config.hostMode) {
    modeSel.value = modeSel.dataset.saved = state.config.hostMode; // else a choice made here is kept
  }
  const modSel = document.getElementById('host-interface');
  if (modSel) {
    const prevMod = modSel.value;
    modSel.innerHTML = buildObserverInterfaceOptionsHtml();
    if (prevMod) modSel.value = prevMod;
  }
  const modHint = document.getElementById('host-interface-hint');
  if (modHint && state.env?.interfacesDir) {
    const count = (state.env.observerInterfaces || []).length;
    modHint.dataset.found = count ? `${count} observer mod(s) found. Only spectators use it.` : '';
    if (!count) modHint.textContent = `Drop .SC2Interface files into ${state.env.interfacesDir} or Documents\\StarCraft II\\Interfaces.`;
  }
  renderHostMode();
}

/** Everything in the Host form that depends on LAN or Global. */
function renderHostMode() {
  const lan = document.getElementById('host-mode').value !== 'public';
  document.getElementById('host-title').textContent = lan ? 'Host a LAN Match' : 'Host a Global Match';
  document.getElementById('btn-create-lobby').textContent = lan ? 'Create LAN Lobby' : 'Create Global Lobby';
  document.getElementById('host-mode-hint').textContent = lan
    ? 'Only your own network or VPN can see and join the lobby.'
    : 'Privacy notice: this publishes your public IP address on a public relay, so that others can see your lobby.';
  const found = (id, note) => {
    const el = document.getElementById(id);
    if (el.dataset.found) el.textContent = `${el.dataset.found} ${note}`;
  };
  found('host-map-hint', lan ? 'Others get the map from your PC if they do not have it.' : 'No maps are sent: everyone needs exactly the same file.');
  found('host-interface-hint', lan ? 'They get it from your PC.' : 'No mods are sent: each of them needs exactly the same file.');
  updateHostPreviewAddr();
}

function updateHostPreviewAddr() {
  const el = document.getElementById('host-preview-addr');
  if (!el || !state.config || !state.env) return;
  const mode = document.getElementById('host-mode').value;
  const port = state.config.lobbyPort || 7780;
  const ip = mode === 'public'
    ? (state.env.effectivePublicIp || '(public IP: found when you create the lobby)')
    : (state.config.preferredIp || '127.0.0.1');
  el.textContent = ip.startsWith('(') ? ip : `${ip}:${port}`;
}

function buildRoleAssignOptionsHtml(slots, currentRoleKey, allowKick) {
  const playerOpts = slots
    .map((s) => `<option value="player:${s.index}" ${currentRoleKey === `player:${s.index}` ? 'selected' : ''}>Player ${s.index + 1}</option>`)
    .join('');
  return `
    ${playerOpts}
    <option value="caster" ${currentRoleKey === 'caster' ? 'selected' : ''}>Caster</option>
    <option value="observer" ${currentRoleKey === 'observer' ? 'selected' : ''}>Observer</option>
    <option value="referee" ${currentRoleKey === 'referee' ? 'selected' : ''}>Referee</option>
    ${allowKick ? '<option value="kick">Kick</option>' : ''}
  `;
}

function renderRoom() {
  if (!state.room || !state.room.state) return;
  const { role, myPeerId, mySlotIndex, mySpectatorRole, isAdmin, state: lobby } = state.room;
  const isHost = role === 'host';
  const canControl = Boolean(state.room.canControl); // the Referee, or the host without one
  const canAssignRoles = Boolean(isAdmin);
  const library = roomLibrary();

  document.getElementById('room-title').textContent = `${lobby.hasPassword ? '🔒 ' : ''}${lobby.name}`;
  const modNote = lobby.observerInterface ? ` • Obs Mod: ${lobby.observerInterface.name}` : '';
  document.getElementById('room-meta').textContent =
    `${lobby.hostIp}:${lobby.lobbyPort} • Map: ${lobby.map?.name || 'None'}${modNote} • ${lobby.sc2Version || 'SC2'}`;
  renderGlobalPublishStatus();

  // Host controls
  const hostBar = document.getElementById('room-host-controls');
  hostBar.classList.toggle('hidden', !canControl);
  if (canControl && state.env?.maps) {
    const mapSel = document.getElementById('room-map-select');
    const maps = state.env.maps; // always this PC's own; the others get the file
    // The present map can be listed here under another folder, or have come from someone else
    const present = maps.find((m) => m.relativePath === lobby.map?.relativePath) || maps.find((m) => m.fileName === lobby.map?.fileName)
      || (lobby.map && { relativePath: '', name: lobby.map.name });
    mapSel.innerHTML = (maps.includes(present) || !present ? maps : [present, ...maps])
      .map((m) => `<option value="${escapeHtml(m.relativePath)}">${escapeHtml(m.name)}</option>`)
      .join('');
    if (present) mapSel.value = present.relativePath;
  }
  if (canControl) {
    const modSel = document.getElementById('room-interface-select');
    if (modSel) {
      modSel.innerHTML = buildObserverInterfaceOptionsHtml(library?.observerInterfaces);
      modSel.value = lobby.observerInterface?.name || '';
    }
  }

  renderResume(lobby, canControl);

  const bothBlockedEl = document.getElementById('room-sac-both-banner');
  if (bothBlockedEl) {
    bothBlockedEl.classList.toggle('hidden', !lobby.bothUnlockBlocked);
  }

  const autoSwapEl = document.getElementById('room-autoswap-banner');
  const autoSwapText = document.getElementById('room-autoswap-text');
  if (autoSwapEl && autoSwapText) {
    const showSwap = Boolean(lobby.autoSwapped && !lobby.bothUnlockBlocked);
    autoSwapEl.classList.toggle('hidden', !showSwap);
    if (showSwap) {
      const hostSlot = (lobby.slots || []).find((s) => s.peerId === lobby.sc2MatchHostPeerId);
      const name = hostSlot?.name || 'Player';
      const cause = lobby.swapCause || `the unlock helper can't run on ${name}'s PC`; // older hosts send no cause
      autoSwapText.textContent = `Auto-Swap Active: ${cause}. ${name} will host SC2 engine (CreateGame), so both players get full native 3D controls.`;
    }
  }

  renderFilesBanner();
  renderViewBar();

  // Players Slots
  const slotsEl = document.getElementById('room-slots');
  slotsEl.innerHTML = lobby.slots
    .map((slot) => {
      const isMe = slot.peerId && slot.peerId === myPeerId;
      const canChangeRace = isMe || (canControl && slot.type === 'ai');
      const raceOptions = ['Random', 'Terran', 'Zerg', 'Protoss']
        .map((r) => `<option value="${r}" ${slot.race === r ? 'selected' : ''}>${r}</option>`)
        .join('');

      let slotTypeControl = '';
      if (canAssignRoles && slot.type === 'human' && slot.peerId) {
        slotTypeControl = `
          <select class="peer-role-sel" data-peer-id="${escapeHtml(slot.peerId)}" title="Assign role or move slot">
            ${buildRoleAssignOptionsHtml(lobby.slots, `player:${slot.index}`, !slot.isHost)}
          </select>`;
      } else if (canControl && !slot.isHost) {
        slotTypeControl = `
          <select class="slot-type-sel" data-slot="${slot.index}">
            <option value="open" ${slot.type === 'open' ? 'selected' : ''}>Open</option>
            <option value="ai" ${slot.type === 'ai' ? 'selected' : ''}>AI Bot</option>
            <option value="closed" ${slot.type === 'closed' ? 'selected' : ''}>Closed</option>
          </select>`;
      } else {
        slotTypeControl = `<span class="muted">${escapeHtml(slot.type.toUpperCase())}</span>`;
      }

      const humanCount = lobby.slots.filter((s) => s.type === 'human' && s.peerId).length;
      const badges = [];
      if (slot.isHost) badges.push('<span class="mini-tag host">LOBBY HOST</span>');
      if (slot.type === 'human' && humanCount >= 2 && slot.peerId) {
        if (slot.peerId === lobby.sc2MatchHostPeerId) {
          badges.push('<span class="mini-tag sc2-host" title="Runs SC2 RequestCreateGame (no unlock helper needed)">SC2 HOST</span>');
        } else if (slot.peerId === lobby.sc2MatchGuestPeerId) {
          badges.push('<span class="mini-tag sc2-guest" title="Runs SC2 RequestJoinGame + Guest unlock helper">SC2 GUEST</span>');
        }
      }
      if (slot.type === 'human' && slot.peerId) {
        badges.push(formatSacStatusPillHtml(slot));
        const hs = slot.helperState || (slot.guestUnlockBlocked ? 'blocked_other' : 'probing');
        const sacLabel = String(slot.sacState || 'unknown').toUpperCase();
        const helperTooltip = `sacState=${sacLabel} | helperState=${hs} | signed=${slot.helperSigned ? 'yes' : 'no'}`;
        if (hs === 'ok') badges.push(`<span class="mini-tag ready" title="${escapeHtml(helperTooltip)}">HELPER OK</span>`);
        else if (hs === 'blocked_sac') badges.push(`<span class="mini-tag sac-blocked" title="${escapeHtml(helperTooltip)}">SAC BLOCKED</span>`);
        else if (hs === 'blocked_other') badges.push(`<span class="mini-tag sac-blocked" title="${escapeHtml(helperTooltip)}">HELPER BLOCKED</span>`);
        else badges.push(`<span class="mini-tag syncing" title="${escapeHtml(helperTooltip)}">PROBING...</span>`);

        // Live in-game unlock badge for the SC2 Guest slot (visible to BOTH Host and Guest)
        const isSc2GuestSlot = humanCount >= 2 && slot.peerId === lobby.sc2MatchGuestPeerId;
        const inMatch = lobby.status === 'in_game' || lobby.status === 'launching';
        if (slot.lastUnlockResult || (isSc2GuestSlot && inMatch)) {
          badges.push(formatUnlockLiveBadgeHtml(slot.lastUnlockResult, inMatch));
        }
      }
      if (slot.type === 'human') badges.push(formatPathBadgeHtml(slot.connectionPath));
      if (slot.type === 'human') badges.push(formatStillOpenBadgeHtml(slot.stillOpen));
      if (slot.type === 'human' && slot.ready) badges.push('<span class="mini-tag ready">READY</span>');
      if (slot.isHost && lobby.map?.hostStatus) badges.push(formatFileBadgeHtml('MAP', false, lobby.map.hostStatus));
      if (slot.type === 'human' && !slot.isHost) {
        badges.push(formatFileBadgeHtml('MAP', slot.mapSynced, lobby.fileChecks?.[slot.peerId]?.map));
      }

      return `
        <div class="slot-row ${isMe ? 'is-me' : ''}">
          <div class="slot-num">${slot.index + 1}</div>
          <div>
            <div class="slot-name">${escapeHtml(slot.name)}</div>
            <div class="slot-badges">${badges.join('')}</div>
          </div>
          <div>
            ${canChangeRace
              ? `<select class="slot-race-sel" data-slot="${slot.index}" data-is-me="${isMe}">${raceOptions}</select>`
              : `<span class="race-${escapeHtml(slot.race)}">${slot.type === 'open' || slot.type === 'closed' ? '—' : escapeHtml(slot.race)}</span>`
            }
          </div>
          <div>${slotTypeControl}</div>
          <div>
            ${slot.type === 'human'
              ? formatPingBadge(slot.pingMs, slot.isHost)
              : canControl && slot.type === 'ai'
                ? `<select class="slot-diff-sel" data-slot="${slot.index}">
                    ${['VeryEasy', 'Easy', 'Medium', 'Hard', 'VeryHard', 'CheatInsane']
                      .map((d) => `<option value="${d}" ${slot.difficulty === d ? 'selected' : ''}>${d}</option>`)
                      .join('')}
                  </select>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  // Spectators (Casters, Observers & Referees)
  const spectators = lobby.spectators || [];
  const specCountEl = document.getElementById('room-spectators-count');
  if (specCountEl) specCountEl.textContent = `${spectators.length} / 6`;
  const specEl = document.getElementById('room-spectators');
  if (specEl) {
    if (!spectators.length) {
      specEl.innerHTML = '<div class="muted" style="font-size:12px;padding:6px 4px;">No spectators yet — casters, observers, or referees can click <strong>Obs</strong> to join or be moved here by Host/Referee.</div>';
    } else {
      specEl.innerHTML = spectators
        .map((sp, i) => {
          const isMe = sp.peerId === myPeerId;
          const roleLabel = (sp.role || 'observer').toUpperCase();
          const roleClass = `role-${sp.role || 'observer'}`;
          const badges = [`<span class="mini-tag ${roleClass}">${escapeHtml(roleLabel)}</span>`];
          if (sp.isHost) badges.push('<span class="mini-tag host">HOST</span>');
          if (sp.view) {
            const [cls, label, tip] = observerViewLabel(sp.view);
            badges.push(`<span class="mini-tag ${cls}" title="${escapeHtml(tip)}">${label}</span>`);
          }
          badges.push(formatStillOpenBadgeHtml(sp.stillOpen));
          badges.push(formatPathBadgeHtml(sp.connectionPath));
          if (sp.steersCamera) badges.push('<span class="mini-tag role-caster" title="Viewers can follow this camera: 3 in StarCraft II, C to stop or go on">CAMERA</span>');
          if (!sp.isHost) {
            const checks = lobby.fileChecks?.[sp.peerId];
            badges.push(formatFileBadgeHtml('MAP', sp.mapSynced, checks?.map));
            if (lobby.observerInterface) {
              badges.push(formatFileBadgeHtml('MOD', sp.modSynced, checks?.mod));
            }
          }
          const roleCtrl = canAssignRoles
            ? `<select class="peer-role-sel" data-peer-id="${escapeHtml(sp.peerId)}" title="Assign role or move to player slot">
                ${buildRoleAssignOptionsHtml(lobby.slots, sp.role, !sp.isHost)}
               </select>`
            : `<span class="muted">${escapeHtml(roleLabel)}</span>`;
          return `
            <div class="spectator-row ${isMe ? 'is-me' : ''}">
              <div class="slot-num">O${i + 1}</div>
              <div>
                <div class="slot-name">${escapeHtml(sp.name)}</div>
                <div class="slot-badges">${badges.join('')}</div>
              </div>
              <div>${roleCtrl}</div>
              <div>${formatPingBadge(sp.pingMs, sp.isHost)}</div>
            </div>
          `;
        })
        .join('');
    }
  }

  // Wire role assignment dropdowns (Host & Referee)
  document.querySelectorAll('#view-room .peer-role-sel').forEach((sel) => {
    sel.addEventListener('change', async () => {
      try {
        await api('/api/lobby/action', {
          action: 'assign_role',
          targetPeerId: sel.dataset.peerId,
          targetRole: sel.value,
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  // Wire slot dropdowns
  slotsEl.querySelectorAll('.slot-race-sel').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const idx = parseInt(sel.dataset.slot, 10);
      const isMe = sel.dataset.isMe === 'true';
      try {
        if (isMe) {
          await api('/api/lobby/action', { action: 'set_race', race: sel.value });
        } else {
          await api('/api/lobby/action', { action: 'configure_slot', index: idx, type: 'ai', race: sel.value });
        }
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  slotsEl.querySelectorAll('.slot-type-sel').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const idx = parseInt(sel.dataset.slot, 10);
      try {
        await api('/api/lobby/action', { action: 'configure_slot', index: idx, type: sel.value });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  slotsEl.querySelectorAll('.slot-diff-sel').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const idx = parseInt(sel.dataset.slot, 10);
      try {
        await api('/api/lobby/action', { action: 'configure_slot', index: idx, type: 'ai', difficulty: sel.value });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  // Footer readiness & buttons (resolve mySlot by peerId so P1 <-> P2 swaps never break Ready)
  const mySlot = lobby.slots.find((s) => s.type === 'human' && s.peerId === myPeerId) || null;
  const readyBtn = document.getElementById('btn-toggle-ready');
  readyBtn.classList.toggle('hidden', !mySlot);
  readyBtn.textContent = mySlot?.ready ? 'Unready' : 'Ready Up';

  const launchBtn = document.getElementById('btn-launch-match');
  const blockerEl = document.getElementById('room-launch-blocker');
  const mayLaunch = lobby.launchers ? lobby.launchers.includes(myPeerId) : isHost;
  launchBtn.classList.toggle('hidden', !mayLaunch);

  const readiness = lobby.launchReadiness || (() => {
    const allMapsSynced =
      lobby.slots.every((s) => s.type !== 'human' || s.isHost || s.mapSynced) &&
      spectators.every((sp) => sp.isHost || (sp.mapSynced && (!lobby.observerInterface || sp.modSynced)));
    const unready = lobby.slots.find((s) => s.type === 'human' && s.peerId && !s.ready);
    if (lobby.status !== 'waiting') return { canLaunch: false, blocker: `Match is ${lobby.status}` };
    if (!allMapsSynced) return { canLaunch: false, blocker: 'Waiting for map/mod sync' };
    if (unready) return { canLaunch: false, blocker: `Waiting for ${unready.name} to click Ready` };
    return { canLaunch: true, blocker: null };
  })();

  launchBtn.disabled = !readiness.canLaunch;
  renderTurnBadge(document.getElementById('room-turn-badge'), true);
  if (blockerEl) {
    blockerEl.textContent = mayLaunch && !readiness.canLaunch && readiness.blocker ? readiness.blocker : '';
  }

  const humans = lobby.slots.filter((s) => s.type === 'human');
  const readyHumans = humans.filter((s) => s.ready).length;
  const activeCount = lobby.slots.filter((s) => s.type === 'human' || s.type === 'ai').length;
  const specTxt = spectators.length ? ` • ${spectators.length} spectator(s)` : '';
  document.getElementById('room-readiness').textContent =
    `${activeCount} player(s) • ${readyHumans}/${humans.length} human players ready${specTxt}`;

  const roomHk = document.getElementById('room-hotkey-select');
  if (roomHk && state.env) {
    roomHk.innerHTML = buildHotkeyOptionsHtml();
    roomHk.value = state.config?.hotkeyProfile || '';
  }

  // Chat
  const chatEl = document.getElementById('chat-messages');
  chatEl.innerHTML = (lobby.chat || [])
    .map((m) =>
      m.isSystem
        ? `<div class="chat-msg system"><span class="chat-time">${escapeHtml(m.time)}</span>${escapeHtml(m.text)}</div>`
        : `<div class="chat-msg"><span class="chat-time">${escapeHtml(m.time)}</span><span class="chat-sender">${escapeHtml(m.sender)}:</span>${escapeHtml(m.text)}</div>`
    )
    .join('');
  chatEl.scrollTop = chatEl.scrollHeight;
}

function formatGameTime(loops) {
  const s = Math.round(loops / 22.4);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The replay the next match resumes: the host's controls, and what everyone sees. */
function renderResume(lobby, canControl) {
  const { resume } = lobby;
  document.getElementById('room-resume-controls').classList.toggle('hidden', !canControl);
  document.getElementById('btn-resume-clear').classList.toggle('hidden', !resume);
  if (canControl) {
    const replaySel = document.getElementById('room-resume-replay');
    const timeEl = document.getElementById('room-resume-time');
    const countdownSel = document.getElementById('room-resume-countdown');
    const chosen = replaySel.value || resume?.fileName || '';
    const options = '<option value="">None</option>' + (roomLibrary()?.replays || [])
      .map((r) => `<option value="${escapeHtml(r.name)}">${escapeHtml(r.name.replace(/\.SC2Replay$/i, ''))}</option>`)
      .join('');
    if (replaySel.dataset.options !== options) { // keeps an open list open
      replaySel.innerHTML = options;
      replaySel.dataset.options = options;
      replaySel.value = chosen;
      if (resume && !timeEl.value) timeEl.value = formatGameTime(resume.loop);
      countdownSel.value = (resume?.countdownSeconds ?? state.config?.resumeCountdownSeconds ?? 3) > 0 ? '3' : '0'; // saved values of 5 or 10 mean "on"
    }
  }
  document.getElementById('room-resume-banner').classList.toggle('hidden', !resume);
  if (!resume) return;
  const [one, two] = resume.players;
  document.getElementById('room-resume-text').textContent = `Resuming ${resume.fileName} at ${formatGameTime(resume.loop)} of ${formatGameTime(resume.loops)}. `
    + `Player 1 takes over ${one.name} (${one.race}), Player 2 takes over ${two.name} (${two.race}).`
    + (resume.countdownSeconds ? ' StarCraft II counts down 3-2-1 first.' : '');
}

function renderMaps() {
  if (!state.env) return;
  const el = document.getElementById('maps-list');
  const q = state.mapFilter.toLowerCase();
  const maps = (state.env.maps || []).filter(
    (m) => m.name.toLowerCase().includes(q) || m.folder.toLowerCase().includes(q)
  );

  if (!maps.length) {
    el.innerHTML = '<div class="empty-state"><div class="empty-title">No maps found</div><p>Place a .SC2Map file in the DirectLock maps folder or your StarCraft II Maps folder, then press F5.</p></div>';
    return;
  }

  el.innerHTML = maps
    .map((m) => `
      <div class="map-card">
        <div class="map-card-title">${escapeHtml(m.name)}</div>
        <div class="muted">${escapeHtml(m.folder)} • ${formatBytes(m.size)}</div>
        <button class="btn btn-secondary btn-sm" data-quick-host="${escapeHtml(m.relativePath)}">Host This Map</button>
      </div>
    `)
    .join('');

  el.querySelectorAll('[data-quick-host]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('host-map').value = btn.dataset.quickHost;
      switchView('host');
    });
  });
}

function renderReplaysAndHistory() {
  if (!state.env) return;
  const histEl = document.getElementById('history-list');
  const history = state.env.history || [];
  if (!history.length) {
    histEl.innerHTML = '<div class="empty-state"><p>No matches recorded yet.</p></div>';
  } else {
    histEl.innerHTML = history
      .map((h) => `
        <div class="list-item">
          <div>
            <div><strong>${escapeHtml(h.mapName)}</strong></div>
            <div class="muted">${(h.players || []).map((p) => `${p.name} (${p.race})`).join(' vs ')}</div>
          </div>
          <span class="pill ${h.outcome === 'Victory' ? 'pill-ok' : 'pill-warn'}">${escapeHtml(h.outcome)}</span>
        </div>
      `)
      .join('');
  }

  const repEl = document.getElementById('replays-list');
  const replays = state.env.replays || [];
  if (!replays.length) {
    repEl.innerHTML = '<div class="empty-state"><p>No saved replays yet.</p></div>';
  } else {
    repEl.innerHTML = replays
      .map((r) => `
        <div class="list-item">
          <div>
            <div><strong>${escapeHtml(r.name)}</strong></div>
            <div class="muted">${new Date(r.createdAt).toLocaleString()}</div>
          </div>
          <span class="muted">${formatBytes(r.size)}</span>
        </div>
      `)
      .join('');
  }
}

function buildHotkeyOptionsHtml() {
  const list = state.env?.hotkeys || [];
  return '<option value="">Hotkeys: As set in SC2</option>' +
    list
      .map((h) => `<option value="${escapeHtml(h.name)}">${escapeHtml(h.name)} [${escapeHtml(h.source)}]</option>`)
      .join('');
}

function renderSettings() {
  if (!state.config || !state.env) return;
  document.getElementById('set-player-name').value = state.config.playerName || '';
  document.getElementById('set-default-race').value = state.config.defaultRace || 'Random';
  document.getElementById('set-sc2-root').value = state.config.sc2Root || '';

  const hkSel = document.getElementById('set-hotkey-profile');
  if (hkSel) {
    hkSel.innerHTML = buildHotkeyOptionsHtml();
    hkSel.value = state.config.hotkeyProfile || '';
  }
  const hkHint = document.getElementById('hotkeys-dir-hint');
  if (hkHint && state.env.hotkeysDir) {
    hkHint.textContent = `Copy any .SC2Hotkeys files into ${state.env.hotkeysDir} (or SC2 Documents) and click Refresh.`;
  }
  const fallback = state.env.sc2Settings?.fallbackReason;
  document.getElementById('btn-import-sc2-settings').disabled = Boolean(fallback);
  const settingsHint = document.getElementById('sc2-settings-hint');
  settingsHint.dataset.normal ??= settingsHint.textContent;
  settingsHint.textContent = fallback
    ? `${{
      'known-folder-override': 'Windows keeps your Documents folder at a fixed path (for example OneDrive or another drive), so LAN games cannot have separate settings.',
      missing: 'Windows has no path set for your Documents folder, so LAN games cannot have separate settings.',
      error: `The separate settings folder for LAN games could not be set up${state.env.sc2Settings.error ? ` (${state.env.sc2Settings.error})` : ''}.`,
    }[fallback]} They use your normal StarCraft II settings, and the hotkey profile above does not apply. Reason: ${fallback}`
    : settingsHint.dataset.normal;
  document.getElementById('set-display-mode').value = String(state.config.displayMode ?? 2);
  document.getElementById('set-resolution').value = `${state.config.windowWidth || 1280}x${state.config.windowHeight || 720}`;
  document.getElementById('set-auto-replay').checked = state.config.autoSaveReplay !== false;

  const sc2Badge = document.getElementById('set-sc2-status-badge');
  const sc2Hint = document.getElementById('set-sc2-detect-hint');
  if (sc2Badge) {
    if (state.env.sc2Found) {
      const ver = state.config.sc2Version || state.env.preferredVersion || state.env.versions[0]?.name || '';
      sc2Badge.textContent = ver ? `SC2 Detected • ${ver}` : 'SC2 Detected';
      sc2Badge.className = 'pill pill-ok';
    } else {
      sc2Badge.textContent = 'SC2 Not Found';
      sc2Badge.className = 'pill pill-danger';
    }
  }
  if (sc2Hint) {
    if (state.env.sc2Found) {
      const srcLabel = SC2_SOURCE_LABELS[state.env.sc2DetectSource] || 'Auto-Detected';
      const count = (state.env.versions || []).length;
      sc2Hint.textContent = `Verified SC2_x64.exe (${count} build${count === 1 ? '' : 's'} found • Source: ${srcLabel}). Click Change Folder to override.`;
    } else {
      sc2Hint.textContent = 'No valid Versions\\Base*\\SC2_x64.exe found. Click Auto-Detect or Change Folder to pick your StarCraft II directory.';
    }
  }

  const verSel = document.getElementById('set-sc2-version');
  const prefName = state.env.preferredVersion || state.env.versions?.[0]?.name || '';
  verSel.innerHTML = `<option value="">Auto (${prefName ? `Recommended: ${escapeHtml(prefName)}` : 'Latest'})</option>` +
    (state.env.versions || [])
      .map((v) => `<option value="${escapeHtml(v.name)}">${escapeHtml(v.name)}${v.supported ? ' (Supported)' : ''}</option>`)
      .join('');
  verSel.value = state.config.sc2Version || '';

  const ipSel = document.getElementById('set-preferred-ip');
  ipSel.innerHTML = (state.env.interfaces || [])
    .map((i) => `<option value="${escapeHtml(i.address)}">${escapeHtml(i.address)} — ${escapeHtml(i.name)}</option>`)
    .join('');
  ipSel.value = state.config.preferredIp || '127.0.0.1';

  const relayInput = document.getElementById('set-relay-url');
  if (relayInput) relayInput.value = state.config.relayUrl || '';
  const relayBadge = document.getElementById('set-relay-status-badge');
  if (relayBadge) {
    if (state.env.relayProvider === 'cloudflare') {
      relayBadge.textContent = state.env.directoryConnected ? 'Cloudflare Connected ✓' : 'Cloudflare Configured';
      relayBadge.className = state.env.directoryConnected ? 'pill pill-ok' : 'pill pill-warn';
    } else {
      relayBadge.textContent = 'ntfy.sh Fallback';
      relayBadge.className = 'pill pill-warn';
    }
  }
  const dirInput = document.getElementById('set-directory-url');
  if (dirInput) dirInput.value = state.config.directoryUrl || '';
  const hostModeSel = document.getElementById('set-host-mode');
  if (hostModeSel) hostModeSel.value = state.config.hostMode === 'public' ? 'public' : 'lan';
  const timingSel = document.getElementById('set-turn-policy');
  if (timingSel) timingSel.value = state.config.turnPolicy === 'responsive' ? 'responsive' : 'smooth';
  const shadowBox = document.getElementById('set-timing-shadow');
  if (shadowBox) shadowBox.checked = state.config.timingShadow === true;
  const pubInput = document.getElementById('set-custom-public-ip');
  if (pubInput) {
    pubInput.value = state.config.customPublicIp || '';
    pubInput.placeholder = state.env.publicIp ? `Auto: ${state.env.publicIp}` : 'Auto-detected public IP';
  }
}

// --- Event Listeners ---

document.getElementById('btn-refresh-lobbies').addEventListener('click', async () => {
  try {
    await api('/api/lobbies/refresh', {});
    toast('Refreshed open games');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btn-show-global').addEventListener('click', async () => {
  try {
    await api('/api/lobbies/global', { show: !state.env?.online });
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('form-direct-join').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/lobby/join', {
      hostIp: document.getElementById('direct-ip').value.trim(),
      lobbyPort: parseInt(document.getElementById('direct-port').value, 10),
      password: document.getElementById('direct-password')?.value || '',
    });
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('form-host').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btn-create-lobby');
  btn.disabled = true; // a Global lobby may have to find the public IP first
  try {
    await api('/api/lobby/host', {
      name: document.getElementById('host-name').value.trim(),
      maxPlayers: parseInt(document.getElementById('host-slots').value, 10),
      mapRelativePath: document.getElementById('host-map').value,
      realtime: document.getElementById('host-realtime').checked,
      hostMode: document.getElementById('host-mode').value,
      password: document.getElementById('host-password')?.value || '',
      observerInterfaceName: document.getElementById('host-interface')?.value || '',
    });
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('host-mode').addEventListener('change', renderHostMode);

document.getElementById('profile-public-ip').addEventListener('click', () => {
  const pubIp = state.env?.effectivePublicIp;
  if (!pubIp) return;
  const addr = `${pubIp}:${state.config?.lobbyPort || 7780}`;
  navigator.clipboard?.writeText(addr).then(
    () => toast(`Copied Global Address: ${addr}`),
    () => toast(`Global Address: ${addr}`)
  );
});

document.getElementById('btn-refresh-ip').addEventListener('click', async () => {
  try {
    const res = await api('/api/network/refresh-ip', {});
    toast(res.publicIp ? `Global IP detected: ${res.publicIp}` : 'Could not detect public IP', res.publicIp ? 'info' : 'warn');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btn-test-relay')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-test-relay');
  const badge = document.getElementById('set-relay-status-badge');
  const hint = document.getElementById('set-relay-hint');
  const url = document.getElementById('set-relay-url')?.value.trim() || '';
  btn.disabled = true;
  btn.textContent = 'Testing...';
  try {
    const res = await api('/api/relay/test', { url });
    if (res.ok && res.provider === 'cloudflare') {
      if (badge) {
        badge.textContent = `Healthy ✓ (${res.latencyMs}ms)`;
        badge.className = 'pill pill-ok';
      }
      if (hint) {
        hint.textContent = `Connected to ${res.service || 'sc2-lan-relay'} v${res.version ?? 1} in ${res.latencyMs}ms. Click Save Settings to persist.`;
      }
      toast(`Cloudflare Relay healthy (${res.latencyMs}ms)!`);
    } else if (res.ok && res.provider === 'ntfy') {
      if (badge) {
        badge.textContent = 'ntfy.sh Fallback';
        badge.className = 'pill pill-warn';
      }
      toast(res.message || 'Using ntfy.sh fallback');
    } else {
      if (badge) {
        badge.textContent = 'Test Failed';
        badge.className = 'pill pill-danger';
      }
      if (hint) {
        hint.textContent = `Health check failed: ${res.error || 'Unknown error'}`;
      }
      toast(res.error || 'Relay health check failed', 'error');
    }
  } catch (err) {
    if (badge) {
      badge.textContent = 'Invalid URL';
      badge.className = 'pill pill-danger';
    }
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Test Connection';
  }
});

document.getElementById('btn-copy-unlock-log')?.addEventListener('click', copyUnlockLogToClipboard);
document.getElementById('btn-match-copy-unlock-log')?.addEventListener('click', copyUnlockLogToClipboard);
for (const id of ['btn-copy-debug-bundle', 'btn-match-copy-debug-bundle']) {
  document.getElementById(id)?.addEventListener('click', copyDebugBundleToClipboard);
}

document.getElementById('btn-copy-addr').addEventListener('click', () => {
  if (!state.room?.state) return;
  const addr = `${state.room.state.hostIp}:${state.room.state.lobbyPort}`;
  navigator.clipboard?.writeText(addr).then(
    () => toast(`Copied ${addr} to clipboard`),
    () => toast(`Join address: ${addr}`)
  );
});

/** A live observer has to leave the match in SC2 itself; killing it would freeze both players. */
function confirmInGame(res) {
  if (res?.confirmInGame) toast('Choose YES in StarCraft II to stop observing. Repeat within 20 s to force it, which freezes both players for about 15 s.');
  return Boolean(res?.confirmInGame);
}

document.getElementById('btn-leave-room').addEventListener('click', async () => {
  try {
    if (confirmInGame(await api('/api/lobby/leave', {}))) return;
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('room-map-select').addEventListener('change', async (e) => {
  try {
    await api('/api/lobby/action', { action: 'set_map', mapRelativePath: e.target.value });
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btn-resume-set').addEventListener('click', async () => {
  try {
    const replayName = document.getElementById('room-resume-replay').value;
    const time = /^(\d{1,3}):([0-5]\d)$/.exec(document.getElementById('room-resume-time').value.trim());
    if (!replayName) throw new Error('Choose a replay first.');
    if (!time) throw new Error('Enter the moment as minutes:seconds, for example 6:30.');
    await api('/api/lobby/action', {
      action: 'set_resume',
      replayName,
      seconds: Number(time[1]) * 60 + Number(time[2]),
      countdownSeconds: Number(document.getElementById('room-resume-countdown').value),
    });
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btn-resume-clear').addEventListener('click', () => {
  api('/api/lobby/action', { action: 'set_resume', replayName: '' }).catch((e) => toast(e.message, 'error'));
});

document.getElementById('room-interface-select')?.addEventListener('change', async (e) => {
  try {
    await api('/api/lobby/action', { action: 'set_interface', observerInterfaceName: e.target.value });
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btn-add-slot').addEventListener('click', () => {
  api('/api/lobby/action', { action: 'add_slot' }).catch((e) => toast(e.message, 'error'));
});

document.getElementById('btn-remove-slot').addEventListener('click', () => {
  api('/api/lobby/action', { action: 'remove_slot' }).catch((e) => toast(e.message, 'error'));
});

document.getElementById('btn-toggle-ready').addEventListener('click', async () => {
  const myPeerId = state.room?.myPeerId;
  const mySlot = state.room?.state?.slots?.find((s) => s.type === 'human' && s.peerId === myPeerId);
  const mayHost = Boolean(state.room?.askToHost) && !mySlot?.ready;
  if (mayHost && !window.confirm("You are Player 1, so this Global lobby moves to your PC once you are Ready, and the match runs on it. As for every Global lobby, your public IP address becomes visible in the list. Host the lobby?")) return;
  try {
    await api('/api/lobby/action', { action: 'set_ready', ready: !mySlot?.ready, mayHost });
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btn-reapply-unlock')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-reapply-unlock');
  btn.disabled = true;
  try {
    const res = await api('/api/match/reapply-unlock', {});
    if (res.result?.ok) {
      toast(`Guest native input unlock applied (${res.result.status || 'ok'})`);
    } else {
      toast(`Unlock failed (code ${res.result?.exitCode ?? '?'}): ${res.result?.error || 'unknown'}`, 'error');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btn-launch-match').addEventListener('click', async () => {
  try {
    await api('/api/lobby/launch', {});
    toast('Launching StarCraft II match...');
  } catch (err) {
    toast(err.message, 'error');
  }
});

/** Closes the app window. A tab the user opened by hand cannot be closed by a script and says so instead. */
function showServerStopped() {
  if (state.serverStopped) return;
  state.serverStopped = true;
  window.close();
  setTimeout(renderServerStopped, 1000); // not seen when the window closes
}

/** Replaces the whole page: nothing on it works without the server. */
function renderServerStopped() {
  document.title = 'DirectLock (stopped)';
  document.body.innerHTML = `
    <div class="stopped-screen">
      <h1>Server stopped</h1>
      <p>You can close this tab.</p>
      <p class="muted">To play again, start <strong>Launch-DirectLock.bat</strong>.</p>
    </div>`;
}

function quitWarning() {
  const inMatch = !['idle', 'error', 'ended'].includes(state.matchStatus?.phase || 'idle'); // ended: only the result is open
  if (inMatch) return 'A match is active. Quitting closes StarCraft II on this PC and can interrupt the other players. Quit anyway?';
  if (state.room?.role === 'host') return 'Your lobby is open. Quitting closes it for everyone. Quit anyway?';
  if (state.room) return 'You are in a lobby. Quitting leaves it. Quit anyway?';
  return '';
}

document.getElementById('btn-quit-app').addEventListener('click', async () => {
  const warning = quitWarning();
  if (warning && !window.confirm(warning)) return;
  const btn = document.getElementById('btn-quit-app');
  state.quitting = true;
  btn.disabled = true;
  btn.textContent = 'Stopping...';
  try {
    await api('/api/shutdown', {});
    showServerStopped();
  } catch (err) {
    if (state.serverStopped) return; // the WebSocket told us first
    state.quitting = false;
    btn.disabled = false;
    btn.textContent = 'Quit App';
    toast(`Could not stop the server: ${err.message}`, 'error');
  }
});

// The browser words the question itself. Closing the app window anyway leaves the lobby and stops the server,
// after a running match. A normal browser tab is not watched: closing it changes nothing.
window.addEventListener('beforeunload', (e) => {
  if (!state.quitting && !state.serverStopped && quitWarning()) e.preventDefault();
});

document.getElementById('btn-stop-sc2').addEventListener('click', async () => {
  try {
    if (confirmInGame(await api('/api/match/stop', {}))) return;
    toast('Stopped StarCraft II match', 'warn');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('form-chat').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  try {
    await api('/api/lobby/action', { action: 'chat', text });
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('maps-search').addEventListener('input', (e) => {
  state.mapFilter = e.target.value;
  renderMaps();
});

document.getElementById('btn-refresh-hotkeys').addEventListener('click', async () => {
  try {
    const res = await api('/api/hotkeys/refresh', {});
    toast(`Found ${(res.hotkeys || []).length} hotkey profile(s)`);
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btn-import-sc2-settings').addEventListener('click', async () => {
  if (!window.confirm('Replace the StarCraft II settings used in LAN games with your current Battle.net ones? Hotkey files with the same name are replaced too. Your Battle.net settings do not change.')) return;
  try {
    const res = await api('/api/sc2-settings/import', {});
    toast(`Battle.net settings imported (${res.hotkeys} hotkey profile(s))`);
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('room-hotkey-select').addEventListener('change', async (e) => {
  try {
    await api('/api/config', { hotkeyProfile: e.target.value });
    toast(e.target.value ? `Hotkey profile set to ${e.target.value}` : 'Using the hotkeys set in SC2');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('form-settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const [w, h] = document.getElementById('set-resolution').value.split('x').map(Number);
  try {
    await api('/api/config', {
      playerName: document.getElementById('set-player-name').value.trim() || 'Commander',
      defaultRace: document.getElementById('set-default-race').value,
      hotkeyProfile: document.getElementById('set-hotkey-profile').value,
      sc2Root: document.getElementById('set-sc2-root').value.trim(),
      sc2Version: document.getElementById('set-sc2-version').value,
      preferredIp: document.getElementById('set-preferred-ip').value,
      relayUrl: document.getElementById('set-relay-url')?.value.trim() || '',
      directoryUrl: document.getElementById('set-directory-url').value.trim(),
      hostMode: document.getElementById('set-host-mode').value,
      turnPolicy: document.getElementById('set-turn-policy').value,
      timingShadow: document.getElementById('set-timing-shadow').checked,
      customPublicIp: document.getElementById('set-custom-public-ip').value.trim(),
      displayMode: parseInt(document.getElementById('set-display-mode').value, 10),
      windowWidth: w || 1280,
      windowHeight: h || 720,
      autoSaveReplay: document.getElementById('set-auto-replay').checked,
    });
    toast('Settings saved!');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// Smart App Control prompt handlers
document.getElementById('btn-sac-host')?.addEventListener('click', () => switchView('host'));
document.getElementById('btn-sac-details')?.addEventListener('click', () => openSacModal(null));
document.getElementById('btn-sac-close')?.addEventListener('click', closeSacModal);
document.getElementById('btn-sac-modal-dismiss')?.addEventListener('click', closeSacModal);
document.getElementById('btn-sac-modal-host')?.addEventListener('click', () => {
  closeSacModal();
  switchView('host');
});
document.getElementById('btn-sac-modal-join')?.addEventListener('click', async () => {
  const payload = pendingSacJoinPayload;
  closeSacModal();
  if (!payload) return;
  try {
    await api('/api/lobby/join', payload);
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('sc2-status-pill')?.addEventListener('click', () => {
  switchView('settings');
});

document.getElementById('btn-browse-sc2')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-browse-sc2');
  btn.disabled = true;
  btn.textContent = 'Opening...';
  try {
    const res = await api('/api/sc2/browse', {});
    if (!res.cancelled) {
      toast(`SC2 Detected: ${res.sc2Root} (${res.sc2Version || 'OK'})`);
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Change Folder';
  }
});

document.getElementById('btn-autodetect-sc2')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-autodetect-sc2');
  btn.disabled = true;
  btn.textContent = 'Scanning...';
  try {
    const res = await api('/api/sc2/detect', {});
    if (res.found) {
      const srcLabel = SC2_SOURCE_LABELS[res.source] || res.source || 'Auto';
      toast(`SC2 Detected (${res.sc2Version || 'OK'}) via ${srcLabel}`);
    } else {
      toast(res.error || 'Could not auto-detect StarCraft II', 'error');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Auto-Detect';
  }
});

document.getElementById('btn-check-files')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-check-files');
  btn.disabled = true;
  try {
    await api('/api/lobby/action', { action: 'check_files' });
    toast('Files checked');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

/** `kind`: MAP or MOD. `status` is known in Global lobbies only. */
function formatFileBadgeHtml(kind, synced, status) {
  if (synced) return `<span class="mini-tag ready">${kind} OK</span>`;
  if (status === 'missing') return `<span class="mini-tag sac-blocked" title="Not found on their PC">${kind} MISSING</span>`;
  if (status === 'different') return `<span class="mini-tag sac-blocked" title="Their file is not the same as the host's">WRONG ${kind}</span>`;
  return `<span class="mini-tag syncing">SYNCING ${kind}</span>`;
}

/** The files this PC has to fix before it can play or watch: [{ file, status, folders }]. */
function findFileProblems() {
  const { state: lobby, myPeerId, role } = state.room;
  const env = state.env || {};
  const maps = [env.sc2Root && `${env.sc2Root}\\Maps`, env.mapsDir].filter(Boolean);
  const mods = [env.interfacesDir, 'Documents\\StarCraft II\\Interfaces'].filter(Boolean);
  const wanted = [
    { file: lobby.map, kind: 'map', folders: maps },
    { file: lobby.observerInterface, kind: 'mod', folders: mods },
  ].filter((w) => w.file);
  if (role === 'host') {
    return wanted.filter((w) => !w.file.sha256 || w.file.hostStatus)
      .map((w) => ({ file: w.file.fileName, status: w.file.hostStatus || 'unreadable', folders: w.folders }));
  }
  const me = (lobby.spectators || []).find((sp) => sp.peerId === myPeerId);
  if (me?.view?.mode === 'unavailable') return []; // cannot watch, so needs no files
  const checks = lobby.fileChecks?.[myPeerId] || {};
  return wanted
    .filter((w) => (w.kind === 'map' || me) && ['missing', 'different'].includes(checks[w.kind]))
    .map((w) => ({ file: w.file.fileName, status: checks[w.kind], folders: w.folders }));
}

function renderFilesBanner() {
  const problems = findFileProblems();
  document.getElementById('room-files-banner').classList.toggle('hidden', !problems.length);
  if (!problems.length) return;
  const what = {
    missing: (f) => `You are missing ${f}`,
    different: (f) => `You have a different version of ${f}`,
    unreadable: (f) => `Cannot read ${f} on this PC`,
  };
  document.getElementById('room-files-title').textContent = problems.map((p) => what[p.status](p.file)).join('. ');
  const where = problems.map((p) => `${p.file} in ${p.folders.join(' or ')}`).join('; ');
  document.getElementById('room-files-help').textContent = state.room.role === 'host'
    ? `Put ${problems.some((p) => p.status !== 'unreadable') ? 'the exact file, ' : ''}${where}. Then click Check again.`
    : `Global lobbies do not send files. Get the exact file from the host and put ${where}. Then click Check again.`;
}

/** How a spectator sees the match: [css class, label, explanation]. */
/** Someone who still has the last match open. It only informs: launching closes it on their PC. */
function formatStillOpenBadgeHtml(stillOpen) {
  const label = { result: 'STILL ON RESULT', watching: 'STILL WATCHING' }[stillOpen];
  return label ? `<span class="mini-tag syncing" title="Still has the last match open. Launching a new match closes it.">${label}</span>` : '';
}

function observerViewLabel({ mode, reason }) {
  const why = reason ? `: ${reason}` : '';
  return {
    live: ['ready', 'LIVE', 'Watches the match in their own SC2, a little behind the players'],
    checking: ['syncing', 'WAITING', `The live view is getting ready${why}`],
    closed: ['sac-blocked', 'ENDED', `The live view ended${why}`],
  }[mode] || ['sac-blocked', 'UNAVAILABLE', `Live watching is not possible${why}`];
}

/** This PC's own live view: [pill style, pill, text]. */
function liveViewLabel({ state: phase, behindMs, lead }) {
  if (phase === 'waiting') return ['syncing', 'WAITING', 'StarCraft II is opening or loading the match'];
  if (phase === 'ended') return ['sac-blocked', 'ENDED', 'The match is over. Close StarCraft II whenever you like'];
  const camera = {
    follow: '. Press 3 to follow the Caster\'s camera, C to stop or go on',
    steer: '. The other viewers can follow your camera',
  }[lead] || '';
  return ['ready', 'LIVE', `${((behindMs || 0) / 1000).toFixed(1)} s behind the players${camera}. You can close StarCraft II at any time`];
}

/** A spectator's own view. Before the launch only a problem is shown, so that they can still fix it. */
function renderViewBar() {
  const bar = document.getElementById('room-view-bar');
  const lobby = state.room?.state;
  const mine = (lobby?.spectators || []).find((sp) => sp.peerId === state.room.myPeerId)?.view;
  const shown = mine && (lobby.status !== 'waiting' || !['live', 'checking'].includes(mine.mode));
  const visible = Boolean(lobby && (state.liveView || shown));
  bar.classList.toggle('hidden', !visible);
  if (!visible) return;
  const [cls, label, tip] = state.liveView ? liveViewLabel(state.liveView) : observerViewLabel(mine);
  const pill = document.getElementById('view-pill');
  pill.textContent = label;
  pill.className = `mini-tag ${cls}`;
  document.getElementById('view-status').textContent = tip;
}

// Boot
connectWs();
