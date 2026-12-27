'use strict';

const crypto = require('crypto');

/**
 * Moves a lobby to Player 1's PC when its owner organizes but does not play (prototype).
 * LAN: everyone connects to Player 1's address. Global: through a relay room of the new lobby.
 * The owner becomes the Referee of the new lobby. Two phases, so that a failure changes nothing:
 * first Player 1 opens the new lobby and everyone connects to it next to the old one; only when all
 * have managed that does everybody switch.
 *
 * From then on Player 1 alone decides, once: its lobby opens (`done`) or it never will. Everyone hears
 * that from the new lobby itself, over the connection they hold to it, and from the old host too;
 * either is enough. The old host asks until it knows, and takes its lobby back only once Player 1 has
 * given up, or is out of reach on both connections. What Player 1 has not decided in time is off.
 */
const LOBBY_MOVE_PROTOCOL = 1; // announced in the lobby hello
const CONNECT_MS = 5000;
const STEP_MS = 9000;
const GLOBAL_CONNECT_MS = 10000; // as for joining through the relay
const GLOBAL_STEP_MS = 20000;
const ASK_MS = 1000;
const SETTLE_MS = 3000; // for Player 1's last answer

class LobbyMove {
  constructor(app) {
    this.app = app;
    this.stepMs = null; // tests: another limit
    this.owner = null; // on the old lobby host: the move in progress
    this.member = null; // on everyone else: { id, lobby } for Player 1, { id, ws, to } for the others
  }

  _limit(lanOnly) { return this.stepMs ?? (lanOnly ? STEP_MS : GLOBAL_STEP_MS); }

  get _settle() { return Math.min(SETTLE_MS, this.stepMs ?? Infinity); }

  // --- The old lobby host ---

  /** On every change of the lobby. */
  check(lobby) {
    const move = this.owner;
    if (move) {
      if (move.lobby === lobby && move.phase === 'connect' && lobby.rosterKey() !== move.key) this._cancel(null); // starts again if still wanted
      return;
    }
    if (lobby === this.app.lobbyHost && lobby.wantsMove()) this._start(lobby);
  }

  _start(lobby) {
    const { snapshot, seats } = lobby.snapshot();
    const [one] = lobby.slots;
    const move = { id: crypto.randomBytes(8).toString('hex'), lobby, one: one.peerId, seats, key: lobby.rosterKey(), waiting: new Set(seats.keys()), phase: 'connect', ws: null };
    this.owner = move;
    move.timer = setTimeout(() => this._late(move), this._limit(lobby.lanOnly));
    lobby.setMoving(true);
    lobby.sendTo(move.one, { type: 'lobby_move_prepare', id: move.id, snapshot });
  }

  /** The time is up. If Player 1 has been told to open its lobby, only its answer counts. */
  _late(move) {
    if (this.owner !== move) return;
    if (move.phase !== 'commit') return void this._cancel(this._missing(move));
    this._ask(move, 'lobby_move_abort');
    move.timer = setTimeout(() => this._cancel(this._missing(move)), this._settle);
  }

