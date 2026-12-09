'use strict';

/*
 * Sand sandbox server.
 *
 * The simulation lives here, so everyone sees the same world. Browsers only
 * send what the player did (sand, a concrete block, where their cursor is)
 * and draw what the server sends back.
 *
 * Messages
 *   server -> client
 *     init      { id, cols, rows, block, grid, wind, players }   on connect
 *     joined    { id, name, color }                              someone entered a name
 *     left      id                                               someone left
 *     cursors   [[id, x*4, y*4, tool], ...]                      x < 0 = cursor hidden
 *     delta     Uint32Array bytes: (cellIndex << 3) | cellState, per changed cell
 *     snapshot  full grid bytes (sent instead of a delta when most cells changed)
 *     wind      { active, dir, remainingMs }
 *     full      the server is at MAX_PLAYERS (then the connection is closed)
 *   client -> server
 *     join      { name }
 *     cursor    [x*4, y*4, tool]          x < 0 = hidden
 *     sand      [col, row, col, row, ...]  (up to 64 points)
 *     concrete  [col, row]                 (top-left cell of the block)
 *     admin:reset  (key, ack)              wipes the world if key === ADMIN_KEY
 */

const path = require('path');
const http = require('http');
const crypto = require('crypto');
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
const ROWS = intEnv('WORLD_ROWS', 160, 20, 400);      // world height in cells
const BLOCK = 2;                                       // concrete block size in cells
const WIND_EVERY_MS = intEnv('WIND_EVERY_SECONDS', 120, 0, 86400) * 1000;   // 0 = never
const MAX_PLAYERS = intEnv('MAX_PLAYERS', 0, 0, 100000);                    // 0 = no limit
const ADMIN_KEY = process.env.ADMIN_KEY || '';          // empty = admin reset disabled

const SIM_HZ = 60;         // simulation ticks per second
const BROADCAST_HZ = 30;   // how often world changes are sent to players
const CURSOR_HZ = 15;      // how often cursor positions are sent to players
const STEP_MS = 1000 / SIM_HZ;
const BROADCAST_MS = 1000 / BROADCAST_HZ;
const CURSOR_MS = 1000 / CURSOR_HZ;

// ---------- World ----------
// Simulation time only moves while someone is connected, so the wind timer
// pauses together with the world.
let simTime = 0;
const world = new World({ cols: COLS, rows: ROWS, block: BLOCK, windEveryMs: WIND_EVERY_MS }, simTime);

// The grid exactly as the clients last saw it. New players are sent this (not
// the live grid) so the next delta lines up with what they have.
const sent = new Uint8Array(COLS * ROWS);
const scratch = new Uint32Array(COLS * ROWS);
let lastWindRev = world.windRev;

// ---------- Players ----------
const players = new Map();       // socket.id -> { id, name, color, joined, x, y, tool }
const dirtyCursors = new Set();  // players whose cursor moved since the last cursor broadcast
let nextPlayerId = 1;

function hslToHex(h, s, l) {
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const hex = (x) => Math.round(255 * x).toString(16).padStart(2, '0');
  return `#${hex(f(0))}${hex(f(8))}${hex(f(4))}`;
}

// Spread colors around the wheel so neighbours in join order look different.
const colorFor = (id) => hslToHex((id * 137.508) % 360, 80, 58);

// Control characters, zero-width and bidirectional-override characters.
const BAD_NAME_CHARS = new RegExp(
  '[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff]',
  'g'
);

function cleanName(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(BAD_NAME_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16)
    .trim();
  return s || 'Guest';
}

const roster = () =>
  [...players.values()]
    .filter((p) => p.joined)
    .map((p) => ({ id: p.id, name: p.name, color: p.color, x: p.x, y: p.y, tool: p.tool }));

