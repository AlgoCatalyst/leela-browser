// SPDX-License-Identifier: GPL-3.0-or-later
//
// Talks to the worker as a page does. The network and the graphics card are stand-ins, and so are the
// files, unless a server is named.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import vm from 'node:vm'
import { gzipSync } from 'node:zlib'

const read = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const [, VERSION] = /const VERSION = '(.+)'/.exec(read('leela-worker.js'))
const about = (file, sent) => ({ file, sent, bytes: sent, sha256: file })
const network = (name, sent) => ({
  name,
  graphs: { f16: about(`${name}.f16`, 1), f32: about(`${name}.f32`, 1) },
  weights: { file: `${name}.weights`, parts: [about(`${name}.0`, sent), about(`${name}.1`, sent)] },
})
const build = (name) => ({
  script: about(`${name}.js`, 1),
  module: about(`${name}.mjs`, 1),
  wasm: about(`${name}.wasm`, 2),
})
const LISTED = {
  networks: [network('t3-512', 100), network('t1-256', 10)],
  runtime: { builds: Object.fromEntries(['webgpu-jspi', 'webgpu', 'wasm'].map((n) => [n, build(n)])) },
}
/** Stands in for a graphics card that works, except for what [other] says. */
const device = (mapAsync = async () => {}) => ({
  createBuffer: () => ({ mapAsync }),
  ...{ queue: { writeBuffer() {} }, destroy() {} },
})
const card = (features = [], other = {}) => ({
  requestAdapter: async () => ({
    ...{ features: new Set(features), limits: {}, info: { vendor: 'acme' } },
    ...{ requestDevice: async () => device(), ...other },
  }),
})
const HALVES = ['shader-f16']

/** Likes every move alike, and says that it stands a little better. */
function answerTo(size) {
  const of = (each, numbers) => Array.from({ length: size }, () => numbers).flat().slice(0, size * each)
  return {
    '/output/policy': { data: new Float32Array(size * 1858) },
    '/output/wdl': { data: of(3, [0.4, 0.4, 0.2]) },
    '/output/mlh': { data: of(1, [80]) },
  }
}

/** Node 22 has no numbers in half precision, and the stand-in for the network doesn't mind. */
const Half = globalThis.Float16Array ?? Float32Array
/** An open channel would keep Node running. */
const channels = []
function Channel() {
  const channel = new MessageChannel()
  channels.push(channel)
  return channel
}
after(() => channels.forEach(({ port1 }) => port1.close()))

/** A server with all files, and a device that keeps them. [fails] says which answers do. */
function serverThat(fails) {
  const served = new Map()
  const asked = []
  const kept = new Map()
  const serve = ({ file }) => {
    served.set(file, gzipSync(file))
    const sha256 = createHash('sha256').update(file).digest('hex')
    return { file, sent: served.get(file).length, bytes: file.length, sha256 }
  }
  const list = JSON.stringify(LISTED, (_key, each) => (each?.sha256 ? serve(each) : each))
  const fetch = async (address) => {
    const file = address.split('/').at(-1)
    asked.push(file)
    if (file === 'files.json') return new Response(list)
    const time = asked.filter((each) => each === file).length
    return fails(file, time) ? new Response('', { status: 503 }) : new Response(served.get(file))
  }
  const cache = {
    match: async (key) => kept.get(key)?.clone(),
    put: async (key, answer) => void kept.set(key, answer),
    keys: async () => [...kept.keys()].map((url) => ({ url })),
    delete: async ({ url }) => kept.delete(url),
  }
  return { asked, fetch, caches: { open: async () => cache } }
}

