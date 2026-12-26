'use strict';

const REPLY_MS = 30000;
/** Steps that wait for SC2, for the other player's SC2, or for a long playback. */
const STEP_LIMIT_MS = { start: 150000, load: 70000, join: 200000, step: 110000, waitStop: 16 * 60 * 1000, takeOver: 30000 };
const MAX_REASON = 300;

const text = (v) => String(v || 'no reason given').slice(0, MAX_REASON);

/** The other player's ResumePlayer, as the lobby host's ResumeCoordinator sees it: call() over the lobby connection. */
class RemoteResumePlayer {
  /** @param {(msg: object) => void} send @param {(err: Error) => void} onLost  that PC cannot go on */
  constructor({ launchId, name, send, onLost, limits = STEP_LIMIT_MS, replyMs = REPLY_MS }) {
    Object.assign(this, { launchId, name, _send: send, _onLost: onLost, _limits: limits, _replyMs: replyMs });
    this._nextId = 1;
    this._waiting = new Map();
    this._gone = null;
  }

  call(step, args = {}) {
    if (this._gone) return Promise.reject(this._gone);
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._waiting.delete(id);
        reject(new Error(`${this.name}'s PC did not answer (${step})`));
      }, this._limits[step] || this._replyMs);
      this._waiting.set(id, { resolve, reject, timer });
      this._send({ type: 'resume_call', launchId: this.launchId, id, step, args });
    });
  }

  /** `resume_reply` and `resume_lost` from that PC. */
  handle(msg) {
    if (msg.launchId !== this.launchId) return;
    if (msg.type === 'resume_lost') {
      this.lost(`${this.name}: ${text(msg.reason)}`);
      return;
    }
    const entry = msg.type === 'resume_reply' ? this._waiting.get(msg.id) : null;
    if (!entry) return;
    this._waiting.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok === true) entry.resolve(msg.value);
    else entry.reject(Object.assign(new Error(`${this.name}: ${text(msg.error)}`), { fatal: msg.fatal === true }));
  }

  lost(reason) {
    if (this._gone) return;
    this._gone = Object.assign(new Error(reason), { fatal: true });
    this._end(this._gone);
    this._onLost(this._gone);
  }

  /** Nothing is expected from that PC any more. */
  close() {
    this._gone ??= Object.assign(new Error('The resumed match was cancelled'), { fatal: true });
    this._end(this._gone);
  }

  _end(err) {
    for (const { reject, timer } of this._waiting.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this._waiting.clear();
  }
}

/** The other end: runs one `resume_call` on this PC's player and answers it. Never rejects. */
async function answerResumeCall(player, { launchId, id, step, args }, send) {
  try {
    const value = await player.call(String(step), args && typeof args === 'object' ? args : {});
    send({ type: 'resume_reply', launchId, id, ok: true, value });
  } catch (err) {
    send({ type: 'resume_reply', launchId, id, ok: false, error: text(err.message), fatal: err.fatal === true });
  }
}

module.exports = { RemoteResumePlayer, answerResumeCall };
