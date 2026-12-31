// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const chess = require('../src/leela-chess.js')
const { search } = require('../src/leela-search.js')

const START = chess.START_FIELDS.join(' ')
const WORTH = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 }
/** Stands in for a network: it counts the pieces and likes all moves alike. */
function counting() {
  const sizes = []
  const evaluate = async (requests) => {
    sizes.push(requests.length)
    return requests.map(({ history, moves }) => {
      const board = history.at(-1)
      let more = 0
      for (const p of board.squares) {
        if (p) more += (p === p.toUpperCase()) === board.white ? WORTH[p.toLowerCase()] : -WORTH[p.toLowerCase()]
      }
      const win = 1 / (1 + Math.exp(-more / 3))
      return { logits: moves.map(() => 0), wdl: [win * 0.8, 0.2, (1 - win) * 0.8], left: 60 }
    })
  }
  return { sizes, evaluate }
}
function look(fen, options, more) {
  const { sizes, evaluate } = counting()
  const history = [chess.fromFen(fen.split(' '))]
  return search({ history, evaluate, options, ...more }).then((last) => ({ ...last, sizes }))
}
const sum = (all) => all.reduce((a, b) => a + b, 0)

test('looks at as many positions as it was asked to', async () => {
  const { nodes, lines, sizes } = await look(START, { nodes: 400, lines: 20 })
  assert.equal(nodes, 400)
  assert.equal(sum(sizes), 400)
  assert.equal(sum(lines.map(({ visits }) => visits)), 399)
  assert.equal(lines.length, 20)
})
test('softens what the network likes, by the temperature of lc0', async () => {
  const evaluate = async ([{ moves }]) => [
    { logits: moves.map((_, i) => (i === 0 ? 2 : 0)), wdl: [0.4, 0.4, 0.2], left: 90 },
  ]
  const history = [chess.fromFen(chess.START_FIELDS)]
  const { lines } = await search({ history, evaluate, options: { nodes: 1, lines: 2 } })
  assert.ok(Math.abs(lines[0].prior / lines[1].prior - Math.exp(2 / 1.359)) < 1e-9)
})
test('spreads its looks as before', async () => {
  // Every constant of the search has a part in these numbers. Whoever changes one on purpose lets
  // the old and the new program play against each other, and then writes down the new numbers.
  const { evaluate } = counting()
  const tilted = async (requests) => (await evaluate(requests)).map((each, i) => (
    { ...each, logits: requests[i].moves.map(([from, to]) => ((from * 7 + to * 3) % 11) / 4) }
  ))
  const visitsOf = async (fen, options, rootMoves) => {
    const history = [chess.fromFen(fen.split(' '))]
    const { lines } = await search({
      ...{ history, rootMoves, evaluate: tilted },
      options: { ...options, batchMs: Infinity },
    })
    return lines.map(({ moves, visits }) => `${moves[0]} ${visits}`)
  }
  const middle = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1'
  assert.deepEqual(await visitsOf(middle, { nodes: 300, lines: 6, batch: 1 }), ['e2a6 80', 'f3f6 56', 'e5d7 9', 'e5f7 9', 'f3h3 8', 'e5g6 8'])
  // With two moves the walks of one round meet, and with two kings positions come again.
  assert.deepEqual(await visitsOf(START, { nodes: 1500, lines: 2 }, ['e2e4', 'd2d4']), ['d2d4 818', 'e2e4 681'])
  assert.deepEqual(await visitsOf('8/8/4k3/8/4P3/4K3/8/8 w - - 0 1', { nodes: 1500, lines: 6 }), ['e3d3 383', 'e3d2 277', 'e3f4 239', 'e3f3 172', 'e4e5 133', 'e3f2 128'])
  assert.deepEqual(await visitsOf(START, { nodes: 1500, lines: 6 }), ['g2g3 189', 'h2h3 151', 'a2a4 106', 'b1c3 95', 'g1f3 95', 'b2b4 95'])
})
test('begins with single positions and never takes more at once than allowed', async () => {
  const { sizes } = await look(START, { nodes: 600, batch: 16 })
  assert.equal(sizes[0], 1)
  assert.ok(sizes[1] <= 4)
  assert.ok(Math.max(...sizes) > 4 && Math.max(...sizes) <= 16)
})
test('takes fewer at once on a slow device, so that it hears a stop and keeps its time', async () => {
  const { sizes, evaluate } = counting()
  const slowly = (requests) => {
    const until = performance.now() + requests.length
    while (performance.now() < until);
    return evaluate(requests)
  }
  const history = [chess.fromFen(chess.START_FIELDS)]
  await search({ history, evaluate: slowly, options: { nodes: 400, batchMs: 8 } })
  assert.ok(Math.max(...sizes) <= 8, `${Math.max(...sizes)} at once`)
})
test('takes what is there for the taking, and says how the game goes on', async () => {
  const { best, lines } = await look('4k3/8/8/3q4/4P3/8/8/4K3 w - - 0 1', { nodes: 300, lines: 2 })
  assert.equal(best, 'e4d5')
  assert.equal(lines[0].moves[0], 'e4d5')
  assert.ok(lines[0].moves.length > 1)
  assert.ok(lines[0].wdl[0] > lines[1].wdl[0])
})

