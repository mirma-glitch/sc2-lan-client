'use strict';

const { SC2Tunnel } = require('./sc2Tunnel');
const wire = require('./sc2Wire');

/**
 * Carries the Virtual Observer's match history from the lobby host to each viewer's PC, over the
 * lobby WebSocket or, for viewers who came through the relay, over UDP: directly, or through a TURN
 * relay if that fails. Never over the lobby's own relay connection.
 * Everything here only reads the history: a slow, stuck or vanished viewer affects nobody else.
 */
const STREAM_PREFIX = 0x02; // first byte of a binary WebSocket message; 0x01 is a tunnel's TCP data
const VIEWER_STREAM_PROTOCOL = 1; // announced in the lobby hello
const LEAD_OBSERVER_PROTOCOL = 1; // the same, for matches with a Lead Observer
const CAMERA_PREFIX = 0x03; // binary WebSocket message from the viewer who steers the Lead Observer
const CAMERA_HEAD = 9; // the prefix, stream ID (4), turn (4)
const TOKEN_BYTES = 16;

const TYPES = ['start', 'turn', 'relayed', 'leave', 'closed', 'end'];
const MEMBERS = [null, 'host', 'guest', 'lead'];
const NO_TURN = 0xffffffff;
const RECORD_HEAD = 12; // type, member, via, reason, turn (4), body length (4)
const CHUNK_HEAD = 8; // stream ID (4), length (4)
const MAX_CHUNK = 64 * 1024; // a chunk ends with the record that crosses this
const MAX_BODY = 256 * 1024;
const HIGH_WATER = 128 * 1024; // bytes on their way to one viewer
const POLL_MS = 50;
const STALL_MS = 30000;
const PATH_TIMEOUT_MS = 20000; // 5 s for a direct path, the rest for TURN on either side

// --- Records as bytes ---------------------------------------------------------------------------

function encodeRecord(r) {
  let body = r.frame || Buffer.alloc(0);
  if (r.type === 'start') {
    const sizes = Buffer.alloc(8);
    sizes.writeUInt32BE(r.offer.length, 0);
    sizes.writeUInt32BE(r.reply.length, 4);
    body = Buffer.concat([sizes, r.offer, r.reply, r.lobby]);
  }
  const turn = r.type === 'start' ? r.joinTurn : r.turn;
  const head = Buffer.alloc(RECORD_HEAD);
  head[0] = TYPES.indexOf(r.type) + 1;
  head[1] = MEMBERS.indexOf(r.member ?? null);
  head[2] = MEMBERS.indexOf(r.via ?? null);
  head[3] = r.reason ?? 0;
  head.writeUInt32BE(turn ?? NO_TURN, 4);
  head.writeUInt32BE(body.length, 8);
  return Buffer.concat([head, body]);
}

function decodeRecord(head, body) {
  const type = TYPES[head[0] - 1];
  const member = MEMBERS[head[1]];
  const via = MEMBERS[head[2]];
  const n = head.readUInt32BE(4);
  const turn = n === NO_TURN ? null : n;
  if (!type || member === undefined || via === undefined) throw new Error('unknown record');
  switch (type) {
    case 'start': {
      const offerEnd = 8 + (body.length < 8 ? Infinity : body.readUInt32BE(0));
      const replyEnd = offerEnd + (body.length < 8 ? 0 : body.readUInt32BE(4));
      if (replyEnd > body.length || turn === null) throw new Error('bad start record');
      return {
        type, offer: body.subarray(8, offerEnd), reply: body.subarray(offerEnd, replyEnd), lobby: body.subarray(replyEnd), joinTurn: turn,
      };
    }
    case 'turn':
      if (!member || turn === null) throw new Error('bad turn record');
      return { type, member, turn, frame: body };
    case 'relayed': return { type, frame: body };
    case 'leave':
      if (!via || turn === null) throw new Error('bad leave record');
      return { type, via, member, turn, reason: head[3], frame: body };
    case 'closed':
      if (!member) throw new Error('bad closed record');
      return { type, member, turn };
    default: return { type };
  }
}

