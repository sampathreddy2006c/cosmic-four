'use strict';

const crypto = require('node:crypto');
const { createEmptyBoard, cloneBoard, applyMove } = require('./game');

// Unambiguous uppercase alphanumeric characters (excludes 0, O, 1, I, L)
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const MAX_PLAYER_NAME_LENGTH = 18;

/**
 * Normalize a user-provided room code (trim, strip whitespace/dashes, uppercase).
 * @param {unknown} rawCode
 * @returns {string}
 */
function normalizeRoomCode(rawCode) {
  if (typeof rawCode !== 'string') return '';
  return rawCode.replace(/[\s-]+/g, '').trim().toUpperCase();
}

/**
 * Validate a normalized room code format.
 * @param {string} code
 * @returns {boolean}
 */
function isValidRoomCodeFormat(code) {
  if (typeof code !== 'string' || code.length !== ROOM_CODE_LENGTH) return false;
  for (let i = 0; i < code.length; i += 1) {
    if (!ROOM_CODE_ALPHABET.includes(code[i])) return false;
  }
  return true;
}

/**
 * Sanitize a display callsign for safe rendering and compact HUD layout.
 * @param {unknown} rawName
 * @param {number} seat
 * @returns {string}
 */
function sanitizePlayerName(rawName, seat) {
  const fallback = seat === 1 ? 'Commander 1' : 'Voyager 2';
  if (typeof rawName !== 'string') return fallback;
  const cleaned = rawName
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PLAYER_NAME_LENGTH);
  return cleaned || fallback;
}

/**
 * Generate a cryptographically random private player token.
 * @returns {string}
 */