  _ask({ id, ws }, type) {
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type, id }));
  }

  _end(move) {
    this.owner = null;
    clearTimeout(move.timer);
    clearInterval(move.asking);
  }

  _missing({ lobby, opened, waiting, phase }) {
    if (phase === 'commit') return "Player 1's PC did not answer";
    if (!opened) return "Player 1's PC did not answer";
    const names = [...waiting].map((id) => (id === 'host' ? lobby.hostName : lobby.peers.get(id)?.name)).filter(Boolean);
    return `${names.join(', ') || 'Someone'} could not reach Player 1's PC`;
  }

  /** `reason` null: the lobby changed meanwhile, so nobody has to click Ready again. */
  _cancel(reason) {
    const move = this.owner;
    if (!move) return;
    this._end(move);
    this._drop(move.ws);
    for (const id of [move.one, ...move.seats.keys()]) move.lobby.sendTo(id, { type: 'lobby_move_cancel', id: move.id });
    move.lobby.setMoving(false, reason);
  }

  /** From a member of the lobby this app hosts. */
  async fromMember(lobby, peerId, msg) {
    const move = this.owner;
    if (!move || move.lobby !== lobby || msg.id !== move.id) return;
    if (msg.type === 'lobby_move_failed') {
      if (move.phase === 'commit' && peerId !== move.one) return;
      this._cancel(String(msg.reason || this._missing(move)).slice(0, 200));
    } else if (msg.type === 'lobby_move_ready' && peerId === move.one && !move.opened) {
      move.opened = true;
      const seen = (id) => lobby.peers.get(id)?.ws.remoteAddress;
      const here = (id) => id === 'host' || ['127.0.0.1', '::1'].includes(seen(id));
      // Apps on this PC stay on 127.0.0.1: that is how a match knows that its players share a PC
      const address = (id) => (!here(peerId) ? seen(peerId) : here(id) ? '127.0.0.1' : lobby.localIp);
      const to = (id) => (lobby.lanOnly ? { ip: address(id), port: Number(msg.port) } : { room: String(msg.room) });
      move.to = to('host');
      for (const [id, ticket] of move.seats) {
        if (id !== 'host') lobby.sendTo(id, { type: 'lobby_move_try', id: move.id, ...to(id), ticket });
      }
      try {
        const ws = await this._connect(move.to, move.seats.get('host'));
        if (this.owner !== move) return this._drop(ws);
        move.ws = ws;
        this._arrived(move, 'host');
      } catch {
        if (this.owner === move) this._cancel(`${lobby.hostName} could not reach Player 1's PC`);
      }
    } else if (msg.type === 'lobby_move_ok') {
      this._arrived(move, peerId);
    } else if (msg.type === 'lobby_move_done' && peerId === move.one && move.phase === 'commit') {
      this._finish(move);
    }
    return undefined;
  }

  _arrived(move, peerId) {
    move.waiting.delete(peerId);
    if (move.waiting.size || move.phase === 'commit') return;
    move.phase = 'commit';
    move.lobby.sendTo(move.one, { type: 'lobby_move_commit', id: move.id });
    move.asking = setInterval(() => this._ask(move, 'lobby_move_commit'), Math.min(ASK_MS, this._settle / 3));
  }

  _finish(move) {
    this._end(move);
    for (const id of move.seats.keys()) move.lobby.sendTo(id, { type: 'lobby_move_switch', id: move.id });
    this.app.leaveMovedLobby(move.lobby);
    this.app.adoptGuestLobby(move.ws, move.to);
  }

  // --- Everyone else ---

  async fromHost(ws, msg) {
    const reply = (type, more) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type, id: msg.id, ...more })); };
    const { member } = this;
    if (msg.type === 'lobby_move_prepare' || msg.type === 'lobby_move_try') {
      if (member?.id === msg.id) return undefined; // said twice
      this._dropMember();
      const mine = { id: msg.id, until: Date.now() + this._limit(this.app.guestLobbyState?.lanOnly !== false) };
      // Whoever hears nothing more: the second lobby or connection does not stay
      mine.timer = setTimeout(() => { if (this.member === mine) this._dropMember(); }, mine.until - Date.now() + 2 * this._settle);
      mine.timer.unref?.();
      this.member = mine;
      try {
        if (msg.type === 'lobby_move_prepare') {
          mine.lobby = await this.app.openMovedLobby(msg.snapshot);
          if (this.member !== mine) return void mine.lobby.close();
          mine.lobby.on('move_message', ({ peerId, msg: m }) => this._fromSeat(mine, peerId, m));
          reply('lobby_move_ready', mine.lobby.lanOnly ? { port: mine.lobby.port } : { room: mine.lobby.id });
        } else {
          mine.to = msg.room ? { room: String(msg.room) } : { ip: msg.ip, port: msg.port };
          mine.ws = await this._connect(mine.to, msg.ticket);
          if (this.member !== mine) return this._drop(mine.ws);
          reply('lobby_move_ok');
        }
      } catch (err) {
        if (this.member !== mine) return undefined;
        this.member = null;
        const who = this.app.configStore.get().playerName || 'A player';
        reply('lobby_move_failed', { reason: mine.to ? `${who} could not reach Player 1's PC` : `${who}'s PC could not open the lobby: ${err.message}` });
      }
    } else if (!member || member.id !== msg.id) {
      return undefined;
    } else if (msg.type === 'lobby_move_cancel') {
      this._dropMember();
    } else if (msg.type === 'lobby_move_commit' && member.lobby) {
      this._open(member, reply);
    } else if (msg.type === 'lobby_move_switch' && member.ws) {
      this._switch(member);
    }
    return undefined;
  }

  /** On Player 1's PC: the one moment that decides. */
  _open(mine, reply = () => {}) {
    const missing = mine.lobby.openToAll();
    if (missing.length || Date.now() > mine.until) {
      this._dropMember();
      reply('lobby_move_failed', { reason: missing.length ? `${missing.join(', ')} could not hold the connection to Player 1's PC` : "Player 1's PC answered too late" });
      return;
    }
    mine.done = true;
    clearTimeout(mine.timer);
    this.member = null;
    for (const peerId of mine.lobby.peers.keys()) mine.lobby.sendTo(peerId, { type: 'lobby_move_open', id: mine.id });
    reply('lobby_move_done');
    this.app.becomeLobbyHost(mine.lobby);
  }

  /** On Player 1's PC, from the old host's connection to the new lobby. May come any number of times. */
  _fromSeat(mine, peerId, msg) {
    if (msg.id !== mine.id) return;
    if (mine.done) mine.lobby.sendTo(peerId, { type: 'lobby_move_open', id: mine.id });
    else if (this.member !== mine) return;
    else if (msg.type === 'lobby_move_commit') this._open(mine);
    else if (msg.type === 'lobby_move_abort') this._dropMember();
  }

  /** The new lobby is open: from Player 1's PC, over the connection `ws` that waits for it. */
  opened(ws, id) {
    const { owner, member } = this;
    if (owner?.ws === ws && owner.id === id) this._finish(owner);
    else if (member?.ws === ws && member.id === id) this._switch(member);
  }

  _switch(member) {
    clearTimeout(member.timer);
    this.member = null;
    this.app.adoptGuestLobby(member.ws, member.to);
  }

  _connect(to, ticket) {
    return this.app.connectHeld(to, ticket, Math.min(to.room ? GLOBAL_CONNECT_MS : CONNECT_MS, this.stepMs ?? Infinity));
  }

  _drop(ws) {
    if (!ws) return;
    ws.left = true;
    try { ws.close(); } catch { /* ignore */ }
  }

  _dropMember() {
    const { member } = this;
    this.member = null;
    clearTimeout(member?.timer);
    this._drop(member?.ws);
    member?.lobby?.close();
  }

  /** This app leaves its lobby. */
  reset() {
    if (this.owner) {
      this._drop(this.owner.ws);
      this._end(this.owner);
    }
    this._dropMember();
  }
}

module.exports = { LobbyMove, LOBBY_MOVE_PROTOCOL };
