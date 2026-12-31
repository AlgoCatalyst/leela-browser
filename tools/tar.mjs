// SPDX-License-Identifier: GPL-3.0-or-later
//
// Reads and writes tar archives: for each file a head of 512 bytes, then the file, filled up to the
// next 512 bytes.
import { gunzipSync, gzipSync } from 'node:zlib'

const BLOCK = 512
const filled = (size) => Math.ceil(size / BLOCK) * BLOCK

/** One file of a packed archive, such as an npm package. */
export function fileIn(packed, wanted) {
  const tar = gunzipSync(packed)
  for (let at = 0; at < tar.length; ) {
    const head = tar.subarray(at, at + BLOCK)
    const [name] = head.toString('latin1', 0, 100).split('\0')
    const size = parseInt(head.toString('latin1', 124, 136), 8) || 0
    if (name === wanted) return tar.subarray(at + BLOCK, at + BLOCK + size)
    at += BLOCK + filled(size)
  }
  throw new Error(`${wanted} isn't in the package.`)
}

function headOf(name, size) {
  if (name.length > 100) throw new Error(`The name ${name} is too long.`)
  const head = Buffer.alloc(BLOCK)
  const octal = (number, digits) => `${number.toString(8).padStart(digits, '0')}\0`
  head.write(name)
  head.write(octal(0o644, 7), 100)
  head.write(octal(0, 7), 108)
  head.write(octal(0, 7), 116)
  head.write(octal(size, 11), 124)
  head.write(octal(0, 11), 136)
  // The checksum counts its own place as spaces.
  head.write(' '.repeat(8), 148)
  head.write('0', 156)
  head.write('ustar\x0000', 257)
  head.write(`${octal(head.reduce((a, b) => a + b, 0), 6)} `, 148)
  return head
}

/** A packed archive of [files], each [name, bytes]. The same files always make the same archive. */
export function archive(files) {
  const pieces = files.flatMap(([name, bytes]) => [
    headOf(name, bytes.length),
    bytes,
    Buffer.alloc(filled(bytes.length) - bytes.length),
  ])
  return gzipSync(Buffer.concat([...pieces, Buffer.alloc(2 * BLOCK)]), { level: 9 })
}
