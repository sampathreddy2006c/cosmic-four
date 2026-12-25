'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { RoomManager } = require('./src/rooms');
const { attachWebSocketServer } = require('./src/ws');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

/**
 * Resolve a request URL path safely inside PUBLIC_DIR.
 * @param {string} pathname
 * @returns {string | null}
 */
function resolveStaticFile(pathname) {
  let cleanPath = pathname;
  try {
    cleanPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  if (cleanPath.includes('\0')) {
    return null;
  }

  if (cleanPath === '/' || cleanPath === '') {
    cleanPath = '/index.html';
  }

  const segments = cleanPath.split(/[/\\]+/).filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    return null;
  }

  const fullPath = path.resolve(PUBLIC_DIR, ...segments);

  if (fullPath !== PUBLIC_DIR && !fullPath.startsWith(PUBLIC_DIR + path.sep)) {
    return null;
  }
  return fullPath;
}

/**
 * Send room_state snapshots to all currently connected players in a room.
 * @param {RoomManager} roomManager
 * @param {object} room
 * @param {{ event?: string, message?: string }} [extra]
 */
function broadcastRoomState(roomManager, room, extra = {}) {
  for (const seat of [1, 2]) {
    const player = room.players[seat];
    if (player && player.connected && player.connection) {
      player.connection.sendJson({
        type: 'room_state',
        ...extra,
        state: roomManager.toPublicState(room, seat)
      });
    }
  }
}

/**
 * Send a structured error message to one WebSocket client.
 * @param {import('./src/ws').WebSocketConnection} ws
 * @param {string} code
 * @param {string} error
 * @param {string} [action]
 */
function sendError(ws, code, error, action) {
  ws.sendJson({
    type: 'error',
    code,
    error,
    ...(action ? { action } : {})
  });
}

/**
 * Notify the previous opponent if a socket switched away from a previous room.
 */
function notifyPreviousDetach(roomManager, previous) {
  if (!previous || !previous.detached || !previous.room) return;
  const { room, seat } = previous;
  const prevPlayer = room.players[seat];
  broadcastRoomState(roomManager, room, {
    event: 'player_disconnected',
    message: `${prevPlayer ? prevPlayer.name : 'Opponent'} disconnected.`
  });
}

/**
 * Create and wire the HTTP + WebSocket Cosmic Four server without listening yet.
 * @param {object} [options]
 */
