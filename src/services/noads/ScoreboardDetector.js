'use strict';

/**
 * Finds a broadcast's on-screen scoreboard by itself and tells whether it is
 * visible in a frame. No model: a scoreboard is the one compact block of edges
 * that stays put while the camera moves and cuts.
 *
 * It fails open. Until a scoreboard has been learned, `score()` is null and the
 * caller must treat the picture as the game.
 */
const W = 480;
const H = 270;
const CELL = 6;
const COLS = W / CELL;
const ROWS = H / CELL;
const EDGE_MIN = 24;          // strength (0-255) that counts as an edge while learning
const EDGE_CAP = 120;
const LEARN_SPAN_S = 90;      // longer than any single commercial with a fixed logo
const LEARN_MIN_FRAMES = 30;
const LEARN_STEP_S = 1.4;     // thin out keyframe-dense feeds
const PERSIST = 0.72;         // allows one replay without the scoreboard
const MIN_PIXELS = 150;
const MIN_WIDTH = 0.12;
const MAX_AREA = 0.2;
const MAX_STATIC = 0.05;      // persistent edges elsewhere mean a static shot, not a game
const PRESENT = 0.5;
const MAX_TEMPLATES = 3;
const MAX_MEMORY = 24;
const RECOGNISE = 0.65;       // a scoreboard remembered from an earlier game ...
const RECOGNISE_FRAMES = 4;   // ... must be seen this often before it is trusted

function edges(gray) {
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0, i = y * W; x < W - 1; x++, i++) {
      const value = Math.abs(gray[i + 1] - gray[i]) + Math.abs(gray[i + W] - gray[i]);
      out[i] = value > EDGE_CAP ? EDGE_CAP : value;
    }
  }
  return out;
}

/** Largest group of touching cells that hold persistent edges. */
function largestBlock(counts, need) {
  const cells = new Uint16Array(COLS * ROWS);
  let total = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (counts[y * W + x] >= need) { cells[((y / CELL) | 0) * COLS + ((x / CELL) | 0)]++; total++; }
    }
  }
  const seen = new Uint8Array(cells.length);
  let best = null;
  for (let start = 0; start < cells.length; start++) {
    if (seen[start] || cells[start] < 3) continue;
    const stack = [start];
    const block = { pixels: 0, x0: COLS, x1: 0, y0: ROWS, y1: 0 };
    seen[start] = 1;
    while (stack.length) {
      const cell = stack.pop();
      const cx = cell % COLS;
      const cy = (cell / COLS) | 0;
      block.pixels += cells[cell];
      block.x0 = Math.min(block.x0, cx); block.x1 = Math.max(block.x1, cx);
      block.y0 = Math.min(block.y0, cy); block.y1 = Math.max(block.y1, cy);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue;
          const next = ny * COLS + nx;
          if (!seen[next] && cells[next] >= 3) { seen[next] = 1; stack.push(next); }
        }
      }
    }
    if (!best || block.pixels > best.pixels) best = block;
  }
  return best && { ...best, total };
}

function correlate(template, edge) {
  const { box, mean, norm, values } = template;
  let sum = 0;
  let squares = 0;
  let cross = 0;
  let k = 0;
  for (let y = box.y0; y < box.y1; y++) {
    for (let x = box.x0, i = y * W + box.x0; x < box.x1; x++, i++, k++) {
      const v = edge[i];
      sum += v; squares += v * v; cross += v * values[k];
    }
  }
  const variance = squares - (sum * sum) / k;
  return variance <= 0 ? 0 : (cross - sum * mean) / (Math.sqrt(variance) * norm);
}

class ScoreboardDetector {
  /** @param {object[]} known scoreboards remembered from earlier games */
  constructor(known = [], onLearn = () => {}) {
    this.known = known.map((template) => ({ template, seen: 0 }));
    this.onLearn = onLearn;
    this.templates = [];
    this.history = [];   // recent unexplained frames, for learning: { t, edge }
    this.counts = new Uint16Array(W * H);
    this.gameFrames = []; // sample of frames with a known scoreboard
    this.lastKept = -Infinity;
  }

  get ready() { return this.templates.length > 0; }

  /** @returns {number|null} similarity to the closest known scoreboard */
  score(edge) {
    if (!this.templates.length) return null;
    return Math.max(...this.templates.map((template) => correlate(template, edge)));
  }

