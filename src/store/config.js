'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  detectSC2Installation,
  isValidSC2Root,
  listBaseVersions,
  pickPreferredBaseVersion,
  getLocalNetworkInterfaces,
} = require('../sc2/detector');

const { DEFAULT_TURN_POLICY } = require('../sc2/turnSettings');

// Deployed Cloudflare Worker relay URL (Global Lobby Browser + Zero-Port-Forward NAT Relay)
const DEFAULT_CLOUDFLARE_RELAY_URL = 'https://sc2-lan-relay.defygrav9.workers.dev';

const DEFAULT_CONFIG = {
  playerName: os.userInfo().username || 'Commander',
  sc2Root: '',
  sc2Version: '',
  displayMode: 2, // 0 = Windowed, 1 = Windowed Fullscreen, 2 = Fullscreen (exclusive)
  windowWidth: 1280,
  windowHeight: 720,
  preferredIp: '',
  hostMode: 'lan', // 'lan': this network or a VPN, and nothing is asked of the internet | 'public': listed for everyone, by public IP
  customPublicIp: '',
  relayUrl: DEFAULT_CLOUDFLARE_RELAY_URL,
  directoryUrl: '', // Set to your deployed master-server URL so all players see games globally without IPs
  region: 'Global',
  lobbyPort: 7780,
  baseGamePort: 5677,
  turnPolicy: DEFAULT_TURN_POLICY, // when this PC hosts a normal 1v1; see src/sc2/turnSettings.js
  timingShadow: false, // report what adaptive timing would do for the players; changes nothing
  autoSaveReplay: true,
  resumeCountdownSeconds: 3, // above 0: SC2's own 3-2-1 before a resumed match goes on
  defaultRace: 'Random',
  hotkeyProfile: '',
  guestNativeInput: true,
};

/** Only a clear 'public' may lead to the internet. */
const normalizeHostMode = (mode) => (mode === 'public' ? 'public' : 'lan');

class ConfigStore {
  constructor(projectRoot) {
    this.dataDir = path.join(projectRoot, 'data');
    this.configPath = path.join(this.dataDir, 'config.json');
    this.historyPath = path.join(this.dataDir, 'history.json');
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
    this.sc2DetectSource = null;
    this.config = this._loadConfig();
    this.history = this._loadHistory();
  }

  _loadConfig() {
    let saved = {};
    const hadFile = fs.existsSync(this.configPath);
    if (hadFile) {
      try {
        saved = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      } catch {
        saved = {};
      }
    }
    const merged = { ...DEFAULT_CONFIG, ...saved };
    let shouldPersist = false;
    // Until 2026-12 the default was 'public'. An installation from then without the entry keeps it.
    if (hadFile && Object.keys(saved).length && saved.hostMode === undefined) {
      merged.hostMode = 'public';
      shouldPersist = true;
    }
    merged.hostMode = normalizeHostMode(merged.hostMode);

    if (!merged.sc2Root || !isValidSC2Root(merged.sc2Root)) {
      const detected = detectSC2Installation();
      if (detected.sc2Root) {
        merged.sc2Root = detected.sc2Root;
        this.sc2DetectSource = detected.source;
        const validSavedVer = merged.sc2Version && detected.versions.some((v) => v.name === merged.sc2Version);
        if (!validSavedVer && detected.preferredVersion) {
          merged.sc2Version = detected.preferredVersion.name;
        }
        shouldPersist = true;
      } else {
        this.sc2DetectSource = null;
      }
    } else {
      this.sc2DetectSource = saved.sc2Root ? 'saved' : 'auto';
      const versions = listBaseVersions(merged.sc2Root);
      const validSavedVer = merged.sc2Version && versions.some((v) => v.name === merged.sc2Version);
      if (!validSavedVer) {
        const pref = pickPreferredBaseVersion(versions);
        if (pref) {
          merged.sc2Version = pref.name;
          shouldPersist = true;
        }
      }
    }

    if (!merged.preferredIp) {
      const ifaces = getLocalNetworkInterfaces();
      merged.preferredIp = ifaces[0]?.address || '127.0.0.1';
    }

    if (shouldPersist) {
      try {
        fs.writeFileSync(this.configPath, JSON.stringify(merged, null, 2), 'utf8');
      } catch {
        // ignore write errors during startup
      }
    }
    return merged;
  }

  setSc2DetectSource(source) {
    this.sc2DetectSource = source || null;
  }

  _loadHistory() {
    if (!fs.existsSync(this.historyPath)) return [];
    try {
      const arr = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  get() {
    return { ...this.config };
  }

  update(patch) {
    this.config = { ...this.config, ...patch };
    this.config.hostMode = normalizeHostMode(this.config.hostMode);
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
    return this.get();
  }

  getHistory() {
    return [...this.history];
  }

  /** Should writing fail, the record still shows until the app stops, and the next write includes it. */
  addMatchRecord(record) {
    this.history.unshift({
      id: Date.now().toString(36),
      playedAt: new Date().toISOString(),
      ...record,
    });
    if (this.history.length > 100) this.history.length = 100;
    this._saveHistory();
  }

  updateMatchRecord(id, fields) {
    const record = this.history.find((r) => r.id === id);
    if (!record) return;
    Object.assign(record, fields);
    this._saveHistory();
  }

  _saveHistory() {
    fs.writeFileSync(this.historyPath, JSON.stringify(this.history, null, 2), 'utf8');
  }
}

module.exports = { ConfigStore, normalizeHostMode, DEFAULT_CLOUDFLARE_RELAY_URL };
