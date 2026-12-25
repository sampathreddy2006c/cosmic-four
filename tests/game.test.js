'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ROWS,
  COLS,
  createEmptyBoard,
  applyMove,
  detectWin,
  isBoardFull
} = require('../src/game');

test('createEmptyBoard creates a 6x7 zeroed grid', () => {
  const board = createEmptyBoard();
  assert.equal(board.length, ROWS);
  assert.equal(board[0].length, COLS);
  for (const row of board) {
    assert.deepEqual(row, [0, 0, 0, 0, 0, 0, 0]);
  }
});

test('applyMove stacks discs via gravity and does not mutate input board', () => {
  const initial = createEmptyBoard();
  const r1 = applyMove(initial, 3, 1);
  assert.equal(r1.ok, true);
  assert.equal(r1.row, 5);
  assert.equal(r1.col, 3);
  assert.equal(r1.outcome.type, 'ongoing');
  assert.equal(initial[5][3], 0);

  const r2 = applyMove(r1.board, 3, 2);
  assert.equal(r2.ok, true);
  assert.equal(r2.row, 4);
  assert.equal(r2.board[5][3], 1);
  assert.equal(r2.board[4][3], 2);
});

test('applyMove rejects invalid columns, invalid seats, and full columns', () => {
  let board = createEmptyBoard();

  for (const badCol of [-1, 7, 1.5, '2', null, undefined, NaN]) {
    const res = applyMove(board, badCol, 1);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_COLUMN');
  }

  const badSeat = applyMove(board, 0, 3);
  assert.equal(badSeat.ok, false);
  assert.equal(badSeat.code, 'INVALID_SEAT');

  for (let i = 0; i < ROWS; i += 1) {
    const res = applyMove(board, 2, (i % 2) + 1);
    assert.equal(res.ok, true);
    board = res.board;
  }

  const fullCol = applyMove(board, 2, 1);
  assert.equal(fullCol.ok, false);
  assert.equal(fullCol.code, 'COLUMN_FULL');
});

test('detects horizontal, vertical, and both diagonal wins', () => {
  // Horizontal
  const hBoard = createEmptyBoard();
  hBoard[5][1] = 1;
  hBoard[5][2] = 1;
  hBoard[5][3] = 1;
  const hWin = applyMove(hBoard, 4, 1);
  assert.equal(hWin.outcome.type, 'win');
  assert.equal(hWin.outcome.winnerSeat, 1);
  assert.equal(hWin.outcome.winningCells.length, 4);

  // Vertical
  const vBoard = createEmptyBoard();
  vBoard[5][0] = 2;
  vBoard[4][0] = 2;
  vBoard[3][0] = 2;
  const vWin = applyMove(vBoard, 0, 2);
  assert.equal(vWin.outcome.type, 'win');
  assert.equal(vWin.outcome.winnerSeat, 2);
  assert.equal(vWin.outcome.winningCells.length, 4);

  // Diagonal down-right (\)
  const drBoard = createEmptyBoard();
  drBoard[2][1] = 1;
  drBoard[3][2] = 1;
  drBoard[4][3] = 1;
  drBoard[5][4] = 2; // support for col 4
  drBoard[4][4] = 0;
  // Put support in col 4 so dropping into col 4 lands at row 5? Let's test row 5 col 4 directly:
  const drBoard2 = createEmptyBoard();
  drBoard2[2][1] = 1;
  drBoard2[3][2] = 1;
  drBoard2[4][3] = 1;
  const drWin = applyMove(drBoard2, 4, 1);
  assert.equal(drWin.row, 5);
  assert.equal(drWin.outcome.type, 'win');
  assert.equal(drWin.outcome.winningCells.length, 4);

  // Diagonal up-right (/)
  const urBoard = createEmptyBoard();
  urBoard[5][0] = 2;
  urBoard[4][1] = 2;
  urBoard[3][2] = 2;
  // Fill col 3 up to row 3 so next drop lands at row 2
  urBoard[5][3] = 1;
  urBoard[4][3] = 1;
  urBoard[3][3] = 1;
  const urWin = applyMove(urBoard, 3, 2);
  assert.equal(urWin.row, 2);
  assert.equal(urWin.outcome.type, 'win');
  assert.equal(urWin.outcome.winningCells.length, 4);
});

test('detectWin includes all cells for 5-in-a-row', () => {
  const board = createEmptyBoard();
  board[5][0] = 1;
  board[5][1] = 1;
  board[5][3] = 1;
  board[5][4] = 1;
  const res = applyMove(board, 2, 1);
  assert.equal(res.outcome.type, 'win');
  assert.equal(res.outcome.winningCells.length, 5);
});

test('detects draw when all 42 cells are filled with no 4-in-a-row', () => {
  // Valid draw pattern (no 4 in a row horizontally, vertically, or diagonally)
  const almostFull = [
    [0, 1, 2, 1, 2, 1, 2],
    [1, 2, 1, 2, 1, 2, 1],
    [1, 2, 1, 2, 1, 2, 1],
    [2, 1, 2, 1, 2, 1, 2],
    [2, 1, 2, 1, 2, 1, 2],
    [1, 2, 1, 2, 1, 2, 1]
  ];
  assert.equal(detectWin(almostFull, 1).length, 0);
  assert.equal(detectWin(almostFull, 2).length, 0);
  assert.equal(isBoardFull(almostFull), false);

  const res = applyMove(almostFull, 0, 2);
  assert.equal(res.ok, true);
  assert.equal(res.row, 0);
  assert.equal(res.outcome.type, 'draw');
  assert.equal(isBoardFull(res.board), true);
});