  /** Feed one 480x270 grayscale frame. @returns {boolean|null} scoreboard visible, null = unknown */
  push(gray, t) {
    const edge = edges(gray);
    const score = this.score(edge);
    const present = score === null ? null : score >= PRESENT;
    if (t < this.lastKept) this.forget();
    if (t - this.lastKept < LEARN_STEP_S) return present;
    this.lastKept = t;
    if (present) {
      // Explained: a new scoreboard is only looked for in what is left.
      if (this.gameFrames.length < MAX_MEMORY) this.gameFrames.push(edge);
      else this.gameFrames[(Math.random() * MAX_MEMORY) | 0] = edge;
      this.forget(t);
      return true;
    }
    if (this.recognise(edge)) { this.forget(t); return true; }
    this.remember(edge, t);
    return this.learn(edge) ? true : present;
  }

  /**
   * A remembered scoreboard is only trusted once it is on screen in this game.
   * Until then it must not count as "missing", or it would hide another network.
   */
  recognise(edge) {
    for (const item of this.known) {
      if (correlate(item.template, edge) < RECOGNISE) continue;
      item.seen += 1;
      if (item.seen < RECOGNISE_FRAMES) continue;
      this.known = this.known.filter((other) => other !== item);
      this.templates.push(item.template);
      if (this.templates.length > MAX_TEMPLATES) this.templates.shift();
      return true;
    }
    return false;
  }

  forget(t = -Infinity) {
    this.history = [];
    this.counts.fill(0);
    this.lastKept = t;
  }

  tally(edge, step) {
    for (let i = 0; i < edge.length; i++) if (edge[i] >= EDGE_MIN) this.counts[i] += step;
  }

  remember(edge, t) {
    this.history.push({ t, edge });
    this.tally(edge, 1);
    while (this.history.length > 1 && t - this.history[1].t >= LEARN_SPAN_S) this.tally(this.history.shift().edge, -1);
  }

  learn(edge) {
    const frames = this.history.length;
    if (frames < LEARN_MIN_FRAMES || this.history[frames - 1].t - this.history[0].t < LEARN_SPAN_S * 0.95) return false;
    const block = largestBlock(this.counts, Math.ceil(frames * PERSIST));
    if (!block || block.pixels < MIN_PIXELS) return false;
    const box = { x0: block.x0 * CELL, x1: (block.x1 + 1) * CELL, y0: block.y0 * CELL, y1: (block.y1 + 1) * CELL };
    const width = box.x1 - box.x0;
    const area = width * (box.y1 - box.y0);
    if (width < W * MIN_WIDTH || area > W * H * MAX_AREA || block.total - block.pixels > W * H * MAX_STATIC) return false;

    const values = new Float32Array(area);
    for (const past of this.history) {
      for (let y = box.y0, k = 0; y < box.y1; y++) for (let x = box.x0; x < box.x1; x++, k++) values[k] += past.edge[y * W + x] / frames;
    }
    let mean = 0;
    for (const v of values) mean += v / area;
    let norm = 0;
    for (const v of values) norm += (v - mean) * (v - mean);
    const template = { box, values, mean, norm: Math.sqrt(norm) || 1 };

    // Something also visible next to a known scoreboard (a site watermark) says nothing.
    if (this.templates.length && this.gameFrames.length) {
      const alongside = this.gameFrames.filter((known) => correlate(template, known) >= PRESENT).length;
      if (alongside > this.gameFrames.length / 3) { this.forget(this.lastKept); return false; }
    }
    this.templates.push(template);
    if (this.templates.length > MAX_TEMPLATES) this.templates.shift();
    this.forget(this.lastKept);
    this.onLearn(template);
    return correlate(template, edge) >= PRESENT;
  }

  /** Another feed: what was learned must first be seen again to count. */
  sourceChanged() {
    for (const template of this.templates) this.known.unshift({ template, seen: 0 });
    for (const item of this.known) item.seen = 0;
    this.templates = [];
    this.gameFrames = [];
    this.forget();
  }

  /** Used when a break ran impossibly long: the learned scoreboard was probably wrong. */
  reset() {
    this.templates = [];
    this.gameFrames = [];
    this.forget();
  }
}

/** Same place and look: no need to remember it twice. */
function alike(a, b) {
  const [p, q] = [a.box, b.box];
  if (['x0', 'x1', 'y0', 'y1'].some((side) => Math.abs(p[side] - q[side]) > CELL * 2)) return false;
  const picture = new Float32Array(W * H);
  for (let y = q.y0, k = 0; y < q.y1; y++) for (let x = q.x0; x < q.x1; x++, k++) picture[y * W + x] = b.values[k];
  return correlate(a, picture) > 0.85;
}

module.exports = { ScoreboardDetector, alike, W, H };
