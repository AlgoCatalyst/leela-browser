// SPDX-License-Identifier: GPL-3.0-or-later
//
// Leela Chess Zero networks in a Web Worker, spoken to in UCI-style text. One
// command per message in, one line per message out. Only the info lines of one
// report, one for each move, come together in one message.
//
// By LorenChess (leela-uci 1.1.0). Changed in December 2026: two networks to
// choose from, kept in parts; real `info` lines with a line of moves; the rest is
// in files of its own. See NOTICE.txt and LICENSE.
//
//   uci            -> id …
//                     option name Network type combo default t3-512 var t3-512 var t1-256
//                     option name MultiPV …
//                     info string runs webgpu | wasm
//                     info string network t3-512 loads 0 of 160000000   (one line each: how
//                     uciok                      many bytes still have to come, and how many it has)
//   setoption name Network value t1-256
//   setoption name MultiPV value 3
//   isready        -> info string load <bytes> <of>   (while the files come)
//                     info string uses t3-512 webgpu f16
//                     readyok
//   position startpos moves e2e4 e7e5   (or: position fen <six fields> moves …)
//                  One that makes no sense is refused, and the last good one stays.
//   go nodes 1     -> info string policy g1f3:0.412345 …
//                     info depth 1 seldepth 1 multipv 1 score cp 24 wdl 160 790 50 …
//                     bestmove g1f3
//   go nodes 800 movetime 3000 [searchmoves …]   the same, with an info line for each
//                  of the MultiPV best moves again and again. One of the limits is enough.
//   stop           ends a search early, at the next batch
//   forget         deletes everything that it keeps on the device, then: info string forgotten
//   quit
//
// Scores and wdl are for the side to move, as in UCI. "visits" in an info line says
// how many of the looks went to that move. What goes wrong comes as
// `info string error <why>`.
'use strict';

importScripts('leela-chess.js', 'leela-net.js', 'leela-search.js', 'leela-files.js');
const chess = self.LeelaChess;
const net = self.LeelaNet;
const files = self.LeelaFiles;

const NAME = 'Leela Chess Zero';
const VERSION = '2.0.1';
/** A larger tree would fill the memory of the page. */
const MOST_NODES = 50000;
const MOST_LINES = 500;
/** Between two reports of a search, in ms. */
const REPORTS_MS = 100;

const say = (line) => postMessage(line);

// --------------------------------------------------------- what the device can

const [LARGE, SMALL] = ['t3-512', 't1-256'];
const PROCESSOR = { runs: 'wasm', build: 'wasm', graph: 'f32' };

/** What ONNX Runtime asks a graphics card for (webgpu_context.cc), as far as the card has it. */
const FEATURES = ['chromium-experimental-subgroup-matrix', 'timestamp-query', 'shader-f16',
  'subgroups', 'subgroup-size-control'];
const LIMITS = ['maxBindGroups', 'maxComputeWorkgroupStorageSize',
  'maxComputeWorkgroupsPerDimension', 'maxStorageBuffersPerShaderStage',
  'maxStorageBufferBindingSize', 'maxBufferSize', 'maxComputeInvocationsPerWorkgroup',
  'maxComputeWorkgroupSizeX', 'maxComputeWorkgroupSizeY', 'maxComputeWorkgroupSizeZ'];

/**
 * Whether a card really starts. One that can't often gives a device all the same,
 * but a lost one, so a number has to go there and come back.
 */
async function starts(adapter) {
  const { features, limits } = adapter;
  let device;
  try {
    device = await adapter.requestDevice({
      requiredFeatures: FEATURES.filter((name) => features.has(name)),
      requiredLimits: Object.fromEntries(LIMITS.map((name) => [name, limits[name]])),
    });
    const usage = GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ;
    const buffer = device.createBuffer({ size: 4, usage });
    device.queue.writeBuffer(buffer, 0, Uint32Array.of(1));
    await buffer.mapAsync(GPUMapMode.READ);
    return true;
  } catch {
    return false;
  } finally {
    if (device) device.destroy();
  }
}