/** [notes] is what stays on the device from one visit to the next. */
function open({
  gpu,
  server,
  createFails = () => false,
  notes = new Map(),
  browser = 'Browser/1',
  version = VERSION,
  wasm = WebAssembly,
} = {}) {
  const heard = []
  const brought = []
  const forgotten = []
  const waits = []
  const created = []
  /** The scripts of ONNX Runtime that have run, as Blobs. */
  const ran = []
  const blobs = new Map()
  class Address extends URL {
    static createObjectURL(blob) {
      blobs.set(`blob:${blobs.size}`, blob)
      return `blob:${blobs.size - 1}`
    }
  }
  const self = {
    ...{ performance, MessageChannel: Channel, URL: Address, Blob, WebAssembly: wasm, Float16Array: Half, console },
    ...{ crypto, Response, DecompressionStream, fetch: server?.fetch, caches: server?.caches },
    // Waiting before another try takes no time here.
    setTimeout: (run) => setTimeout(run),
    navigator: { gpu, userAgent: browser },
    ...{ GPUBufferUsage: { COPY_DST: 8, MAP_READ: 1 }, GPUMapMode: { READ: 1 } },
    location: { href: 'https://chess.test/leela/leela-worker.js' },
    postMessage: (line) => {
      heard.push(line)
      waits.splice(0).forEach((check) => check())
    },
    close: () => heard.push('closed'),
  }
  self.self = self
  self.importScripts = (...names) => names.forEach((name) => {
    if (name.startsWith('leela-')) return vm.runInContext(read(name), self)
    ran.push(blobs.get(name))
    self.ort = {
      env: { wasm: {}, webgpu: {} },
      Tensor: class {
        constructor(type, data, size) {
          Object.assign(this, { type, data, size })
        }
      },
      InferenceSession: {
        create: async (_graph, options) => {
          created.push(options)
          const module = blobs.get(self.ort.env.wasm.wasmPaths.mjs)
          assert.deepEqual([module.type, ran.at(-1).type], ['text/javascript', 'text/javascript'])
          assert.equal(await module.text(), (await ran.at(-1).text()).replace('.js', '.mjs'))
          if (createFails(options)) throw new Error('out of memory')
          return { run: async (input) => answerTo(input['/input/planes'].size[0]), release: async () => {} }
        },
      },
    }
  })
  vm.createContext(self)
  vm.runInContext(read('leela-worker.js').replace(`'${VERSION}'`, `'${version}'`), self)
  // Files are tested by themselves.
  if (!server) Object.assign(self.LeelaFiles, {
    listed: async () => LISTED,
    missing: async (list) => list.filter(({ file }) => !file.startsWith('t1-256')),
    forgetAllBut: async (list) => void forgotten.push(list.map(({ file }) => file)),
    forgetAll: async () => notes.clear(),
    readNote: async (name) => notes.get(name) ?? '',
    writeNote: async (name, text) => void notes.set(name, text),
    bringAll: async (list, onProgress) => {
      brought.push(...list.map(({ file }) => file))
      onProgress(list.reduce((sum, { sent }) => sum + sent, 0))
      return list.map(({ file }) => new Blob([file]))
    },
  })
  const say = (...lines) => lines.forEach((data) => self.onmessage({ data }))
  const until = async (begin) => {
    const from = heard.length
    for (;;) {
      const at = heard.findIndex((line, i) => i >= from && line.startsWith(begin))
      if (at >= 0) return heard.slice(from, at + 1)
      await new Promise((done) => waits.push(done))
    }
  }
  const ask = (begin, ...lines) => {
    const said = until(begin)
    say(...lines)
    return said
  }
  return { self, say, ask, heard, created, ran, brought, forgotten }
}

