# Leela in the browser

Networks of [Leela Chess Zero](https://lczero.org) in a web browser. It's a Web Worker that a page talks to with lines of text, in the language of chess engines ([UCI](https://www.chessprogramming.org/UCI)). Everything happens on the visitor's device: on the graphics card where the browser has WebGPU, else on the processor.

It's a program of its own under the [GPL-3.0-or-later](LICENSE), based on [leela-uci](https://github.com/Lorenchess/leela-uci) by LorenChess. [NOTICE.txt](NOTICE.txt) says what was changed and where everything comes from. It isn't affiliated with or endorsed by the Leela Chess Zero project.

## Build

It needs [Node](https://nodejs.org) 22 or newer, no package, and a connection: it downloads about 227 MB.

```bash
node build.mjs <folder>
```

That loads the official networks and ONNX Runtime Web from where their makers publish them, checks every file, and puts everything that a browser needs into the folder. A file that's there already isn't loaded again. With a second folder, `node build.mjs <folder> <downloads>`, it takes files from there first.

A server only has to hand out that folder. `source.tar.gz` in it has the files that [source.mjs](tools/source.mjs) names, because whoever gets the program has a right to its source. Nothing else that lies here goes into it. No file is larger than 8 MB, so a download that breaks off goes on where it was.

## Talk to it

```js
const leela = new Worker('/leela/leela-worker.js')
leela.onmessage = ({ data }) => console.log(data)
leela.postMessage('position startpos moves e2e4')
leela.postMessage('go movetime 3000')
```

The top of [leela-worker.js](src/leela-worker.js) lists every command and what comes back. Nothing large is loaded before `isready` or `go`. After `uci` it says how much of each network still has to come to this device.

A graphics card has to start before anything loads for it. If a network turns out to be too much for a card, the program goes on with the processor and the small network, and keeps a note, so that this happens once and not at every visit. A new version of the browser or of this program, or another card, gets another try. A server that fails is never taken for the card, because all files are here before the card's part begins.

The scripts of ONNX Runtime are kept on the device too, and run from there. So a server that sends `leela-worker.js` with a Content-Security-Policy has to allow `script-src 'self' blob: 'wasm-unsafe-eval'`.

## The two networks

| Name     | Official network                      | Loads  | For                                            |
| -------- | ------------------------------------- | ------ | ---------------------------------------------- |
| `t3-512` | `t3-512x15x16h-distill2-swa-03477500` | 160 MB | Graphics cards                                 |
| `t1-256` | `t1-256x10-distilled-swa-2432500`     | 41 MB  | Processors, and phones if the page asks for it |

## Files

| Path          | What it is                                                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/`        | The program. `leela-worker.js` is what a page starts                                                                              |
| `networks/`   | For each network its graphs, which hold only the small weights (less than 1 KB in half precision), and where every other weight lies in the official file. `tools/make_recipe.py` has made them, and [NOTICE.txt](NOTICE.txt) says what it changes |
| `runtime.json` | The files of ONNX Runtime Web, and their checksums                                                                                |
| `build.mjs`   | Puts everything together                                                                                                          |
| `tools/`      | What adds a network, and what compares this program with lc0 itself                                                               |
| `test/`       | `node --test "test/*.test.mjs"`                                                                                                   |

## Add or change a network

1. Convert the official file with [lc0](https://github.com/LeelaChessZero/lc0/releases), twice: `lc0 leela2onnx --input=<file> --output=<f16.onnx> --onnx-data-type=f16`, and the same with `f32`.
2. `python -I tools/make_recipe.py <name> <official file> <f16.onnx> <f32.onnx> <address>` writes `networks/<name>.*`. Every weight is looked up in the official file, bit for bit. One that isn't there stays in the graph, and it says which.
3. Add its name in `build.mjs`, and in `leela-worker.js` where the program chooses one.
4. Compare it: `python -I tools/make_references.py <lc0> <official file> 300 references.json`, then open `tools/compare.html` as its first lines say. lc0 chooses its backend itself. To name one, such as `cuda` (for NVIDIA cards) or `blas`, add it at the end. In full precision no share of a move was off by more than 0.0014, in half precision by more than 0.014.
