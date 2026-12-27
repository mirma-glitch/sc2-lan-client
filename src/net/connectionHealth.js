'use strict';

const dgram = require('dgram');
const { OP, FrameSplitter, opcode, turnHeader } = require('./sc2Wire');

const TICK_MS = 500;
const LATE_MS = 1500; // a tick this late: this app stood still, so what it did not hear says nothing
const ARM_TURNS = 16; // each way, about a second of play
const STALL_MS = 4000; // as long as SC2 itself waits before it shows its own window
const HEARD_MS = 3000; // the peer's app is there: it sends a ping every 2 s
const LOST_MS = 5000; // two pings in a row are missing
const ROUTE_MS = 10000;
const WINDOW_TRIES = 2; // per stall
const WINDOW_AGAIN_MS = 5000;

const IDLE_OPS = new Set([OP.KEEPALIVE, OP.KEEPALIVE_REPLY]);

/** This PC's own address on the way to `peer`, or null if there is no way. Sends nothing. */
function routeTo(peer) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket(peer.address.includes(':') ? 'udp6' : 'udp4');
    const done = (address) => {
      try { sock.close(); } catch { /* closed already */ }
      resolve(address);
    };
    sock.once('error', () => done(null));
    try {
      sock.connect(peer.port, peer.address, (err) => done(err ? null : sock.address().address));
    } catch {
      done(null);
    }
  });
}

/**
 * Says why a match between two PCs stands still, from what this PC sees anyway: SC2's turns in both
 * directions, the tunnel's own pings, and whether the local SC2 answers. It asks nobody and changes
 * nothing. A paused match keeps sending turns, so a pause is not a stall.
 *
 * kind:
 * - 'own_network': this PC has lost its way to the other one (cable, Wi-Fi)
 * - 'own_game': the local SC2 does not answer
 * - 'peer_closed': the other PC's app reports that its SC2 has closed the match link, e.g. in a crash
 * - 'link': nothing at all comes from the other PC. That can be either side's fault, or the route's
 * - 'peer_game': the other PC's app answers, but its SC2 sends no turns and is behind ours
 * - 'waiting': none of these is certain
 */
class ConnectionHealth {
  constructor({ now = () => performance.now() } = {}) {
    this._now = now;
    this.onLeave = null; // () => void: one of the two SC2s has just left the match
    this.reset();
  }

  /** New SC2s on the same tunnel. */
  reset() {
    this._in = this._way();
    this._out = this._way();
    this.start();
  }

  /** The match runs from here on. What the links carried before still counts for reading them. */
  start() {
    this._in.turns = this._out.turns = 0;
    this._movedAt = -Infinity;
    this._heardAt = -Infinity;
    this._freshAt = this._now(); // from here on, silence counts
    this._tickAt = null;
    this._stalledAt = null;
    this._left = false;
    this._peerClosed = false;
  }

  _way() { return { split: new Map(), turns: 0, newest: null, unread: false }; }

  /** Bytes of the players' own SC2 link. Never throws. */
  bytes(connId, chunk, inbound) {
    const way = inbound ? this._in : this._out;
    if (inbound) this.heard();
    let frames;
    try {
      if (!way.split.has(connId)) way.split.set(connId, new FrameSplitter());
      frames = way.split.get(connId).push(chunk);
    } catch {
      way.split.delete(connId);
      way.unread = true; // who is behind cannot be said any more
      this._movedAt = this._now();
      return;
    }
    for (const frame of frames) {
      const op = opcode(frame);
      if (IDLE_OPS.has(op)) continue; // what SC2 sends while it waits
      if (op === OP.LEAVE) {
        this._left = true;
        this.onLeave?.();
      }
      this._movedAt = this._now();
      const turn = turnHeader(frame);
      if (!turn || turn.relayed) continue;
      way.turns += 1;
      way.newest = turn.seq;
    }
  }

  /** The other PC's app says that its SC2 is gone from the link. */
  peerClosed() { this._peerClosed = true; }

