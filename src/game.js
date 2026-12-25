'use strict';

const ROWS = 6;
const COLS = 7;
const WIN_LENGTH = 4;

const DIRECTIONS = [
  [0, 1],  // Horizontal
  [1, 0],  // Vertical
  [1, 1],  // Diagonal down-right
  [-1, 1]  // Diagonal up-right
];

/**
 * Create an empty 6x7 Connect Four board filled with 0.
 * Row 0 is the top row; row 5 is the bottom row.
 * @returns {number[][]}
 */
function createEmptyBoard() {
  return Array.from({ length: ROWS }, () => Array(COLS).fill(0));
}

/**
 * Deep clone a 2D board array.
 * @param {number[][]} board
 * @returns {number[][]}
 */
function cloneBoard(board) {
  return board.map((row) => row.slice());
}

/**
 * Validate whether a column index is an integer within [0, COLS - 1].
 * @param {unknown} col
 * @returns {{ valid: boolean, col?: number, error?: string }}
 */
function validateColumn(col) {
  if (typeof col !== 'number' || !Number.isInteger(col)) {
    return { valid: false, error: 'Column must be an integer.' };
  }
  if (col < 0 || col >= COLS) {
    return { valid: false, error: `Column must be between 0 and ${COLS - 1}.` };
  }
  return { valid: true, col };
}

/**
 * Find the lowest unoccupied row index in the given column, or -1 if full.
 * @param {number[][]} board
 * @param {number} col
 * @returns {number}
 */
function findAvailableRow(board, col) {
  for (let r = ROWS - 1; r >= 0; r -= 1) {
    if (board[r][col] === 0) {
      return r;
    }
  }
  return -1;
}

/**
 * Detect all winning coordinates for a given player seat (1 or 2).
 * Collects every cell belonging to any run of 4 or more consecutive discs.
 * @param {number[][]} board
 * @param {number} seat
 * @returns {Array<[number, number]>}
 */
function detectWin(board, seat) {
  const winningSet = new Set();

  for (let r = 0; r < ROWS; r += 1) {
    for (let c = 0; c < COLS; c += 1) {
      if (board[r][c] !== seat) continue;

      for (const [dr, dc] of DIRECTIONS) {
        // Only start counting from the beginning of a run in this direction.
        const prevR = r - dr;
        const prevC = c - dc;
        if (
          prevR >= 0 &&
          prevR < ROWS &&
          prevC >= 0 &&
          prevC < COLS &&
          board[prevR][prevC] === seat
        ) {
          continue;
        }

        const run = [[r, c]];
        let nr = r + dr;
        let nc = c + dc;
        while (
          nr >= 0 &&
          nr < ROWS &&
          nc >= 0 &&
          nc < COLS &&
          board[nr][nc] === seat
        ) {
          run.push([nr, nc]);
          nr += dr;
          nc += dc;
        }

        if (run.length >= WIN_LENGTH) {
          for (const [wr, wc] of run) {
            winningSet.add(`${wr},${wc}`);
          }
        }
      }
    }
  }

  return Array.from(winningSet, (key) => {
    const [r, c] = key.split(',').map(Number);
    return [r, c];
  });
}

/**
 * Check whether every cell on the board is occupied.
 * Since discs drop from the bottom up, checking the top row is sufficient,
 * though checking all cells ensures safety against arbitrary test boards.
 * @param {number[][]} board
 * @returns {boolean}
 */
function isBoardFull(board) {
  for (let r = 0; r < ROWS; r += 1) {
    for (let c = 0; c < COLS; c += 1) {
      if (board[r][c] === 0) return false;
    }
  }
  return true;
}

/**
 * Attempt to drop a disc for `seat` into `col` on `board`.
 * Does not mutate the input board; returns a new board and outcome metadata.
 * @param {number[][]} board
 * @param {unknown} col
 * @param {number} seat
 * @returns {{
 *   ok: boolean,
 *   code?: string,
 *   error?: string,
 *   row?: number,
 *   col?: number,
 *   board?: number[][],
 *   outcome?: { type: 'win', winnerSeat: number, winningCells: Array<[number, number]> }
 *     | { type: 'draw' }
 *     | { type: 'ongoing' }
 * }}
 */
function applyMove(board, col, seat) {
  if (seat !== 1 && seat !== 2) {
    return { ok: false, code: 'INVALID_SEAT', error: 'Invalid player seat.' };
  }

  const colCheck = validateColumn(col);
  if (!colCheck.valid) {
    return { ok: false, code: 'INVALID_COLUMN', error: colCheck.error };
  }

  const row = findAvailableRow(board, colCheck.col);
  if (row === -1) {
    return {
      ok: false,
      code: 'COLUMN_FULL',
      error: `Column ${colCheck.col + 1} is already full.`
    };
  }

  const nextBoard = cloneBoard(board);
  nextBoard[row][colCheck.col] = seat;

  const winningCells = detectWin(nextBoard, seat);
  if (winningCells.length > 0) {
    return {
      ok: true,
      row,
      col: colCheck.col,
      board: nextBoard,
      outcome: {
        type: 'win',
        winnerSeat: seat,
        winningCells
      }
    };
  }

  if (isBoardFull(nextBoard)) {
    return {
      ok: true,
      row,
      col: colCheck.col,
      board: nextBoard,
      outcome: { type: 'draw' }
    };
  }

  return {
    ok: true,
    row,
    col: colCheck.col,
    board: nextBoard,
    outcome: { type: 'ongoing' }
  };
}

module.exports = {
  ROWS,
  COLS,
  WIN_LENGTH,
  createEmptyBoard,
  cloneBoard,
  validateColumn,
  findAvailableRow,
  detectWin,
  isBoardFull,
  applyMove
};
