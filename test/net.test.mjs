// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const chess = require('../src/leela-chess.js')
const net = require('../src/leela-net.js')

const START = chess.START_FIELDS.join(' ')
function historyOf(fen, ...moves) {
  const boards = [chess.fromFen(fen.split(' '))]
  for (const uci of moves) boards.push(chess.after(boards.at(-1), uci))
  return boards
}
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
function inputOf(history) {
  const data = new Float32Array(net.SIZE)
  net.encode(history, data)
  return data
}
function planesOf(history) {
  const data = inputOf(history)
  return (plane) => {
    const squares = [...data.subarray(plane * 64, plane * 64 + 64)]
    return squares.flatMap((x, sq) => (x ? [chess.nameOf(sq)] : []))
  }
}
const indexOf = (fen, uci) =>
  net.moveIndex([chess.square(uci.slice(0, 2)), chess.square(uci.slice(2, 4)), uci[4] ?? ''],
    chess.fromFen(fen.split(' ')))

/**
 * Positions of make_references.py, each with the SHA-256 (its first digits) of the input. Calculated
 * by a second program, written after encoder.cc of lc0 0.32.1.
 */
const SAMPLE = [
  ['startpos moves g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8 e2e4 c7c5 g1f3 d7d6 d2d4', '926f28343ca2b0f8'],
  ['r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R b KQkq - 4 8', 'a674924497362bdf'],
  ['r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R w KQkq - 4 8 moves a1b1 a8b8', 'b01a6025215b5f4a'],
  ['1n1n3k/PPP5/8/8/8/8/5ppp/K1N1N3 w - - 0 1', '9d142b4296277a88'],
  ['8/P6k/8/8/8/8/7K/8 w - - 0 1 moves h2g3 h7g6', '7e9e45f5e048a785'],
  ['rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3', '179988b1b3bdd880'],
  ['rnbqkbnr/ppp1pppp/8/8/3pP3/5N2/PPPP1PPP/RNBQKB1R b KQkq e3 0 3', '877f244e19873705'],
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1 moves e2e4', '71451673f00920c4'],
  ['8/5k2/8/8/8/3Q4/8/K7 w - - 97 120', '0b04e2333a5ab37a'],
  ['r1b1k1nr/p2p2p1/3b3p/1ppPpp2/Pn5R/2P1BPP1/1P1NP1P1/R1Q1KBN1 b Q - 3 14 moves e8e7 e3f2 c5c4 h4c4 e5e4 a1a3', '70fa379fca8cd6bd'],
]
test('a network sees each position as lc0 shows it', () => {
  for (const [position, input] of SAMPLE) {
    const [fen, moves] = position.replace('startpos', START).split(' moves ')
    const history = historyOf(fen, ...(moves?.split(' ') ?? []))
    assert.equal(sha256(new Uint8Array(inputOf(history).buffer)).slice(0, 16), input, position)
  }
})
test('the 1858 moves are those of lc0, in the same order', () => {
  const empty = chess.fromFen('8/8/8/8/8/8/8/8 w - - 0 1'.split(' '))
  const names = []
  for (let from = 0; from < 64; from++) {
    for (let to = 0; to < 64; to++) {
      for (const promotion of ['', 'q', 'r', 'b']) {
        try {
          names[net.moveIndex([from, to, promotion], empty)] = chess.nameOf(from) + chess.nameOf(to) + promotion
        } catch {
          // No piece can go there.
        }
      }
    }
  }
  assert.deepEqual([names.length, names[0], names.at(-1)], [1858, 'a1b1', 'h7h8b'])
  // Of kMoveStrs in encoder.cc, with a space between them.
  assert.equal(sha256(names.join(' ')), 'c4c47aca96e213995c772d1aab24498e3ad9c91209d3467889f20fa1a10678dd')
})
test('every legal move has a place of its own', () => {
  const fens = [START, 'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1', '1n1n3k/PPP5/8/8/8/8/5ppp/K1N1N3 b - - 0 1']
  for (const fen of fens) {
    const board = chess.fromFen(fen.split(' '))
    const places = chess.legalMoves(board).map((move) => net.moveIndex(move, board))
    assert.equal(new Set(places).size, places.length)
  }
})
test('Black’s moves are numbered as White’s with the board turned over', () => {
  assert.equal(indexOf(START.replace(' w ', ' b '), 'g8f6'), indexOf(START, 'g1f3'))
})
test('castling is the king taking his rook, and a knight is the usual promotion', () => {
  const castles = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1'
  assert.equal(indexOf(castles, 'e1g1'), indexOf('8/8/8/8/8/8/8/R3Q2R w - - 0 1', 'e1h1'))
  const promotes = '8/P7/8/8/8/8/8/K1k5 w - - 0 1'
  assert.equal(indexOf(promotes, 'a7a8n'), indexOf('8/Q7/8/8/8/8/8/K1k5 w - - 0 1', 'a7a8'))
  assert.deepEqual(['a7a8q', 'a7a8r', 'a7a8b'].map((uci) => indexOf(promotes, uci)), [1792, 1793, 1794])
})

