'use strict';

const http = require('http');

/**
 * Zero-dependency Global Lobby Directory ("Master Server") for SC2 LAN Client.
 * Deploy anywhere Node.js runs (Render, Railway, Fly.io, VPS, or self-hosted).
 *
 * Endpoints:
 *   GET  /health               -> { ok: true, lobbies: N }
 *   GET  /api/lobbies          -> { lobbies: [...] }
 *   POST /api/lobbies/announce -> registers/refreshes a hosted lobby (TTL 15s)
 *   POST /api/lobbies/remove   -> removes a closed lobby immediately
 */

const PORT = parseInt(process.env.PORT || '8787', 10);
const LOBBY_TTL_MS = 15000;

function createDirectoryServer() {
  const lobbies = new Map();

  function pruneExpired() {
    const now = Date.now();
    for (const [id, entry] of lobbies) {
      if (now - entry.lastSeen > LOBBY_TTL_MS) {
        lobbies.delete(id);
      }
    }
  }

  function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim().replace(/^::ffff:/, '');
    }
    return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > 32 * 1024) {
          req.destroy();
          reject(new Error('Payload too large'));
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Invalid JSON'));
        }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, status, data) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end(JSON.stringify(data));
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    pruneExpired();
    const urlPath = (req.url || '/').split('?')[0];

    try {
      if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/')) {
        return sendJson(res, 200, { ok: true, service: 'sc2-lan-directory', lobbies: lobbies.size });
      }

      if (req.method === 'GET' && urlPath === '/api/lobbies') {
        const list = Array.from(lobbies.values())
          .sort((a, b) => b.lastSeen - a.lastSeen)
          .map(({ lastSeen, ...rest }) => ({ ...rest, source: 'global' }));
        return sendJson(res, 200, { lobbies: list });
      }

      if (req.method === 'POST' && urlPath === '/api/lobbies/announce') {
        const body = await readJson(req);
        if (!body.id || !body.lobbyPort) {
          return sendJson(res, 400, { error: 'id and lobbyPort are required' });
        }
        const detectedIp = getClientIp(req);
        const hostIp = body.hostIp && body.hostIp !== '0.0.0.0' ? String(body.hostIp) : detectedIp;

        lobbies.set(String(body.id), {
          id: String(body.id).slice(0, 32),
          name: String(body.name || 'SC2 Lobby').slice(0, 64),
          hostName: String(body.hostName || 'Host').slice(0, 32),
          hostIp,
          lobbyPort: parseInt(body.lobbyPort, 10),
          mapName: String(body.mapName || 'Unknown').slice(0, 64),
          playerCount: parseInt(body.playerCount, 10) || 1,
          maxPlayers: parseInt(body.maxPlayers, 10) || 2,
          sc2Version: String(body.sc2Version || '').slice(0, 24),
          region: String(body.region || 'Global').slice(0, 16),
          status: String(body.status || 'waiting').slice(0, 16),
          lastSeen: Date.now(),
        });
        return sendJson(res, 200, { ok: true, hostIp });
      }

      if (req.method === 'POST' && urlPath === '/api/lobbies/remove') {
        const body = await readJson(req);
        if (body.id) lobbies.delete(String(body.id));
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Bad request' });
    }
  });

  const pruneTimer = setInterval(pruneExpired, 5000);
  pruneTimer.unref();
  server.on('close', () => clearInterval(pruneTimer));

  return server;
}

if (require.main === module) {
  const server = createDirectoryServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[SC2 LAN Global Directory] Listening on http://0.0.0.0:${PORT}`);
  });
}

module.exports = { createDirectoryServer };