// Constant-time key comparison (hash first so the lengths always match).
function keyMatches(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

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
  if (MAX_PLAYERS > 0 && playerCount() > MAX_PLAYERS) {
    socket.emit('full');
    socket.disconnect(true);
    return;
  }

  const me = { id: nextPlayerId++, name: '', color: '', joined: false, x: -1, y: -1, tool: 0 };
  players.set(socket.id, me);

  const sandLimit = new Bucket(240, 480);     // brush points per second
  const concreteLimit = new Bucket(10, 10);   // blocks per second
  const cursorLimit = new Bucket(40, 40);     // cursor updates per second
  const adminLimit = new Bucket(5 / 60, 5);   // admin attempts: 5, then one per 12 seconds

  socket.emit('init', {
    id: me.id,
    cols: COLS,
    rows: ROWS,
    block: BLOCK,
    grid: Buffer.from(sent),
    wind: world.windPublic(simTime),
    players: roster()
  });

  socket.on('join', (data) => {
    if (me.joined) return;
    me.name = cleanName(data && data.name);
    me.color = colorFor(me.id);
    me.joined = true;
    io.emit('joined', { id: me.id, name: me.name, color: me.color });
  });

  socket.on('cursor', (c) => {
    if (!me.joined || !Array.isArray(c) || c.length !== 3) return;
    if (!cursorLimit.take()) return;
    const [x, y, tool] = c;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < 0 || y < 0 || x > COLS * 4 || y > ROWS * 4) {
      me.x = -1;
      me.y = -1;
    } else {
      me.x = Math.round(x);
      me.y = Math.round(y);
    }
    me.tool = tool === 1 ? 1 : 0;
    dirtyCursors.add(me);
  });

  socket.on('sand', (pts) => {
    if (!me.joined) return;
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
    if (!me.joined || !Array.isArray(pos) || pos.length !== 2) return;
    const [c, r] = pos;
    if (!Number.isInteger(c) || !Number.isInteger(r)) return;
    if (!concreteLimit.take()) return;
    world.placeConcrete(c, r);
  });

  socket.on('admin:reset', (key, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!ADMIN_KEY) return reply({ ok: false, error: 'ADMIN_KEY is not set on the server.' });
    if (!adminLimit.take()) return reply({ ok: false, error: 'Too many attempts. Wait a bit and try again.' });
    if (typeof key !== 'string' || !keyMatches(key, ADMIN_KEY)) return reply({ ok: false, error: 'Wrong key.' });
    world.reset(simTime);
    console.log(`World reset by admin (player ${me.id}, ${me.name || 'unnamed'})`);
    reply({ ok: true });
  });

  socket.on('disconnect', () => {
    players.delete(socket.id);
    dirtyCursors.delete(me);
    if (me.joined) io.emit('left', me.id);
  });
});

// ---------- Broadcasting ----------
function broadcast() {
  const g = world.grid;
  if (Buffer.compare(g, sent) === 0) return;   // nothing changed (fast native compare)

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

function broadcastCursors() {
  if (dirtyCursors.size === 0) return;
  const out = [];
  for (const p of dirtyCursors) out.push([p.id, p.x, p.y, p.tool]);
  dirtyCursors.clear();
  io.emit('cursors', out);
}

// ---------- Main loop ----------
let last = performance.now();
let acc = 0;
let lastBroadcast = last;
let lastCursorBroadcast = last;

setInterval(() => {
  try {
    const now = performance.now();
    const dt = now - last;
    last = now;

    // Nobody here: freeze the world (and its clock) and don't burn CPU.
    if (playerCount() === 0) {
      acc = 0;
      return;
    }

    acc = Math.min(acc + dt, STEP_MS * 5);   // don't try to catch up after a stall
    while (acc >= STEP_MS) {
      simTime += STEP_MS;
      world.step(simTime);
      acc -= STEP_MS;
    }

    if (now - lastBroadcast >= BROADCAST_MS) {
      lastBroadcast = now;
      broadcast();
    }

    if (now - lastCursorBroadcast >= CURSOR_MS) {
      lastCursorBroadcast = now;
      broadcastCursors();
    }

    if (world.windRev !== lastWindRev) {
      lastWindRev = world.windRev;
      io.emit('wind', world.windPublic(simTime));
    }
  } catch (err) {
    console.error('tick failed:', err);
  }
}, 8);

// ---------- Start / stop ----------
server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `Sand sandbox listening on port ${PORT} (world ${COLS}x${ROWS} cells, ` +
    `wind every ${WIND_EVERY_MS / 1000}s, ` +
    `${MAX_PLAYERS > 0 ? 'max ' + MAX_PLAYERS + ' players' : 'no player limit'}, ` +
    `admin reset ${ADMIN_KEY ? 'enabled' : 'disabled (set ADMIN_KEY)'})`
  );
});

function shutdown() {
  console.log('Shutting down...');
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