  /** Anything at all came from the other PC. */
  heard() { this._heardAt = this._now(); }

  /** False once a stream could not be followed any more: then a leave frame may be missed. */
  get readable() { return !this._out.unread && !this._in.unread; }

  get armed() { return this._in.turns >= ARM_TURNS && this._out.turns >= ARM_TURNS; }

  /** The other SC2 owes a turn that ours has sent already. */
  get _peerIsBehind() {
    const [ours, theirs] = [this._out.newest, this._in.newest];
    if (!this.readable) return false;
    const owed = (ours - theirs) & 0xffff;
    return ours !== null && theirs !== null && owed > 0 && owed < 0x8000;
  }

  /**
   * To be called every TICK_MS.
   * @param {boolean} o.pings  the tunnel's pings are running, so silence means something
   * @param {boolean} o.sc2Answers
   * @param {boolean} o.routeLost
   * @returns {{ kind: string, seconds: number }|null}
   */
  tick({ pings = true, sc2Answers = true, routeLost = false } = {}) {
    const now = this._now();
    if (this._tickAt !== null && now - this._tickAt > LATE_MS) this._freshAt = now;
    this._tickAt = now;
    if (!this.armed || this._left) return null;
    const still = now - Math.max(this._movedAt, this._stalledAt === null ? this._freshAt : -Infinity);
    if (still < (this._stalledAt === null ? STALL_MS : TICK_MS * 2)) {
      this._stalledAt = null;
      return null;
    }
    this._stalledAt ??= this._movedAt;
    const silent = now - Math.max(this._heardAt, this._freshAt);
    let kind = 'waiting';
    if (!sc2Answers) kind = 'own_game';
    else if (this._peerClosed) kind = 'peer_closed';
    else if (routeLost && silent > HEARD_MS) kind = 'own_network';
    else if (pings && silent > LOST_MS) kind = 'link';
    else if (pings && now - this._heardAt < HEARD_MS && this._peerIsBehind) kind = 'peer_game';
    return { kind, seconds: Math.floor((now - this._stalledAt) / 1000) };
  }
}

// SC2 draws these in a font that has only these characters.
const drawable = (name) => /^[\x20-\x7e]{1,24}$/.test(name || '');

/** What a player reads, also over the game itself. Short lines: SC2 does not wrap them. */
function describe({ kind, seconds }, peerName) {
  const name = drawable(peerName) ? peerName : 'the other player';
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const back = 'The match goes on by itself.';
  return {
    own_network: [`CONNECTION LOST  ${time}`, 'This PC has lost its network.', 'Check your cable or Wi-Fi.', 'If it returns soon, play goes on.'],
    own_game: [`NOT RESPONDING  ${time}`, 'StarCraft II on this PC', 'does not respond.'],
    peer_closed: [`PLAYER DISCONNECTED  ${time}`, `Player: ${name}`, 'The game there was closed.', 'StarCraft II ends the match soon.'],
    link: [`CONNECTION LOST  ${time}`, `No signal from ${name}.`, 'It may be either connection.', 'If it returns soon, play goes on.'],
    peer_game: [`WAITING FOR PLAYERS  ${time}`, `Waiting for ${name}.`, 'Still connected, but the game', 'there is not responding.'],
    waiting: [`WAITING FOR PLAYERS  ${time}`, 'The match is waiting.', back],
  }[kind];
}

// SC2's window names whoever is missing, so here it names the other player although this PC is cut off.
const OWN_NETWORK_HINT = ['This PC has lost its network.', 'Check your cable or Wi-Fi.'];

/**
 * Watches one match on a player's PC and shows a stall inside SC2 itself, so that it is seen in full
 * screen too: with SC2's own "Waiting for players" window, or, if that does not open, with a few lines
 * of text drawn through SC2's API. Never both, except for the hint that this PC itself is cut off.
 */
