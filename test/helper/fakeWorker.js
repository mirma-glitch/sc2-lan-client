'use strict';

const assert = require('node:assert/strict');

const RELAY = 'relay.test';

/** The deployed Worker's behaviour, including the 'bye' it sends for every connection that ends. */
class FakeWorker {
  constructor() {
    this.sockets = new Set();
    this.messages = []; // sent by apps through a room, in either direction
    this.connects = []; // every WebSocket opened
    this.requests = []; // every HTTP request
    this.listed = new Map(); // lobby ID -> summary
    this.offline = false;
    const worker = this;
    this.WebSocket = class {
      constructor(url) {
        const { host, pathname, searchParams } = new URL(url);
        assert.equal(host, RELAY);
        Object.assign(this, { readyState: 0, listeners: {}, room: pathname.startsWith('/ws/room/') ? pathname : null });
        this.id = searchParams.get('role') === 'host' ? 'host' : searchParams.get('peerId');
        worker.connects.push(pathname);
        queueMicrotask(() => worker.accept(this));
      }

      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }

      emit(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); }

      send(text) {
        assert.equal(this.readyState, 1);
        const msg = JSON.parse(text);
        worker.messages.push(msg);
        worker.forward(this, { ...msg, from: this.id });
      }

      close() { worker.end(this); }
    };
  }

  accept(ws) {
    if (ws.readyState !== 0) return;
    if (this.offline) {
      ws.readyState = 3;
      ws.emit('error');
      ws.emit('close');
      return;
    }
    const old = [...this.sockets].find((s) => ws.room && s.room === ws.room && s.id === ws.id);
    ws.readyState = 1;
    this.sockets.add(ws);
    ws.emit('open');
    if (old) this.end(old); // the 'bye' about the old connection comes after the new one works
  }

  forward(ws, msg) {
    const to = ws.id === 'host' ? msg.to : 'host';
    for (const s of this.sockets) if (s.room && s.room === ws.room && s.id === to) this.deliver(s, { ...msg, to });
  }

  deliver(ws, msg) {
    queueMicrotask(() => { if (ws.readyState === 1) ws.emit('message', { data: JSON.stringify(msg) }); });
  }

  end(ws) {
    if (ws.readyState === 3) return;
    ws.readyState = 3;
    this.sockets.delete(ws);
    if (ws.room) {
      for (const s of this.sockets) {
        if (s.room !== ws.room || (ws.id !== 'host' && s.id !== 'host') || s.id === ws.id) continue;
        this.deliver(s, { from: ws.id, to: s.id, type: 'bye' });
      }
    }
    queueMicrotask(() => ws.emit('close'));
  }

  /** The network cuts one app's room connection. */
  drop(id) { this.end([...this.sockets].find((s) => s.room && s.id === id)); }

  fetch = async (url, { method = 'GET', body } = {}) => {
    this.requests.push(`${method} ${url}`);
    let json = { ok: true, lobbies: [] };
    if (url === `https://${RELAY}/api/lobbies` && method === 'POST') {
      const lobby = JSON.parse(body);
      const known = this.listed.get(lobby.id);
      if (known && lobby.hostToken !== known.hostToken) return { ok: false, status: 403, json: async () => ({}) };
      json = { ok: true, hostToken: known?.hostToken || `token${this.requests.length}` };
      this.listed.set(lobby.id, { ...lobby, ...json });
    } else if (method === 'DELETE') {
      this.listed.delete(url.split('/').at(-1));
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => json };
  };
}

module.exports = { FakeWorker, RELAY };
