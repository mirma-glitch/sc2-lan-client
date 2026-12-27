'use strict';

const wire = require('./sc2Wire');
const { MatchHistory } = require('./virtualObserver');

/**
 * Records a resumed match for its viewers from the link between the two players, which a tunnel's
 * TurnBarrier reads anyway. Nothing of a viewer is in the players' match: they neither wait for one
 * nor know of it. The result is the same MatchHistory as a Virtual Observer keeps, so everything
 * after it (ViewerStream, ViewerFeed) is unchanged. What the turns of the playback are worth is not
 * part of it; the ResumeCoordinator's marks say that.
 *
 * Host never announced a third member, so its announcement is made up here, as SC2 would have sent
 * it: checked byte for byte against real ones.
 */
const { OP } = wire;
const hex = (s) => Buffer.from(s, 'hex');

// --- The lobby with a third member ----------------------------------------------------------------

const GUEST_ENTRY = hex('0200000095a20bda8dd2a1de0760fc0000010000000000000000000000005b1e0000000403');
const ENTRY_ID = 34; // bit positions in it
const ENTRY_PORT = 238;
const ENTRY_NAME_LENGTH = (GUEST_ENTRY.length - 2) * 8 + 2;
const SLOTS = hex(
  `448602018600030000000124${'00'.repeat(22)}02${'00'.repeat(27)}22451200030000000c04${'00'.repeat(21)}06${'00'.repeat(28)}0406000000006401`
  + Array.from({ length: 13 }, (_, i) => `${'00'.repeat(49)}${i % 2 ? '40' : '44'}00030000000c0c`).join(''),
);
const ROSTER = hex('0b0007000700c0eda42b04ff0801030000004112fb44aac458ae2c847cc0000001000000000000000000000014b80000000008');
const ROSTER_TAIL = hex('00a091a70d000000000400000000000000');
const HOST_NAME_LENGTH = 54; // position in the lobby frame
const AFTER_HOST_NAME = 17;
const PLACEHOLDER_NAME = wire.resumedName(1); // rewriteRoster() puts in the viewer's own
const seen = (turn) => [(turn - 1) >> 1, (turn - 1) & 1];
const split = (turn) => [turn >> 5, turn & 31];

/** Host's lobby frame (09) for a member that joins after the Guest, announced in turn `joinTurn`. */
function lobbyWithGuest(lobby, guestRosterFrame, joinTurn) {
  const guest = wire.parseRoster(guestRosterFrame);
  const seed = wire.parseLobbySeed(lobby);
  if (!guest || seed === null || joinTurn > 255) throw new Error('unknown SC2 lobby');
  const name = Buffer.from(guest.name);
  const [half, odd] = seen(joinTurn);
  const head = Buffer.from(lobby.subarray(0, HOST_NAME_LENGTH + 1 + lobby[HOST_NAME_LENGTH] + AFTER_HOST_NAME));
  head[14] = 3; // members
  head[16] = 6;
  const entry = Buffer.from(GUEST_ENTRY);
  wire.putBits(entry, ENTRY_ID, 32, guest.identity1);
  wire.putBits(entry, ENTRY_ID + 32, 32, guest.identity2);
  wire.putBits(entry, ENTRY_PORT, 16, guest.port);
  wire.putBits(entry, ENTRY_NAME_LENGTH, 8, name.length);
  const end = Buffer.alloc(16);
  end[4] = 2;
  end[10] = 3;
  end.set([...split(joinTurn - 1), ...split(joinTurn + 1)], 12);
  const frame = Buffer.concat([
    head, Buffer.from([half, 6 | odd, 0]), entry, name, guest.afterName, Buffer.alloc(12),
    Buffer.from([half, 0x20 | odd, 0x0c, 0]), SLOTS, Buffer.alloc(48), end,
  ]);
  return wire.withLobbySeed(frame, wire.nextLobbySeed(wire.memberSeed(guest.afterName), seed));
}

/** Host's turn `joinTurn`, but with the announcement of a viewer in it. */
function viewerRoster(hostTurn, joinTurn) {
  const h = wire.turnHeader(hostTurn);
  const name = Buffer.from(PLACEHOLDER_NAME);
  const head = Buffer.from(ROSTER);
  const [half, odd] = seen(joinTurn);
  head[head.length - 1] = name.length;
  wire.putBits(head, 6, 16, h.seq);
  wire.putBits(head, 22, 16, h.ack);
  wire.putBits(head, 51, 32, h.sender);
  wire.putBits(head, 83, 16, h.hash);
  return Buffer.concat([head, name, ROSTER_TAIL, Buffer.from([half, 2 | odd, 0])]);
}

// --- The recorder ---------------------------------------------------------------------------------

class ResumeRecorder {
  /** @param {'host'|'guest'} side  this PC's part in the match */
  constructor({ side }) {
    this._ours = side;
    this._theirs = side === 'host' ? 'guest' : 'host';
    this.error = null;
    this._clear();
  }

  _clear() {
    this.history = new MatchHistory();
    this._offer = null;
    this._reply = null;
    this._lobby = null;
    this._newest = { host: null, guest: null };
    this._guestRoster = null; // { turn, frame }: Host announces the Guest
    this._early = []; // turns from before the start record
    this._started = false;
    this._countdownTurn = null;
    this._left = new Set(); // said goodbye
    this._closed = new Set(); // their SC2 is gone
    this._won = new Set(); // their SC2 says Victory
  }

  /** The players start over with new SC2s. Viewers of the old try get nothing more. */
  reset() {
    this.end();
    this.error = null;
    this._clear();
  }

  end() {
    this.history.append({ type: 'end' });
  }