test('suggests the network that fits the device, and says how large each is', async () => {
  const strong = await open({ gpu: card(HALVES) }).ask('uciok', 'uci')
  assert.ok(strong.includes('option name Network type combo default t3-512 var t3-512 var t1-256'))
  assert.ok(strong.includes('info string runs webgpu'))
  // Of the small one only the runtime is missing here.
  assert.ok(strong.includes('info string network t3-512 loads 205 of 205'))
  assert.ok(strong.includes('info string network t1-256 loads 4 of 25'))
  const noCards = [
    undefined,
    { requestAdapter: async () => null },
    { requestAdapter: async () => Promise.reject(new Error('no')) },
    card(HALVES, { info: { isFallbackAdapter: true } }),
  ]
  for (const gpu of noCards) await isWeak(open({ gpu }))
})
async function isWeak({ ask }) {
  const weak = await ask('uciok', 'uci')
  assert.ok(weak.includes('option name Network type combo default t1-256 var t3-512 var t1-256'))
  assert.ok(weak.includes('info string runs wasm'))
}
test('finds out whether the card starts before it loads anything large', async () => {
  let destroyed = 0
  const lost = device(async () => Promise.reject(new Error('lost')))
  const requestDevices = [
    async () => Promise.reject(new Error('no device')),
    async () => ({ ...lost, destroy: () => void (destroyed += 1) }),
  ]
  for (const requestDevice of requestDevices) {
    const visit = open({ gpu: card(HALVES, { requestDevice }) })
    await isWeak(visit)
    assert.equal((await visit.ask('readyok', 'isready')).at(-2), 'info string uses t1-256 wasm f32')
    assert.ok(visit.brought.length && !visit.brought.some((file) => file.startsWith('t3-512')))
  }
  assert.equal(destroyed, 1)
})
test('asks the card for what ONNX Runtime will ask it for, and gives it back', async () => {
  let destroyed = 0
  let wanted
  const gpu = card(['shader-f16', 'texture-compression-bc'], {
    limits: { maxBufferSize: 7, maxTextureDimension1D: 8 },
    requestDevice: async (about) => {
      wanted = about
      return { ...device(), destroy: () => void (destroyed += 1) }
    },
  })
  await open({ gpu }).ask('uciok', 'uci')
  assert.deepEqual([...wanted.requiredFeatures], ['shader-f16'])
  assert.equal(wanted.requiredLimits.maxBufferSize, 7)
  assert.ok(!('maxTextureDimension1D' in wanted.requiredLimits))
  assert.equal(destroyed, 1)
})
test('calculates in half precision only on cards that can', async () => {
  const uses = async (gpu) => (await open({ gpu }).ask('readyok', 'isready')).at(-2)
  assert.equal(await uses(card(HALVES)), 'info string uses t3-512 webgpu f16')
  assert.equal(await uses(card()), 'info string uses t3-512 webgpu f32')
  assert.equal(await uses(undefined), 'info string uses t1-256 wasm f32')
})
test('keeps the files that this device needs, and no others', async () => {
  const { ask, forgotten } = open({ gpu: card(HALVES) })
  await ask('readyok', 'isready')
  const both = ['t3-512', 't1-256'].flatMap((name) => [`${name}.f16`, `${name}.0`, `${name}.1`])
  // Newer versions of Node have what the faster build needs.
  const kept = forgotten.flat().map((file) => file.replace('-jspi', ''))
  const runtime = ['webgpu.js', 'webgpu.mjs', 'webgpu.wasm']
  assert.deepEqual([...new Set(kept)].sort(), [...runtime, ...both].sort())
})

test('gives each build of the runtime the weights in one piece', async () => {
  // Out of a Blob, one start in thirty never ended on a graphics card.
  for (const [wasm, gpu, name] of [
    [{ Suspending: class {} }, card(HALVES), 't3-512'],
    [{}, card(HALVES), 't3-512'],
    [{}, undefined, 't1-256'],
  ]) {
    const { ask, created, ran } = open({ gpu, wasm })
    await ask('readyok', 'isready')
    assert.equal((await ran[0].text()).includes('jspi'), 'Suspending' in wasm)
    const [{ externalData: [{ path, data }] }] = created
    assert.equal(path, `${name}.weights`)
    assert.ok(ArrayBuffer.isView(data), `${await ran[0].text()} gets a ${data.constructor.name}`)
    assert.equal(new TextDecoder().decode(data), `${name}.0${name}.1`)
  }
})