class StallNotice {
  /**
   * @param {object} o.link  the SC2Tunnel
   * @param {(lines: string[], o: { above: boolean }) => Promise} o.draw  into the local SC2; no lines: clears them.
   *   above: at the top, clear of SC2's window
   * @param {() => Promise<string>} [o.openWindow]  SC2's own window: 'open', or why it is not
   * @param {() => boolean} o.sc2Answers
   * @param {(state: object|null) => void} o.onChange
   */
  constructor({ link, peerName, draw, sc2Answers, openWindow = async () => 'none', onChange = () => {}, route = routeTo }) {
    Object.assign(this, { link, peerName, _draw: draw, _sc2Answers: sc2Answers, _openWindow: openWindow, _onChange: onChange, _route: route });
    this.state = null;
    this._homes = []; // our own address while all was well, the last two checks: { address, at }
    this._routeLost = false;
    this._routeAt = -Infinity;
    this._asking = false;
    this._drawing = false;
    this._shown = '';
    this._timer = null;
    this._window = null; // of the present stall: { tries, failedAt, open, asking }
  }

  start() {
    this.link.health.start();
    this._timer = setInterval(() => this.tick(), TICK_MS);
    this._timer.unref?.();
  }

  tick() {
    const { link } = this;
    const state = link.health.tick({ pings: Boolean(link.directUdpReady || link.closed), sc2Answers: this._sc2Answers(), routeLost: this._routeLost });
    this._checkRoute(state);
    if (state?.kind !== this.state?.kind || state?.seconds !== this.state?.seconds) {
      this.state = state;
      this._onChange(state && { ...state, lines: describe(state, this.peerName) });
    }
    this._askForWindow();
    this._show();
  }

  /** SC2 closes its window by itself. Each stall needs a new one. */
  async _askForWindow() {
    if (!this.state) { this._window = null; return; }
    if (this.state.kind === 'own_game') return; // a frozen SC2 opens nothing
    const w = this._window ??= { tries: 0, failedAt: null, open: false, asking: false };
    if (w.open || w.asking || w.tries >= WINDOW_TRIES || (w.failedAt !== null && performance.now() - w.failedAt < WINDOW_AGAIN_MS)) return;
    w.asking = true;
    w.tries += 1;
    try {
      w.open = await this._openWindow() === 'open';
    } catch { /* the text is there */ }
    w.asking = false;
    if (!w.open) w.failedAt = performance.now();
    if (this._window === w) this._show();
  }

  /** What to draw now. While the first try runs, nothing: SC2's window is the better notice. */
  _lines() {
    const { state, _window: w } = this;
    if (!state || state.kind === 'own_game') return [];
    if (w?.open) return state.kind === 'own_network' ? OWN_NETWORK_HINT : [];
    return w && w.failedAt === null ? [] : describe(state, this.peerName);
  }

  /** One request at a time: a frozen SC2 must not collect them. */
  async _show() {
    const lines = this._lines();
    const text = lines.join('\n');
    if (this._drawing || text === this._shown) return;
    this._drawing = true;
    try {
      await this._draw(lines, { above: Boolean(this._window?.open) });
      this._shown = text;
    } catch { /* the next tick tries again */ } finally {
      this._drawing = false;
    }
  }

  async _checkRoute(state) {
    const now = performance.now();
    const peer = this.link.remoteUdpPeer;
    if (this._asking || !peer?.address || (!state && now - this._routeAt < ROUTE_MS)) return;
    this._asking = true;
    this._routeAt = now;
    try {
      const address = await this._route(peer);
      if (!state) this._homes = [{ address, at: now }, ...this._homes.slice(0, 1)];
      // A stall is known only seconds after the cut, so the last check may already have seen the cut.
      const home = state && this._homes.find(({ at }) => at < now - (state.seconds + 1) * 1000);
      this._routeLost = Boolean(home?.address) && address !== home.address;
    } catch { /* unknown */ } finally {
      this._asking = false;
    }
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
    if (this.state) {
      this.state = null;
      this._onChange(null);
      this._show();
    }
  }
}

module.exports = { ConnectionHealth, StallNotice, describe, routeTo };
