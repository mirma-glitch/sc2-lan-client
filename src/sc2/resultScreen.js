'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { Status } = require('../proto/sc2proto');

/**
 * When has the player left the result screen? SC2's API says `ended` before and after. What there is:
 *  - RequestSaveReplay (measured on build 98745): the replay while SC2 is still in the match, also in a
 *    pause or menu; "not supported for replays" once it is rewound; "Game not initialized." about a
 *    second after leaving. (Never ask for an observation or the game info then: that crashes SC2.)
 *  - the game clock on SC2's local status page. While it runs, nothing has to be asked. It stops when
 *    the player leaves, in a pause, in a menu (against the AI) and in a rewound match.
 *  - the match connection: an SC2 that still sends turns has not left.
 * The last two decide only if the first gives no clear answer. A leftover SC2 is a black screen, so
 * every kind of doubt ends after a while.
 */
const ASK_STILL_MS = 1200; // the clock shows whole seconds: standing still for longer is worth a question
const ASK_AGAIN_MS = 2000; // a replay costs SC2 some 30 ms or more, so not at every look
const ASK_SHARE = 50; // and never more than 1/50 of the time
const LEFT_SURE_MS = 250; // "not initialized" this long. Rewinding never answered so (looked every 20 ms).
const WHERE_FRESH_MS = 10000; // how long an answer counts if the next ones fail
const LEFT_MS = 3000; // the clock stood still this long, and the match connection is silent too
const LEFT_NO_LINK_MS = 5000; // the same without a connection to look at (AI, two players on one PC)
const NO_CLOCK_MS = 15000; // how long the result stays when there is no clock to trust
const VIEWING_MS = 60000; // a pause, or a rewound match that stands still
const LIMIT_MS = 10 * 60 * 1000; // however well it is going
const NO_ANSWER_MS = 10000; // SC2 hangs
const LINK_QUIET_MS = 2000; // turns come every 62-150 ms

const DEFAULT_PORT = 6119; // of the status page, for the first SC2 that takes it
const OWNER_CHECK_MS = 5000; // and at once when the clock does anything but go on
const CLOCK_STEP = 3; // seconds it can go on between two looks

function isAlive(pid) {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** What the answer to RequestSaveReplay says. @returns {'match'|'replay'|'gone'|'other'} */
function whereIs({ saveReplay, errors = [] }) {
  if (saveReplay && !errors.length) return 'match'; // in a resumed match its data is empty
  if (errors.some((text) => /not supported for replays/i.test(text))) return 'replay';
  return errors.some((text) => /game not initialized/i.test(text)) ? 'gone' : 'other';
}

class ResultScreen {
  constructor(now) {
    Object.assign(this, { startedAt: now, answeredAt: now, changedAt: now, clock: null, ran: false, rewound: false });
    Object.assign(this, { where: null, whereAt: -Infinity, askAt: now, goneSince: null, knowsGone: false });
  }

  /** Is it time to ask SC2 where it is? */
  wantsToAsk(now) {
    return now >= this.askAt && (this.where === null || now - this.changedAt >= ASK_STILL_MS);
  }

  /** @param {'match'|'replay'|'gone'|'other'|null} where  null: no answer  @param {number} tookMs */
  answered(where, now, tookMs = 0) {
    this.askAt = where === 'match' || where === null ? now + Math.max(ASK_AGAIN_MS, tookMs * ASK_SHARE) : now;
    if (where === null) return;
    // Only a change to 'gone' means something. An SC2 that says so from the start is not understood.
    if (where !== 'gone') this.knowsGone = true;
    this.goneSince = where === 'gone' && this.knowsGone ? this.goneSince ?? now : null;
    Object.assign(this, { where, whereAt: now });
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
      this.goneSince = null; // a game that runs is not gone, whatever SC2 said while loading
    }
    if (now - this.startedAt >= LIMIT_MS) return 'it was open for too long';
    if (this.goneSince !== null) return now - this.goneSince >= LEFT_SURE_MS ? 'the player left' : null;
    if ((this.where === 'match' || this.where === 'replay') && now - this.whereAt < WHERE_FRESH_MS) return null;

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
  constructor({ pid, ports = [DEFAULT_PORT], netstat = readNetstat, now = Date.now, alive = isAlive }) {
    Object.assign(this, { pid, ports, _netstat: netstat, _now: now, _alive: alive, port: null, _checkedAt: -Infinity, _last: null });
  }

  /** Seconds, or null if there is no clock that is certainly this SC2's. */
  async read() {
    // An SC2 that starts right after this one has ended can get the same port within the 5 seconds.
    if (!this.pid || !this._alive(this.pid)) return null;
    const checked = await this._checkOwner(this._now() - this._checkedAt >= OWNER_CHECK_MS);
    let clock = await this._fetch();
    const goesOn = clock !== null && this._last !== null && clock >= this._last && clock - this._last <= CLOCK_STEP;
    if (!goesOn && !checked && this.port !== null) {
      const { port } = this;
      await this._checkOwner(true);
      if (this.port !== port) clock = await this._fetch();
    }
    if (clock !== null) this._last = clock;
    return clock;
  }

  async _checkOwner(due) {
    if (!due) return false;
    const text = await this._netstat();
    this.port = this.ports.find((port) => ownsPort(text, port, this.pid)) ?? null;
    this._checkedAt = this._now();
    return true;
  }

  async _fetch() {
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

module.exports = { ResultScreen, whereIs, GameClock, ownsPort, DEFAULT_PORT, NO_CLOCK_MS, VIEWING_MS, LIMIT_MS, NO_ANSWER_MS };
