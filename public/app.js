(() => {
  'use strict';

  const ROWS = 6;
  const COLS = 7;
  const SESSION_STORAGE_KEY = 'cosmicFour:activeSession';
  const MUTE_STORAGE_KEY = 'cosmicFour:muted';

  // DOM Elements
  const socketBadge = document.getElementById('socket-badge');
  const socketBadgeText = document.getElementById('socket-badge-text');
  const soundToggleBtn = document.getElementById('sound-toggle-btn');
  const soundIcon = document.getElementById('sound-icon');

  const lobbyView = document.getElementById('lobby-view');
  const playerNameInput = document.getElementById('player-name-input');
  const lobbyError = document.getElementById('lobby-error');
  const createRoomBtn = document.getElementById('create-room-btn');
  const joinRoomForm = document.getElementById('join-room-form');
  const roomCodeInput = document.getElementById('room-code-input');
  const joinRoomBtn = document.getElementById('join-room-btn');

  const gameView = document.getElementById('game-view');
  const roomCodeDisplay = document.getElementById('room-code-display');
  const copyCodeBtn = document.getElementById('copy-code-btn');
  const copyLinkBtn = document.getElementById('copy-link-btn');
  const gameNumberBadge = document.getElementById('game-number-badge');
  const drawsBadge = document.getElementById('draws-badge');
  const leaveRoomBtn = document.getElementById('leave-room-btn');

  const playerCard1 = document.getElementById('player-card-1');
  const playerCard2 = document.getElementById('player-card-2');
  const p1Name = document.getElementById('p1-name');
  const p2Name = document.getElementById('p2-name');
  const p1YouTag = document.getElementById('p1-you-tag');
  const p2YouTag = document.getElementById('p2-you-tag');
  const p1Status = document.getElementById('p1-status');
  const p2Status = document.getElementById('p2-status');
  const p1Wins = document.getElementById('p1-wins');
  const p2Wins = document.getElementById('p2-wins');
  const p1TurnTag = document.getElementById('p1-turn-tag');
  const p2TurnTag = document.getElementById('p2-turn-tag');

  const matchBanner = document.getElementById('match-banner');
  const matchStatusText = document.getElementById('match-status-text');
  const matchSubtext = document.getElementById('match-subtext');
  const matchActions = document.getElementById('match-actions');
  const rematchBtn = document.getElementById('rematch-btn');
  const backLobbyBtn = document.getElementById('back-lobby-btn');

  const waitingCard = document.getElementById('waiting-card');
  const waitingCodeLarge = document.getElementById('waiting-code-large');
  const gameBoardEl = document.getElementById('game-board');
  const toastContainer = document.getElementById('toast-container');

  // Client state
  let ws = null;
  let wsConnected = false;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let pendingQueue = [];
  let currentSession = loadSession();
  let roomState = null;
  let prevBoard = null;
  let muted = loadMuteState();
  let audioCtx = null;

  // Build static 7x6 column structure once, then update discs cleanly
  const columnButtons = [];
  const cellNodes = Array.from({ length: ROWS }, () => Array(COLS).fill(null));

  function initBoardDom() {
    gameBoardEl.innerHTML = '';
    for (let c = 0; c < COLS; c += 1) {
      const colBtn = document.createElement('button');
      colBtn.type = 'button';
      colBtn.className = 'board-col';
      colBtn.dataset.col = String(c);
      colBtn.setAttribute('aria-label', `Column ${c + 1}`);

      const hoverDisc = document.createElement('span');
      hoverDisc.className = 'col-hover-disc';
      hoverDisc.setAttribute('aria-hidden', 'true');
      colBtn.appendChild(hoverDisc);

      for (let r = 0; r < ROWS; r += 1) {
        const slot = document.createElement('div');
        slot.className = 'cell-slot';
        slot.dataset.row = String(r);
        slot.dataset.col = String(c);
        slot.setAttribute('role', 'gridcell');
        colBtn.appendChild(slot);
        cellNodes[r][c] = slot;
      }

      colBtn.addEventListener('click', () => handleColumnClick(c));
      gameBoardEl.appendChild(colBtn);
      columnButtons.push(colBtn);
    }
  }

  // Storage helpers (sessionStorage keeps separate tabs independent for local multi-tab play)
  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.roomCode && parsed.playerToken) {
        return parsed;
      }
    } catch {
      // Ignore storage failures
    }
    return null;
  }

  function saveSession(session) {
    currentSession = session;
    try {
      if (session) {
        sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
      } else {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore storage failures
    }
  }

  function loadMuteState() {
    try {
      return localStorage.getItem(MUTE_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  }

  function saveMuteState(value) {
    muted = value;
    try {
      localStorage.setItem(MUTE_STORAGE_KEY, String(value));
    } catch {
      // Ignore storage failures
    }
    updateSoundUi();
  }

  function updateSoundUi() {
    soundToggleBtn.setAttribute('aria-pressed', String(muted));
    soundIcon.textContent = muted ? '🔇' : '🔊';
  }

  // Lightweight Web Audio synthesizer (zero external audio files)
  function playTone(kind) {
    if (muted) return;
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      if (!audioCtx) {
        audioCtx = new AudioCtor();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }

      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);

      if (kind === 'drop') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(340, now);
        osc.frequency.exponentialRampToValueAtTime(160, now + 0.11);
        gain.gain.setValueAtTime(0.08, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
        osc.start(now);
        osc.stop(now + 0.13);
      } else if (kind === 'win') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(440, now);
        osc.frequency.setValueAtTime(554.37, now + 0.09);
        osc.frequency.setValueAtTime(659.25, now + 0.18);
        gain.gain.setValueAtTime(0.09, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.42);
        osc.start(now);
        osc.stop(now + 0.43);
      } else if (kind === 'join') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(520, now);
        osc.frequency.setValueAtTime(660, now + 0.08);
        gain.gain.setValueAtTime(0.06, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
        osc.start(now);
        osc.stop(now + 0.23);
      }
    } catch {
      // Ignore audio errors on restricted devices
    }
  }

  function showToast(message, isError = false) {
    const el = document.createElement('div');
    el.className = `toast${isError ? ' toast-error' : ''}`;
    el.textContent = message;
    toastContainer.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3200);
  }

  function setLobbyError(message) {
    if (!message) {
      lobbyError.textContent = '';
      lobbyError.classList.add('hidden');
      return;
    }
    lobbyError.textContent = message;
    lobbyError.classList.remove('hidden');
  }

  function updateSocketBadge(state) {
    socketBadge.classList.remove('status-live', 'status-connecting', 'status-offline');
    if (state === 'live') {
      socketBadge.classList.add('status-live');
      socketBadgeText.textContent = 'Live';
    } else if (state === 'offline') {
      socketBadge.classList.add('status-offline');
      socketBadgeText.textContent = 'Reconnecting...';
    } else {
      socketBadge.classList.add('status-connecting');
      socketBadgeText.textContent = 'Connecting';
    }
  }

  function getWsUrl() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws`;
  }

  function connectWebSocket() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    updateSocketBadge(reconnectAttempts > 0 ? 'offline' : 'connecting');
    const socket = new WebSocket(getWsUrl());
    ws = socket;

    socket.addEventListener('open', () => {
      if (ws !== socket) return;
      wsConnected = true;
      const wasReconnect = reconnectAttempts > 0;
      reconnectAttempts = 0;
      updateSocketBadge('live');

      // Re-authenticate active room session automatically if we have one
      if (currentSession && currentSession.roomCode && currentSession.playerToken) {
        socket.send(
          JSON.stringify({
            type: 'reconnect',
            roomCode: currentSession.roomCode,
            playerToken: currentSession.playerToken
          })
        );
      } else if (wasReconnect) {
        showToast('Reconnected to server.');
      }

      // Flush any queued user actions
      while (pendingQueue.length > 0 && socket.readyState === WebSocket.OPEN) {
        const msg = pendingQueue.shift();
        socket.send(JSON.stringify(msg));
      }
    });

    socket.addEventListener('message', (event) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      handleServerMessage(msg);
    });

    socket.addEventListener('close', () => {
      if (ws !== socket) return;
      wsConnected = false;
      updateSocketBadge('offline');
      scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // Close event handles retry cleanly
    });
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(500 * Math.pow(1.6, reconnectAttempts), 5000);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWebSocket();
    }, delay);
  }

  function sendWs(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    pendingQueue.push(payload);
    connectWebSocket();
    return false;
  }

  function normalizeCodeInput(value) {
    return String(value || '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 6);
  }

  function syncUrlRoomParam(roomCode) {
    try {
      const url = new URL(window.location.href);
      if (roomCode) {
        url.searchParams.set('room', roomCode);
      } else {
        url.searchParams.delete('room');
      }
      window.history.replaceState({}, '', url.toString());
    } catch {
      // Ignore history restrictions
    }
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'welcome':
        break;

      case 'session_created':
      case 'session_joined': {
        setLobbyError('');
        saveSession({
          roomCode: msg.roomCode,
          seat: msg.seat,
          playerToken: msg.playerToken
        });
        syncUrlRoomParam(msg.roomCode);
        prevBoard = null;
        roomState = msg.state;
        renderGameView();
        if (msg.type === 'session_joined') {
          playTone('join');
          showToast(`Joined room ${msg.roomCode}!`);
        } else {
          showToast(`Room ${msg.roomCode} created!`);
        }
        break;
      }

      case 'session_reconnected': {
        setLobbyError('');
        prevBoard = null;
        roomState = msg.state;
        renderGameView();
        showToast(`Reconnected to room ${msg.roomCode}.`);
        break;
      }

      case 'room_state': {
        const previousStatus = roomState ? roomState.status : null;
        roomState = msg.state;
        renderGameView();

        if (msg.event === 'player_joined') {
          playTone('join');
          showToast(msg.message || 'Opponent joined!');
        } else if (msg.event === 'game_won') {
          playTone('win');
        } else if (msg.event === 'move_made' || msg.event === 'game_drawn') {
          playTone('drop');
        } else if (msg.event === 'player_disconnected') {
          showToast(msg.message || 'Opponent disconnected.', true);
        } else if (msg.event === 'player_reconnected') {
          showToast(msg.message || 'Opponent reconnected!');
        } else if (msg.event === 'opponent_left') {
          showToast(msg.message || 'Opponent left the room.', true);
        } else if (msg.event === 'rematch_started' && previousStatus === 'finished') {
          playTone('join');
          showToast(msg.message || 'Rematch started!');
        }
        break;
      }

      case 'left_room': {
        resetToLobby();
        break;
      }

      case 'error': {
        if (
          msg.action === 'reconnect' &&
          (msg.code === 'ROOM_NOT_FOUND' ||
            msg.code === 'INVALID_TOKEN' ||
            msg.code === 'PLAYER_LEFT' ||
            msg.code === 'INVALID_ROOM_CODE')
        ) {
          saveSession(null);
          roomState = null;
          prevBoard = null;
          showLobbyView();
          setLobbyError(msg.error || 'Previous session expired.');
          return;
        }

        if (msg.action === 'join_room' || msg.action === 'create_room') {
          setLobbyError(msg.error || 'Unable to enter room.');
          createRoomBtn.disabled = false;
          joinRoomBtn.disabled = false;
          return;
        }

        showToast(msg.error || 'Action rejected by server.', true);
        break;
      }

      default:
        break;
    }
  }

  function showLobbyView() {
    gameView.classList.add('hidden');
    lobbyView.classList.remove('hidden');
    createRoomBtn.disabled = false;
    joinRoomBtn.disabled = false;
  }

  function resetToLobby() {
    saveSession(null);
    roomState = null;
    prevBoard = null;
    syncUrlRoomParam(null);
    setLobbyError('');
    showLobbyView();
  }

  function findDropRow(board, col) {
    for (let r = ROWS - 1; r >= 0; r -= 1) {
      if (board[r][col] === 0) return r;
    }
    return -1;
  }

  function isWinningCell(winningCells, r, c) {
    if (!Array.isArray(winningCells)) return false;
    return winningCells.some(([wr, wc]) => wr === r && wc === c);
  }

  function updatePlayerCard(seat, player, state) {
    const isSeat1 = seat === 1;
    const card = isSeat1 ? playerCard1 : playerCard2;
    const nameEl = isSeat1 ? p1Name : p2Name;
    const youEl = isSeat1 ? p1YouTag : p2YouTag;
    const statusEl = isSeat1 ? p1Status : p2Status;
    const winsEl = isSeat1 ? p1Wins : p2Wins;
    const turnEl = isSeat1 ? p1TurnTag : p2TurnTag;

    card.classList.remove('active-turn-1', 'active-turn-2', 'winner-card');
    statusEl.classList.remove('conn-online', 'conn-disconnected', 'conn-left', 'conn-waiting');

    if (!player) {
      nameEl.textContent = 'Waiting for player...';
      youEl.classList.add('hidden');
      statusEl.textContent = 'Open Seat';
      statusEl.classList.add('conn-waiting');
      winsEl.textContent = 'Wins: 0';
      turnEl.classList.add('hidden');
      return;
    }

    nameEl.textContent = player.name;
    youEl.classList.toggle('hidden', state.viewerSeat !== seat);
    winsEl.textContent = `Wins: ${player.wins}`;

    if (player.left) {
      statusEl.textContent = 'Left';
      statusEl.classList.add('conn-left');
    } else if (player.connected) {
      statusEl.textContent = 'Online';
      statusEl.classList.add('conn-online');
    } else {
      statusEl.textContent = 'Disconnected';
      statusEl.classList.add('conn-disconnected');
    }

    const isTurn = state.status === 'playing' && state.currentTurn === seat;
    turnEl.classList.toggle('hidden', !isTurn);
    if (isTurn) {
      card.classList.add(isSeat1 ? 'active-turn-1' : 'active-turn-2');
    }
    if (state.status === 'finished' && state.winnerSeat === seat) {
      card.classList.add('winner-card');
    }
  }

  function renderMatchBanner(state) {
    const me = state.players[state.viewerSeat - 1];
    const oppSeat = state.viewerSeat === 1 ? 2 : 1;
    const opp = state.players[oppSeat - 1];

    matchBanner.classList.remove('banner-your-turn', 'banner-win', 'banner-warning', 'banner-closed');
    matchActions.classList.add('hidden');
    rematchBtn.classList.add('hidden');
    rematchBtn.classList.remove('btn-pulse');
    rematchBtn.disabled = false;
    backLobbyBtn.classList.add('hidden');

    if (state.status === 'waiting') {
      matchStatusText.textContent = 'Waiting for Player 2 to join...';
      matchSubtext.textContent = 'Share the room code or invite link above.';
      return;
    }

    if (state.status === 'closed') {
      matchBanner.classList.add('banner-closed');
      matchStatusText.textContent = `${opp ? opp.name : 'Opponent'} left the room`;
      matchSubtext.textContent = 'This match has ended. Return to the lobby to start a new room.';
      matchActions.classList.remove('hidden');
      backLobbyBtn.classList.remove('hidden');
      return;
    }

    if (state.status === 'finished') {
      matchActions.classList.remove('hidden');
      rematchBtn.classList.remove('hidden');
      backLobbyBtn.classList.remove('hidden');

      if (state.winnerSeat === state.viewerSeat) {
        matchBanner.classList.add('banner-win');
        matchStatusText.textContent = 'Victory! You connected four!';
      } else if (state.winnerSeat === oppSeat) {
        matchStatusText.textContent = `${opp ? opp.name : 'Opponent'} wins Game ${state.gameNumber}!`;
      } else {
        matchStatusText.textContent = `Draw! The board is full in Game ${state.gameNumber}.`;
      }

      if (opp && !opp.connected) {
        matchBanner.classList.add('banner-warning');
        matchSubtext.textContent = `${opp.name} is temporarily disconnected. Waiting for reconnection...`;
      } else if (me && me.rematchRequested) {
        matchSubtext.textContent = `Waiting for ${opp ? opp.name : 'opponent'} to accept rematch...`;
        rematchBtn.textContent = 'Rematch Requested';
        rematchBtn.disabled = true;
      } else if (opp && opp.rematchRequested) {
        matchSubtext.textContent = `${opp.name} wants a rematch! Next game flips who starts.`;
        rematchBtn.textContent = 'Accept Rematch';
        rematchBtn.classList.add('btn-pulse');
      } else {
        matchSubtext.textContent = 'Play again? Next game alternates the starting player.';
        rematchBtn.textContent = 'Rematch';
      }
      return;
    }

    // Playing state
    if (opp && !opp.connected) {
      matchBanner.classList.add('banner-warning');
      const turnNote =
        state.currentTurn === state.viewerSeat
          ? 'It is still your turn while waiting.'
          : `It is ${opp.name}'s turn once they reconnect.`;
      matchStatusText.textContent = `${opp.name} disconnected — waiting for reconnection...`;
      matchSubtext.textContent = turnNote;
      return;
    }

    if (state.currentTurn === state.viewerSeat) {
      matchBanner.classList.add('banner-your-turn');
      const starterNote =
        state.startingSeat === state.viewerSeat ? 'You started' : `${opp ? opp.name : 'Opponent'} started`;
      matchStatusText.textContent = 'Your Turn — Pick a column';
      matchSubtext.textContent = `Game ${state.gameNumber} • ${starterNote}`;
    } else {
      matchStatusText.textContent = `${opp ? opp.name : 'Opponent'}'s Turn`;
      matchSubtext.textContent = `Waiting for ${opp ? opp.name : 'opponent'} to drop a disc...`;
    }
  }

  function renderBoard(state) {
    const canAct =
      wsConnected &&
      state.status === 'playing' &&
      state.currentTurn === state.viewerSeat;

    for (let c = 0; c < COLS; c += 1) {
      const colBtn = columnButtons[c];
      const dropRow = findDropRow(state.board, c);
      const columnPlayable = canAct && dropRow !== -1;

      colBtn.classList.toggle('can-drop', columnPlayable);
      colBtn.classList.toggle('col-locked', !columnPlayable);
      colBtn.setAttribute('aria-disabled', String(!columnPlayable));

      const hoverDisc = colBtn.querySelector('.col-hover-disc');
      hoverDisc.classList.remove('seat-1', 'seat-2');
      if (columnPlayable) {
        hoverDisc.classList.add(`seat-${state.viewerSeat}`);
      }

      for (let r = 0; r < ROWS; r += 1) {
        const slot = cellNodes[r][c];
        const value = state.board[r][c];
        const prevValue = prevBoard ? prevBoard[r][c] : value;

        slot.classList.remove('landing-preview', 'last-move', 'winning-cell');
        if (columnPlayable && r === dropRow) {
          slot.classList.add('landing-preview');
        }
        if (state.lastMove && state.lastMove.row === r && state.lastMove.col === c) {
          slot.classList.add('last-move');
        }
        if (isWinningCell(state.winningCells, r, c)) {
          slot.classList.add('winning-cell');
        }

        const existingDisc = slot.firstElementChild;
        if (value === 0) {
          if (existingDisc) slot.innerHTML = '';
        } else {
          const expectedClass = `disc disc-seat-${value}`;
          if (!existingDisc || !existingDisc.classList.contains(`disc-seat-${value}`)) {
            slot.innerHTML = '';
            const disc = document.createElement('div');
            disc.className = expectedClass;
            if (prevBoard && prevValue === 0) {
              disc.classList.add('disc-dropping');
              disc.style.setProperty('--drop-rows', String(r + 1));
              disc.style.setProperty('--drop-duration', `${190 + r * 35}ms`);
            }
            slot.appendChild(disc);
          }
        }
      }
    }

    prevBoard = state.board.map((row) => row.slice());
  }

  function renderGameView() {
    if (!roomState) {
      showLobbyView();
      return;
    }

    lobbyView.classList.add('hidden');
    gameView.classList.remove('hidden');

    roomCodeDisplay.textContent = roomState.roomCode;
    waitingCodeLarge.textContent = roomState.roomCode;
    gameNumberBadge.textContent = `Game ${roomState.gameNumber}`;
    drawsBadge.textContent = `Draws: ${roomState.draws}`;

    waitingCard.classList.toggle('hidden', roomState.status !== 'waiting');

    updatePlayerCard(1, roomState.players[0], roomState);
    updatePlayerCard(2, roomState.players[1], roomState);
    renderMatchBanner(roomState);
    renderBoard(roomState);
  }

  // User Interaction Handlers
  function handleColumnClick(col) {
    if (!roomState || !currentSession) return;

    if (!wsConnected) {
      showToast('Reconnecting to server — please wait...', true);
      return;
    }
    if (roomState.status === 'waiting') {
      showToast('Wait for a second player to join first.', true);
      return;
    }
    if (roomState.status === 'finished') {
      showToast('Game ended. Request a rematch to play again!', true);
      return;
    }
    if (roomState.status === 'closed') {
      showToast('This room is closed.', true);
      return;
    }
    if (roomState.currentTurn !== roomState.viewerSeat) {
      showToast("It's your opponent's turn.", true);
      return;
    }
    if (findDropRow(roomState.board, col) === -1) {
      showToast(`Column ${col + 1} is full.`, true);
      return;
    }

    sendWs({
      type: 'make_move',
      roomCode: currentSession.roomCode,
      playerToken: currentSession.playerToken,
      col
    });
  }

  createRoomBtn.addEventListener('click', () => {
    setLobbyError('');
    createRoomBtn.disabled = true;
    sendWs({
      type: 'create_room',
      name: playerNameInput.value.trim()
    });
  });

  roomCodeInput.addEventListener('input', () => {
    const cleaned = normalizeCodeInput(roomCodeInput.value);
    if (roomCodeInput.value !== cleaned) {
      roomCodeInput.value = cleaned;
    }
  });

  joinRoomForm.addEventListener('submit', (event) => {
    event.preventDefault();
    setLobbyError('');
    const code = normalizeCodeInput(roomCodeInput.value);
    roomCodeInput.value = code;
    if (code.length !== 6) {
      setLobbyError('Enter a 6-character room code to join.');
      roomCodeInput.focus();
      return;
    }
    joinRoomBtn.disabled = true;
    sendWs({
      type: 'join_room',
      roomCode: code,
      name: playerNameInput.value.trim()
    });
  });

  rematchBtn.addEventListener('click', () => {
    if (!currentSession || !roomState || roomState.status !== 'finished') return;
    sendWs({
      type: 'request_rematch',
      roomCode: currentSession.roomCode,
      playerToken: currentSession.playerToken
    });
  });

  function leaveCurrentRoom() {
    if (!currentSession) {
      resetToLobby();
      return;
    }
    const { roomCode, playerToken } = currentSession;
    if (wsConnected) {
      sendWs({
        type: 'leave_room',
        roomCode,
        playerToken
      });
    } else {
      resetToLobby();
    }
  }

  leaveRoomBtn.addEventListener('click', leaveCurrentRoom);
  backLobbyBtn.addEventListener('click', leaveCurrentRoom);

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        showToast(successMsg);
        return;
      }
    } catch {
      // Fallback below
    }
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    try {
      document.execCommand('copy');
      showToast(successMsg);
    } catch {
      showToast('Copy failed — copy manually from the badge.', true);
    } finally {
      helper.remove();
    }
  }

  copyCodeBtn.addEventListener('click', () => {
    if (!roomState) return;
    copyText(roomState.roomCode, `Copied room code ${roomState.roomCode}`);
  });

  copyLinkBtn.addEventListener('click', () => {
    if (!roomState) return;
    const inviteUrl = `${window.location.origin}/?room=${encodeURIComponent(roomState.roomCode)}`;
    copyText(inviteUrl, 'Copied invite link!');
  });

  soundToggleBtn.addEventListener('click', () => {
    saveMuteState(!muted);
  });

  // Keyboard shortcuts (1-7) during active game
  document.addEventListener('keydown', (event) => {
    if (!roomState || roomState.status !== 'playing') return;
    const tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    const digit = Number(event.key);
    if (Number.isInteger(digit) && digit >= 1 && digit <= COLS) {
      handleColumnClick(digit - 1);
    }
  });

  // Initialize from URL query param (?room=XXXXXX) if joining via invite link
  function bootstrap() {
    initBoardDom();
    updateSoundUi();

    const params = new URLSearchParams(window.location.search);
    const urlRoom = normalizeCodeInput(params.get('room'));
    if (urlRoom) {
      roomCodeInput.value = urlRoom;
      // If user explicitly opened an invite link for a *different* room, don't hijack into an old session
      if (currentSession && currentSession.roomCode !== urlRoom) {
        saveSession(null);
      }
    }

    connectWebSocket();
  }

  bootstrap();
})();
