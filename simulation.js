'use strict';

/*
 * The whole sandbox simulation, with no networking in it.
 *
 * Cell states in `grid`:
 *   0      empty
 *   1..3   sand (three shades)
 *   4      concrete (always part of a BLOCK x BLOCK block)
 *
 * Every function that depends on time takes `now` in milliseconds so the
 * server decides what "now" means (and tests can fake it).
 */

const SAND_SHADES = 3;
const CONCRETE = 4;

// ---------- Wind settings ----------
const WIND_DURATION = 30000;   // ms the wind lasts
const WIND_RAMP_UP = 2000;     // ms to build up to full strength
const WIND_RAMP_DOWN = 4000;   // ms to die down at the end

// Every WIND_DIR_CHECK_INTERVAL ms there's a WIND_DIR_FLIP_CHANCE chance the
// wind swings around: it dies down, reverses, and builds back up over
// WIND_TURN_TIME ms.
const WIND_DIR_CHECK_INTERVAL = 5000;
const WIND_DIR_FLIP_CHANCE = 0.35;
const WIND_TURN_TIME = 1600;

// ---------- Smooth 1D noise (stands in for p5's noise()) ----------
function hash01(i) {
  let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function noise1(x) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash01(i) * (1 - u) + hash01(i + 1) * u;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class World {
  constructor({ cols, rows, block = 2, fallSpeed = 2, maxBlocks = 4000, windEveryMs = 120000 }, now = 0) {
    this.cols = cols;
    this.rows = rows;
    this.block = block;
    this.fallSpeed = fallSpeed;
    this.maxBlocks = maxBlocks;
    this.windEveryMs = windEveryMs;   // a gust starts this often (0 = no wind)

    this.grid = new Uint8Array(cols * rows);   // index = row * cols + col
    this.topRow = rows;     // no cell above this row is occupied (rows = world is empty); lets us skip empty sky
    this.stepCount = 0;

    this.blocks = [];       // every concrete block: { id, c, r } (top-left cell)
    this.nextBlockId = 1;

    this.wind = {
      active: false,
      start: 0,
      dir: 1,               // +1 = blowing right, -1 = blowing left
      nextDirCheck: 0,
      turnStart: 0,         // start of an in-progress turn (0 = not turning)
      turnFlipped: false,
      nextAutoAt: 0
    };
    this.windRev = 0;       // bumps whenever something a client displays changes
    this.scheduleNextWind(now);
  }

  // Wipe everything: sand, concrete and wind. The gust timer starts over.
  reset(now) {
    this.grid.fill(0);
    this.blocks = [];
    this.topRow = this.rows;
    this.wind = {
      active: false, start: 0, dir: 1, nextDirCheck: 0,
      turnStart: 0, turnFlipped: false, nextAutoAt: 0
    };
    this.windRev++;
    this.scheduleNextWind(now);
  }

  // ===================== Player actions =====================

  // Sand brush: 3x3 around (col, row), each cell filled with 75% chance.
  // Never overwrites concrete.
  addSand(col, row) {
    const { cols, rows, grid } = this;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        if (Math.random() >= 0.75) continue;
        const c = col + i;
        const r = row + j;
        if (c < 0 || c >= cols || r < 0 || r >= rows) continue;
        const idx = r * cols + c;
        if (grid[idx] === CONCRETE) continue;
        grid[idx] = 1 + Math.floor(Math.random() * SAND_SHADES);
        if (r < this.topRow) this.topRow = r;
      }
    }
  }

  // Drop a BLOCK x BLOCK concrete block with its top-left cell at (c, r).
  // No placement rules: it overwrites sand and replaces any block it overlaps.
  placeConcrete(c, r) {
    const B = this.block;
    c = clamp(c, 0, this.cols - B);
    r = clamp(r, 0, this.rows - B);

    for (let k = this.blocks.length - 1; k >= 0; k--) {
      const b = this.blocks[k];
      if (Math.abs(b.c - c) < B && Math.abs(b.r - r) < B) {
        this.setBlockCells(b, 0);
        this.blocks.splice(k, 1);
      }
    }

    const nb = { id: this.nextBlockId++, c, r };
    this.setBlockCells(nb, CONCRETE);
    this.blocks.push(nb);
    if (r < this.topRow) this.topRow = r;

    // Safety valve so the world can't grow without limit: drop the oldest.
    if (this.blocks.length > this.maxBlocks) {
      let oldest = 0;
      for (let k = 1; k < this.blocks.length; k++) {
        if (this.blocks[k].id < this.blocks[oldest].id) oldest = k;
      }
      this.setBlockCells(this.blocks[oldest], 0);
      this.blocks.splice(oldest, 1);
    }
  }

  setBlockCells(b, state) {
    const { cols, grid, block } = this;
    for (let dj = 0; dj < block; dj++) {
      for (let di = 0; di < block; di++) {
        grid[(b.r + dj) * cols + b.c + di] = state;
      }
    }
  }

  // ===================== Wind control =====================

  startWind(now) {
    const w = this.wind;
    if (w.active) return;
    w.active = true;
    w.start = now;
    w.turnStart = 0;
    w.dir = Math.random() < 0.5 ? -1 : 1;
    w.nextDirCheck = now + WIND_DIR_CHECK_INTERVAL;
    this.windRev++;
    this.scheduleNextWind(now);   // gusts are spaced start-to-start
  }

  endWind() {
    const w = this.wind;
    w.active = false;
    w.turnStart = 0;
    this.windRev++;
  }

  scheduleNextWind(now) {
    this.wind.nextAutoAt = this.windEveryMs > 0 ? now + this.windEveryMs : Infinity;
  }

  // What clients need in order to show the wind status.
  windPublic(now) {
    const w = this.wind;
    return {
      active: w.active,
      dir: w.dir,
      remainingMs: w.active ? Math.max(0, WIND_DURATION - (now - w.start)) : 0
    };
  }

  // Rolls for a direction change every few seconds. Returns a 0..1 multiplier:
  // 1 normally, dipping to 0 at the moment the wind swings around.
  windTurnFactor(now) {
    const w = this.wind;
    if (!w.turnStart && now >= w.nextDirCheck) {
      w.nextDirCheck = now + WIND_DIR_CHECK_INTERVAL;
      if (Math.random() < WIND_DIR_FLIP_CHANCE) {
        w.turnStart = now;
        w.turnFlipped = false;
      }
    }
    if (!w.turnStart) return 1;

    const p = (now - w.turnStart) / WIND_TURN_TIME;
    if (p >= 1) {
      w.turnStart = 0;
      return 1;
    }
    if (p >= 0.5 && !w.turnFlipped) {
      w.dir = -w.dir;
      w.turnFlipped = true;
      this.windRev++;
    }
    return Math.abs(2 * p - 1);
  }

  // Returns 0..1. Ramps up, ramps down, and gusts a little in between.
  windStrength(now) {
    const w = this.wind;
    if (!w.active) return 0;
    const t = now - w.start;
    if (t >= WIND_DURATION) {
      this.endWind();
      return 0;
    }
    const ramp = Math.min(1, t / WIND_RAMP_UP);
    const fade = Math.min(1, (WIND_DURATION - t) / WIND_RAMP_DOWN);
    const turn = this.windTurnFactor(now);
    const gust = 0.6 + 0.4 * noise1(now * 0.0005);
    return Math.min(ramp, fade, turn) * gust;
  }

  // ===================== Simulation =====================

  // Advance the world by one tick (the original sketch ran one per frame).
  step(now) {
    if (!this.wind.active && now >= this.wind.nextAutoAt) {
      this.startWind(now);
    }
    if (++this.stepCount % 30 === 0) this.recomputeTop();
    const strength = this.windStrength(now);
    if (strength > 0) this.windPass(strength);
    this.updateBlocks();
    this.gravityPass();
  }

  // topRow only ever drifts too high (never too low), so now and then walk it
  // down past rows that have emptied out.
  recomputeTop() {
    const { cols, rows, grid } = this;
    let j = Math.min(this.topRow, rows);
    while (j < rows) {
      const start = j * cols;
      let any = false;
      for (let i = 0; i < cols; i++) {
        if (grid[start + i] !== 0) { any = true; break; }
      }
      if (any) break;
      j++;
    }
    this.topRow = j;
  }

  windPass(strength) {
    const { cols, rows, grid } = this;
    const dir = this.wind.dir;
    const pMove = 0.9 * strength;     // chance an exposed grain gets pushed
    const pLift = 0.15 * strength;    // chance a pushed grain also hops up
    const pExtra = 0.7 * strength;    // chance of an extra cell of travel

    // Scan columns against the wind direction. A grain that moves downwind
    // lands in a column we've already handled, so it can't be moved twice.
    // Rows go top-down, so a grain that hops up also lands in a row that's
    // already been handled.
    const iStart = dir > 0 ? cols - 1 : 0;
    const iEnd = dir > 0 ? -1 : cols;
    const iStep = -dir;

    for (let j = Math.max(0, this.topRow); j < rows; j++) {
      for (let i = iStart; i !== iEnd; i += iStep) {
        const idx = j * cols + i;
        const state = grid[idx];
        if (state === 0) continue;
        if (state === CONCRETE) continue;   // concrete ignores the wind

        // Only surface grains get blown; buried ones (or ones under concrete)
        // are sheltered.
        if (j > 0 && grid[idx - cols] !== 0) continue;
        if (Math.random() >= pMove) continue;

        let ci = i;
        let cj = j;
        let steps = 1;
        while (steps < 3 && Math.random() < pExtra) steps++;

        for (let s = 0; s < steps; s++) {
          const ni = ci + dir;
          if (ni < 0 || ni >= cols) break;
          const nj = (cj > 0 && Math.random() < pLift) ? cj - 1 : cj;
          if (grid[nj * cols + ni] !== 0) break;
          ci = ni;
          cj = nj;
        }

        if (ci !== i || cj !== j) {
          grid[cj * cols + ci] = state;
          grid[idx] = 0;
          if (cj < this.topRow) this.topRow = cj;
        }
      }
    }
  }

  gravityPass() {
    const { cols, rows, grid } = this;
    // Bottom-up, in place: no second buffer, no lost or duplicated grains.
    for (let j = rows - 2; j >= Math.max(0, this.topRow); j--) {
      const rowStart = j * cols;
      for (let i = 0; i < cols; i++) {
        const idx = rowStart + i;
        const state = grid[idx];
        if (state === 0 || state === CONCRETE) continue;   // blocks fall in updateBlocks()

        const below = idx + cols;
        if (grid[below] === 0) {
          grid[below] = state;
          grid[idx] = 0;
          continue;
        }

        const dir = Math.random() < 0.5 ? -1 : 1;
        if (i + dir >= 0 && i + dir < cols && grid[below + dir] === 0) {
          grid[below + dir] = state;
          grid[idx] = 0;
        } else if (i - dir >= 0 && i - dir < cols && grid[below - dir] === 0) {
          grid[below - dir] = state;
          grid[idx] = 0;
        }
      }
    }
  }

  // Blocks fall as a rigid BLOCK x BLOCK unit whenever the cells under them
  // are empty.
  updateBlocks() {
    const { cols, rows, grid, block } = this;
    this.blocks.sort((a, b) => b.r - a.r);   // lowest first so stacks fall together
    for (const b of this.blocks) {
      for (let step = 0; step < this.fallSpeed; step++) {
        const belowRow = b.r + block;
        if (belowRow >= rows) break;
        let free = true;
        for (let di = 0; di < block; di++) {
          if (grid[belowRow * cols + b.c + di] !== 0) { free = false; break; }
        }
        if (!free) break;
        this.setBlockCells(b, 0);
        b.r++;
        this.setBlockCells(b, CONCRETE);
      }
    }
  }
}

module.exports = { World, CONCRETE, SAND_SHADES };
