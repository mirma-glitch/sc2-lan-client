'use strict';

const { Status } = require('../proto/sc2proto');

const POLL_MS = 750; // the leave frame tells us at once; this is for an end without one
const BLIND_POLL_MS = 250; // nobody tells us: a match against the AI, two players on one PC
const HURRY_MS = 50;
const HURRY_FOR_MS = 3000; // the winner's SC2 needs up to about 0.7 s after the other player has left

/**
 * Notices that a player's match is over, in normal and resumed matches alike.
 *
 * After a surrender SC2 leaves the match by itself within about 0.7 s, and with it go the result and
 * the replay. The API reports the end only if asked. But SC2 also sends a leave frame to the other
 * player at once, and that passes through our tunnel (`health.onLeave`). It is only a hint to ask now;
 * what counts is SC2's own status. Requests are RequestPing, one at a time, never two at once.
 *
 * Spectators have no use for this: their SC2 answers no API request during a match.
 */
class MatchEndWatch {
  /**
   * @param {() => Promise<{status: number}>} o.ping
   * @param {() => boolean} o.closed  the API connection is gone
   * @param {ConnectionHealth|null} o.health  of the tunnel, if the match goes through one
   * @param {() => void} o.onAnswer  after every answer
   * @param {() => void} o.onEnded  once
   * @param {() => void} o.onLost  once, instead of onEnded
   * @param {() => Promise} [o.between]  more requests, sent only when nothing is urgent
   */
  constructor({ ping, closed, health = null, onAnswer, onEnded, onLost, between = async () => {} }) {
    Object.assign(this, { _ping: ping, _closed: closed, _health: health, _onAnswer: onAnswer, _onEnded: onEnded, _onLost: onLost, _between: between });
    this._stopped = false;
    this._hurryUntil = -Infinity;
    this._wake = null;
  }

  start() {
    this._onLeave = () => this._hurry();
    if (this._health) this._health.onLeave = this._onLeave;
    this._run();
  }

  stop() {
    this._stopped = true;
    if (this._health?.onLeave === this._onLeave) this._health.onLeave = null; // not that of a rematch
    this._wake?.();
  }

  get urgent() { return Date.now() < this._hurryUntil; }

  _hurry() {
    this._hurryUntil = Date.now() + HURRY_FOR_MS;
    setImmediate(() => this._wake?.()); // the frame itself goes on first
  }

  get _waitMs() {
    if (this.urgent) return HURRY_MS;
    return this._health && this._health.readable !== false ? POLL_MS : BLIND_POLL_MS;
  }

  _sleep() {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this._wake(), this._waitMs);
      this._wake = () => { clearTimeout(timer); this._wake = null; resolve(); };
    });
  }

  async _run() {
    while (true) {
      await this._sleep();
      if (this._stopped) return;
      let status = null;
      try {
        ({ status } = await this._ping());
      } catch {
        // Only slow to answer: keep watching, or the end of the match would be missed.
      }
      if (this._stopped) return;
      if (status !== null) this._onAnswer();
      const ended = status === Status.ended || status === Status.quit;
      if (ended || this._closed()) {
        this.stop();
        if (ended) this._onEnded();
        else this._onLost();
        return;
      }
      if (!this.urgent) await this._between();
      if (this._stopped) return;
    }
  }
}

module.exports = { MatchEndWatch };
