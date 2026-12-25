'use strict';

const crypto = require('node:crypto');
const EventEmitter = require('node:events');

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 35_000;

/**
 * Encode a WebSocket frame (unmasked, server -> client).
 * @param {number} opcode
 * @param {Buffer} payload
 * @returns {Buffer}
 */
function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;

  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return Buffer.concat([header, payload]);
}

class WebSocketConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {object} [options]
   * @param {number} [options.maxPayloadBytes]
   */
  constructor(socket, options = {}) {
    super();
    this.socket = socket;
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.buffer = Buffer.alloc(0);
    this.fragmentChunks = [];
    this.fragmentBytes = 0;
    this.inFragmentedText = false;
    this.closed = false;
    this.closeSent = false;
    this.lastActivityAt = Date.now();

    socket.setNoDelay(true);

    socket.on('data', (chunk) => {
      this.lastActivityAt = Date.now();
      this._onData(chunk);
    });

    socket.on('close', () => {
      this._finalizeClose(1006, 'Connection closed');
    });

    socket.on('end', () => {
      this._finalizeClose(1000, 'End of stream');
    });

    socket.on('error', (err) => {
      this.emit('error', err);
      this._finalizeClose(1006, err.message);
    });
  }

  /**
   * Send a UTF-8 text message over the WebSocket.
   * @param {string} text
   * @returns {boolean}
   */
  sendText(text) {
    if (this.closed || this.closeSent || this.socket.destroyed) return false;
    const payload = Buffer.from(String(text), 'utf8');
    try {
      this.socket.write(encodeFrame(0x1, payload));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Serialize and send a JSON object over the WebSocket.
   * @param {unknown} data
   * @returns {boolean}
   */
  sendJson(data) {
    return this.sendText(JSON.stringify(data));
  }

  /**
   * Send a WebSocket Ping control frame.
   */
  ping(payload = Buffer.alloc(0)) {
    if (this.closed || this.closeSent || this.socket.destroyed) return false;
    const trimmed = payload.subarray(0, 125);
    try {
      this.socket.write(encodeFrame(0x9, trimmed));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Send a WebSocket Pong control frame.
   */
  pong(payload = Buffer.alloc(0)) {
    if (this.closed || this.closeSent || this.socket.destroyed) return false;
    const trimmed = payload.subarray(0, 125);
    try {
      this.socket.write(encodeFrame(0xa, trimmed));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Gracefully close the WebSocket connection with status code and reason.
   * @param {number} [code=1000]
   * @param {string} [reason='']
   */
  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.closeSent && !this.socket.destroyed) {
      this.closeSent = true;
      const reasonBuf = Buffer.from(String(reason), 'utf8').subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.write(encodeFrame(0x8, payload), () => {
          if (!this.socket.destroyed) this.socket.end();
        });
      } catch {
        this.socket.destroy();
      }
      // Ensure socket does not linger if peer ignores close frame
      setTimeout(() => {
        if (!this.socket.destroyed) this.socket.destroy();
      }, 1000).unref();
    }
    this._finalizeClose(code, reason);
  }

  /**
   * Forcefully destroy the underlying socket.
   */
  terminate() {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this._finalizeClose(1006, 'Terminated');
  }

  _finalizeClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragmentChunks = [];
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2 && !this.closed) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        this.close(1002, 'Unsupported WebSocket extension bits');
        return;
      }

      if (!masked) {
        this.close(1002, 'Client frames must be masked');
        return;
      }

      let offset = 2;
      let payloadLength = len7;

      if (len7 === 126) {
        if (this.buffer.length < 4) break;
        payloadLength = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        if (this.buffer.length < 10) break;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLength = Number(bigLen);
        offset = 10;
      }

      if (payloadLength > this.maxPayloadBytes) {
        this.close(1009, 'Payload too large');
        return;
      }

      // Control frames must not be fragmented and must have length <= 125
      if (opcode >= 0x8 && (!fin || payloadLength > 125)) {
        this.close(1002, 'Invalid control frame');
        return;
      }

      const totalLength = offset + 4 + payloadLength;
      if (this.buffer.length < totalLength) break;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const maskedPayload = this.buffer.subarray(offset + 4, totalLength);
      const payload = Buffer.allocUnsafe(payloadLength);

      for (let i = 0; i < payloadLength; i += 1) {
        payload[i] = maskedPayload[i] ^ maskKey[i & 3];
      }

      this.buffer = this.buffer.subarray(totalLength);

      this._handleFrame(opcode, fin, payload);
    }
  }

  _handleFrame(opcode, fin, payload) {
    switch (opcode) {
      case 0x8: {
        // Close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
        break;
      }
      case 0x9: {
        // Ping -> reply with Pong
        this.pong(payload);
        break;
      }
      case 0xa: {
        // Pong
        this.emit('pong', payload);
        break;
      }
      case 0x1: {
        // Text frame
        if (this.inFragmentedText) {
          this.close(1002, 'Unexpected new text frame during fragmentation');
          return;
        }
        if (fin) {
          this.emit('message', payload.toString('utf8'));
        } else {
          this.inFragmentedText = true;
          this.fragmentChunks = [payload];
          this.fragmentBytes = payload.length;
        }
        break;
      }
      case 0x0: {
        // Continuation frame
        if (!this.inFragmentedText) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > this.maxPayloadBytes) {
          this.close(1009, 'Fragmented message too large');
          return;
        }
        this.fragmentChunks.push(payload);
        if (fin) {
          const combined = Buffer.concat(this.fragmentChunks);
          this.inFragmentedText = false;
          this.fragmentChunks = [];
          this.fragmentBytes = 0;
          this.emit('message', combined.toString('utf8'));
        }
        break;
      }
      case 0x2: {
        this.close(1003, 'Binary frames are not supported');
        break;
      }
      default: {
        this.close(1002, 'Unsupported WebSocket opcode');
        break;
      }
    }
  }
}

