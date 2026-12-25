'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppServer, resolveStaticFile } = require('../server');
const { RoomManager, normalizeRoomCode } = require('../src/rooms');

/**
 * Helper: open a Node built-in WebSocket client with a buffered message queue
 * so tests never miss messages that arrive immediately after handshake/actions.
 */
async function connectClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const queue = [];
  const waiters = [];

  ws.addEventListener('message', (event) => {
    const data = JSON.parse(event.data);
    if (waiters.length > 0) {
      const idx = waiters.findIndex((w) => w.predicate(data));
      if (idx !== -1) {
        const [waiter] = waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(data);
        return;
      }
    }
    queue.push(data);
  });

  await new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
    };
    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
  });

  function nextMessage(predicate = () => true, timeoutMs = 3000) {
    const queuedIdx = queue.findIndex(predicate);
    if (queuedIdx !== -1) {
      const [msg] = queue.splice(queuedIdx, 1);
      return Promise.resolve(msg);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WebSocket message. Queue: ${JSON.stringify(queue)}`));
      }, timeoutMs);
      const entry = { predicate, resolve, timer };
      waiters.push(entry);
    });
  }

  function send(obj) {
    ws.send(JSON.stringify(obj));
  }

  async function close() {
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      ws.addEventListener('close', resolve, { once: true });
      ws.close();
    });
  }

  // Consume initial welcome
  const welcome = await nextMessage((m) => m.type === 'welcome');
  assert.equal(welcome.type, 'welcome');

  return { ws, send, nextMessage, close };
}

async function startTestServer(options = {}) {
  const app = createAppServer({
    heartbeatIntervalMs: 0,
    cleanupIntervalMs: 0,
    ...options
  });
  await new Promise((resolve) => {
    app.httpServer.listen(0, '127.0.0.1', resolve);
  });
  const addr = app.httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  return { app, baseUrl, wsUrl };
}

test('resolveStaticFile blocks path traversal attempts', () => {
  assert.ok(resolveStaticFile('/'));
  assert.ok(resolveStaticFile('/app.js'));
  assert.equal(resolveStaticFile('/../server.js'), null);
  assert.equal(resolveStaticFile('/%2e%2e/package.json'), null);
  assert.equal(resolveStaticFile('/..%5cserver.js'), null);
});

test('RoomManager handles reconnect race guard and TTL cleanup cleanly', () => {
  let fakeNow = 1_000_000;
  const manager = new RoomManager({
    now: () => fakeNow,
    waitingDisconnectTtlMs: 5_000,
    abandonedTtlMs: 10_000,
    closedTtlMs: 2_000
  });

  const connA = { id: 'A' };
  const connB = { id: 'B' };
  const created = manager.createRoom({ name: 'Nova', connection: connA });
  assert.equal(created.ok, true);
  assert.equal(normalizeRoomCode(` ${created.room.code.toLowerCase()} `), created.room.code);

  // Public state never leaks private player tokens
  const pubJson = JSON.stringify(created.state);
  assert.equal(pubJson.includes(created.playerToken), false);

  // Reconnect on connB before connA close fires
  const recon = manager.reconnectPlayer({
    roomCode: created.room.code,
    playerToken: created.playerToken,
    connection: connB
  });
  assert.equal(recon.ok, true);
  assert.equal(recon.staleConnection, connA);

  // Stale connA disconnects later -> must NOT mark seat 1 disconnected
  const lateDrop = manager.handleDisconnect(connA);
  assert.equal(lateDrop, null);
  assert.equal(created.room.players[1].connected, true);

  // Active connB disconnects -> waiting room expires after waitingDisconnectTtlMs
  const realDrop = manager.handleDisconnect(connB);
  assert.ok(realDrop);
  assert.equal(created.room.players[1].connected, false);

  fakeNow += 4_999;
  assert.equal(manager.cleanupExpiredRooms(), 0);
  fakeNow += 1;
  assert.equal(manager.cleanupExpiredRooms(), 1);
  assert.equal(manager.rooms.size, 0);
});

test('HTTP endpoints serve static frontend, health check, and reject traversal', async (t) => {
  const { app, baseUrl } = await startTestServer();
  t.after(() => app.close());

  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.service, 'cosmic-four');

  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);
  const html = await indexRes.text();
  assert.match(html, /Cosmic Four/);

  const traversalRes = await fetch(`${baseUrl}/..%2fserver.js`);
  assert.equal(traversalRes.status, 403);
});

test('Full multiplayer lifecycle: create, join, illegal move validation, win, rematch, disconnect/reconnect, and leave', async (t) => {
  const { app, wsUrl } = await startTestServer();
  t.after(() => app.close());

  const p1 = await connectClient(wsUrl);
  const p2 = await connectClient(wsUrl);
  const p3 = await connectClient(wsUrl);
  t.after(async () => {
    await p1.close();
    await p2.close();
    await p3.close();
  });

  // 1. Create room
  p1.send({ type: 'create_room', name: 'Solaris' });
  const created = await p1.nextMessage((m) => m.type === 'session_created');
  assert.equal(created.roomCode.length, 6);
  assert.equal(created.seat, 1);
  assert.ok(created.playerToken.length >= 20);
  assert.equal(created.state.status, 'waiting');

  // Cannot move while waiting for P2
  p1.send({
    type: 'make_move',
    roomCode: created.roomCode,
    playerToken: created.playerToken,
    col: 0
  });
  const waitErr = await p1.nextMessage((m) => m.type === 'error');
  assert.equal(waitErr.code, 'WAITING_FOR_OPPONENT');

  // Invalid room join fails cleanly
  p2.send({ type: 'join_room', roomCode: 'ZZZZZZ', name: 'Nebula' });
  const missingErr = await p2.nextMessage((m) => m.type === 'error');
  assert.equal(missingErr.code, 'ROOM_NOT_FOUND');

  // 2. Join room (with lowercase + spaces to verify normalization)
  p2.send({ type: 'join_room', roomCode: ` ${created.roomCode.toLowerCase()} `, name: 'Nebula' });
  const joined = await p2.nextMessage((m) => m.type === 'session_joined');
  assert.equal(joined.seat, 2);
  assert.notEqual(joined.playerToken, created.playerToken);
  assert.equal(joined.state.status, 'playing');
  assert.equal(joined.state.currentTurn, 1);
  assert.equal(JSON.stringify(joined.state).includes(created.playerToken), false);
  assert.equal(JSON.stringify(joined.state).includes(joined.playerToken), false);

  const p1JoinedNotice = await p1.nextMessage((m) => m.type === 'room_state');
  assert.equal(p1JoinedNotice.event, 'player_joined');
  assert.equal(p1JoinedNotice.state.status, 'playing');

  // 3. Third player rejected when room is full
  p3.send({ type: 'join_room', roomCode: created.roomCode, name: 'Intruder' });
  const fullErr = await p3.nextMessage((m) => m.type === 'error');
  assert.equal(fullErr.code, 'ROOM_FULL');

  // 4. Illegal move checks: wrong turn, spoofed token, invalid column, premature rematch
  p2.send({
    type: 'make_move',
    roomCode: created.roomCode,
    playerToken: joined.playerToken,
    col: 0
  });
  const turnErr = await p2.nextMessage((m) => m.type === 'error');
  assert.equal(turnErr.code, 'NOT_YOUR_TURN');

  // P2 tries spoofing P1's token on P2's connection
  p2.send({
    type: 'make_move',
    roomCode: created.roomCode,
    playerToken: created.playerToken,
    col: 0
  });
  const authErr = await p2.nextMessage((m) => m.type === 'error');
  assert.equal(authErr.code, 'UNAUTHORIZED');

  // P1 sends invalid column
  p1.send({
    type: 'make_move',
    roomCode: created.roomCode,
    playerToken: created.playerToken,
    col: 99
  });
  const colErr = await p1.nextMessage((m) => m.type === 'error');
  assert.equal(colErr.code, 'INVALID_COLUMN');

  // Premature rematch rejected
  p1.send({
    type: 'request_rematch',
    roomCode: created.roomCode,
    playerToken: created.playerToken
  });
  const rematchEarlyErr = await p1.nextMessage((m) => m.type === 'error');
  assert.equal(rematchEarlyErr.code, 'GAME_NOT_FINISHED');

  // 5. Play vertical win for P1 in col 0 (P1: col 0, P2: col 1)
  async function playMove(client, token, col) {
    client.send({
      type: 'make_move',
      roomCode: created.roomCode,
      playerToken: token,
      col
    });
    const [m1, m2] = await Promise.all([
      p1.nextMessage((m) => m.type === 'room_state'),
      p2.nextMessage((m) => m.type === 'room_state')
    ]);
    return { m1, m2 };
  }

  await playMove(p1, created.playerToken, 0);
  await playMove(p2, joined.playerToken, 1);
  await playMove(p1, created.playerToken, 0);
  await playMove(p2, joined.playerToken, 1);
  await playMove(p1, created.playerToken, 0);
  await playMove(p2, joined.playerToken, 1);
  const winTurn = await playMove(p1, created.playerToken, 0);

  assert.equal(winTurn.m1.event, 'game_won');
  assert.equal(winTurn.m1.state.status, 'finished');
  assert.equal(winTurn.m1.state.winnerSeat, 1);
  assert.equal(winTurn.m1.state.players[0].wins, 1);
  assert.equal(winTurn.m2.state.winnerSeat, 1);
  assert.equal(winTurn.m2.state.winningCells.length, 4);

  // Move after finish is rejected
  p2.send({
    type: 'make_move',
    roomCode: created.roomCode,
    playerToken: joined.playerToken,
    col: 2
  });
  const afterFinishErr = await p2.nextMessage((m) => m.type === 'error');
  assert.equal(afterFinishErr.code, 'GAME_FINISHED');

  // 6. Disconnect & Reconnect while in finished state
  await p1.close();
  const p2SawDrop = await p2.nextMessage((m) => m.type === 'room_state');
  assert.equal(p2SawDrop.event, 'player_disconnected');
  assert.equal(p2SawDrop.state.players[0].connected, false);

  // Wrong token reconnect rejected
  const p1Wrong = await connectClient(wsUrl);
  p1Wrong.send({
    type: 'reconnect',
    roomCode: created.roomCode,
    playerToken: 'wrong-token-value'
  });
  const badRecon = await p1Wrong.nextMessage((m) => m.type === 'error');
  assert.equal(badRecon.code, 'INVALID_TOKEN');
  await p1Wrong.close();

  // Valid reconnect restores P1 state and notifies P2
  const p1Back = await connectClient(wsUrl);
  t.after(() => p1Back.close());
  p1Back.send({
    type: 'reconnect',
    roomCode: created.roomCode,
    playerToken: created.playerToken
  });
  const reconOk = await p1Back.nextMessage((m) => m.type === 'session_reconnected');
  assert.equal(reconOk.seat, 1);
  assert.equal(reconOk.state.players[0].wins, 1);
  assert.equal(reconOk.state.status, 'finished');

  const p2SawBack = await p2.nextMessage((m) => m.type === 'room_state');
  assert.equal(p2SawBack.event, 'player_reconnected');
  assert.equal(p2SawBack.state.players[0].connected, true);

  // 7. Rematch flow (alternates starting seat to Seat 2)
  p1Back.send({
    type: 'request_rematch',
    roomCode: created.roomCode,
    playerToken: created.playerToken
  });
  await p1Back.nextMessage((m) => m.type === 'room_state' && m.event === 'rematch_requested');
  const p2SawReq = await p2.nextMessage((m) => m.type === 'room_state' && m.event === 'rematch_requested');
  assert.equal(p2SawReq.state.players[0].rematchRequested, true);

  p2.send({
    type: 'request_rematch',
    roomCode: created.roomCode,
    playerToken: joined.playerToken
  });
  const [r1, r2] = await Promise.all([
    p1Back.nextMessage((m) => m.type === 'room_state' && m.event === 'rematch_started'),
    p2.nextMessage((m) => m.type === 'room_state' && m.event === 'rematch_started')
  ]);
  assert.equal(r1.state.status, 'playing');
  assert.equal(r1.state.gameNumber, 2);
  assert.equal(r1.state.startingSeat, 2);
  assert.equal(r2.state.currentTurn, 2);
  assert.equal(r1.state.board[5][0], 0);

  // 8. Column full validation in live Game 2 (P2 starts)
  // Fill col 6 alternating P2 and P1 (6 moves -> non-winning)
  const fillMoves = [
    [p2, joined.playerToken, 6],
    [p1Back, created.playerToken, 6],
    [p2, joined.playerToken, 6],
    [p1Back, created.playerToken, 6],
    [p2, joined.playerToken, 6],
    [p1Back, created.playerToken, 6]
  ];
  for (const [client, token, col] of fillMoves) {
    client.send({
      type: 'make_move',
      roomCode: created.roomCode,
      playerToken: token,
      col
    });
    await Promise.all([
      p1Back.nextMessage((m) => m.type === 'room_state'),
      p2.nextMessage((m) => m.type === 'room_state')
    ]);
  }
  // Now it is P2's turn and col 6 is full
  p2.send({
    type: 'make_move',
    roomCode: created.roomCode,
    playerToken: joined.playerToken,
    col: 6
  });
  const fullColErr = await p2.nextMessage((m) => m.type === 'error');
  assert.equal(fullColErr.code, 'COLUMN_FULL');

  // 9. Explicit leave_room closes room for remaining player and blocks reconnect
  p2.send({
    type: 'leave_room',
    roomCode: created.roomCode,
    playerToken: joined.playerToken
  });
  const p2LeftAck = await p2.nextMessage((m) => m.type === 'left_room');
  assert.equal(p2LeftAck.type, 'left_room');

  const p1SawLeft = await p1Back.nextMessage((m) => m.type === 'room_state');
  assert.equal(p1SawLeft.event, 'opponent_left');
  assert.equal(p1SawLeft.state.status, 'closed');

  // P2 cannot reconnect after leaving
  p2.send({
    type: 'reconnect',
    roomCode: created.roomCode,
    playerToken: joined.playerToken
  });
  const leftReconErr = await p2.nextMessage((m) => m.type === 'error');
  assert.equal(leftReconErr.code, 'PLAYER_LEFT');
});

test('Live WebSocket full-board draw updates draws counter and allows rematch', async (t) => {
  const { app, wsUrl } = await startTestServer();
  t.after(() => app.close());

  const p1 = await connectClient(wsUrl);
  const p2 = await connectClient(wsUrl);
  t.after(async () => {
    await p1.close();
    await p2.close();
  });

  p1.send({ type: 'create_room', name: 'P1' });
  const c1 = await p1.nextMessage((m) => m.type === 'session_created');
  p2.send({ type: 'join_room', roomCode: c1.roomCode, name: 'P2' });
  const j2 = await p2.nextMessage((m) => m.type === 'session_joined');
  await p1.nextMessage((m) => m.type === 'room_state' && m.event === 'player_joined');

  // Valid 42-move alternating draw sequence matching the draw pattern verified in game.test.js:
  // cols (0,1) x12, cols (2,3) x12, cols (4,5,6) interleaved x18 = 42 moves
  const drawCols = [
    0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0,
    2, 3, 3, 2, 3, 2, 2, 3, 2, 3, 3, 2,
    6, 5, 4, 6, 5, 4, 5, 6, 6, 4, 6, 5, 4, 5, 4, 6, 5, 4
  ];
  let turn = 1;
  let lastEvent = null;

  for (let moveIdx = 0; moveIdx < drawCols.length; moveIdx += 1) {
    const chosenCol = drawCols[moveIdx];
    const actor = turn === 1 ? p1 : p2;
    const token = turn === 1 ? c1.playerToken : j2.playerToken;
    actor.send({
      type: 'make_move',
      roomCode: c1.roomCode,
      playerToken: token,
      col: chosenCol
    });
    const [s1] = await Promise.all([
      p1.nextMessage((m) => m.type === 'room_state'),
      p2.nextMessage((m) => m.type === 'room_state')
    ]);
    lastEvent = s1;
    turn = turn === 1 ? 2 : 1;
  }

  assert.equal(lastEvent.event, 'game_drawn');
  assert.equal(lastEvent.state.status, 'finished');
  assert.equal(lastEvent.state.winnerSeat, null);
  assert.equal(lastEvent.state.draws, 1);

  // Rematch after draw resets board and alternates starting seat
  p1.send({ type: 'request_rematch', roomCode: c1.roomCode, playerToken: c1.playerToken });
  await p2.nextMessage((m) => m.type === 'room_state' && m.event === 'rematch_requested');
  p2.send({ type: 'request_rematch', roomCode: c1.roomCode, playerToken: j2.playerToken });
  const [rematchP1] = await Promise.all([
    p1.nextMessage((m) => m.type === 'room_state' && m.event === 'rematch_started'),
    p2.nextMessage((m) => m.type === 'room_state' && m.event === 'rematch_started')
  ]);
  assert.equal(rematchP1.state.gameNumber, 2);
  assert.equal(rematchP1.state.startingSeat, 2);
  assert.equal(rematchP1.state.draws, 1);
});

test('WebSocket handles raw fragmented frames and ping/pong control frames', async (t) => {
  const net = require('node:net');
  const crypto = require('node:crypto');
  const { app } = await startTestServer();
  t.after(() => app.close());

  const port = app.httpServer.address().port;
  const socket = net.createConnection(port, '127.0.0.1');
  t.after(() => socket.destroy());

  await new Promise((resolve) => socket.once('connect', resolve));

  const key = crypto.randomBytes(16).toString('base64');
  socket.write(
    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  );

  // Wait for 101 Switching Protocols + initial welcome frame
  await new Promise((resolve) => {
    let acc = Buffer.alloc(0);
    const onData = (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const str = acc.toString('utf8');
      if (str.includes('101 Switching Protocols') && str.includes('welcome')) {
        socket.off('data', onData);
        resolve();
      }
    };
    socket.on('data', onData);
  });

  function sendMaskedFrame(opcode, fin, payloadBuf) {
    const mask = crypto.randomBytes(4);
    const header = Buffer.from([
      (fin ? 0x80 : 0x00) | opcode,
      0x80 | payloadBuf.length
    ]);
    const masked = Buffer.alloc(payloadBuf.length);
    for (let i = 0; i < payloadBuf.length; i += 1) {
      masked[i] = payloadBuf[i] ^ mask[i & 3];
    }
    socket.write(Buffer.concat([header, mask, masked]));
  }

  // Send fragmented JSON {"type":"ping","ts":42}
  const full = Buffer.from(JSON.stringify({ type: 'ping', ts: 42 }), 'utf8');
  const part1 = full.subarray(0, 10);
  const part2 = full.subarray(10);
  sendMaskedFrame(0x1, false, part1);
  sendMaskedFrame(0x0, true, part2);

  const responseText = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for pong')), 2000);
    let acc = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.toString('utf8').includes('"type":"pong"')) {
        clearTimeout(timer);
        resolve(acc.toString('utf8'));
      }
    });
  });

  assert.match(responseText, /"ts":42/);
});
