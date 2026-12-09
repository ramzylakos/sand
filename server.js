'use strict';

/*
 * Sand sandbox server.
 *
 * The simulation lives here, so everyone sees the same world. Browsers only
 * send what the player did (sand, a concrete block, a wind toggle) and draw
 * what the server sends back.
 *
 * Messages
 *   server -> client
 *     init      { cols, rows, block, grid, wind, players }   on connect
 *     delta     Uint32Array bytes: (cellIndex << 3) | cellState, per changed cell
 *     snapshot  full grid bytes (sent instead of a delta when most cells changed)
 *     wind      { active, dir, stopping, remainingMs }
 *     players   number of people connected
 *   client -> server
 *     sand      [col, row, col, row, ...]  (up to 64 points)
 *     concrete  [col, row]                 (top-left cell of the block)
 *     wind      (toggle)
 */

const path = require('path');
const http = require('http');
const { performance } = require('perf_hooks');
const express = require('express');
const { Server } = require('socket.io');
const { World } = require('./simulation');

// ---------- Settings (override with environment variables) ----------
function intEnv(name, fallback, min, max) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

const PORT = intEnv('PORT', 3000, 1, 65535);
const COLS = intEnv('WORLD_COLS', 1600, 100, 4000);   // world width in cells
const ROWS = intEnv('WORLD_ROWS', 80, 20, 400);       // world height in cells
const BLOCK = 2;                                       // concrete block size in cells
const AUTO_WIND = process.env.AUTO_WIND !== 'false';   // random gusts when nobody presses the button

const SIM_HZ = 60;         // simulation ticks per second (the original ran one per frame)
const BROADCAST_HZ = 30;   // how often changes are sent to players
const STEP_MS = 1000 / SIM_HZ;
const BROADCAST_MS = 1000 / BROADCAST_HZ;

// ---------- World ----------
const world = new World({ cols: COLS, rows: ROWS, block: BLOCK, autoWind: AUTO_WIND }, performance.now());

// The grid exactly as the clients last saw it. New players are sent this (not
// the live grid) so the next delta lines up with what they have.
const sent = new Uint8Array(COLS * ROWS);
const scratch = new Uint32Array(COLS * ROWS);
let lastWindRev = world.windRev;

// ---------- HTTP ----------
const app = express();
app.disable('x-powered-by');
app.get('/health', (req, res) => res.type('text').send('ok'));
app.use('/vendor/p5', express.static(path.join(__dirname, 'node_modules', 'p5', 'lib')));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 1e5,
  perMessageDeflate: {
    threshold: 1024,
    serverNoContextTakeover: true,
    zlibDeflateOptions: { level: 3, memLevel: 7 }
  }
});

const playerCount = () => io.of('/').sockets.size;

// ---------- Rate limiting ----------
class Bucket {
  constructor(ratePerSec, burst) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.last = performance.now();
  }
  take(n = 1) {
    const now = performance.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) * this.rate) / 1000);
    this.last = now;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

// ---------- Sockets ----------
io.on('connection', (socket) => {
  const sandLimit = new Bucket(150, 300);     // brush points per second
  const concreteLimit = new Bucket(10, 10);   // blocks per second
  const windLimit = new Bucket(1, 3);         // wind toggles per second

  socket.emit('init', {
    cols: COLS,
    rows: ROWS,
    block: BLOCK,
    grid: Buffer.from(sent),
    wind: world.windPublic(performance.now()),
    players: playerCount()
  });
  io.emit('players', playerCount());

  socket.on('sand', (pts) => {
    if (!Array.isArray(pts) || pts.length === 0 || pts.length > 128 || pts.length % 2 !== 0) return;
    if (!sandLimit.take(pts.length / 2)) return;
    for (let k = 0; k < pts.length; k += 2) {
      const c = pts[k];
      const r = pts[k + 1];
      if (!Number.isInteger(c) || !Number.isInteger(r)) continue;
      if (c < -1 || c > COLS || r < -1 || r > ROWS) continue;
      world.addSand(c, r);
    }
  });

  socket.on('concrete', (pos) => {
    if (!Array.isArray(pos) || pos.length !== 2) return;
    const [c, r] = pos;
    if (!Number.isInteger(c) || !Number.isInteger(r)) return;
    if (!concreteLimit.take()) return;
    world.placeConcrete(c, r);
  });

  socket.on('wind', () => {
    if (!windLimit.take()) return;
    world.toggleWind(performance.now());
  });

  socket.on('disconnect', () => {
    io.emit('players', playerCount());
  });
});

// ---------- Broadcasting changes ----------
function broadcast() {
  const g = world.grid;
  let n = 0;
  for (let i = 0; i < g.length; i++) {
    const v = g[i];
    if (v !== sent[i]) {
      scratch[n++] = (i << 3) | v;
      sent[i] = v;
    }
  }
  if (n === 0 || playerCount() === 0) return;

  if (n > g.length / 4) {
    // Most of the world changed; a full snapshot is smaller than the delta.
    io.emit('snapshot', Buffer.from(sent));
  } else {
    io.emit('delta', Buffer.from(new Uint32Array(scratch.subarray(0, n)).buffer));
  }
}

// ---------- Main loop ----------
let last = performance.now();
let acc = 0;
let lastBroadcast = last;

setInterval(() => {
  try {
    const now = performance.now();
    const dt = now - last;
    last = now;

    // Nobody here: freeze the world and don't burn CPU.
    if (playerCount() === 0) {
      acc = 0;
      return;
    }

    acc = Math.min(acc + dt, STEP_MS * 5);   // don't try to catch up after a stall
    while (acc >= STEP_MS) {
      world.step(now);
      acc -= STEP_MS;
    }

    if (now - lastBroadcast >= BROADCAST_MS) {
      lastBroadcast = now;
      broadcast();
    }

    if (world.windRev !== lastWindRev) {
      lastWindRev = world.windRev;
      io.emit('wind', world.windPublic(now));
    }
  } catch (err) {
    console.error('tick failed:', err);
  }
}, 8);

// ---------- Start / stop ----------
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Sand sandbox listening on port ${PORT} (world ${COLS}x${ROWS} cells)`);
});

function shutdown() {
  console.log('Shutting down...');
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
