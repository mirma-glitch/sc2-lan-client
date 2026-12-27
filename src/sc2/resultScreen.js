'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { Status } = require('../proto/sc2proto');

/**
 * When has the player left the result screen? SC2's API says `ended` before and after, and asking it
 * for more would crash it after. What there is:
 *  - the game clock on SC2's local status page. It runs on behind the result screen and stops for good
 *    when the player leaves. It also stops during a pause.
 *  - the match connection: an SC2 that still sends turns has not left, paused or not.
 * A leftover SC2 is a black screen, so every kind of doubt ends after a while.
 */
const LEFT_MS = 3000; // the clock stood still this long, and the match connection is silent too
const LEFT_NO_LINK_MS = 5000; // the same without a connection to look at (AI, two players on one PC)
const NO_CLOCK_MS = 15000; // how long the result stays when there is no clock to trust
const VIEWING_MS = 60000; // a pause, or a rewound match that stands still
const LIMIT_MS = 10 * 60 * 1000; // however well it is going
const NO_ANSWER_MS = 10000; // SC2 hangs
const LINK_QUIET_MS = 2000; // turns come every 62-150 ms

const DEFAULT_PORT = 6119; // of the status page, for the first SC2 that takes it
const OWNER_CHECK_MS = 5000;

class ResultScreen {
  constructor(now) {
    Object.assign(this, { startedAt: now, answeredAt: now, changedAt: now, clock: null, ran: false, rewound: false });
  }

  /**
   * @param {object} seen
   * @param {number} seen.now
   * @param {number|null} seen.status  SC2's API status; null: no answer this time
   * @param {number|null} seen.clock  this SC2's game clock; null: not readable, or not certainly this SC2's
   * @param {number|null} seen.sentAt  when this SC2 last sent something into the match; null: nobody can tell
   * @returns {string|null}  why SC2 can close now; null: the player is still looking
   */
  look({ now, status, clock = null, sentAt = null }) {
    if (status !== null) this.answeredAt = now;
    else if (now - this.answeredAt >= NO_ANSWER_MS) return 'StarCraft II does not answer';
    if ([Status.quit, Status.launched, Status.init_game].includes(status)) return 'the player left';
    if (clock !== null && clock !== this.clock) {
      if (this.clock !== null) {
        this.ran = true;
        if (clock < this.clock) this.rewound = true;
      }
      this.clock = clock;
      this.changedAt = now;
    }
    if (now - this.startedAt >= LIMIT_MS) return 'it was open for too long';

    const still = now - this.changedAt;
    const linked = sentAt !== null && now - sentAt < LINK_QUIET_MS;
    if (linked || this.rewound || status === Status.in_replay || status === Status.in_game) {
      return still >= VIEWING_MS ? 'the game clock stood still for too long' : null;
    }
    if (!this.ran || clock === null) return still >= NO_CLOCK_MS ? 'the game clock could not be read' : null;
    return still >= (sentAt === null ? LEFT_NO_LINK_MS : LEFT_MS) ? 'the player left' : null;
  }
}

/** Is `pid` the only process listening on this TCP port? @param {string} netstat  output of `netstat -ano -p TCP` */
function ownsPort(netstat, port, pid) {
  const owners = new Set();
  for (const line of netstat.split('\n')) {
    // The state's name is translated; a listener is the one without a remote port.
    const m = /^\s*TCP\s+\S+:(\d+)\s+0\.0\.0\.0:0\s+.*?(\d+)\s*$/.exec(line);
    if (m && Number(m[1]) === port) owners.add(Number(m[2]));
  }
  return owners.size === 1 && owners.has(pid);
}

function readNetstat() {
  return new Promise((resolve) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
    execFile(exe, ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 3000, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? '' : out));
  });
}

/**
 * The game clock of one SC2 process. Every SC2 wants the same port for its status page and only one
 * gets it, so the page is read only while Windows says that this very process listens there.
 */
class GameClock {
  /** @param {number[]} ports  where this SC2's page may be */
  constructor({ pid, ports = [DEFAULT_PORT], netstat = readNetstat, now = Date.now }) {
    Object.assign(this, { pid, ports, _netstat: netstat, _now: now, port: null, _checkedAt: -Infinity });
  }

  /** Seconds, or null if there is no clock that is certainly this SC2's. */
  async read() {
    if (this._now() - this._checkedAt >= OWNER_CHECK_MS) {
      const text = this.pid ? await this._netstat() : '';
      this.port = this.ports.find((port) => ownsPort(text, port, this.pid)) ?? null;
      this._checkedAt = this._now();
    }
    if (this.port === null) return null;
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/game/displayTime`, { signal: AbortSignal.timeout(2000) });
      const { displayTime } = await res.json();
      return Number.isFinite(displayTime) ? displayTime : null;
    } catch {
      return null;
    }
  }
}

module.exports = { ResultScreen, GameClock, ownsPort, DEFAULT_PORT, NO_CLOCK_MS, VIEWING_MS, LIMIT_MS, NO_ANSWER_MS };
