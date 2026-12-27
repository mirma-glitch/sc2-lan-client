'use strict';

const EventEmitter = require('events');
const { encodeRequest, decodeResponse, Status } = require('../proto/sc2proto');

/**
 * WebSocket + Protobuf controller for a local SC2_x64.exe instance
 * launched with `-listen 127.0.0.1 -port <port>`.
 */
class SC2Client extends EventEmitter {
  constructor(port, host = '127.0.0.1') {
    super();
    this.host = host;
    this.port = port;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.status = Status.unknown;
    this.closed = false;
  }

  async connect(timeoutMs = 30000, retryIntervalMs = 500) {
    const deadline = Date.now() + timeoutMs;
    const url = `ws://${this.host}:${this.port}/sc2api`;
    let lastError = null;

    while (Date.now() < deadline) {
      if (this.closed) throw new Error('SC2 client was closed while connecting');
      try {
        await this._connectOnce(url);
        return;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, retryIntervalMs));
      }
    }
    throw new Error(`Timed out connecting to SC2_x64.exe at ${url}: ${lastError?.message || 'no response'}`);
  }

  _connectOnce(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';

      const onOpen = () => {
        ws.removeEventListener('error', onErr);
        this.ws = ws;
        this._attachHandlers(ws);
        resolve();
      };

      const onErr = (ev) => {
        ws.removeEventListener('open', onOpen);
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(ev?.message || 'WebSocket connection refused'));
      };

      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
    });
  }

  _attachHandlers(ws) {
    ws.addEventListener('message', (ev) => {
      try {
        const buf = Buffer.from(ev.data);
        const resp = decodeResponse(buf);
        if (resp.status !== undefined) {
          this.status = resp.status;
        }
        if (resp.id !== undefined && this.pending.has(resp.id)) {
          const { resolve, timer } = this.pending.get(resp.id);
          clearTimeout(timer);
          this.pending.delete(resp.id);
          resolve(resp);
        } else if (this.pending.size === 1) {
          // Some older SC2 builds omit echo of id on certain responses
          const [firstKey, entry] = this.pending.entries().next().value;
          clearTimeout(entry.timer);
          this.pending.delete(firstKey);
          entry.resolve(resp);
        }
        this.emit('response', resp);
      } catch (err) {
        this.emit('error', err);
      }
    });

    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('SC2 WebSocket closed'));
      }
      this.pending.clear();
      this.emit('close');
    });

    ws.addEventListener('error', (err) => {
      if (this.closed) return;
      this.emit('error', err);
    });
  }

  request(payload, timeoutMs = 60000) {
    if (!this.ws || this.closed) {
      return Promise.reject(new Error('SC2 client is not connected'));
    }
    const id = this.nextId++;
    const encoded = encodeRequest(payload, id);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`SC2 API request timed out (id=${id})`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(encoded);
    });
  }

  ping(timeoutMs = 10000) {
    return this.request({ ping: true }, timeoutMs);
  }

  /** Text over the game, on this PC only. It stays until the next call; no lines clear it. */
  drawText(lines, timeoutMs = 3000) {
    return this.request({ drawText: { lines } }, timeoutMs);
  }

  createGame(opts) {
    return this.request({ createGame: opts }, 60000);
  }

  joinGame(opts) {
    // JoinGame blocks until all multiplayer peers have connected & loaded the map
    return this.request({ joinGame: opts }, 180000);
  }

  gameInfo() {
    return this.request({ gameInfo: true }, 15000);
  }

  observation(opts = {}, timeoutMs = 15000) {
    return this.request({ observation: opts }, timeoutMs);
  }

  saveReplay(timeoutMs = 30000) {
    return this.request({ saveReplay: true }, timeoutMs);
  }

  leaveGame(timeoutMs = 15000) {
    return this.request({ leaveGame: true }, timeoutMs);
  }

  quit(timeoutMs = 10000) {
    return this.request({ quit: true }, timeoutMs);
  }

  // Resuming a replay (src/sc2/resumePlayer.js)

  /** Loads a replay as the start of a match. Only once per SC2 process: later ones can crash it. */
  warmstartGame(opts) {
    return this.request({ warmstartGame: opts }, 60000);
  }

  /** Playback becomes a match at the end of the next loop. */
  takeOver() {
    return this.request({ takeOver: true }, 15000);
  }

  /** Answers once the loops have been played, so it waits for the other player too. */
  step(count) {
    return this.request({ step: { count } }, 100000);
  }

  close() {
    this.closed = true;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}

module.exports = { SC2Client };
