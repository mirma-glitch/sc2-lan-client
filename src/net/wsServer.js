'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(payloadBuf, opcode = 0x1) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

class WSConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    try { socket.setNoDelay(true); } catch { /* ignore */ }
    this.req = req;
    this.remoteAddress = (socket.remoteAddress || '').replace(/^::ffff:/, '');
    this.buffer = Buffer.alloc(0);
    this.closed = false;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onClose());
    socket.on('error', (err) => this.emit('error', err));
  }

  send(data) {
    if (this.closed || this.socket.destroyed) return;
    if (typeof data === 'string') {
      this.socket.write(encodeFrame(Buffer.from(data, 'utf8'), 0x1));
    } else if (Buffer.isBuffer(data)) {
      this.socket.write(encodeFrame(data, 0x2));
    } else {
      this.socket.write(encodeFrame(Buffer.from(JSON.stringify(data), 'utf8'), 0x1));
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    try {
      const buf = Buffer.alloc(2);
      buf.writeUInt16BE(code, 0);
      this.socket.write(encodeFrame(buf, 0x8));
      this.socket.end();
    } catch {
      // ignore
    }
  }

  _onClose() {
    if (!this.closed) {
      this.closed = true;
    }
    this.emit('close');
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(totalLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        // Close frame
        this.close();
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeFrame(payload, 0xa));
        }
      } else if (opcode === 0x1) {
        this.emit('message', payload.toString('utf8'));
      } else if (opcode === 0x2) {
        this.emit('message', payload);
      }
    }
  }
}

class SimpleWSServer extends EventEmitter {
  constructor() {
    super();
    this.clients = new Set();
  }

  attach(httpServer, pathPrefix = null) {
    httpServer.on('upgrade', (req, socket) => {
      if (pathPrefix && !req.url.startsWith(pathPrefix)) {
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash('sha1')
        .update(key + WS_GUID)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      const conn = new WSConnection(socket, req);
      this.clients.add(conn);
      conn.on('close', () => this.clients.delete(conn));
      conn.on('error', () => {}); // a peer may reset the connection; unhandled, that would end the process. 'close' follows
      this.emit('connection', conn, req);
    });
  }

  broadcast(data) {
    const encoded = typeof data === 'string' ? data : JSON.stringify(data);
    for (const client of this.clients) {
      client.send(encoded);
    }
  }

  closeAll() {
    for (const client of this.clients) {
      client.close();
    }
    this.clients.clear();
  }
}

module.exports = { SimpleWSServer, WSConnection, encodeFrame };
