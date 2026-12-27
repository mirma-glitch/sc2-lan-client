'use strict';

const { ViewerFeed, NAME } = require('./net/viewerFeed');
const { StreamReader, DirectPath, encodeCameraMessage } = require('./net/observerStream');

const STATE_MS = 1000;
const CAMERA_RETRY_MS = 50;
const CUT_CLOSE_MS = 5000; // SC2 shows only "Waiting for players" by then
const INTERRUPTED = 'Match interrupted: a player or the lobby host was lost before there was a result';

/**
 * A spectator's PC: receives the match history from the lobby host and plays it in this PC's own
 * SC2. That SC2 is in no match with the players, so it can be closed or killed at any time.
 */
class LiveViewer {
  /**
   * @param {object} o
   * @param {(msg: object) => void} o.send  to the lobby host
   * @param {() => object} o.createRunner  a new SC2MatchRunner
   * @param {() => object} o.createResumeViewer  a new ResumeViewer, for resumed matches
   * @param {(launch: object) => Promise<{ mapFullPath: string, observerInterfacePath?: string, replayPath?: string }>} o.prepareFiles
   * @param {(launch: object) => () => void} [o.watchForReplay]  called before SC2 starts; what it returns, once SC2 is gone
   * @param {(view: object|null) => void} o.onView  { state: waiting|live|ended, behindMs, lead: null|'follow'|'steer' } or null
   * @param {(runner: object|null, message: string, failed: boolean) => void} o.onRunner  a view opened (runner) or closed
   * @param {(message: string) => void} [o.onInterrupted]  the match has no result; the view closes a few seconds later
   * @param {(pingMs: number) => void} [o.onPing]  measured on the UDP path of a relay lobby
   * @param {(label: string) => void} [o.onPath]  how that path runs, see DirectPath
   * @param {() => object} [o.network]  the DirectPath's `network`
   * @param {() => { send: Function, queued: Function }|null} o.directLink  the lobby connection, if it is not a relay
   */
  constructor({ send, createRunner, createResumeViewer = null, prepareFiles, onView, onRunner, onPing = () => {}, onPath = () => {}, network = () => ({}), directLink = () => null, watchForReplay = () => () => {}, onInterrupted = () => {} }) {
    Object.assign(this, { send, createRunner, createResumeViewer, prepareFiles, onView, onRunner, onPing, onPath, network, directLink, watchForReplay, onInterrupted });
    this.session = null; // { id, feed, runner, lead, camera }
    this.path = null;
    this._socketReader = new StreamReader();
    this._timer = null;
    this.closing = Promise.resolve(); // the last view's SC2 is gone
  }

  get active() { return Boolean(this.session); }

  // --- Connection to the lobby host ---

  /** The lobby host asks for a direct connection, because this PC came through the relay. */
  openPath({ token }) {
    this.path?.close();
    const reader = new StreamReader();
    this.path = new DirectPath({
      role: 'guest',
      token: Buffer.from(String(token), 'hex'),
      signal: (m) => this.send({ type: 'observer_signal', m }),
      onBytes: (bytes) => this._receive(reader, bytes),
      onPing: this.onPing,
      onPath: this.onPath,
      network: this.network(),
    });
  }

  signal(m) { this.path?.handle(m); }

  /** Stream bytes that came over the lobby WebSocket. */
  receive(bytes) { this._receive(this._socketReader, bytes); }

  _receive(reader, bytes) {
    try {
      for (const { streamId, record } of reader.push(bytes)) {
        if (this.session?.id === streamId) this.session.feed.push(record);
      }
    } catch (err) {
      this._failed(this.session, err);
    }
  }

  /** The lobby is gone. What has arrived is still played; nothing more will come. */
  disconnected() {
    this._closePath();
    this._socketReader = new StreamReader();
    if (this.session?.resume && !this.session.runner.complete) this._failed(this.session, new Error('the lobby closed before the match was resumed'));
    this.session?.feed.push({ type: 'end' });
  }

  _closePath() {
    this.path?.close();
    this.path = null;
  }

  // --- The match ---