const onTheCard = ({ executionProviders: [runs] }) => runs === 'webgpu'
test('goes on with the processor if a network is too much for the card, and remembers it', async () => {
  const notes = new Map()
  const visit = (other) => open({ gpu: card(HALVES), createFails: onTheCard, notes, ...other })
  const first = visit()
  const said = await first.ask('readyok', 'isready')
  assert.equal(said.at(-2), 'info string uses t1-256 wasm f32')
  assert.equal(await first.ran.at(-1).text(), 'wasm.js')
  assert.ok(first.brought.includes('t3-512.0'))

  const next = visit()
  await isWeak(next)
  await next.ask('readyok', 'isready')
  assert.ok(!next.brought.includes('t3-512.0'))
  // Another card, a new browser or a new version of this program may do better, and so may this one
  // once everything is forgotten.
  const others = [
    { gpu: card(HALVES, { info: { vendor: 'other' } }) },
    { browser: 'Browser/2' },
    { version: '99.0.0' },
  ]
  for (const other of others) {
    assert.ok((await visit(other).ask('uciok', 'uci')).includes('info string runs webgpu'))
  }
  await next.ask('info string forgotten', 'forget')
  assert.ok((await visit().ask('uciok', 'uci')).includes('info string runs webgpu'))
})
test('doesn’t blame the card for a server that fails', async () => {
  for (const isScript of [/^webgpu.*\.js$/, /^webgpu.*\.mjs$/]) {
    let failures = 3
    const server = serverThat((file, time) => isScript.test(file) && time <= failures)
    const visit = () => {
      server.asked.length = 0
      return open({ gpu: card(HALVES), server })
    }
    assert.match((await visit().ask('info string error', 'isready')).at(-1), /js answered 503/)
    assert.ok(!server.asked.some((file) => file.startsWith('t1-256')))
    // This time only for a moment.
    failures = 1
    assert.equal((await visit().ask('readyok', 'isready')).at(-2), 'info string uses t3-512 webgpu f16')
    assert.equal(server.asked.filter((file) => isScript.test(file)).length, 2)
    // From now on the runtime is on the device too.
    assert.equal((await visit().ask('readyok', 'isready')).at(-2), 'info string uses t3-512 webgpu f16')
    assert.deepEqual(server.asked, ['files.json'])
  }
})
test('doesn’t blame the card if the processor fails too', async () => {
  const notes = new Map()
  const { ask } = open({ gpu: card(HALVES), createFails: () => true, notes })
  assert.match((await ask('info string error', 'isready')).at(-1), /out of memory/)
  assert.equal(notes.size, 0)
  const { ask: again } = open({ createFails: () => true })
  assert.match((await again('info string error', 'isready')).at(-1), /out of memory/)
})