function createAppServer(options = {}) {
  const roomManager = new RoomManager(options.roomOptions);

  const httpServer = http.createServer((req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (
      (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/api/health') &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
      const payload = JSON.stringify({
        ok: true,
        service: 'cosmic-four',
        uptimeSeconds: Math.floor(process.uptime()),
        activeRooms: roomManager.rooms.size
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(payload);
      }
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const filePath = resolveStaticFile(parsedUrl.pathname);
    if (!filePath) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(filePath, (statErr, stats) => {
      if (statErr || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      fs.readFile(filePath, (readErr, data) => {
        if (readErr) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Internal Server Error');
          return;
        }
        res.writeHead(200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(data);
        }
      });
    });
  });

  const wsServer = attachWebSocketServer(httpServer, {
    path: '/ws',
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs,
    onConnection(ws) {
      ws.sendJson({ type: 'welcome', serverTime: Date.now() });

      ws.on('message', (rawText) => {
        let msg;
        try {
          msg = JSON.parse(rawText);
        } catch {
          sendError(ws, 'INVALID_JSON', 'Malformed JSON message.');
          return;
        }

        if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
          sendError(ws, 'INVALID_MESSAGE', 'Message must include a string type.');
          return;
        }

        switch (msg.type) {
          case 'ping': {
            ws.sendJson({ type: 'pong', ts: msg.ts ?? Date.now() });
            break;
          }

          case 'create_room': {
            const res = roomManager.createRoom({ name: msg.name, connection: ws });
            if (!res.ok) {
              sendError(ws, res.code, res.error, 'create_room');
              return;
            }
            notifyPreviousDetach(roomManager, res.previousDetached);
            ws.sendJson({
              type: 'session_created',
              roomCode: res.room.code,
              seat: res.seat,
              playerToken: res.playerToken,
              state: res.state
            });
            break;
          }

          case 'join_room': {
            const res = roomManager.joinRoom({
              roomCode: msg.roomCode,
              name: msg.name,
              connection: ws
            });
            if (!res.ok) {
              sendError(ws, res.code, res.error, 'join_room');
              return;
            }
            notifyPreviousDetach(roomManager, res.previousDetached);
            ws.sendJson({
              type: 'session_joined',
              roomCode: res.room.code,
              seat: res.seat,
              playerToken: res.playerToken,
              state: res.state
            });

            // Notify Player 1 that Player 2 joined and the match is live
            const p1 = res.room.players[1];
            if (p1 && p1.connected && p1.connection) {
              p1.connection.sendJson({
                type: 'room_state',
                event: 'player_joined',
                message: `${res.room.players[2].name} joined the room!`,
                state: roomManager.toPublicState(res.room, 1)
              });
            }
            break;
          }

          case 'reconnect': {
            const res = roomManager.reconnectPlayer({
              roomCode: msg.roomCode,
              playerToken: msg.playerToken,
              connection: ws
            });
            if (!res.ok) {
              sendError(ws, res.code, res.error, 'reconnect');
              return;
            }
            if (res.staleConnection) {
              res.staleConnection.close(4001, 'Superseded by new connection');
            }
            ws.sendJson({
              type: 'session_reconnected',
              roomCode: res.room.code,
              seat: res.seat,
              state: res.state
            });

            const opponentSeat = res.seat === 1 ? 2 : 1;
            const opponent = res.room.players[opponentSeat];
            if (opponent && opponent.connected && opponent.connection) {
              opponent.connection.sendJson({
                type: 'room_state',
                event: 'player_reconnected',
                message: `${res.room.players[res.seat].name} reconnected.`,
                state: roomManager.toPublicState(res.room, opponentSeat)
              });
            }
            break;
          }

          case 'make_move': {
            const res = roomManager.makeMove({
              connection: ws,
              roomCode: msg.roomCode,
              playerToken: msg.playerToken,
              col: msg.col
            });
            if (!res.ok) {
              sendError(ws, res.code, res.error, 'make_move');
              return;
            }
            let event = 'move_made';
            if (res.outcome.type === 'win') event = 'game_won';
            else if (res.outcome.type === 'draw') event = 'game_drawn';

            broadcastRoomState(roomManager, res.room, { event });
            break;
          }

          case 'request_rematch': {
            const res = roomManager.requestRematch({
              connection: ws,
              roomCode: msg.roomCode,
              playerToken: msg.playerToken
            });
            if (!res.ok) {
              sendError(ws, res.code, res.error, 'request_rematch');
              return;
            }
            broadcastRoomState(roomManager, res.room, {
              event: res.started ? 'rematch_started' : 'rematch_requested',
              message: res.started
                ? `Game ${res.room.gameNumber} started!`
                : `${res.room.players[res.requestedBySeat].name} wants a rematch!`
            });
            break;
          }

          case 'leave_room': {
            const res = roomManager.leaveRoom({
              connection: ws,
              roomCode: msg.roomCode,
              playerToken: msg.playerToken
            });
            if (!res.ok) {
              sendError(ws, res.code, res.error, 'leave_room');
              return;
            }
            ws.sendJson({ type: 'left_room', roomCode: msg.roomCode || null });
            if (!res.roomDeleted && res.opponent && res.opponent.connected && res.opponent.connection) {
              res.opponent.connection.sendJson({
                type: 'room_state',
                event: 'opponent_left',
                message: `${res.leftName} left the room.`,
                state: roomManager.toPublicState(res.room, res.opponent.seat)
              });
            }
            break;
          }

          default: {
            sendError(ws, 'UNKNOWN_ACTION', `Unknown message type: ${msg.type}`);
            break;
          }
        }
      });

      ws.on('close', () => {
        const dropped = roomManager.handleDisconnect(ws);
        if (dropped && dropped.opponent && dropped.opponent.connected && dropped.opponent.connection) {
          dropped.opponent.connection.sendJson({
            type: 'room_state',
            event: 'player_disconnected',
            message: `${dropped.name} disconnected — waiting for reconnection...`,
            state: roomManager.toPublicState(dropped.room, dropped.opponent.seat)
          });
        }
      });

      ws.on('error', () => {
        // Handled cleanly via close lifecycle
      });
    }
  });

  const cleanupIntervalMs = options.cleanupIntervalMs ?? 30_000;
  let cleanupTimer = null;
  if (cleanupIntervalMs > 0) {
    cleanupTimer = setInterval(() => {
      roomManager.cleanupExpiredRooms();
    }, cleanupIntervalMs);
    cleanupTimer.unref();
  }

  return {
    httpServer,
    wsServer,
    roomManager,
    close() {
      if (cleanupTimer) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
      }
      wsServer.closeAll();
      return new Promise((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  };
}

if (require.main === module) {
  const rawPort = process.env.PORT;
  const parsedPort = Number(rawPort);
  const port =
    rawPort !== undefined &&
    rawPort !== '' &&
    Number.isInteger(parsedPort) &&
    parsedPort >= 0
      ? parsedPort
      : 3000;
  const host = process.env.HOST || '0.0.0.0';

  const app = createAppServer();
  app.httpServer.listen(port, host, () => {
    const addr = app.httpServer.address();
    const activePort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`Cosmic Four server listening on http://${host}:${activePort}`);
    console.log(`Local browser URL: http://localhost:${activePort}`);
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  createAppServer,
  resolveStaticFile
};
