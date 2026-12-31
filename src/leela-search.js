// SPDX-License-Identifier: GPL-3.0-or-later
//
// A Monte Carlo tree search over a policy-and-value network, for leela-worker.js.
// First version by LorenChess (leela-uci 1.1.0), written from the published
// description of the method. Changed in December 2026: lines of moves, proven
// mates, moves left, batches that grow, an exploration factor that grows. The
// constants are the published defaults of lc0.
//
// Values are [win, draw, loss] for the side to move in a position. A node keeps
// the sums of the values of its visits, so its average is its own side's view;
// the parent sees it turned round.
//
// Plain script: in a worker it is loaded with importScripts and defines
// `LeelaSearch`; under Node it is `require`d.
(function (root) {
  'use strict';

  const chess = typeof module !== 'undefined' && module.exports
    ? require('./leela-chess.js') : root.LeelaChess;

  const DEFAULTS = {
    nodes: 200,
    movetime: 0,        // milliseconds; 0 = no limit
    batch: 32,          // positions per call of the network, at most
    batchMs: 200,       // how long one call may take, so that a stop is heard soon
    grow: 4,            // a batch is at most the visits so far divided by this
    lines: 1,           // moves of the root that are reported
    cpuct: 1.745,       // how much the prior steers an unvisited move ...
    cpuctBase: 38739,   // ... and how that grows with the visits
    cpuctFactor: 3.894,
    fpu: 0.33,          // how much an unvisited move is doubted
    temperature: 1.359, // softens the network's move shares
  };
  const FIRST_BATCH = 4;

  /** Among won positions the shorter way is a little better, among lost ones the longer. */
  const MOVES_LEFT = { most: 0.0345, slope: 0.0027, from: 0.8, scaled: 1.6521, quadratic: -0.6521 };

  const key = (board) => board.key || (board.key = chess.keyOf(board));

  /**
   * Runs a search.
   *
   * @param {object} o
   *   history     boards of the game so far, the last one being the position
   *   evaluate    async (requests) => results; a request is
   *               { history, moves } with moves [[from, to, promo]]; a result
   *               is { logits (one per move), wdl: [win, draw, loss], left }
   *               for the side to move, left being the plies until the end
   *   rootMoves   optional list of uci strings the root may play
   *   options     overrides of DEFAULTS
   *   onUpdate    called with a function that makes a snapshot, after every batch
   *   shouldStop  returns true to end the search early
   * @returns the last snapshot
   */
  async function search(o) {
    const cfg = Object.assign({}, DEFAULTS, o.options || {});
    const history = o.history;
    const rootBoard = history[history.length - 1];
    const seen = new Map();
    for (const b of history) seen.set(key(b), (seen.get(key(b)) || 0) + 1);

    function makeNode(board, parent, legal) {
      const status = chess.status(board, legal);
      const node = {
        board, parent, legal, n: 0, vl: 0, sw: 0, sd: 0, sl: 0, left: 0,
        visitedPrior: 0, children: null, terminal: null, proven: 0, pending: false,
      };
      if (status === 'mate') {
        node.terminal = [0, 0, 1];
        node.proven = -1;
      } else if (status) {
        node.terminal = [0, 1, 0];
      } else if (parent) {
        // A position that comes again within the search is a draw, and so is
        // a third time over the whole game.
        const k = key(board);
        let again = false;
        for (let p = parent; p; p = p.parent) {
          if (key(p.board) === k) {
            again = true;
            break;
          }
        }
        if (again || (seen.get(k) || 0) >= 2) node.terminal = [0, 1, 0];
      }
      return node;
    }

    /** Walks from the root to a leaf by the best score, with a virtual loss on each node. */
    function descend(top) {
      const path = [top];
      let node = top;
      while (node.children && (node === top || !node.proven)) {
        const child = pick(node, cfg);
        if (!child.node) {
          const board = chess.makeMove(node.board, child.from, child.to, child.promo);
          child.node = makeNode(board, node, chess.legalMoves(board));
          node.visitedPrior += child.prior;
        }
        node = child.node;
        node.vl += 1;
        path.push(node);
      }
      return path;
    }

    const rootLegal = chess.legalMoves(rootBoard);
    const top = makeNode(rootBoard, null, rootLegal);
    let rootMoves = rootLegal;
    if (o.rootMoves) {
      const allowed = new Set(o.rootMoves);
      const names = new Set(rootLegal.map((m) => chess.uciOf(m[0], m[1], m[2])));
      for (const uci of allowed) {
        if (!names.has(uci)) throw new Error(`not a legal move: ${uci}`);
      }
      rootMoves = rootLegal.filter((m) => allowed.has(chess.uciOf(m[0], m[1], m[2])));
    }
    const counts = { deepest: 0, depths: 0 };
    if (rootLegal.length === 0) return snapshot(top, cfg, counts);
    // The rules say a draw, and still somebody asks for a move: so it is looked at.
    top.terminal = null;

    const [first] = await o.evaluate([{ history, moves: rootMoves }]);
    expand(top, rootMoves, first, cfg);
    back([top], first.wdl, first.left);
    const started = performance.now();
    if (o.onUpdate) o.onUpdate(() => snapshot(top, cfg, counts));

    /** Whether nothing more can be found out: a mate, or with several lines all of the moves. */
    const isSettled = () => top.proven !== 0 &&
      (cfg.lines === 1 || top.children.every((c) => c.node && c.node.proven));

    let most = cfg.batch;
    while (top.n < cfg.nodes && !isSettled()) {
      if (o.shouldStop && o.shouldStop()) break;
      if (cfg.movetime && performance.now() - started >= cfg.movetime) break;
      const room = Math.min(most, Math.max(FIRST_BATCH, Math.floor(top.n / cfg.grow)),
        cfg.nodes - top.n);
      const leaves = [];
      const collided = [];
      let scored = 0; // visits this round that need no network
      while (leaves.length < room && collided.length < room && scored < room && !isSettled()) {
        const path = descend(top);
        const leaf = path[path.length - 1];
        counts.deepest = Math.max(counts.deepest, path.length - 1);
        if (leaf.proven || leaf.terminal) {
          back(path, leaf.proven ? certain(leaf) : leaf.terminal, Math.abs(leaf.proven));
          counts.depths += path.length - 1;
          prove(path);
          scored += 1;
        } else if (leaf.pending) {
          // It already waits for the network. Its virtual loss stays for this
          // round, so that the next walk goes elsewhere.
          collided.push(path);
        } else {
          leaf.pending = true;
          leaves.push(path);
        }
      }
      for (const path of collided) for (const node of path.slice(1)) node.vl -= 1;
      if (leaves.length > 0) {
        const began = performance.now();
        const results = await o.evaluate(leaves.map((path) => ({
          history: history.concat(path.slice(1).map((node) => node.board)),
          moves: path[path.length - 1].legal,
        })));
        const each = (performance.now() - began) / leaves.length;
        most = Math.max(1, Math.min(cfg.batch, Math.floor(cfg.batchMs / each)));
        leaves.forEach((path, i) => {
          const leaf = path[path.length - 1];
          expand(leaf, leaf.legal, results[i], cfg);
          leaf.pending = false;
          counts.depths += path.length - 1;
          back(path, results[i].wdl, results[i].left);
        });
      }
      if (o.onUpdate) o.onUpdate(() => snapshot(top, cfg, counts));
    }
    return snapshot(top, cfg, counts);
  }

  /** The children of [node], their shares softened from the network's logits. */
  function expand(node, moves, { logits }, cfg) {
    let top = -Infinity;
    for (const l of logits) if (l > top) top = l;
    const weights = Array.from(logits, (l) => Math.exp((l - top) / cfg.temperature));
    const sum = weights.reduce((a, b) => a + b, 0);
    node.children = moves.map((m, i) => ({
      from: m[0], to: m[1], promo: m[2], prior: weights[i] / sum, node: null,
    }));
    node.legal = null;
  }

  /** The child of [node] with the best score: its value for the mover plus an urge to try it. */
  function pick(node, cfg) {
    const visits = node.n + node.vl;
    const cpuct = cfg.cpuct + cfg.cpuctFactor * Math.log(1 + visits / cfg.cpuctBase);
    const scale = cpuct * Math.sqrt(Math.max(1, visits - 1));
    const here = node.n > 0 ? (node.sw - node.sl) / node.n : 0;
    // An unvisited move is judged a little worse than the position, the more so
    // the more of the prior has already been tried.
    const unseen = here - cfg.fpu * Math.sqrt(node.visitedPrior);
    let best = null;
    let bestScore = -Infinity;
    for (const c of node.children) {
      const m = c.node;
      const count = m ? m.n + m.vl : 0;
      // A virtual loss counts as a win for the side that did not choose it.
      const q = count > 0 ? -((m.sw + m.vl - m.sl) / count) : unseen;
      let score = q + scale * c.prior / (1 + count);
      if (m && m.n > 0) score += shorter(m, node);
      // Decided by force, so nothing is left to find out there.
      if (m && m.proven) score -= 1000;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return best;
  }

  /** What the number of moves left adds to the score of [node], seen from its [parent]. */
  function shorter(node, parent) {
    const { most, slope, from, scaled, quadratic } = MOVES_LEFT;
    const q = (node.sl - node.sw) / node.n;
    const sure = (Math.abs(q) - from) / (1 - from);
    if (sure <= 0) return 0;
    const more = node.left / node.n - parent.left / parent.n;
    const m = Math.max(-most, Math.min(most, slope * more));
    return -Math.sign(q) * m * (scaled * sure + quadratic * sure * sure);
  }

  /** Adds [value] for the side to move at the leaf up the path, and lifts the virtual loss. */
  function back(path, value, left = 0) {
    let [w, d, l] = value;
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const node = path[i];
      node.n += 1;
      if (i > 0) node.vl -= 1;
      node.sw += w;
      node.sd += d;
      node.sl += l;
      node.left += left + path.length - 1 - i;
      [w, l] = [l, w];
    }
  }

  /**
   * node.proven is 0 while open. Otherwise the side to move wins by force (above
   * 0) or loses (below 0), and its size is the plies until mate plus one.
   */
  const certain = (node) => (node.proven > 0 ? [1, 0, 0] : [0, 0, 1]);

  /** What the last node of [path] proves about those before it. */
  function prove(path) {
    for (let i = path.length - 2; i >= 0; i -= 1) {
      const node = path[i];
      let win = 0;
      let loss = 0;
      let isOpen = false;
      for (const { node: child } of node.children) {
        const p = child ? child.proven : 0;
        if (p < 0 && (!win || 1 - p < win)) win = 1 - p;
        if (p <= 0) isOpen = true;
        else loss = Math.max(loss, p + 1);
      }
      const now = win || (isOpen ? 0 : -loss);
      if (!now || now === node.proven) return;
      node.proven = now;
    }
  }

  /** The order in which the moves of a node are recommended. */
  function byWorth(a, b) {
    const worth = ({ node }) => {
      if (!node || !node.proven) return 0;
      // Mate as soon as possible, and be mated as late as possible.
      return node.proven < 0 ? 1e6 + node.proven : -1e6 + node.proven;
    };
    const visits = ({ node }) => (node ? node.n : 0);
    return worth(b) - worth(a) || visits(b) - visits(a) || b.prior - a.prior;
  }
  const bestOf = (node) =>
    node.children && node.children.reduce((a, b) => (byWorth(a, b) <= 0 ? a : b));

  /** The line of moves that begins with [child]. */
  function lineFrom(child) {
    const moves = [];
    for (let c = child; c; c = c.node && c.node.n > 0 ? bestOf(c.node) : null) {
      if (moves.length && !c.node) break;
      moves.push(chess.uciOf(c.from, c.to, c.promo));
    }
    return moves;
  }

  /** How the search stands: the root's chances, and its best moves with their lines. */
  function snapshot(top, cfg, { deepest, depths }) {
    const lines = (top.children || [])
      .filter((c, _, all) => (c.node && c.node.n > 0) || (top.n < 2 && all.length > 0))
      .sort(byWorth)
      .slice(0, cfg.lines)
      .map((c) => {
        const m = c.node && c.node.n > 0 ? c.node : null;
        return {
          moves: lineFrom(c),
          visits: m ? m.n : 0,
          prior: c.prior,
          // Win, draw and loss of the side to move at the root after this move.
          wdl: m ? [m.sl / m.n, m.sd / m.n, m.sw / m.n] : null,
          // Moves until mate: above 0 for the side to move, below 0 against it.
          mate: m && m.proven ? Math.sign(-m.proven) * Math.ceil(Math.abs(m.proven) / 2) : 0,
        };
      });
    const best = bestOf(top);
    return {
      nodes: top.n,
      depth: top.n > 1 ? Math.max(1, Math.round(depths / (top.n - 1))) : 1,
      deepest: Math.max(1, deepest),
      wdl: top.n > 0 ? [top.sw / top.n, top.sd / top.n, top.sl / top.n] : null,
      lines,
      best: best ? chess.uciOf(best.from, best.to, best.promo) : null,
    };
  }

  const api = { search, DEFAULTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LeelaSearch = api;
})(typeof self !== 'undefined' ? self : this);
