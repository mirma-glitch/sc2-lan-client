'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isPublicIpv4 } = require('./net/portMapper');

/** One text for testers to paste: versions, state and the ends of the logs. Read from this PC only, sent nowhere. */
const SERVER_LOG_LINES = 200;
const UNLOCK_LOG_LINES = 40;
const TAIL_BYTES = 512 * 1024;

/** The last lines of a file, or null if there is none. */
function tailLines(file, count) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const read = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    const lines = buf.subarray(0, read).toString('utf8').split(/\r?\n/).filter((l) => l.trim());
    if (size > buf.length) lines.shift(); // cut off at the front
    return lines.slice(-count);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Bundles get posted in public, so the Windows user name and public IP addresses are left out. */
function redact(text, { home = os.homedir() } = {}) {
  // Paths appear plain, with forward slashes, and escaped in JSON.
  for (const form of [home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\')]) {
    if (!form) continue;
    text = text.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '%USERPROFILE%');
  }
  return text
    .replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g, (ip) => (isPublicIpv4(ip) ? '<public IPv4>' : ip))
    .replace(/(?<![0-9a-f:])[23][0-9a-f]{3}:[0-9a-f:]{4,}/gi, '<public IPv6>');
}

/**
 * @param {object} o
 * @param {[string, string][]} o.facts
 * @param {string} o.dataDir
 * @param {string} o.unlockLogPath
 */
function buildDebugBundle({ facts, dataDir, unlockLogPath, home }) {
  const section = (title, file, count) => {
    const lines = tailLines(file, count);
    const note = lines === null ? '(no such file)' : lines.length ? lines.join('\n') : '(empty)';
    return `--- ${title}${lines?.length ? `, last ${lines.length} lines` : ''} ---\n${note}`;
  };
  return redact([
    '=== SC2 LAN Client debug bundle ===',
    ...facts.map(([name, value]) => `${name}: ${value ?? 'unknown'}`),
    '',
    section('data/server.log', path.join(dataDir, 'server.log'), SERVER_LOG_LINES),
    '',
    fs.existsSync(path.join(dataDir, 'server.prev.log'))
      ? `${section('data/server.prev.log (the run before)', path.join(dataDir, 'server.prev.log'), SERVER_LOG_LINES)}\n`
      : null,
    section('data/guest-unlock.log', unlockLogPath, UNLOCK_LOG_LINES),
    '=== end ===',
  ].filter((part) => part !== null).join('\n'), { home });
}

module.exports = { buildDebugBundle, tailLines, redact };
