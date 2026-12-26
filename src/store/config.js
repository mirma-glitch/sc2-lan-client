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
  hostMode: 'public', // 'public' (Global Internet IP) | 'lan' (Local LAN / VPN IP)
  customPublicIp: '',
  relayUrl: DEFAULT_CLOUDFLARE_RELAY_URL,
  directoryUrl: '', // Set to your deployed master-server URL so all players see games globally without IPs
  region: 'Global',
  lobbyPort: 7780,
  baseGamePort: 5677,
  autoSaveReplay: true,
  resumeCountdownSeconds: 3, // above 0: SC2's own 3-2-1 before a resumed match goes on
  defaultRace: 'Random',
  hotkeyProfile: '',
  guestNativeInput: true,
};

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
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
    return this.get();
  }

  getHistory() {
    return [...this.history];
  }

  addMatchRecord(record) {
    this.history.unshift({
      id: Date.now().toString(36),
      playedAt: new Date().toISOString(),
      ...record,
    });
    if (this.history.length > 100) this.history.length = 100;
    fs.writeFileSync(this.historyPath, JSON.stringify(this.history, null, 2), 'utf8');
  }
}

module.exports = { ConfigStore, DEFAULT_CLOUDFLARE_RELAY_URL };
