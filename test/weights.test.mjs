// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { toHalf, weightsFrom } from '../tools/weights.mjs'

/** An entry of a message. From field 16 on, its key needs two bytes. */
const entry = (field, bytes) => {
  const key = field * 8 + 2
  const head = key < 128 ? [key] : [128 + (key % 128), key >> 7]
  return Buffer.concat([Buffer.from([...head, bytes.length]), bytes])
}
const float = (field, number) => {
  const bytes = Buffer.alloc(5)
  bytes[0] = field * 8 + 5
  bytes.writeFloatLE(number, 1)
  return bytes
}
const layer = (least, greatest, ...numbers) => Buffer.concat([
  float(1, least), float(2, greatest),
  entry(3, Buffer.from(Uint16Array.from(numbers).buffer)),
])

test('rounds to half precision as everybody does', () => {
  const known = [
    [0, 0x0000], [-0, 0x8000], [1, 0x3c00], [-2, 0xc000], [65504, 0x7bff], [65520, 0x7c00],
    [2 ** -24, 0x0001], [2 ** -25, 0x0000], [1.5 * 2 ** -24, 0x0002], [2 ** -14, 0x0400],
    // Exactly between two: the even one.
    [1 + 2 ** -11, 0x3c00], [1 + 3 * 2 ** -11, 0x3c02],
  ]
  for (const [number, half] of known) assert.equal(toHalf(number), half, String(number))
})
test('agrees with Float16Array', { skip: typeof Float16Array === 'undefined' }, () => {
  const [half, bits] = [new Float16Array(1), new Uint16Array(1)]
  for (let i = 0; i < 1e5; i++) {
    const number = Math.fround((Math.random() - 0.5) * 2 ** (Math.random() * 45 - 28))
    half[0] = number
    bits.set(new Uint16Array(half.buffer))
    assert.equal(toHalf(number), bits[0], String(number))
  }
})
test('finds a layer by its path, spreads it out and swaps rows and columns', () => {
  const inside = Buffer.concat([
    entry(27, entry(1, layer(0, 1, 9))),
    entry(27, entry(1, layer(-1, 1, 0, 65535, 0, 65535, 65535, 65535))),
  ])
  const file = Buffer.concat([Buffer.from([8, 1]), entry(10, inside)])
  const half = (bytes) => [...new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2)]
  const [no, yes] = [0xbc00, 0x3c00]
  const plain = weightsFrom(file, [[[27, 1, 1, 0], 0, 4]], 16)
  assert.deepEqual(half(plain), [0, 0, no, yes, no, yes, yes, yes])
  const swapped = weightsFrom(file, [[[27, 1, 1, 0], 2, 0]], 12)
  assert.deepEqual(half(swapped), [no, no, yes, yes, yes, yes])
  assert.throws(() => weightsFrom(file, [[[27, 2, 1, 0], 0, 0]], 12), /nothing at 27/)
})
