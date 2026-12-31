// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { download } from '../tools/download.mjs'

const { fetch } = globalThis
afterEach(() => void (globalThis.fetch = fetch))
/** Answers with one of [answers] after the other, and then always with the last. */
function serve(...answers) {
  let times = 0
  globalThis.fetch = async () => {
    const answer = answers[Math.min(times++, answers.length - 1)]
    if (answer instanceof Error) throw answer
    return new Response(answer, { status: answer ? 200 : 503 })
  }
  return () => times
}
const isRight = (bytes) => bytes.toString() === 'right'
const get = () => download('https://chess.test/a', isRight, 0)

test('gets over a server that fails for a moment', async () => {
  const times = serve(new TypeError('fetch failed'), '', 'right')
  assert.equal((await get()).toString(), 'right')
  assert.equal(times(), 3)
})
test('gives up on one that stays away, and never takes another file', async () => {
  const times = serve('')
  await assert.rejects(get(), /says 503/)
  assert.equal(times(), 3)
  serve('wrong')
  await assert.rejects(get(), /isn't the file that we know/)
})
