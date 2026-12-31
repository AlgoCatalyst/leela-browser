// SPDX-License-Identifier: GPL-3.0-or-later
//
// Reads the weights out of an official network file of the Leela Chess Zero project
// (https://github.com/LeelaChessZero/lc0/blob/master/proto/net.proto).

/** Lists [field, kind, beginning, end] of each entry of a message. */
function* fields(data, at, end) {
  const number = () => {
    let value = 0
    for (let shift = 1; ; shift *= 128) {
      const byte = data[at++]
      value += (byte & 127) * shift
      if (byte < 128) return value
    }
  }
  while (at < end) {
    const key = number()
    const [field, kind] = [Math.floor(key / 8), key % 8]
    if (kind === 0) yield [field, kind, number(), 0]
    else {
      const size = kind === 2 ? number() : { 1: 8, 5: 4 }[kind]
      yield [field, kind, at, at + size]
      at += size
    }
  }
}

/** The beginning and end of what [path] leads to: a field, which one of them, a field, … */
function find(data, path) {
  let [from, to] = [0, data.length]
  for (let i = 0; i < path.length; i += 2) {
    let left = path[i + 1]
    let found
    for (const [field, kind, a, z] of fields(data, from, to)) {
      if (field === path[i] && kind === 2 && left-- === 0) {
        found = [a, z]
        break
      }
    }
    if (!found) throw new Error(`There's nothing at ${path.join('.')}.`)
    ;[from, to] = found
  }
  return [from, to]
}

const float = new Float32Array(1)
const bits = new Uint32Array(float.buffer)
/** A number as float16, rounded to the nearest, and to the even one of two that are as near. */
export function toHalf(number) {
  float[0] = number
  const [whole] = bits
  const sign = (whole >>> 16) & 0x8000
  const size = whole & 0x7fffffff
  if (size >= 0x477ff000) return sign | (size > 0x7f800000 ? 0x7e00 : 0x7c00)
  if (size < 0x38800000) return sign | roundEven(Math.abs(float[0]) * 2 ** 24)
  const more = size - 0x38000000
  const down = more >>> 13
  const rest = more & 0x1fff
  return sign | (down + (rest > 0x1000 || (rest === 0x1000 && down % 2 === 1) ? 1 : 0))
}
function roundEven(number) {
  const down = Math.floor(number)
  const rest = number - down
  return down + (rest > 0.5 || (rest === 0.5 && down % 2 === 1) ? 1 : 0)
}

/** In a network file, the weights are entry 10. */
const WEIGHTS = [10, 0]

/**
 * All weights as float16, each at its place. [list] has the path of each in the official file, its
 * number of rows if rows and columns have to be swapped, and where it goes.
 */
export function weightsFrom(official, list, size) {
  const out = Buffer.alloc(size)
  const [from, to] = find(official, WEIGHTS)
  const inside = official.subarray(from, to)
  for (const [path, rows, at] of list) {
    const layer = Object.fromEntries(
      [...fields(inside, ...find(inside, path))].map(([field, , a, z]) => [field, [a, z]]),
    )
    // LINEAR16: 0 is the least weight of the layer, 65535 the greatest.
    if (layer[4] && layer[4][0] !== 1) throw new Error('This kind of weights is unknown.')
    const [least, greatest] = [inside.readFloatLE(layer[1][0]), inside.readFloatLE(layer[2][0])]
    const range = Math.fround(greatest - least)
    const [first, end] = layer[3]
    const count = (end - first) / 2
    const columns = count / rows
    for (let i = 0; i < count; i++) {
      const share = Math.fround(inside.readUInt16LE(first + 2 * i) / 65535)
      const weight = Math.fround(Math.fround(share * range) + least)
      const place = rows ? (i % rows) * columns + Math.floor(i / rows) : i
      out.writeUInt16LE(toHalf(weight), at + 2 * place)
    }
  }
  return out
}