  /**
   * Whose SC2 is gone and whose reports a victory. Needed for a player whose SC2 vanished without a
   * goodbye: the players' link closes with it, so what the survivor's SC2 says after its timeout goes
   * to nobody. (In a normal match it goes to the Virtual Observer.)
   * @param {boolean} ours  the player on this PC, or the other one
   */
  closed(ours) { this._note(this._closed, ours); }

  won(ours) { this._note(this._won, ours); }

  _note(set, ours) {
    const member = ours ? this._ours : this._theirs;
    const other = ours ? this._theirs : this._ours;
    set.add(member);
    if (!this._started || this.history.ended || this._left.size) return;
    // The connection broke, and each SC2 has dropped the other player: that is no result.
    if (this._won.has(member) && this._won.has(other)) this.end();
    else if (this._won.has(member) && this._closed.has(other)) this._dropped(other, member);
    else if (this._won.has(other) && this._closed.has(member)) this._dropped(member, other);
  }

  /** What a Virtual Observer would have heard from the survivor's SC2. */
  _dropped(member, survivor) {
    const turn = this._newest[member];
    const { DROPPED: reason } = wire.LEAVE_REASON;
    const frame = wire.buildLeave({ seq: 0, ack: 0, sender: 0, ...wire.LEAVE_CODES[member], lastTurn: turn & 0xffff, reason });
    this.history.append({ type: 'closed', member, turn });
    this.history.append({ type: 'leave', via: survivor, member, turn, reason, frame });
    this.end();
  }

  /**
   * The players' SC2s get the 3-2-1 with this turn, each from the other one. A viewer is the third in
   * the same match and gets it from Host only, or it would start twice.
   */
  countdown(turn) { this._countdownTurn = turn; }

  /** Any UDP packet of Host's SC2 to the Guest's. */
  hostUdp(msg) {
    if (!this._started && wire.parseOffer(msg)) this._offer = Buffer.from(msg);
  }

  /** One frame of the players' link. Never throws: the players go on whatever happens here. */
  frame(frame, inbound) {
    if (this.error || this.history.ended) return;
    try {
      this._take(inbound ? this._theirs : this._ours, frame);
    } catch (err) {
      this.error = err;
      this.end();
    }
  }

  _take(member, frame) {
    const op = wire.opcode(frame);
    if (op === OP.TURN) this._turn(member, frame);
    else if (op === OP.LEAVE) this._leave(member, frame);
    else if (member !== 'host') return;
    else if (op === OP.HELLO_REPLY) this._reply ??= Buffer.from(frame);
    else if (op === OP.LOBBY) this._lobby ??= Buffer.from(frame);
  }

  _turn(member, frame) {
    const h = wire.turnHeader(frame);
    if (h.relayed) return;
    const newest = this._newest[member];
    const turn = newest === null ? h.seq : wire.unwrap(h.seq, newest);
    if (newest !== null && turn <= newest) return; // sent again
    if (newest !== null && turn !== newest + 1) throw new Error(`turn ${newest + 1} is missing`);
    this._newest[member] = turn;
    const copy = Buffer.from(frame);
    if (this._started) {
      this._add(member, turn, copy);
      return;
    }
    if (member === 'host' && !this._guestRoster && wire.parseRoster(frame)) this._guestRoster = { turn, frame: copy };
    this._early.push([member, turn, copy]);
    // The viewer is announced one turn after the Guest.
    if (this._guestRoster && this._newest.host > this._guestRoster.turn && this._newest.guest > this._guestRoster.turn) this._start();
  }

  _start() {
    if (!this._offer || !this._reply || !this._lobby) throw new Error('the start of the SC2 lobby was not seen');
    const joinTurn = this._guestRoster.turn + 1;
    this._joinTurn = joinTurn;
    this._started = true;
    this.history.append({
      type: 'start', offer: this._offer, reply: this._reply, lobby: lobbyWithGuest(this._lobby, this._guestRoster.frame, joinTurn), joinTurn,
    });
    const turns = this._early.splice(0).filter(([, turn]) => turn >= joinTurn - 1);
    // The Guest is in the lobby from that turn on, so SC2 would wait for it.
    if (!turns.some(([member, turn]) => member === 'guest' && turn === joinTurn - 1)) {
      const { sender } = wire.turnHeader(turns.find(([member]) => member === 'guest')[2]);
      turns.unshift(['guest', joinTurn - 1, wire.buildTurn({ seq: joinTurn - 1, ack: joinTurn - 1, sender, hash: 0 })]);
    }
    for (const args of turns) this._add(...args);
  }

  _add(member, turn, original) {
    let frame = original;
    if (member === 'host' && turn === this._joinTurn) frame = viewerRoster(original, turn);
    else if (member === 'host' && turn === this._joinTurn - 1) { // the Guest is in the lobby frame already
      const { seq, ack, sender, hash } = wire.turnHeader(original);
      frame = wire.buildTurn({ seq, ack, sender, hash });
    }
    if (member === 'host' && turn === this._countdownTurn) frame = wire.withCountdown(frame);
    wire.putBits(frame, 22, 16, (turn === this._joinTurn ? turn - 1 : turn) & 0xffff); // acknowledges the viewer's turns, not the other player's
    this.history.append({ type: 'turn', member, turn, frame });
  }

  _leave(via, frame) {
    const leave = wire.parseLeave(frame);
    if (!leave || !this._started) return;
    const member = { 1: 'host', 2: 'guest' }[leave.member] ?? null;
    if (member) this._left.add(member);
    const turn = wire.unwrap(leave.lastTurn, this._newest[via] ?? leave.lastTurn);
    this.history.append({ type: 'leave', via, member, turn, reason: leave.reason, frame: Buffer.from(frame) });
  }
}

module.exports = { ResumeRecorder, lobbyWithGuest, viewerRoster };