/**
 * Reject a raw HTTP upgrade socket cleanly.
 */
function rejectUpgrade(socket, statusCode, message) {
  if (socket.destroyed) return;
  const body = `${message}\n`;
  socket.end(
    `HTTP/1.1 ${statusCode} ${message}\r\n` +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body
  );
}

/**
 * Attach a lightweight RFC 6455 WebSocket server to a Node HTTP server.
 * @param {import('node:http').Server} httpServer
 * @param {object} [options]
 * @param {string} [options.path='/ws']
 * @param {number} [options.maxPayloadBytes]
 * @param {number} [options.maxConnections=5000]
 * @param {number} [options.heartbeatIntervalMs]
 * @param {number} [options.heartbeatTimeoutMs]
 * @param {(ws: WebSocketConnection, req: import('node:http').IncomingMessage) => void} options.onConnection
 */
function attachWebSocketServer(httpServer, options) {
  const wsPath = options.path ?? '/ws';
  const maxConnections = options.maxConnections ?? 5000;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs =
    options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const clients = new Set();

  httpServer.on('upgrade', (req, socket) => {
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy();
    });

    let pathname = '/';
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      pathname = parsed.pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (pathname !== wsPath) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const connectionHdr = String(req.headers.connection || '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    const wsVersion = req.headers['sec-websocket-version'];

    if (
      req.method !== 'GET' ||
      upgrade !== 'websocket' ||
      !connectionHdr.includes('upgrade') ||
      typeof wsKey !== 'string' ||
      !wsKey.trim() ||
      (wsVersion && wsVersion !== '13')
    ) {
      rejectUpgrade(socket, 400, 'Invalid WebSocket Upgrade');
      return;
    }

    if (clients.size >= maxConnections) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(wsKey.trim() + WS_MAGIC_GUID)
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );

    const ws = new WebSocketConnection(socket, {
      maxPayloadBytes: options.maxPayloadBytes
    });

    clients.add(ws);
    ws.on('close', () => {
      clients.delete(ws);
    });

    options.onConnection(ws, req);
  });

  let heartbeatTimer = null;
  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const ws of clients) {
        if (now - ws.lastActivityAt > heartbeatTimeoutMs) {
          ws.terminate();
        } else {
          ws.ping();
        }
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();
  }

  return {
    clients,
    closeAll() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const ws of clients) {
        ws.close(1001, 'Server shutting down');
      }
      clients.clear();
    }
  };
}

module.exports = {
  encodeFrame,
  WebSocketConnection,
  attachWebSocketServer
};
