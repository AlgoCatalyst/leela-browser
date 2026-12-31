// SPDX-License-Identifier: GPL-3.0-or-later
//
// What a Leela Chess Zero network reads and says: 112 planes in, 1858 moves,
// win/draw/loss and the plies left out. By LorenChess (leela-uci 1.1.0, where it
// was a part of leela-worker.js). Changed in December 2026: a file of its own, a
// pawn that can be taken en passant in a position without a past, plies left.
//
// Plain script: in a worker it is loaded with importScripts and defines
// `LeelaNet`; under Node it is `require`d.
(function (root) {
  'use strict';

  const chess = typeof module !== 'undefined' && module.exports
    ? require('./leela-chess.js') : root.LeelaChess;

  const HISTORY = 8;
  const PLANES = 112;
  const SIZE = PLANES * 64;
  const MOVES = 1858;
  const KINDS = 'pnbrqk';

  // ---------------------------------------------------------------- the moves

  /**
   * The network's 1858 outputs: 1792 plain moves (queen lines and knight jumps)
   * by from-square, then to-square; then the queen, rook and bishop promotions of
   * a pawn on the 7th rank, in that order for each from-to pair. A knight
   * promotion uses the plain move's entry; castling is the king taking its own
   * rook. Black's moves are numbered as if the board were turned over.
   */
  const PLAIN = new Map();
  const PROMOTED = new Map();
  (function buildMoves() {
    const pairs = new Set();
    const lines = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    const jumps = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
    for (let from = 0; from < 64; from += 1) {
      const file = from % 8;
      const rank = from >> 3;
      const add = (f, r) => {
        const isOnBoard = f >= 0 && f < 8 && r >= 0 && r < 8;
        if (isOnBoard) pairs.add(from * 64 + r * 8 + f);
      };
      for (const [df, dr] of lines) {
        for (let k = 1; k < 8; k += 1) add(file + df * k, rank + dr * k);
      }
      for (const [df, dr] of jumps) add(file + df, rank + dr);
    }
    [...pairs].sort((a, b) => a - b).forEach((pair, i) => PLAIN.set(pair, i));
    if (PLAIN.size !== 1792) throw new Error('move table');
    let next = 1792;
    for (let file = 0; file < 8; file += 1) {
      for (const df of [-1, 0, 1]) {
        if (file + df < 0 || file + df > 7) continue;
        for (const p of 'qrb') {
          PROMOTED.set(`${48 + file}:${56 + file + df}:${p}`, next);
          next += 1;
        }
      }
    }
    if (next !== MOVES) throw new Error('promotion table');
  })();

  /** Where a move [from, to, promotion] sits among the 1858, for the side whose turn it is. */
  function moveIndex([from, to, promotion], board) {
    const kind = (board.squares[from] || '').toLowerCase();
    if (kind === 'k' && Math.abs((to % 8) - (from % 8)) === 2) {
      to = from - (from % 8) + (to % 8 === 6 ? 7 : 0);
    }
    if (!board.white) {
      from ^= 56;
      to ^= 56;
    }
    const index = promotion && promotion !== 'n'
      ? PROMOTED.get(`${from}:${to}:${promotion}`) : PLAIN.get(from * 64 + to);
    if (index === undefined) throw new Error(`no place for ${from}-${to}${promotion}`);
    return index;
  }

  // --------------------------------------------------------------- the position

  const isStart = (board) => {
    const start = chess.fromFen(chess.START_FIELDS);
    return board.white && board.castling === start.castling &&
      board.squares.every((p, i) => p === start.squares[i]);
  };
  const keyOf = (board) => board.key || (board.key = chess.keyOf(board));

  /**
   * Writes the 112 planes into [data] at [at]: for each of the last eight
   * positions, the mover's pieces then the other side's (pawn, knight, bishop,
   * rook, queen, king) and whether the position had occurred before; then the four
   * castling rights, "Black to move", the 50-move count, zeros, ones. Seen from
   * the side to move, ranks turned over for Black.
   */
  function encode(history, data, at = 0) {
    const now = history[history.length - 1];
    const flip = now.white ? 0 : 56;
    const fill = (plane, value) =>
      data.fill(value, at + plane * 64, at + (plane + 1) * 64);
    for (let step = 0; step < HISTORY; step += 1) {
      let i = history.length - 1 - step;
      // Before the first position there's nothing in a whole game. Otherwise the
      // first position is repeated.
      if (i < 0 && isStart(history[0])) break;
      const isPast = i < 0;
      i = Math.max(i, 0);
      const board = history[i];
      const base = step * 13;
      for (let sq = 0; sq < 64; sq += 1) {
        const piece = board.squares[sq];
        if (!piece) continue;
        const isMine = (piece === piece.toUpperCase()) === now.white;
        const plane = base + (isMine ? 0 : 6) + KINDS.indexOf(piece.toLowerCase());
        data[at + plane * 64 + (sq ^ flip)] = 1;
      }
      if (isPast && board.ep >= 0) {
        // The pawn that has just moved two squares was still at home before.
        const isMine = board.ep >> 3 === (now.white ? 2 : 5);
        const step1 = board.ep >> 3 === 2 ? -8 : 8;
        const plane = at + (base + (isMine ? 0 : 6)) * 64;
        data[plane + ((board.ep - step1) ^ flip)] = 0;
        data[plane + ((board.ep + step1) ^ flip)] = 1;
      }
      const isAgain = history.slice(0, i).some((before) => keyOf(before) === keyOf(board));
      if (isAgain) fill(base + 12, 1);
    }
    const rights = now.white ? ['Q', 'K', 'q', 'k'] : ['q', 'k', 'Q', 'K'];
    rights.forEach((right, i) => {
      if (now.castling.includes(right)) fill(104 + i, 1);
    });
    if (!now.white) fill(108, 1);
    fill(109, now.halfmove);
    fill(111, 1);
  }

  /** The input for [requests], each { history, moves }, as an array of the kind [Numbers]. */
  function inputFor(requests, Numbers) {
    const data = new Numbers(requests.length * SIZE);
    requests.forEach(({ history }, i) => encode(history, data, i * SIZE));
    return data;
  }

  /**
   * What the network says about each request: { logits (one per move), wdl, left
   * (plies until the end) }, for the side to move.
   */
  function outputFor(requests, { policy, wdl, left }) {
    return requests.map(({ history, moves }, i) => {
      const board = history[history.length - 1];
      return {
        logits: moves.map((move) => policy[i * MOVES + moveIndex(move, board)]),
        wdl: [wdl[i * 3], wdl[i * 3 + 1], wdl[i * 3 + 2]],
        left: left[i],
      };
    });
  }

  const api = { PLANES, SIZE, MOVES, moveIndex, encode, inputFor, outputFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LeelaNet = api;
})(typeof self !== 'undefined' ? self : this);