function encodeChunk(streamId, records) {
  const head = Buffer.alloc(CHUNK_HEAD);
  head.writeUInt32BE(streamId, 0);
  head.writeUInt32BE(records.reduce((n, r) => n + r.length, 0), 4);
  return Buffer.concat([head, ...records]);
}

/** Turns the bytes back into records, however they were cut. Throws on anything malformed. */
class StreamReader {
  constructor() {
    this._held = Buffer.alloc(0);
  }

  /** @returns {{ streamId: number, record: object }[]} */
  push(bytes) {
    this._held = this._held.length ? Buffer.concat([this._held, bytes]) : Buffer.from(bytes);
    const out = [];
    while (this._held.length >= CHUNK_HEAD) {
      const streamId = this._held.readUInt32BE(0);
      const end = CHUNK_HEAD + this._held.readUInt32BE(4);
      if (end > CHUNK_HEAD + MAX_CHUNK + RECORD_HEAD + MAX_BODY) throw new Error('chunk too large');
      if (this._held.length < end) break;
      let at = CHUNK_HEAD;
      while (at < end) {
        const bodyAt = at + RECORD_HEAD;
        const next = bodyAt > end ? Infinity : bodyAt + this._held.readUInt32BE(at + 8);
        if (next > end) throw new Error('truncated record');
        out.push({ streamId, record: decodeRecord(this._held.subarray(at, bodyAt), this._held.subarray(bodyAt, next)) });
        at = next;
      }
      this._held = this._held.subarray(end);
    }
    return out;
  }
}

// --- Camera, the only thing that goes from a viewer to the lobby host -----------------------------

/** `turn`: the match turn in which the camera was moved. */
function encodeCameraMessage(streamId, turn, fields) {
  const head = Buffer.alloc(CAMERA_HEAD);
  head[0] = CAMERA_PREFIX;
  head.writeUInt32BE(streamId, 1);
  head.writeUInt32BE(turn, 5);
  return Buffer.concat([head, wire.encodeCamera(fields)]);
}

/** Null for everything except a plain camera event. */
function decodeCameraMessage(message) {
  if (!Buffer.isBuffer(message) || message[0] !== CAMERA_PREFIX || message.length <= CAMERA_HEAD) return null;
  const fields = wire.plainCamera(message.subarray(CAMERA_HEAD));
  return fields && { streamId: message.readUInt32BE(1), turn: message.readUInt32BE(5), fields };
}

// --- Links --------------------------------------------------------------------------------------

/** The viewer's own lobby connection. Relay connections are refused: match data must not use them. */
function webSocketLink(ws) {
  if (ws.isRelay) throw new Error('match data is never sent through a relay');
  return {
    send: (chunk) => ws.send(Buffer.concat([Buffer.from([STREAM_PREFIX]), chunk])),
    queued: () => ws.socket?.writableLength || 0,
  };
}

/** The stream bytes in a binary WebSocket message, or null if it is something else. */
function streamBytes(message) {
  return Buffer.isBuffer(message) && message[0] === STREAM_PREFIX ? message.subarray(1) : null;
}

/**
 * UDP between the lobby host and a viewer who has only a relay connection. Both sides open one with
 * the same token; `signal` and handle() exchange addresses through the lobby. `network` holds the
 * tunnel's mapPort and getTurn. `onPath(label)` says how the two are connected, on each change.
 * State: checking -> ok | blocked. `onChange` is called on each change.
 */
