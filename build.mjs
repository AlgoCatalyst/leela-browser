// SPDX-License-Identifier: GPL-3.0-or-later
//
// Puts everything that a browser needs into one folder:
//
//   node build.mjs <folder> [<folder with files that are here already>]
//
// - the program itself (src/), with its license
// - the networks: the official files of the Leela Chess Zero project, unpacked as networks/ says and
//   cut into parts, so that a download that breaks off goes on where it was
// - ONNX Runtime Web, unchanged from its npm package
// - the source of all of this, because whoever gets the program has a right to it
//
// Every file is loaded from where its makers publish it, and used only if its SHA-256 is right. What
// is in the folder already stays.
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

import { download } from './tools/download.mjs'
import { sourceOf } from './tools/source.mjs'
import { archive, fileIn } from './tools/tar.mjs'
import { weightsFrom } from './tools/weights.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const [target, nearby] = process.argv.slice(2)
if (!target) throw new Error('Say into which folder: node build.mjs <folder>')
const read = (...path) => readFileSync(join(HERE, ...path))
const json = (...path) => JSON.parse(read(...path))

const isRight = (bytes, { bytes: size, sha256 }) =>
  bytes.length === size && createHash('sha256').update(bytes).digest('hex') === sha256
const isThere = (about) => {
  const place = join(target, about.file)
  return existsSync(place) && isRight(readFileSync(place), about)
}
/** What the browser unpacks itself. A server sends a file with this ending as it is, unlike .gz. */
const PACKED = '.packed'
const isPacked = (about) => {
  const place = join(target, about.file + PACKED)
  if (!existsSync(place)) return false
  try {
    return isRight(gunzipSync(readFileSync(place)), about)
  } catch {
    return false
  }
}
/** Whoever stops this in the middle finds no half file. */
function put(file, bytes) {
  writeFileSync(join(target, `${file}.half`), bytes)
  renameSync(join(target, `${file}.half`), join(target, file))
}
function pack(about, bytes) {
  if (!isRight(bytes, about)) throw new Error(`${about.file} isn't the file that we know.`)
  put(about.file + PACKED, gzipSync(bytes, { level: 9 }))
}
/** What the program has to know of a packed file: `sent` is its size on the way. */
const aboutPacked = ({ file, bytes, sha256 }) => ({
  ...{ file: file + PACKED, sent: statSync(join(target, file + PACKED)).size, bytes, sha256 },
})

async function load({ address, ...about }) {
  const near = nearby && join(nearby, basename(address))
  if (near && existsSync(near) && isRight(readFileSync(near), about)) return readFileSync(near)
  console.log(`Loading ${address} (${(about.bytes / 1e6).toFixed(1)} MB)`)
  return download(address, (bytes) => isRight(bytes, about))
}

/** Brings a network into the folder, and returns what the program has to know of it. */
async function bringNetwork(name) {
  const network = json('networks', `${name}.json`)
  for (const graph of Object.values(network.graphs)) {
    if (!isPacked(graph)) pack(graph, gunzipSync(read('networks', `${graph.file}.gz`)))
  }
  const { file, parts, ...whole } = network.weights
  const named = parts.map((part, i) => ({ ...part, file: `${file}.${String(i).padStart(2, '0')}` }))
  if (!named.every(isPacked)) await bringWeights(network, named, whole)
  const { f16, f32 } = network.graphs
  return {
    name,
    graphs: { f16: aboutPacked(f16), f32: aboutPacked(f32) },
    weights: { file, parts: named.map(aboutPacked) },
  }
}
async function bringWeights({ name, official: about }, parts, whole) {
  const official = gunzipSync(await load(about))
  const weights = weightsFrom(official, json('networks', `${name}.weights.json`), whole.bytes)
  if (!isRight(weights, whole)) throw new Error(`The weights of ${name} came out wrong.`)
  let at = 0
  for (const part of parts) pack(part, weights.subarray(at, (at += part.bytes)))
}

async function bringRuntime() {
  const { builds, notices, version, ...runtime } = json('runtime.json')
  const all = Object.values(builds).flatMap((build) => Object.values(build))
  if (!all.every(isPacked)) {
    const packed = await load(runtime.package)
    for (const about of all) pack(about, fileIn(packed, `package/dist/${about.file}`))
  }
  if (!isThere(notices)) put(notices.file, await load(notices))
  const told = Object.entries(builds).map(([name, { script, module, wasm }]) => [
    name,
    { script: aboutPacked(script), module: aboutPacked(module), wasm: aboutPacked(wasm) },
  ])
  return { version, builds: Object.fromEntries(told) }
}

mkdirSync(target, { recursive: true })
const networks = []
for (const name of ['t3-512', 't1-256']) networks.push(await bringNetwork(name))
put('files.json', JSON.stringify({ networks, runtime: await bringRuntime() }))
const source = sourceOf(HERE)
const served = source.filter((file) => file.startsWith('src/'))
for (const file of [...served, 'LICENSE', 'NOTICE.txt', 'README.md']) {
  copyFileSync(join(HERE, file), join(target, basename(file)))
}
put('source.tar.gz', archive(source.map((file) => [`leela/${file}`, read(file)])))
const size = readdirSync(target).reduce((sum, file) => sum + statSync(join(target, file)).size, 0)
console.log(`Everything is in ${target}: ${(size / 1e6).toFixed(1)} MB, checked.`)