  async launch(msg) {
    this._close('A new match is starting');
    const feed = new ViewerFeed({ turnMs: msg.turnMs, members: ['host', 'guest', ...(msg.lead ? ['lead'] : [])], resumed: Boolean(msg.resume) });
    const session = {
      id: msg.stream, feed, runner: msg.resume ? this.createResumeViewer() : this.createRunner(), ended: false, lead: Boolean(msg.lead), camera: null, resume: msg.resume || null, saveReplay: () => {},
    };
    const { runner } = session;
    const current = () => this.session === session;
    this.session = session;
    this.onRunner(runner, 'Preparing the live view...', false);
    this._timer = setInterval(() => this._publish(), STATE_MS);
    this._publish();

    feed.on('failed', (err) => this._failed(session, err));
    feed.on('camera', (fields) => {
      session.camera = { ...session.camera, ...fields };
      this._sendCamera();
    });
    feed.on('finished', ({ cut }) => {
      session.ended = true;
      this._publish();
      if (!cut) return; // SC2 shows the result until the user closes it
      if (current()) this.onInterrupted(INTERRUPTED);
      setTimeout(() => { if (current()) this._close(INTERRUPTED); }, CUT_CLOSE_MS);
    });
    runner.on('ended', (info) => {
      if (!current()) return;
      if (info.reason === 'observer_failed') this._failed(session, new Error(info.error || 'StarCraft II stopped'));
      else this.leave('Stopped watching');
    });
    runner.on('error', (err) => this._failed(session, err));

    try {
      const portConfig = await feed.open();
      for (const mark of msg.marks || []) this.mark({ stream: msg.stream, mark });
      const { mapFullPath, observerInterfacePath, replayPath } = await this.prepareFiles(msg);
      if (!current()) return;
      if (!session.resume) session.saveReplay = this.watchForReplay(msg); // now the last SC2 is gone
      this.send({ type: 'observer_ready', stream: session.id });
      if (session.resume) {
        await runner.watch({
          feed, portConfig, replayPath, observerInterfacePath,
          playerName: NAME,
          mapPath: mapFullPath,
          mapName: msg.map.name,
          targetLoop: session.resume.loop,
          observerInterfaceName: msg.observerInterface?.name || '',
        });
        if (current()) this._publish();
        return;
      }
      await runner.launchMatch({
        isHost: false,
        mapFullPath,
        mapName: msg.map.name,
        slots: msg.slots,
        mySlot: { type: 'human', name: NAME, race: 'Random' },
        hostIp: '127.0.0.1',
        portConfig,
        turnMs: msg.turnMs,
        native: { role: 'observer', portConfig, lobbyOpen: feed.ready },
        autoSaveReplay: false,
        observerInterfaceName: msg.observerInterface?.name || '',
        observerInterfacePath,
      });
    } catch (err) {
      this._failed(session, err);
    }
  }

  /** A resumed match: from which turn on the players' turns are worth something else. */
  mark({ stream, mark }) {
    const { session } = this;
    if (session?.id !== stream || !session.resume) return;
    try {
      session.runner.mark(mark);
    } catch (err) {
      this._failed(session, err);
    }
  }

  /** The lobby host says whether this viewer's camera is the one the others can follow. */
  steer({ stream, on }) {
    if (this.session?.id !== stream || !this.session.lead) return;
    this.session.feed.steersLead = Boolean(on);
    this._sendCamera();
    this._publish();
  }

  /** Sends the whole camera, so a lost message does not matter. Never over a relay, and never a backlog. */
  _sendCamera() {
    const { session } = this;
    clearTimeout(this._cameraTimer);
    if (!session?.feed.steersLead || !session.camera || session.ended) return;
    try {
      const link = this.path ? this.path.state === 'ok' && this.path : this.directLink();
      if (!link) return; // the next move tries again
      if (!link.queued()) link.send(encodeCameraMessage(session.id, session.feed.turn, session.camera));
      else this._cameraTimer = setTimeout(() => this._sendCamera(), CAMERA_RETRY_MS);
    } catch { /* the connection is closing; watching goes on */ }
  }

  /** The lobby host ended this view. */
  stopped({ stream, reason }) {
    if (this.session?.id === stream) this._close(String(reason || 'The live view ended').slice(0, 200));
  }

  /** The user stopped watching. */
  leave(message = 'Stopped watching') {
    if (!this.session) return;
    this.send({ type: 'observer_left', stream: this.session.id, failed: false });
    this._close(message);
  }

  /** Leaves the lobby: nothing stays open. */
  close() {
    this.leave();
    this._closePath();
    this._socketReader = new StreamReader();
  }

  _failed(session, err) {
    if (!session || this.session !== session) return;
    this.send({ type: 'observer_left', stream: session.id, failed: true, reason: err.message });
    this._close(`The live view failed: ${err.message}`, true);
  }

  _close(message, failed = false) {
    const { session } = this;
    if (!session) return;
    this.session = null;
    clearInterval(this._timer);
    clearTimeout(this._cameraTimer);
    session.feed.stop();
    this.closing = Promise.all([this.closing, session.runner.abortLaunch().catch(() => {})]) // it answers no API request, so end the process
      .then(() => session.saveReplay());
    this.onRunner(null, message, failed);
    this.onView(null);
  }

  _publish() {
    const { session } = this;
    if (!session) return;
    const live = session.resume ? session.runner.live : session.feed.playing;
    const state = session.ended ? 'ended' : live ? 'live' : 'waiting';
    const lead = session.lead ? (session.feed.steersLead ? 'steer' : 'follow') : null;
    this.onView({ state, behindMs: session.feed.behindMs, lead });
  }
}

module.exports = { LiveViewer };
