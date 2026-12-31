// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { beforeEach, test } from 'node:test'
import { gzipSync } from 'node:zlib'

globalThis.location = { href: 'https://chess.test/leela/leela-worker.js' }
const require = createRequire(import.meta.url)
const PROGRAM = require.resolve('../src/leela-files.js')
const files = require(PROGRAM)

/** Stands in for a server that has these files. Some can break. */
const served = new Map()
const asked = []
let broken = () => undefined
globalThis.fetch = async (address) => {
  const file = address.split('/').at(-1)
  asked.push(file)
  return broken(file, asked.filter((each) => each === file).length) ?? new Response(served.get(file))
}
/** Stands in for what a browser keeps. */
let kept = new Map()
let isFull = false
const cache = {
  match: async (key) => kept.get(key)?.clone(),
  put: async (key, answer) => {
    if (isFull) throw new Error('QuotaExceededError')
    kept.set(key, answer)
  },
  keys: async () => [...kept.keys()].map((url) => ({ url })),
  delete: async ({ url }) => kept.delete(url),
}
globalThis.caches = { open: async () => cache, delete: async () => kept.clear() }
// Waiting before another try takes no time here.
const wait = globalThis.setTimeout
globalThis.setTimeout = (run, _ms, ...rest) => wait(run, 0, ...rest)

function serve(name, text) {
  const packed = gzipSync(text)
  served.set(name, packed)
  const sha256 = createHash('sha256').update(text).digest('hex')
  return { file: name, sent: packed.length, bytes: Buffer.byteLength(text), sha256 }
}
const LIST = [serve('a.packed', 'the first'), serve('b.packed', 'the second'), serve('c.packed', 'c')]
const ALL = LIST.reduce((sum, { sent }) => sum + sent, 0)
const textsOf = async (blobs) => Promise.all(blobs.map((blob) => blob.text()))

beforeEach(() => {
  asked.length = 0
  kept = new Map()
  isFull = false
  broken = () => undefined
})

test('brings all files unpacked and in order, and counts what comes over the line', async () => {
  const told = []
  const blobs = await files.bringAll(LIST, (bytes) => told.push(bytes))
  assert.deepEqual(await textsOf(blobs), ['the first', 'the second', 'c'])
  assert.equal(told.at(-1), ALL)
  assert.deepEqual(told, [...told].sort((a, b) => a - b))
})
test('loads nothing twice', async () => {
  assert.deepEqual(await files.missing(LIST), LIST)
  await files.bringAll(LIST.slice(0, 1), () => {})
  assert.deepEqual(await files.missing(LIST), LIST.slice(1))
  await files.bringAll(LIST, () => {})
  assert.deepEqual(await files.missing(LIST), [])
  asked.length = 0
  let last
  assert.deepEqual(await textsOf(await files.bringAll(LIST, (bytes) => (last = bytes))), ['the first', 'the second', 'c'])
  assert.deepEqual([asked, last], [[], ALL])
})
test('goes on with what is missing after a download broke off', async () => {
  broken = (file) => (file === 'b.packed' ? new Response('', { status: 503 }) : undefined)
  await assert.rejects(files.bringAll(LIST, () => {}), /b\.packed answered 503/)
  while (kept.size < 2) await new Promise((done) => setTimeout(done))
  broken = () => undefined
  asked.length = 0
  await files.bringAll(LIST, () => {})
  assert.deepEqual(asked, ['b.packed'])
})
test('tries again when a file comes cut off', async () => {
  broken = (file, time) => (file === 'a.packed' && time < 3 ? new Response(served.get(file).subarray(0, 9)) : undefined)
  assert.equal((await textsOf(await files.bringAll(LIST, () => {})))[0], 'the first')
  assert.equal(asked.filter((file) => file === 'a.packed').length, 3)
})
test('never uses or keeps a file that is not the expected one', async () => {
  broken = () => new Response(gzipSync('the fjrst'))
  await assert.rejects(files.bringAll([LIST[0]], () => {}), /not the expected file/)
  assert.equal(asked.length, 3)
  broken = () => new Response(gzipSync('the first and more of it than anybody expects'))
  await assert.rejects(files.bringAll([LIST[0]], () => {}), /not whole/)
  assert.equal(kept.size, 0)
})
test('takes a file that was packed in another way', async () => {
  broken = () => new Response(gzipSync('the first', { level: 0 }))
  assert.deepEqual(await textsOf(await files.bringAll([LIST[0]], () => {})), ['the first'])
})
test('loads a file again if the one on the device is broken', async () => {
  await files.bringAll(LIST, () => {})
  // The last one is as long as it should be, and still another file.
  for (const broken of ['?', gzipSync('the'), gzipSync('the fjrst')]) {
    for (const key of kept.keys()) kept.set(key, new Response(broken))
    assert.deepEqual(await textsOf(await files.bringAll(LIST, () => {})), ['the first', 'the second', 'c'])
  }
})
test('finds its files again when a new version lies in another folder', async () => {
  await files.bringAll(LIST, () => {})
  const { location } = globalThis
  globalThis.location = { href: 'https://chess.test/leela-3.0.0/leela-worker.js' }
  delete require.cache[PROGRAM]
  assert.deepEqual(await require(PROGRAM).missing(LIST), [])
  globalThis.location = location
})
test('works without room on the device, and without a place to keep things', async () => {
  isFull = true
  assert.equal((await files.bringAll(LIST, () => {})).length, 3)
  const { caches } = globalThis
  globalThis.caches = undefined
  assert.equal((await files.bringAll(LIST, () => {})).length, 3)
  assert.deepEqual(await files.missing(LIST), LIST)
  await files.writeNote('a', 'b')
  assert.equal(await files.readNote('a'), '')
  await files.forgetAll()
  globalThis.caches = caches
})
test('deletes what no network needs anymore', async () => {
  await files.bringAll(LIST, () => {})
  await files.forgetAllBut(LIST.slice(0, 1))
  assert.equal(kept.size, 1)
  assert.deepEqual(await files.missing(LIST), LIST.slice(1))
})
test('keeps a note until everything is forgotten', async () => {
  assert.equal(await files.readNote('a'), '')
  await files.writeNote('a', 'b')
  await files.bringAll(LIST, () => {})
  await files.forgetAllBut([])
  assert.equal(await files.readNote('a'), 'b')
  assert.deepEqual(await files.missing(LIST), LIST)
  await files.forgetAll()
  assert.equal(kept.size, 0)
})