/** A note about the card that let a network down. Another one, or another browser, is asked anew. */
const FAILED = 'failed-card';
const nameOf = ({ vendor, architecture, device, description } = {}) =>
  [VERSION, self.navigator.userAgent, vendor, architecture, device, description].join(' ');

/**
 * Which build of ONNX Runtime Web fits, and in which precision the network is
 * calculated. WebAssembly has no arithmetic in half precision.
 */
async function lookAround() {
  const ask = { powerPreference: 'high-performance' };
  const adapter = self.navigator.gpu
    && await self.navigator.gpu.requestAdapter(ask).catch(() => null);
  if (!adapter || (adapter.info && adapter.info.isFallbackAdapter)) return PROCESSOR;
  const card = nameOf(adapter.info);
  if (await files.readNote(FAILED) === card || !await starts(adapter)) return PROCESSOR;
  return {
    runs: 'webgpu',
    build: 'Suspending' in WebAssembly ? 'webgpu-jspi' : 'webgpu',
    graph: adapter.features.has('shader-f16') && typeof Float16Array !== 'undefined' ? 'f16' : 'f32',
    card,
  };
}

let around;
let listed;
let chosen = '';
/** Loads nothing large. */
async function begin() {
  around = around || await lookAround();
  listed = listed || await files.listed();
  chosen = chosen || (around.runs === 'webgpu' ? LARGE : SMALL);
}
const networkOf = (name) => {
  const found = listed.networks.find((each) => each.name === name);
  if (!found) throw new Error(`there is no network ${name}`);
  return found;
};
/** The files that a network needs on this device: the runtime, the graph, the weights. */
function filesOf(name) {
  const { graphs, weights } = networkOf(name);
  const { script, module, wasm } = listed.runtime.builds[around.build];
  return [script, module, wasm, graphs[around.graph], ...weights.parts];
}
const sizeOf = (list) => list.reduce((sum, { sent }) => sum + sent, 0);

// --------------------------------------------------------------- the network

let session;
let loaded = '';
/** The build of ONNX Runtime that runs. */
let running = '';

async function load() {
  await begin();
  if (loaded === chosen) return;
  if (session) await session.release();
  session = undefined;
  loaded = '';
  // Everything comes before it starts, so what fails there isn't the connection.
  const all = await bring(chosen);
  try {
    await start(chosen, all);
  } catch (error) {
    // Some graphics cards start and then can't hold a network. The processor always can.
    if (around.runs !== 'webgpu') throw error;
    const { card } = around;
    around = PROCESSOR;
    chosen = SMALL;
    await start(chosen, await bring(chosen));
    // The processor can do it, so it was the card.
    await files.writeNote(FAILED, card);
  }
  loaded = chosen;
  say(`info string uses ${loaded} ${around.runs} ${around.graph}`);
}

async function bring(name) {
  const list = filesOf(name);
  const all = sizeOf(list);
  let told = -1;
  const blobs = await files.bringAll(list, (bytes) => {
    const percent = Math.floor((100 * bytes) / all);
    if (percent === told) return;
    told = percent;
    say(`info string load ${bytes} ${all}`);
  });
  await files.forgetAllBut(listed.networks.flatMap((each) => filesOf(each.name)));
  return blobs;
}

const addressOf = (script) =>
  URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));

async function start(name, [script, module, wasm, graph, ...parts]) {
  if (running !== around.build) {
    importScripts(addressOf(script));
    ort.env.wasm.wasmPaths = { mjs: addressOf(module) };
    ort.env.wasm.wasmBinary = await wasm.arrayBuffer();
    // More threads need a page that is isolated from others.
    ort.env.wasm.numThreads = 1;
    if (ort.env.webgpu) ort.env.webgpu.powerPreference = 'high-performance';
    running = around.build;
  }
  // In one piece. One build of the runtime would read a Blob bit by bit, and now and then that never ends.
  const data = new Uint8Array(await new Blob(parts).arrayBuffer());
  session = await ort.InferenceSession.create(new Uint8Array(await graph.arrayBuffer()), {
    executionProviders: [around.runs],
    externalData: [{ path: networkOf(name).weights.file, data }],
  });
  // The first look takes much longer than all others, because the card has to be set up.
  const board = chess.fromFen(chess.START_FIELDS);
  await evaluate([{ history: [board], moves: chess.legalMoves(board) }]);
}