function generatePlayerToken() {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Constant-time token comparison using fixed-length SHA-256 digests.
 * @param {unknown} expectedToken
 * @param {unknown} providedToken
 * @returns {boolean}
 */
function tokensEqual(expectedToken, providedToken) {
  if (typeof expectedToken !== 'string' || typeof providedToken !== 'string') {
    return false;
  }
  if (!expectedToken || !providedToken) return false;
  const a = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  const b = crypto.createHash('sha256').update(providedToken, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

class RoomManager {
  /**
   * @param {object} [options]
   * @param {number} [options.maxRooms=5000]
   * @param {number} [options.waitingDisconnectTtlMs=90000]
   * @param {number} [options.waitingIdleTtlMs=1800000]
   * @param {number} [options.abandonedTtlMs=600000]
   * @param {number} [options.roomIdleTtlMs=7200000]
   * @param {number} [options.closedTtlMs=60000]
   * @param {() => number} [options.now]
   */
  constructor(options = {}) {
    this.rooms = new Map();
    this.connections = new Map();
    this.maxRooms = options.maxRooms ?? 5000;
    this.waitingDisconnectTtlMs = options.waitingDisconnectTtlMs ?? 90_000;
    this.waitingIdleTtlMs = options.waitingIdleTtlMs ?? 30 * 60_000;
    this.abandonedTtlMs = options.abandonedTtlMs ?? 10 * 60_000;
    this.roomIdleTtlMs = options.roomIdleTtlMs ?? 2 * 60 * 60_000;
    this.closedTtlMs = options.closedTtlMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Generate a unique short room code not currently active.
   * @returns {string}
   */
  generateRoomCode() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
        code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
      }
      if (!this.rooms.has(code)) {
        return code;
      }
    }
    throw new Error('Unable to allocate unique room code.');
  }

  /**
   * Build public sanitized room state for a specific viewer seat.
   * Never includes private player tokens.
   * @param {object} room
   * @param {number} viewerSeat
   * @returns {object}
   */
  toPublicState(room, viewerSeat) {
    return {
      roomCode: room.code,
      status: room.status,
      viewerSeat,
      gameNumber: room.gameNumber,
      startingSeat: room.startingSeat,
      currentTurn: room.currentTurn,
      board: cloneBoard(room.board),
      lastMove: room.lastMove ? { ...room.lastMove } : null,
      winnerSeat: room.winnerSeat,
      winningCells: room.winningCells.map(([r, c]) => [r, c]),
      draws: room.draws,
      closedReason: room.closedReason,
      closedBySeat: room.closedBySeat,
      players: [1, 2].map((seat) => {
        const player = room.players[seat];
        if (!player) return null;
        return {
          seat: player.seat,
          name: player.name,
          connected: player.connected,
          wins: player.wins,
          rematchRequested: player.rematchRequested,
          left: player.left
        };
      })
    };
  }

  /**
   * Detach a connection if it was previously bound to a room seat.
   * Used when a single socket explicitly creates/joins a different room.
   * @param {object} connection
   * @returns {{ detached: boolean, room?: object, seat?: number }}
   */
  detachConnection(connection) {
    const binding = this.connections.get(connection);
    if (!binding) return { detached: false };
    this.connections.delete(connection);

    const room = this.rooms.get(binding.roomCode);
    if (!room) return { detached: true };

    const player = room.players[binding.seat];
    if (player && player.connection === connection) {
      player.connection = null;
      player.connected = false;
      player.disconnectedAt = this.now();
      return { detached: true, room, seat: binding.seat };
    }
    return { detached: true };
  }

  /**
   * Create a new game room and bind the creator to Seat 1.
   * @param {{ name?: unknown, connection: object }} params
   */
  createRoom({ name, connection }) {
    if (!connection) {
      return { ok: false, code: 'INVALID_CONNECTION', error: 'Missing socket connection.' };
    }

    this.cleanupExpiredRooms();
    if (this.rooms.size >= this.maxRooms) {
      return {
        ok: false,
        code: 'SERVER_CAPACITY',
        error: 'Server is currently at room capacity. Please try again shortly.'
      };
    }

    const previous = this.detachConnection(connection);
    const now = this.now();
    const roomCode = this.generateRoomCode();
    const token = generatePlayerToken();
    const player1 = {
      seat: 1,
      name: sanitizePlayerName(name, 1),
      token,
      connection,
      connected: true,
      disconnectedAt: null,
      wins: 0,
      rematchRequested: false,
      left: false
    };

    const room = {
      code: roomCode,
      status: 'waiting', // 'waiting' | 'playing' | 'finished' | 'closed'
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      closedReason: null,
      closedBySeat: null,
      gameNumber: 1,
      startingSeat: 1,
      currentTurn: 1,
      board: createEmptyBoard(),
      lastMove: null,
      winnerSeat: null,
      winningCells: [],
      draws: 0,
      players: {
        1: player1,
        2: null
      }
    };

    this.rooms.set(roomCode, room);
    this.connections.set(connection, { roomCode, seat: 1 });

    return {
      ok: true,
      room,
      seat: 1,
      playerToken: token,
      state: this.toPublicState(room, 1),
      previousDetached: previous
    };
  }

  /**
   * Join an existing room by short code as Seat 2.
   * @param {{ roomCode: unknown, name?: unknown, connection: object }} params
   */
  joinRoom({ roomCode, name, connection }) {
    if (!connection) {
      return { ok: false, code: 'INVALID_CONNECTION', error: 'Missing socket connection.' };
    }

    const code = normalizeRoomCode(roomCode);
    if (!isValidRoomCodeFormat(code)) {
      return {
        ok: false,
        code: 'INVALID_ROOM_CODE',
        error: 'Enter a valid 6-character room code.'
      };
    }

    this.cleanupExpiredRooms();
    const room = this.rooms.get(code);
    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        error: 'Room not found. Check the code and try again.'
      };
    }

    if (room.status === 'closed') {
      return {
        ok: false,
        code: 'ROOM_CLOSED',
        error: 'This room has already been closed.'
      };
    }

    if (room.players[2] !== null) {
      return {
        ok: false,
        code: 'ROOM_FULL',
        error: 'This room is already full (2/2 players).'
      };
    }

    // Prevent joining your own room on the exact same live socket if already Seat 1
    const existingBinding = this.connections.get(connection);
    if (existingBinding && existingBinding.roomCode === code) {
      return {
        ok: false,
        code: 'ALREADY_IN_ROOM',
        error: 'You are already seated in this room.'
      };
    }

    const previous = this.detachConnection(connection);
    const now = this.now();
    const token = generatePlayerToken();
    const player2 = {
      seat: 2,
      name: sanitizePlayerName(name, 2),
      token,
      connection,
      connected: true,
      disconnectedAt: null,
      wins: 0,
      rematchRequested: false,
      left: false
    };

    room.players[2] = player2;
    room.status = 'playing';
    room.startingSeat = 1;
    room.currentTurn = 1;
    room.updatedAt = now;

    this.connections.set(connection, { roomCode: code, seat: 2 });

    return {
      ok: true,
      room,
      seat: 2,
      playerToken: token,
      state: this.toPublicState(room, 2),
      previousDetached: previous
    };
  }

  /**
   * Reconnect an existing player using their room code and private player token.
   * Safely supersedes any stale socket for that seat.
   * @param {{ roomCode: unknown, playerToken: unknown, connection: object }} params
   */
  reconnectPlayer({ roomCode, playerToken, connection }) {
    if (!connection) {
      return { ok: false, code: 'INVALID_CONNECTION', error: 'Missing socket connection.' };
    }

    const code = normalizeRoomCode(roomCode);
    if (!isValidRoomCodeFormat(code)) {
      return {
        ok: false,
        code: 'INVALID_ROOM_CODE',
        error: 'Invalid room code.'
      };
    }

    this.cleanupExpiredRooms();
    const room = this.rooms.get(code);
    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        error: 'Room expired or no longer exists.'
      };
    }

    let matchedPlayer = null;
    for (const seat of [1, 2]) {
      const candidate = room.players[seat];
      if (candidate && tokensEqual(candidate.token, playerToken)) {
        matchedPlayer = candidate;
        break;
      }
    }

    if (!matchedPlayer) {
      return {
        ok: false,
        code: 'INVALID_TOKEN',
        error: 'Session token is invalid for this room.'
      };
    }

    if (matchedPlayer.left) {
      return {
        ok: false,
        code: 'PLAYER_LEFT',
        error: 'You previously left this room.'
      };
    }

    const existingBinding = this.connections.get(connection);
    if (
      existingBinding &&
      (existingBinding.roomCode !== code || existingBinding.seat !== matchedPlayer.seat)
    ) {
      this.detachConnection(connection);
    }

    const staleConnection =
      matchedPlayer.connection && matchedPlayer.connection !== connection
        ? matchedPlayer.connection
        : null;

    if (staleConnection) {
      this.connections.delete(staleConnection);
    }

    matchedPlayer.connection = connection;
    matchedPlayer.connected = true;
    matchedPlayer.disconnectedAt = null;
    room.updatedAt = this.now();

    this.connections.set(connection, { roomCode: code, seat: matchedPlayer.seat });

    return {
      ok: true,
      room,
      seat: matchedPlayer.seat,
      staleConnection,
      state: this.toPublicState(room, matchedPlayer.seat)
    };
  }

  /**
   * Resolve and authenticate an action from a bound socket + private player token.
   * @private
   */
  _authenticateAction({ connection, roomCode, playerToken }) {
    const binding = this.connections.get(connection);
    if (!binding) {
      return {
        ok: false,
        code: 'NOT_AUTHENTICATED',
        error: 'Socket is not connected to an active room seat.'
      };
    }

    const normalized = normalizeRoomCode(roomCode);
    if (normalized && normalized !== binding.roomCode) {
      return {
        ok: false,
        code: 'ROOM_MISMATCH',
        error: 'Action room code does not match your active session.'
      };
    }

    const room = this.rooms.get(binding.roomCode);
    if (!room) {
      this.connections.delete(connection);
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        error: 'Room no longer exists.'
      };
    }

    const player = room.players[binding.seat];
    if (!player || player.connection !== connection) {
      return {
        ok: false,
        code: 'SESSION_SUPERSEDED',
        error: 'Your connection is no longer active for this seat.'
      };
    }

    if (!tokensEqual(player.token, playerToken)) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Invalid private player token.'
      };
    }

    return { ok: true, room, player };
  }

  /**
   * Attempt an authoritative move on behalf of the authenticated player.
   * @param {{ connection: object, roomCode?: unknown, playerToken: unknown, col: unknown }} params
   */
  makeMove({ connection, roomCode, playerToken, col }) {
    const auth = this._authenticateAction({ connection, roomCode, playerToken });
    if (!auth.ok) return auth;

    const { room, player } = auth;

    if (room.status === 'closed') {
      return {
        ok: false,
        code: 'ROOM_CLOSED',
        error: 'This room is closed.'
      };
    }

    if (room.status === 'waiting' || !room.players[2]) {
      return {
        ok: false,
        code: 'WAITING_FOR_OPPONENT',
        error: 'Wait for a second player to join before making a move.'
      };
    }

    if (room.status === 'finished') {
      return {
        ok: false,
        code: 'GAME_FINISHED',
        error: 'This game has already ended. Request a rematch to play again.'
      };
    }

    if (room.status !== 'playing') {
      return {
        ok: false,
        code: 'INVALID_STATE',
        error: 'Game is not currently active.'
      };
    }

    if (player.seat !== room.currentTurn) {
      return {
        ok: false,
        code: 'NOT_YOUR_TURN',
        error: "It is your opponent's turn."
      };
    }

    const moveResult = applyMove(room.board, col, player.seat);
    if (!moveResult.ok) {
      return moveResult;
    }

    room.board = moveResult.board;
    room.lastMove = {
      row: moveResult.row,
      col: moveResult.col,
      seat: player.seat
    };
    room.updatedAt = this.now();

    if (moveResult.outcome.type === 'win') {
      room.status = 'finished';
      room.winnerSeat = player.seat;
      room.winningCells = moveResult.outcome.winningCells;
      player.wins += 1;
    } else if (moveResult.outcome.type === 'draw') {
      room.status = 'finished';
      room.winnerSeat = null;
      room.winningCells = [];
      room.draws += 1;
    } else {
      room.currentTurn = player.seat === 1 ? 2 : 1;
    }

    return {
      ok: true,
      room,
      move: { ...room.lastMove },
      outcome: moveResult.outcome
    };
  }

  /**
   * Request or accept a rematch once a game has finished.
   * Alternates the starting player each rematch for Connect Four fairness.
   * @param {{ connection: object, roomCode?: unknown, playerToken: unknown }} params
   */
  requestRematch({ connection, roomCode, playerToken }) {
    const auth = this._authenticateAction({ connection, roomCode, playerToken });
    if (!auth.ok) return auth;

    const { room, player } = auth;

    if (room.status === 'closed') {
      return {
        ok: false,
        code: 'ROOM_CLOSED',
        error: 'Your opponent left the room. Start or join a new room.'
      };
    }

    if (room.status !== 'finished') {
      return {
        ok: false,
        code: 'GAME_NOT_FINISHED',
        error: 'Rematch is only available after the current game ends.'
      };
    }

    if (!room.players[1] || !room.players[2] || room.players[1].left || room.players[2].left) {
      return {
        ok: false,
        code: 'OPPONENT_UNAVAILABLE',
        error: 'Opponent is no longer in the room.'
      };
    }

    player.rematchRequested = true;
    room.updatedAt = this.now();

    const bothRequested =
      room.players[1].rematchRequested && room.players[2].rematchRequested;

    if (bothRequested) {
      room.gameNumber += 1;
      room.startingSeat = room.startingSeat === 1 ? 2 : 1;
      room.currentTurn = room.startingSeat;
      room.board = createEmptyBoard();
      room.lastMove = null;
      room.winnerSeat = null;
      room.winningCells = [];
      room.status = 'playing';
      room.players[1].rematchRequested = false;
      room.players[2].rematchRequested = false;
    }

    return {
      ok: true,
      room,
      started: bothRequested,
      requestedBySeat: player.seat
    };
  }

  /**
   * Explicitly leave a room (distinct from a temporary network disconnect).
   * @param {{ connection: object, roomCode?: unknown, playerToken: unknown }} params
   */
  leaveRoom({ connection, roomCode, playerToken }) {
    const auth = this._authenticateAction({ connection, roomCode, playerToken });
    if (!auth.ok) return auth;

    const { room, player } = auth;
    this.connections.delete(connection);
    player.connection = null;
    player.connected = false;
    player.left = true;
    player.rematchRequested = false;

    if (room.status === 'waiting' && !room.players[2]) {
      this.rooms.delete(room.code);
      return {
        ok: true,
        roomDeleted: true,
        roomCode: room.code,
        leftSeat: player.seat,
        opponent: null
      };
    }

    const now = this.now();
    room.status = 'closed';
    room.closedAt = now;
    room.closedReason = 'opponent_left';
    room.closedBySeat = player.seat;
    room.updatedAt = now;

    const opponentSeat = player.seat === 1 ? 2 : 1;
    const opponent = room.players[opponentSeat];
    if (opponent) {
      opponent.rematchRequested = false;
    }

    return {
      ok: true,
      roomDeleted: false,
      room,
      leftSeat: player.seat,
      leftName: player.name,
      opponent
    };
  }

  /**
   * Handle an unexpected socket disconnect (network drop, tab refresh, close).
   * Keeps seat intact so player can reconnect using their private token.
   * @param {object} connection
   */
  handleDisconnect(connection) {
    const binding = this.connections.get(connection);
    if (!binding) return null;

    this.connections.delete(connection);
    const room = this.rooms.get(binding.roomCode);
    if (!room) return null;

    const player = room.players[binding.seat];
    if (!player || player.connection !== connection) {
      // Stale connection closed after a newer reconnect already took over.
      return null;
    }

    const now = this.now();
    player.connection = null;
    player.connected = false;
    player.disconnectedAt = now;
    room.updatedAt = now;

    const opponentSeat = binding.seat === 1 ? 2 : 1;
    const opponent = room.players[opponentSeat];

    return {
      room,
      seat: binding.seat,
      name: player.name,
      opponent
    };
  }

  /**
   * Clean up expired waiting, closed, or abandoned rooms.
   * @param {number} [now]
   * @returns {number} Number of rooms removed
   */
  cleanupExpiredRooms(now = this.now()) {
    let removed = 0;

    for (const [code, room] of this.rooms.entries()) {
      const p1 = room.players[1];
      const p2 = room.players[2];
      let shouldDelete = false;

      if (room.status === 'closed') {
        if (room.closedAt !== null && now - room.closedAt >= this.closedTtlMs) {
          shouldDelete = true;
        }
      } else if (room.status === 'waiting') {
        if (
          p1 &&
          !p1.connected &&
          p1.disconnectedAt !== null &&
          now - p1.disconnectedAt >= this.waitingDisconnectTtlMs
        ) {
          shouldDelete = true;
        } else if (now - room.updatedAt >= this.waitingIdleTtlMs) {
          shouldDelete = true;
        }
      } else {
        const bothDisconnected =
          (!p1 || !p1.connected) && (!p2 || !p2.connected);
        if (bothDisconnected) {
          const latestDisconnect = Math.max(
            p1?.disconnectedAt ?? 0,
            p2?.disconnectedAt ?? 0
          );
          if (latestDisconnect > 0 && now - latestDisconnect >= this.abandonedTtlMs) {
            shouldDelete = true;
          }
        }
        if (now - room.updatedAt >= this.roomIdleTtlMs) {
          shouldDelete = true;
        }
      }

      if (shouldDelete) {
        for (const seat of [1, 2]) {
          const p = room.players[seat];
          if (p && p.connection) {
            this.connections.delete(p.connection);
          }
        }
        this.rooms.delete(code);
        removed += 1;
      }
    }

    return removed;
  }

  /**
   * Get the room and seat currently bound to a socket, if any.
   * @param {object} connection
   */
  getConnectionSession(connection) {
    const binding = this.connections.get(connection);
    if (!binding) return null;
    const room = this.rooms.get(binding.roomCode);
    if (!room) return null;
    return { room, seat: binding.seat, player: room.players[binding.seat] };
  }
}

module.exports = {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  normalizeRoomCode,
  isValidRoomCodeFormat,
  sanitizePlayerName,
  generatePlayerToken,
  tokensEqual,
  RoomManager
};
