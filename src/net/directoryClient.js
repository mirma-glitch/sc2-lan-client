'use strict';

const { EventEmitter } = require('events');

/**
 * Polls & announces lobbies to a Global Lobby Directory Server so players
 * anywhere in the world automatically see each other's games with zero IP entry.
 */
class DirectoryClient extends EventEmitter {
  constructor(directoryUrl = '') {
    super();
    this.directoryUrl = this._normalizeUrl(directoryUrl);
    this.lobbies = [];
    this.connected = false;
    this.pollTimer = null;
    this.announceTimer = null;
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;
    this.paused = false;
  }

  /** While paused (during a match) the list is not polled. */
  setPaused(paused) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused && this.pollTimer) this.pollNow();
  }

  _normalizeUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '');
  }

  setUrl(url) {
    const next = this._normalizeUrl(url);
    if (next === this.directoryUrl) return;
    this.directoryUrl = next;
    this.lobbies = [];
    this.connected = false;
    if (!this.directoryUrl) {
      this.emit('update', []);
    } else if (this.pollTimer) {
      this.pollNow();
    }
  }

  start() {
    this.stop();
    if (this.directoryUrl) {
      this.pollNow();
    }
    this.pollTimer = setInterval(() => {
      if (this.directoryUrl && !this.paused) this.pollNow();
    }, 3000);
  }

  async pollNow() {
    if (!this.directoryUrl) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const resp = await fetch(`${this.directoryUrl}/api/lobbies`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      this.connected = true;
      this.lobbies = Array.isArray(data.lobbies)
        ? data.lobbies.map((l) => ({ ...l, source: 'global' }))
        : [];
      this.emit('update', this.lobbies);
    } catch {
      clearTimeout(timer);
      if (this.connected || this.lobbies.length > 0) {
        this.connected = false;
        this.lobbies = [];
        this.emit('update', []);
      }
    }
  }

  advertise(getLobbySummaryFn) {
    this.stopAdvertising();
    this.getLobbySummaryFn = getLobbySummaryFn;
    const send = async () => {
      if (!this.directoryUrl || !this.getLobbySummaryFn) return;
      const summary = this.getLobbySummaryFn();
      if (!summary) return;
      this.lastAnnouncedId = summary.id;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      try {
        await fetch(`${this.directoryUrl}/api/lobbies/announce`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(summary),
          signal: ctrl.signal,
        });
      } catch {
        // best-effort; LAN discovery still works offline
      } finally {
        clearTimeout(timer);
      }
    };
    send();
    this.announceTimer = setInterval(send, 4000);
  }

  async stopAdvertising(lobbyId) {
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    const idToRemove = lobbyId || this.lastAnnouncedId;
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;

    if (idToRemove && this.directoryUrl) {
      try {
        await fetch(`${this.directoryUrl}/api/lobbies/remove`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: idToRemove }),
        });
      } catch {
        // ignore
      }
    }
  }

  getLobbies() {
    return this.lobbies;
  }

  stop() {
    this.stopAdvertising();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.lobbies = [];
    this.connected = false;
  }
}

module.exports = { DirectoryClient };