const channel = new MessageChannel();
/** Lets a `stop` in. On the processor a search never pauses by itself. */
const pause = () => new Promise((done) => {
  channel.port1.onmessage = done;
  channel.port2.postMessage(0);
});

async function evaluate(requests) {
  const isHalf = around.graph === 'f16';
  const input = net.inputFor(requests, isHalf ? Float16Array : Float32Array);
  const size = [requests.length, net.PLANES, 8, 8];
  const out = await session.run({
    '/input/planes': new ort.Tensor(isHalf ? 'float16' : 'float32', input, size),
  });
  const [policy, wdl, left] = ['policy', 'wdl', 'mlh'].map((name) => out[`/output/${name}`].data);
  return net.outputFor(requests, { policy, wdl, left });
}

// ------------------------------------------------------------- the conversation

let history = [chess.fromFen(chess.START_FIELDS)];
let lines = 1;

/** The fields of a FEN, if they describe a board with one king on each side. */
function checked(fields) {
  const [placed = '', turn = '', castling = '-', passed = '-'] = fields;
  const rows = placed.split('/').map((row) => row.replace(/[1-8]/g, (gap) => '.'.repeat(gap)));
  const isBoard = rows.length === 8 && rows.every((row) => /^[pnbrqkPNBRQK.]{8}$/.test(row))
    && ['K', 'k'].every((king) => placed.split(king).length === 2);
  const isRest = /^[wb]$/.test(turn) && /^(-|[KQkq]{1,4})$/.test(castling) && /^(-|[a-h][36])$/.test(passed);
  if (!isBoard || !isRest) throw new Error(`not a position: ${fields.join(' ')}`);
  return fields;
}
const canPlay = (board, uci) =>
  chess.legalMoves(board).some(([from, to, promo]) => chess.uciOf(from, to, promo) === uci);

/** Whatever is wrong in it, the position from before stays. */
function position(words) {
  const at = words.indexOf('moves');
  const [, kind, ...fields] = at < 0 ? words : words.slice(0, at);
  if (kind !== 'startpos' && kind !== 'fen') throw new Error(`not a position: ${kind || 'nothing'}`);
  const boards = [chess.fromFen(kind === 'fen' ? checked(fields) : chess.START_FIELDS)];
  for (const uci of at < 0 ? [] : words.slice(at + 1)) {
    const board = boards[boards.length - 1];
    if (!canPlay(board, uci)) throw new Error(`not a legal move: ${uci}`);
    boards.push(chess.after(board, uci));
  }
  history = boards;
}

function setOption(words) {
  const value = words[words.indexOf('value') + 1];
  if (words[2] === 'MultiPV') lines = Math.max(1, Math.min(MOST_LINES, Number(value) || 1));
  if (words[2] === 'Network') chosen = networkOf(value).name;
}

/**
 * Centipawns out of win, draw and loss, so that +100 is an even chance to win. As
 * in lc0: where the chances are too close to 0 or 1 for that, a curve that only
 * grows.
 */
function centipawns([win, , loss]) {
  const q = win - loss;
  const curve = 45 * Math.tan(1.56728071628 * q);
  if (win <= 0 || loss <= 0 || win >= 1 || loss >= 1 || win + loss < 0.004) return Math.round(curve);
  const [a, b] = [Math.log(1 / loss - 1), Math.log(1 / win - 1)];
  const mu = (100 * (a - b)) / (a + b);
  const isSound = a + b > 0 && 1 - win - loss + Math.abs(q) < 0.996
    && (Math.abs(mu) < 100 || Math.abs(curve) < Math.abs(mu));
  return Math.round(isSound ? mu : curve);
}

function report({ nodes, depth, deepest, lines: all, wdl: own }, ms) {
  const speed = Math.round((1000 * nodes) / Math.max(1, ms));
  const rows = all.map(({ moves, visits, wdl, mate }, i) => {
    const now = wdl || own;
    const score = mate ? `mate ${mate}` : `cp ${centipawns(now)}`;
    return `info depth ${depth} seldepth ${deepest} multipv ${i + 1} score ${score} ` +
      `wdl ${now.map((x) => Math.round(1000 * x)).join(' ')} nodes ${nodes} visits ${visits} ` +
      `nps ${speed} time ${Math.round(ms)} pv ${moves.join(' ')}`;
  });
  if (rows.length) say(rows.join('\n'));
}

