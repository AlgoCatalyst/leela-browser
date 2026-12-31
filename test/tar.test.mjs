// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'

import { archive, fileIn } from '../tools/tar.mjs'

const FILES = [
  ['leela/a.js', Buffer.from('a')],
  ['leela/empty', Buffer.alloc(0)],
  ['leela/b.bin', Buffer.alloc(513, 7)],
]
test('what goes into an archive comes out again', () => {
  const packed = archive(FILES)
  for (const [name, bytes] of FILES) assert.deepEqual(fileIn(packed, name), bytes)
  assert.throws(() => fileIn(packed, 'leela/c'), /isn't in the package/)
})
test('an archive has whole blocks and right checksums', () => {
  const tar = gunzipSync(archive(FILES))
  assert.equal(tar.length % 512, 0)
  const head = Buffer.from(tar.subarray(0, 512))
  const said = parseInt(head.toString('latin1', 148, 154), 8)
  head.fill(' ', 148, 156)
  assert.equal(said, head.reduce((a, b) => a + b, 0))
})