test('sees mate and stops there', async () => {
  const { best, lines, nodes } = await look('6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', { nodes: 5000 })
  assert.equal(best, 'a1a8')
  assert.equal(lines[0].mate, 1)
  assert.ok(nodes < 5000)
})
test('counts the moves until a mate, for both sides', async () => {
  // Two rooks: 1. Rb7 and 2. Ra8 mate.
  const winning = await look('7k/8/1R6/R7/8/8/8/K7 w - - 0 1', { nodes: 20000 })
  assert.equal(winning.lines[0].mate, 2)
  assert.equal(winning.lines[0].moves.length, 3)
  const losing = await look('7k/1R6/8/R7/8/8/8/K7 b - - 0 1', { nodes: 20000 })
  assert.equal(losing.lines[0].mate, -1)
})
test('goes on after a mate if somebody wants to see more lines', async () => {
  const { lines } = await look('6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', { nodes: 300, lines: 3 })
  assert.equal(lines.length, 3)
  assert.deepEqual(lines.map(({ mate }) => mate), [1, 0, 0])
  // There's nothing left to find out about the mate.
  assert.ok(lines[0].visits < lines[1].visits)
})
test('mates as soon as it can, and is mated as late as it can', async () => {
  const winning = await look('7k/1R6/8/R7/8/8/8/K7 w - - 0 1', { nodes: 3000, lines: 6 })
  assert.deepEqual(winning.lines.map(({ mate }) => mate), [1, 2, 2, 2, 2, 2])
  // The bishop can hide the king for one move from some squares, and from others it can't.
  const losing = await look('7k/1R6/8/8/8/8/8/K1R1b3 b - - 0 1', { nodes: 20000, lines: 8 })
  assert.deepEqual(losing.lines.map(({ mate }) => mate), [-2, -2, -2, -2, -1, -1, -1, -1])
  const before = { rootMoves: ['c2c1'] }
  const { lines } = await look('7k/1R6/8/8/8/8/2R5/K3b3 w - - 0 1', { nodes: 20000 }, before)
  assert.equal(lines[0].mate, 3)
})
test('a third time is a draw, so a side that is behind goes for it', async () => {
  const moves = ['h8g8', 'h1g1', 'g8h8', 'g1h1', 'h8g8', 'h1g1', 'g8h8']
  const history = [chess.fromFen('7k/8/8/8/8/8/q7/7K b - - 0 1'.split(' '))]
  for (const uci of moves) history.push(chess.after(history.at(-1), uci))
  const { best, lines } = await search({ history, evaluate: counting().evaluate, options: { nodes: 400 } })
  assert.equal(best, 'g1h1')
  assert.deepEqual(lines[0].wdl, [0, 1, 0])
})

test('looks only at the moves it may choose from, and refuses others', async () => {
  const { lines } = await look(START, { nodes: 60, lines: 9 }, { rootMoves: ['e2e4', 'd2d4'] })
  assert.deepEqual(lines.map(({ moves: [first] }) => first).sort(), ['d2d4', 'e2e4'])
  await assert.rejects(look(START, { nodes: 60 }, { rootMoves: ['e2e5'] }), /not a legal move/)
})
test('one look gives the move that the network likes most', async () => {
  const evaluate = async ([{ moves }]) => [
    { logits: moves.map(([, to]) => (chess.nameOf(to) === 'd4' ? 2 : 0)), wdl: [0.4, 0.4, 0.2], left: 90 },
  ]
  const { best, lines } = await search({ history: [chess.fromFen(chess.START_FIELDS)], evaluate, options: { nodes: 1 } })
  assert.equal(best, 'd2d4')
  assert.deepEqual(lines[0].moves, ['d2d4'])
})
test('a finished game has no move, and one that ends by the rules still has one', async () => {
  assert.equal((await look('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1', { nodes: 9 })).best, null)
  assert.ok((await look('7k/8/6K1/8/8/8/8/6R1 w - - 100 90', { nodes: 9 })).best)
})
test('ends when told to, and when its time is over', async () => {
  let rounds = 0
  const stopped = await look(START, { nodes: 5000 }, { shouldStop: () => ++rounds > 3 })
  assert.ok(stopped.nodes > 1 && stopped.nodes < 5000)
  const { nodes } = await look(START, { nodes: 1e6, movetime: 50 })
  assert.ok(nodes > 1 && nodes < 1e6)
})
test('of two ways to win it prefers the shorter one', async () => {
  // The network calls everything won, and only its moves left differ.
  const evaluate = async (requests) => requests.map(({ history, moves }) => {
    const isWhite = history.at(-1).white
    const king = history.at(-1).squares.indexOf('K')
    return { logits: moves.map(() => 0), wdl: isWhite ? [0.99, 0.01, 0] : [0, 0.01, 0.99], left: king >> 3 ? 20 : 80 }
  })
  const history = [chess.fromFen('7k/8/8/8/8/8/R7/K7 w - - 0 1'.split(' '))]
  const options = { nodes: 400, lines: 20, batchMs: Infinity }
  const { lines } = await search({ history, evaluate, options })
  const visits = Object.fromEntries(lines.map((line) => [line.moves[0], line.visits]))
  assert.deepEqual([visits.a1b2, visits.a1b1, visits.a2a8], [35, 27, 24])
})
