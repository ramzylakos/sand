'use strict';

// sand, concrete and wind. no networking in here, server.js does that.
//
// cell values: 0 empty, 1-3 sand (three shades), 4 concrete
// the world wraps left to right. the ground is solid, the sky is open.
// anything that needs "now" takes it as an argument so the server owns the clock.

const SAND_SHADES = 3;
const CONCRETE = 4;

// wind
const WIND_DURATION = 30000;   // ms
const WIND_RAMP_UP = 2000;
const WIND_RAMP_DOWN = 4000;

// every 5s there's a chance the wind turns around: it dies down, flips, builds back up
const WIND_DIR_CHECK_INTERVAL = 5000;
const WIND_DIR_FLIP_CHANCE = 0.35;
const WIND_TURN_TIME = 1600;

// cheap smooth noise, stands in for p5's noise()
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
    this.windEveryMs = windEveryMs;   // 0 = no wind

    this.grid = new Uint8Array(cols * rows);   // row * cols + col

    // nothing is occupied above this row, so the passes can skip the empty sky.
    // it only ever goes stale on the high side, recomputeTop() fixes that.
    this.topRow = rows;
    this.stepCount = 0;

    this.blocks = [];       // { id, c, r }, c/r = top-left cell
    this.nextBlockId = 1;

    this.wind = {
      active: false,
      start: 0,
      dir: 1,               // 1 = blowing right, -1 = left
      nextDirCheck: 0,
      turnStart: 0,         // 0 = not turning
      turnFlipped: false,
      nextAutoAt: 0
    };
    this.windRev = 0;       // goes up whenever the wind state changes, so the server knows to tell clients
    this.scheduleNextWind(now);
  }

  wrapCol(c) {
    return ((c % this.cols) + this.cols) % this.cols;
  }

  // wipes everything, wind included. the gust timer starts over.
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

  // player actions

  // 3x3 brush, each cell filled 75% of the time. doesn't touch concrete.
  addSand(col, row) {
    const { rows, grid } = this;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        if (Math.random() >= 0.75) continue;
        const r = row + j;
        if (r < 0 || r >= rows) continue;
        const idx = r * this.cols + this.wrapCol(col + i);
        if (grid[idx] === CONCRETE) continue;
        grid[idx] = 1 + Math.floor(Math.random() * SAND_SHADES);
        if (r < this.topRow) this.topRow = r;
      }
    }
  }

  // drop a block with its top-left corner at (c, r). no rules: it overwrites
  // sand and replaces any block it overlaps.
  placeConcrete(c, r) {
    const B = this.block;
    c = this.wrapCol(c);
    r = clamp(r, 0, this.rows - B);

    for (let k = this.blocks.length - 1; k >= 0; k--) {
      const b = this.blocks[k];
      let dc = Math.abs(b.c - c);
      dc = Math.min(dc, this.cols - dc);   // shortest way around the world
      if (dc < B && Math.abs(b.r - r) < B) {
        this.setBlockCells(b, 0);
        this.blocks.splice(k, 1);
      }
    }

    const nb = { id: this.nextBlockId++, c, r };
    this.setBlockCells(nb, CONCRETE);
    this.blocks.push(nb);
    if (r < this.topRow) this.topRow = r;

    // keep the block list from growing forever, oldest goes first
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
        grid[(b.r + dj) * cols + this.wrapCol(b.c + di)] = state;
      }
    }
  }

  // wind

  startWind(now) {
    const w = this.wind;
    if (w.active) return;
    w.active = true;
    w.start = now;
    w.turnStart = 0;
    w.dir = Math.random() < 0.5 ? -1 : 1;
    w.nextDirCheck = now + WIND_DIR_CHECK_INTERVAL;
    this.windRev++;
    this.scheduleNextWind(now);   // gusts are spaced start to start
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

  // what the clients need to show the wind status
  windPublic(now) {
    const w = this.wind;
    return {
      active: w.active,
      dir: w.dir,
      remainingMs: w.active ? Math.max(0, WIND_DURATION - (now - w.start)) : 0
    };
  }

  // rolls for a direction change now and then. gives back a 0-1 multiplier,
  // 1 normally and 0 right at the moment the wind swings around.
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

  // 0-1: ramps up, ramps down, and gusts a bit in between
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

  // simulation

  // one tick (the server runs 60 of these a second)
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

  // walk topRow down past rows that have emptied out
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
    const pMove = 0.9 * strength;     // exposed grain gets pushed
    const pLift = 0.15 * strength;    // pushed grain hops up a row
    const pExtra = 0.7 * strength;    // pushed grain goes another cell

    // scan columns against the wind so a grain that moves downwind lands in a
    // column we already did and can't be moved twice. rows go top down for the
    // same reason with the hop. at the seam a grain can get moved twice, which
    // nobody will ever notice.
    const iStart = dir > 0 ? cols - 1 : 0;
    const iEnd = dir > 0 ? -1 : cols;
    const iStep = -dir;

    for (let j = Math.max(0, this.topRow); j < rows; j++) {
      for (let i = iStart; i !== iEnd; i += iStep) {
        const idx = j * cols + i;
        const state = grid[idx];
        if (state === 0) continue;
        if (state === CONCRETE) continue;   // wind doesn't move concrete

        // only grains with open air above get blown, buried ones are sheltered
        if (j > 0 && grid[idx - cols] !== 0) continue;
        if (Math.random() >= pMove) continue;

        let ci = i;
        let cj = j;
        let steps = 1;
        while (steps < 3 && Math.random() < pExtra) steps++;

        for (let s = 0; s < steps; s++) {
          let ni = ci + dir;
          if (ni < 0) ni = cols - 1;
          else if (ni >= cols) ni = 0;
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
    // bottom up and in place, so a grain only falls once per tick
    for (let j = rows - 2; j >= Math.max(0, this.topRow); j--) {
      const rowStart = j * cols;
      const belowStart = rowStart + cols;
      for (let i = 0; i < cols; i++) {
        const state = grid[rowStart + i];
        if (state === 0 || state === CONCRETE) continue;   // blocks fall in updateBlocks

        if (grid[belowStart + i] === 0) {
          grid[belowStart + i] = state;
          grid[rowStart + i] = 0;
          continue;
        }

        // blocked, try sliding down a diagonal. pick a side at random first.
        const d = Math.random() < 0.5 ? -1 : 1;
        let a = i + d;
        if (a < 0) a = cols - 1;
        else if (a >= cols) a = 0;
        let b = i - d;
        if (b < 0) b = cols - 1;
        else if (b >= cols) b = 0;

        if (grid[belowStart + a] === 0) {
          grid[belowStart + a] = state;
          grid[rowStart + i] = 0;
        } else if (grid[belowStart + b] === 0) {
          grid[belowStart + b] = state;
          grid[rowStart + i] = 0;
        }
      }
    }
  }

  // a block falls as one piece when everything under it is empty
  updateBlocks() {
    const { cols, rows, grid, block } = this;
    this.blocks.sort((a, b) => b.r - a.r);   // lowest first so stacks drop together
    for (const b of this.blocks) {
      for (let step = 0; step < this.fallSpeed; step++) {
        const belowRow = b.r + block;
        if (belowRow >= rows) break;
        let free = true;
        for (let di = 0; di < block; di++) {
          if (grid[belowRow * cols + this.wrapCol(b.c + di)] !== 0) { free = false; break; }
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
