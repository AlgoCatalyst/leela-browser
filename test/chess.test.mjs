// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const chess = createRequire(import.meta.url)('../src/leela-chess.js')
const boardOf = (fen) => chess.fromFen(fen.split(' '))

// https://www.chessprogramming.org/Perft_Results
const COUNTS = [
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 3, 8902],
  ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', 3, 97862],
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', 4, 43238],
  ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', 3, 9467],
  ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', 3, 62379],
]
test('the rules find as many positions as everybody else', () => {
  for (const [fen, depth, nodes] of COUNTS) assert.equal(chess.perft(boardOf(fen), depth), nodes)
})

test('a game ends by mate, stalemate, too few pieces or fifty moves', () => {
  const statusOf = (fen) => chess.status(boardOf(fen), chess.legalMoves(boardOf(fen)))
  assert.equal(statusOf('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1'), 'mate')
  assert.equal(statusOf('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'), 'stalemate')
  assert.equal(statusOf('7k/8/6K1/8/8/8/8/6B1 b - - 0 1'), 'insufficient')
  assert.equal(statusOf('7k/8/6K1/8/8/8/8/6R1 b - - 100 90'), 'fifty')
  assert.equal(statusOf('7k/8/6K1/8/8/8/8/6R1 b - - 99 90'), null)
})