class DirectPath {
  constructor({ role, token, signal, onBytes = () => {}, onChange = () => {}, onPing = () => {}, onPath = () => {}, network = {}, timeoutMs = PATH_TIMEOUT_MS, silenceMs = STALL_MS }) {
    this.state = 'checking';
    this._onChange = onChange;
    this.label = null;
    this._tunnel = new SC2Tunnel({
      ...network,
      role,
      token,
      wanUdpPort: 0,
      lanCandidates: true,
      silenceMs,
      sendControl: signal,
      onStream: onBytes,
      onStats: ({ pingMs, path }) => {
        if (pingMs === null) return;
        if (path && path !== this.label) {
          this.label = path;
          onPath(path);
        }
        this._set('ok'); // proven in both directions
        onPing(pingMs);
      },
      onSilent: () => this._set('blocked'),
    });
    this._timer = setTimeout(() => this._set('blocked'), timeoutMs);
    this._tunnel.start().catch(() => this._set('blocked'));
  }

  _set(state) {
    if (this.state === state || this.state === 'blocked') return;
    this.state = state;
    clearTimeout(this._timer);
    if (state === 'blocked') this._tunnel.stop();
    this._onChange(state);
  }

  /** An address message from the other side. Nothing else gets through. */
  handle(m) {
    if (['tunnel_stun', 'tunnel_candidates', 'tunnel_relay'].includes(m?.type)) this._tunnel.handleMessage(m);
  }

  send(chunk) { this._tunnel.sendStream(chunk); }

  queued() { return this._tunnel.unconfirmedBytes; }

  close() {
    clearTimeout(this._timer);
    this.state = 'blocked';
    this._tunnel.stop();
  }
}

// --- One viewer ---------------------------------------------------------------------------------

/**
 * Sends one history to one viewer at the viewer's pace, from the first record on, and goes on after
 * the match until everything is delivered. `onDone(reason)` once: null after the last record, else
 * why the viewer was given up. Errors never leave this class.
 */
class ViewerStream {
  constructor({ id, history, link, onDone = () => {}, stallMs = STALL_MS }) {
    Object.assign(this, { id, history, link });
    this.position = 0; // next record to send
    this.done = false;
    this._onDone = onDone;
    this._stallMs = stallMs;
    this._queued = 0;
    this._progressAt = Date.now();
    this._timer = null;
    this._unsubscribe = () => {};
  }

  start() {
    this._unsubscribe = this.history.subscribe(() => this._pump());
    this._later(0);
  }

  /** Ends it without a report. */
  stop() {
    this.done = true;
    clearTimeout(this._timer);
    this._unsubscribe();
  }

  _finish(reason) {
    if (this.done) return;
    this.stop();
    try {
      this._onDone(reason);
    } catch (err) {
      console.warn(`[SC2 LAN Client] Viewer stream: ${err.message}`);
    }
  }

  _later(ms) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._pump(), ms);
  }

  _pump() {
    if (this.done) return;
    try {
      this._send();
    } catch (err) {
      this._finish(err.message);
    }
  }

  _send() {
    const queued = this.link.queued();
    const now = Date.now();
    if (!queued || queued < this._queued) this._progressAt = now;
    this._queued = queued;
    if (now - this._progressAt > this._stallMs) {
      this._finish('their connection stopped taking data');
      return;
    }
    if (queued > HIGH_WATER) {
      this._later(POLL_MS);
      return;
    }
    const records = [];
    let bytes = 0;
    let last = null;
    while (bytes < MAX_CHUNK) {
      const [record] = this.history.read(this.position, 1);
      if (!record) break;
      last = record;
      records.push(encodeRecord(record));
      bytes += records.at(-1).length;
      this.position += 1;
    }
    if (records.length) {
      this.link.send(encodeChunk(this.id, records));
      this._queued = this.link.queued();
    }
    if (last?.type === 'end') this._finish(null);
    else if (bytes >= MAX_CHUNK) this._later(1); // the players' turns come first
  }
}

module.exports = {
  VIEWER_STREAM_PROTOCOL, LEAD_OBSERVER_PROTOCOL, TOKEN_BYTES, HIGH_WATER,
  encodeCameraMessage, decodeCameraMessage,
  encodeRecord, encodeChunk, StreamReader,
  webSocketLink, streamBytes, DirectPath, ViewerStream,
};