test('each of several positions gets its own answer', () => {
  const requests = [['e2e4'], ['e2e4', 'c7c5']].map((moves) => {
    const history = historyOf(START, ...moves)
    return { history, moves: chess.legalMoves(history.at(-1)).slice(0, 2) }
  })
  const policy = Float32Array.from({ length: 2 * net.MOVES }, (_, i) => i)
  const said = net.outputFor(requests, { policy, wdl: [1, 2, 3, 4, 5, 6], left: [7, 8] })
  assert.deepEqual(said.map(({ wdl, left }) => [wdl, left]), [[[1, 2, 3], 7], [[4, 5, 6], 8]])
  said.forEach(({ logits }, i) => {
    const { history, moves } = requests[i]
    assert.deepEqual(logits, moves.map((move) => i * net.MOVES + net.moveIndex(move, history.at(-1))))
  })
})

test('the first position of a game has no past', () => {
  const plane = planesOf(historyOf(START))
  assert.deepEqual(plane(0), ['a2', 'b2', 'c2', 'd2', 'e2', 'f2', 'g2', 'h2'])
  assert.deepEqual(plane(13), [])
  for (const right of [104, 105, 106, 107, 111]) assert.equal(plane(right).length, 64)
  for (const none of [12, 108, 109, 110]) assert.equal(plane(none).length, 0)
})
test('the rights to castle come in the order of lc0: mine first, and the queen’s side first', () => {
  const rightsOf = (rights) => {
    const plane = planesOf(historyOf(`r3k2r/8/8/8/8/8/8/R3K2R ${rights} - 0 1`))
    return [104, 105, 106, 107].filter((each) => plane(each).length === 64)
  }
  const inOrder = { 'w Q': 104, 'w K': 105, 'w q': 106, 'w k': 107, 'b q': 104, 'b k': 105, 'b Q': 106, 'b K': 107 }
  for (const [rights, plane] of Object.entries(inOrder)) assert.deepEqual(rightsOf(rights), [plane], rights)
})
test('the moves without a capture or a pawn are given as their number', () => {
  const at = (plane) => inputOf(historyOf('8/5k2/8/8/8/3Q4/8/K7 w - - 97 120'))[plane * 64 + 9]
  assert.deepEqual([109, 110, 111].map(at), [97, 0, 1])
})
test('the side to move is always at the bottom', () => {
  const plane = planesOf(historyOf(START, 'e2e4'))
  assert.deepEqual(plane(5), ['e1'])
  assert.ok(plane(6).includes('e5'))
  assert.ok(plane(13 + 6).includes('e7'))
  assert.equal(plane(108).length, 64)
})
test('a position that was there before is marked', () => {
  const shuffle = ['g1f3', 'g8f6', 'f3g1', 'f6g8']
  const plane = planesOf(historyOf(START, ...shuffle))
  assert.equal(plane(12).length, 64)
  assert.equal(plane(13 + 12).length, 0)
})
test('a position from the middle repeats itself as its past', () => {
  const plane = planesOf(historyOf('4k3/8/8/8/8/8/4P3/4K3 w - - 7 30'))
  assert.deepEqual(plane(7 * 13), ['e2'])
  assert.equal(plane(109).length, 64)
})
test('a pawn that may be taken en passant was at home before', () => {
  const plane = planesOf(historyOf('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1'))
  assert.deepEqual(plane(6), ['d5'])
  assert.deepEqual(plane(13 + 6), ['d7'])
  const black = planesOf(historyOf('4k3/8/8/8/3pP3/8/8/4K3 b - e3 0 1'))
  assert.deepEqual(black(6), ['e5'])
  assert.deepEqual(black(13 + 6), ['e7'])
})