/** The first look: each move's share of the network's liking. */
function sayPolicy(moves, logits) {
  const top = Math.max(...logits);
  const weights = logits.map((l) => Math.exp(l - top));
  const sum = weights.reduce((a, b) => a + b, 0);
  const shares = moves.map((m, i) => [chess.uciOf(m[0], m[1], m[2]), weights[i] / sum]);
  shares.sort((a, b) => b[1] - a[1]);
  say(`info string policy ${shares.map(([m, share]) => `${m}:${share.toFixed(6)}`).join(' ')}`);
}

let shouldStop = false;
/** How many `go` are being answered or wait for it. */
let asked = 0;

async function go(words) {
  const number = (name) => Number(words[words.indexOf(name) + 1]) || 0;
  const has = (name) => words.includes(name);
  const only = has('searchmoves') ? words.slice(words.indexOf('searchmoves') + 1) : undefined;
  await load();
  const began = performance.now();
  let told = 0;
  let toldAt = 0;
  let isFirst = true;
  const tell = (snapshot) => {
    if (told !== snapshot.nodes) report(snapshot, performance.now() - began);
    told = snapshot.nodes;
    toldAt = performance.now();
  };
  const last = await self.LeelaSearch.search({
    history,
    rootMoves: only,
    options: {
      nodes: Math.min(MOST_NODES, has('nodes') ? number('nodes') : MOST_NODES),
      movetime: has('movetime') ? number('movetime') : 0,
      lines,
      // One processor gains nothing from several positions at once.
      batch: around.runs === 'webgpu' ? 32 : 1,
    },
    shouldStop: () => shouldStop,
    evaluate: async (requests) => {
      await pause();
      const results = await evaluate(requests);
      if (isFirst) sayPolicy(requests[0].moves, results[0].logits);
      isFirst = false;
      return results;
    },
    onUpdate: (snapshot) => {
      if (performance.now() - toldAt >= REPORTS_MS) tell(snapshot());
    },
  });
  tell(last);
  say(`bestmove ${last.best || '(none)'}`);
}

async function introduce() {
  await begin();
  const names = listed.networks.map(({ name }) => name);
  say(`id name ${NAME} ${VERSION}`);
  say('id author the Leela Chess Zero contributors (networks), LorenChess and others (program)');
  say(`option name Network type combo default ${chosen} ${names.map((n) => `var ${n}`).join(' ')}`);
  say(`option name MultiPV type spin default 1 min 1 max ${MOST_LINES}`);
  say(`info string runs ${around.runs}`);
  for (const name of names) {
    const all = filesOf(name);
    say(`info string network ${name} loads ${sizeOf(await files.missing(all))} of ${sizeOf(all)}`);
  }
  say('uciok');
}

async function command(line) {
  const words = line.split(/\s+/);
  switch (words[0]) {
    case 'uci': return introduce();
    case 'isready': return load().then(() => say('readyok'));
    case 'setoption': return begin().then(() => setOption(words));
    case 'ucinewgame': return position(['position', 'startpos']);
    case 'position': return position(words);
    case 'forget': return files.forgetAll().then(() => say('info string forgotten'));
    case 'go':
      try {
        return await go(words);
      } finally {
        asked -= 1;
        shouldStop = false;
      }
    default: return undefined;
  }
}

let queue = Promise.resolve();
onmessage = (event) => {
  const line = String(event.data).trim();
  if (line === 'quit') return close();
  if (line === 'stop') {
    // Not queued behind the search that it ends. Without one there is nothing to end.
    shouldStop = asked > 0;
    return undefined;
  }
  if (/^go\b/.test(line)) asked += 1;
  queue = queue.then(() => command(line)).catch((error) => {
    const why = String((error && error.message) || error).replace(/\s+/g, ' ');
    say(`info string error ${why}`);
  });
  return undefined;
};