test('one look gives the shares of all moves, a line and a move', async () => {
  const { ask } = open()
  const said = await ask('bestmove', 'position startpos moves e2e4', 'go nodes 1')
  const [policy, info, best] = said.slice(-3)
  assert.equal(policy.split(' ').length, 3 + 20)
  assert.match(policy, / e7e5:0\.050000/)
  // As in lc0 0.32.1: 100 * (ln 4 - ln 1.5) / (ln 4 + ln 1.5)
  assert.match(info, /^info depth 1 seldepth 1 multipv 1 score cp 55 wdl 400 400 200 nodes 1 visits 0 nps \d+ time \d+ pv \w+$/)
  assert.match(best, /^bestmove [a-h][78][a-h][56]$/)
})
test('a report with several moves is one message, best move first', async () => {
  const { ask } = open()
  const said = await ask('bestmove', 'setoption name MultiPV value 3', 'position startpos', 'go nodes 90')
  const rows = said.at(-2).split('\n')
  assert.deepEqual(rows.map((row) => / multipv (\d)/.exec(row)[1]), ['1', '2', '3'])
  assert.match(rows[0], / nodes 90 /)
  assert.equal(said.at(-1), `bestmove ${/ pv (\w+)/.exec(rows[0])[1]}`)
})
test('says mate for the side to move', async () => {
  const { ask } = open()
  const said = await ask('bestmove', 'position fen 6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', 'go nodes 900')
  assert.match(said.at(-2), / score mate 1 .* pv a1a8$/)
  assert.equal(said.at(-1), 'bestmove a1a8')
  const over = await ask('bestmove', 'position fen 7k/6Q1/6K1/8/8/8/8/8 b - - 0 1', 'go nodes 9')
  assert.equal(over.at(-1), 'bestmove (none)')
})
test('stop ends only the search that runs', async () => {
  const { say, ask } = open()
  const looksOf = async (said) => Number(/ nodes (\d+) /.exec((await said).at(-2))[1])
  await ask('readyok', 'isready')
  say('stop')
  assert.equal(await looksOf(ask('bestmove', 'position startpos', 'go nodes 200')), 200)
  const long = ask('bestmove', 'go movetime 60000')
  setTimeout(() => say('stop'), 50)
  const looks = await looksOf(long)
  assert.ok(looks > 1 && looks < 20000, `stopped after ${looks}`)
  assert.equal(await looksOf(ask('bestmove', 'go nodes 200')), 200)
  // This one comes too late, because the answer is already on its way.
  say('stop')
  assert.equal(await looksOf(ask('bestmove', 'go nodes 200')), 200)
})
test('never grows a tree that would fill the memory, and shows at least one line', async () => {
  const { self, ask } = open()
  const { search } = self.LeelaSearch
  const asked = []
  self.LeelaSearch.search = (about) => {
    asked.push(about.options)
    return search({ ...about, options: { ...about.options, nodes: 2 } })
  }
  for (const go of ['go', 'go movetime 9', 'go nodes 99999999', 'go nodes 7']) await ask('bestmove', go)
  assert.deepEqual(asked.map(({ nodes }) => nodes), [50000, 50000, 50000, 7])
  await ask('bestmove', 'setoption name MultiPV value -3', 'go')
  assert.equal(asked.at(-1).lines, 1)
})
test('says what goes wrong and answers the next question', async () => {
  const { ask } = open()
  assert.match((await ask('info string error', 'go searchmoves e2e5')).at(-1), /not a legal move: e2e5/)
  assert.match((await ask('info string error', 'position startpos moves e5e6')).at(-1), /not a legal move: e5e6/)
  assert.match((await ask('info string error', 'setoption name Network value huge')).at(-1), /no network huge/)
  assert.ok(await ask('bestmove', 'position startpos', 'go nodes 1'))
})
test('refuses a position that is none, and a move that nobody may play', async () => {
  const { ask } = open()
  const BEGINNING = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
  const refused = async (line) => {
    const said = await ask('info string', line, 'go nodes 1')
    // The search that follows is about the position from before, so it has to come to its end first.
    await ask('uciok', 'uci')
    return said.at(-1)
  }
  for (const position of [
    'fen nonsense',
    'fen',
    '',
    'somewhere',
    'fen rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP w KQkq - 0 1',
    'fen rnbqkbnr/pppppppp/9/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    'fen rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNx w KQkq - 0 1',
    'fen 8/8/8/8/8/8/8/K7 w - - 0 1',
    'fen K1k4k/8/8/8/8/8/8/8 w - - 0 1',
    'fen 7k/8/6K1/8/8/8/8/6R1 x - - 0 1',
    'fen 7k/8/6K1/8/8/8/8/6R1',
    'fen 7k/8/6K1/8/8/8/8/6R1 w what - 0 1',
    'fen 7k/8/6K1/8/8/8/8/6R1 w - z9 0 1',
  ]) {
    assert.match(await refused(`position ${position}`), /^info string error not a position: /, position)
  }
  for (const [moves, move] of [
    ['e2e5', 'e2e5'],
    ['e2e4 e2e4', 'e2e4'],
    ['e5e6', 'e5e6'],
    ['e2e4 e7e5 e1e3', 'e1e3'],
    ['nonsense', 'nonsense'],
    // His king would stand in check.
    ['e2e4 f7f6 d1h5 a7a6', 'a7a6'],
  ]) {
    const why = `info string error not a legal move: ${move}`
    assert.equal(await refused(`position startpos moves ${moves}`), why)
    assert.equal(await refused(`position fen ${BEGINNING} moves ${moves}`), why)
  }
})
test('stays with the last good position after one that it refused', async () => {
  const { ask } = open()
  await ask('bestmove', 'position fen 6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', 'go nodes 1')
  const said = await ask('bestmove', 'position fen nonsense', 'go nodes 900')
  assert.equal(said.at(-1), 'bestmove a1a8')
})
test('takes castling, promotion, en passant and a position with four fields', async () => {
  const { ask } = open()
  for (const position of [
    'fen r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1 moves e1g1 e8c8',
    'fen r3k2r/8/8/8/8/8/8/R3K2R w KQkq - moves e1c1 e8g8',
    'fen 8/P6k/8/8/8/8/7K/8 w - - 0 1 moves a7a8n',
    'startpos moves e2e4 a7a6 e4e5 d7d5 e5d6',
  ]) {
    const said = await ask('bestmove', `position ${position}`, 'go nodes 1')
    assert.ok(!said.some((line) => line.includes('error')), said[0])
  }
})
test('changes the network when asked to', async () => {
  const { ask, created, ran } = open({ gpu: card(HALVES) })
  await ask('readyok', 'isready')
  await ask('readyok', 'setoption name Network value t1-256', 'isready')
  assert.deepEqual(created.map(({ externalData: [{ path }] }) => path), ['t3-512.weights', 't1-256.weights'])
  assert.equal(ran.length, 1)
})
