/*
 * Browser side. The world is simulated on the server; this file only
 *   - draws the part of the world you're looking at (and everyone's cursors),
 *   - sends what you do (sand, concrete, where your cursor is),
 *   - applies the changes the server sends back.
 *
 * Which tool you have selected (sand / concrete) is local to your browser, so
 * everyone can pick their own.
 *
 * Controls: click/drag or hold SPACE to drop the selected tool at your cursor.
 * Pan with arrow keys (or A/D), the mouse wheel, or a right-mouse drag.
 * Admin: Alt+Shift+R asks for the admin key and resets the world.
 */

let w = 5;                         // screen pixels per grid cell (chosen so the full height fits)
const PAN_SPEED = 4;               // cells per frame while an arrow key is held

// Filled in when the server says hello
let cols = 0, rows = 0, BLOCK = 2;
let grid = null;                   // Uint8Array, index = row * cols + col

// View
let cam = 0;                       // left edge of the screen, in cells (can be fractional)
let visCols = 0;                   // how many columns fit on screen
let offY = 0;                      // where the world's top edge sits on screen (world is bottom-aligned)
let img = null;                    // visCols x rows, redrawn every frame

const bg = [107, 143, 171];
const palette = [
  [239, 173, 98],
  [255, 129, 5],
  [251, 114, 1]
];
const CONCRETE = 4;
const concreteColors = [
  [244, 245, 226],
  [227, 227, 214]
];

// Connection and identity
let socket = null;
let connected = false;
let ready = false;                 // true once the first 'init' has arrived
let serverFull = false;
let joined = false;                // true once you've entered a name
let myId = null;
let myName = '';
let myColor = '#ffffff';
const others = new Map();          // id -> { name, color, x, y, tool }  (x < 0 = cursor hidden)

// Input
let pendingSand = [];              // [col, row, col, row, ...] waiting to be sent
let pouring = false;               // left mouse held down with the sand tool
let spaceHeld = false;
let lastPour = null;               // last cell sand was poured at (to fill gaps while dragging)
let mouseOut = false;              // mouse has left the window
let lastQx = null, lastQy = null, lastQt = null;   // last cursor position sent

// ---------- Tool state ----------
let tool = 'sand';                 // 'sand' | 'concrete'
let toolbar, sandBtn, concreteBtn, infoLabel;
let sandIcon, concreteIcon;
let uiHover = false;               // true while the mouse is over any UI button
let lastInfo = '';

// ---------- Wind state (mirrors the server) ----------
let wind = { active: false, dir: 1, remainingMs: 0, at: 0 };

// ---------- Pixel-art icons (12x12) ----------
const SAND_ICON = [
  '............',
  '............',
  '............',
  '.....oo.....',
  '....oaao....',
  '...oabaao...',
  '..oaabcaao..',
  '.oabaabbaao.',
  'oaabcaabaabo',
  'oabaabcaabao',
  'oooooooooooo',
  '............'
];
const SAND_ICON_COLORS = {
  o: [110, 70, 30],
  a: palette[0],
  b: palette[1],
  c: palette[2]
};

const CONCRETE_ICON = [
  '............',
  '.oooooooooo.',
  '.ollllllllo.',
  '.olggggggdo.',
  '.olgdgggggo.',
  '.olggggdggo.',
  '.olggggggdo.',
  '.olgdggggdo.',
  '.olggggggdo.',
  '.oddddddddo.',
  '.oooooooooo.',
  '............'
];
const CONCRETE_ICON_COLORS = {
  o: [50, 55, 60],
  l: [200, 200, 200],
  g: [150, 150, 150],
  d: [112, 112, 112]
};

// Cursor arrow (o = outline, c = player color)
const ARROW = [
  'o.......',
  'oo......',
  'oco.....',
  'occo....',
  'occco...',
  'occcco..',
  'occccco.',
  'occcooo.',
  'ococo...',
  'oo.oco..',
  'o..oco..',
  '....oo..'
];
const ARROW_SCALE = 2;
const arrowCache = new Map();      // color -> canvas

function makeIcon(map, colors) {
  const cv = document.createElement('canvas');
  cv.width = 12;
  cv.height = 12;
  const g = cv.getContext('2d');
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 12; x++) {
      const ch = map[y] && map[y][x];
      if (!ch || !colors[ch]) continue;
      const c = colors[ch];
      g.fillStyle = `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
      g.fillRect(x, y, 1, 1);
    }
  }
  return cv.toDataURL();
}

function getArrow(color) {
  let cv = arrowCache.get(color);
  if (cv) return cv;
  cv = document.createElement('canvas');
  cv.width = ARROW[0].length;
  cv.height = ARROW.length;
  const g = cv.getContext('2d');
  for (let y = 0; y < ARROW.length; y++) {
    for (let x = 0; x < ARROW[y].length; x++) {
      const ch = ARROW[y][x];
      if (ch === '.') continue;
      g.fillStyle = ch === 'o' ? '#1f2d3a' : color;
      g.fillRect(x, y, 1, 1);
    }
  }
  arrowCache.set(color, cv);
  return cv;
}

// Keeps clicks on UI elements from also reaching the canvas handlers.
function guardUI(el) {
  el.attribute('tabindex', '-1');   // SPACE must never "press" a focused button
  el.elt.addEventListener('mousedown', (e) => e.stopPropagation());
  el.elt.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  el.elt.addEventListener('mouseenter', () => { uiHover = true; });
  el.elt.addEventListener('mouseleave', () => { uiHover = false; });
  el.elt.addEventListener('click', () => el.elt.blur());
}

function styleToolButton(btn, iconUrl, selected) {
  btn.style('width', '72px');
  btn.style('height', '72px');
  btn.style('box-sizing', 'border-box');
  btn.style('border', 'none');
  btn.style('padding', '0 0 6px 0');
  btn.style('display', 'flex');
  btn.style('align-items', 'flex-end');
  btn.style('justify-content', 'center');
  btn.style('cursor', 'pointer');
  btn.style('font-family', '"Courier New", monospace');
  btn.style('font-weight', 'bold');
  btn.style('font-size', '11px');
  btn.style('line-height', '1');
  btn.style('letter-spacing', '0.5px');
  btn.style('color', '#1f2d3a');
  btn.style('background-image', `url(${iconUrl})`);
  btn.style('background-size', '48px 48px');
  btn.style('background-repeat', 'no-repeat');
  btn.style('background-position', 'center 6px');
  btn.style('image-rendering', 'pixelated');
  btn.style('background-color', selected ? '#e8f1f7' : '#8fb0cb');
  // Notched "pixel" border; gold when selected
  const bc = selected ? '#ffd34e' : '#1f2d3a';
  btn.style(
    'box-shadow',
    `-4px 0 0 0 ${bc}, 4px 0 0 0 ${bc}, 0 -4px 0 0 ${bc}, 0 4px 0 0 ${bc}`
  );
}

function selectTool(name) {
  tool = name;
  styleToolButton(sandBtn, sandIcon, tool === 'sand');
  styleToolButton(concreteBtn, concreteIcon, tool === 'concrete');
}

// ---------- Name screen ----------
function cleanName(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 16).trim();
  return s || 'Guest';
}

function setJoinStatus(txt) {
  const el = document.getElementById('joinStatus');
  if (el) el.textContent = txt;
}

function setupJoinScreen() {
  const overlay = document.getElementById('join');
  const form = document.getElementById('joinForm');
  const input = document.getElementById('nameInput');

  try { input.value = localStorage.getItem('sandName') || ''; } catch (e) { /* storage blocked: fine */ }
  setTimeout(() => input.focus(), 50);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = input.value.trim();
    myName = cleanName(typed);
    try { localStorage.setItem('sandName', typed); } catch (err) { /* ignore */ }
    joined = true;
    overlay.style.display = 'none';
    input.blur();
    if (ready) socket.emit('join', { name: myName });   // otherwise sent as soon as 'init' arrives
  });
}

// ---------- Setup ----------
function setup() {
  pixelDensity(1);
  createCanvas(windowWidth, windowHeight);
  noSmooth();
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());   // right-drag pans

  sandIcon = makeIcon(SAND_ICON, SAND_ICON_COLORS);
  concreteIcon = makeIcon(CONCRETE_ICON, CONCRETE_ICON_COLORS);

  toolbar = createDiv();
  toolbar.position(14, 14);
  toolbar.style('display', 'flex');
  toolbar.style('gap', '16px');

  sandBtn = createButton('SAND');
  sandBtn.parent(toolbar);
  sandBtn.mousePressed(() => selectTool('sand'));
  guardUI(sandBtn);

  concreteBtn = createButton('CONCRETE');
  concreteBtn.parent(toolbar);
  concreteBtn.mousePressed(() => selectTool('concrete'));
  guardUI(concreteBtn);

  infoLabel = createDiv('');
  infoLabel.position(14, 108);
  infoLabel.style('font-family', '"Courier New", monospace');
  infoLabel.style('font-size', '12px');
  infoLabel.style('font-weight', 'bold');
  infoLabel.style('color', '#ffffff');
  infoLabel.style('text-shadow', '1px 1px 0 #1f2d3a');
  infoLabel.style('pointer-events', 'none');
  infoLabel.style('line-height', '1.5');

  selectTool('sand');
  setupJoinScreen();

  // Track the mouse leaving the window, and stuck keys/buttons when focus is lost.
  window.addEventListener('mousemove', () => { mouseOut = false; });
  document.documentElement.addEventListener('mouseleave', () => { mouseOut = true; });
  window.addEventListener('blur', () => { pouring = false; spaceHeld = false; });

  // Secret admin shortcut: Alt+Shift+R
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyR') {
      e.preventDefault();
      adminReset();
    }
  });

  connect();
  setInterval(tickInput, 33);
  setInterval(sendCursor, 66);
}

// ---------- Networking ----------
function toArrayBuffer(data) {
  if (data instanceof ArrayBuffer) return data;
  // Typed array / Node-style Buffer: copy out exactly its bytes.
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
}

function makeOther(p) {
  return {
    name: p.name,
    color: p.color,
    x: p.x < 0 ? -1 : p.x / 4,
    y: p.y < 0 ? -1 : p.y / 4,
    tool: p.tool || 0
  };
}

function connect() {
  socket = io();

  socket.on('connect', () => {
    connected = true;
    setJoinStatus('Connected');
  });
  socket.on('disconnect', () => {
    connected = false;
    setJoinStatus('Reconnecting...');
  });
  socket.on('full', () => {
    serverFull = true;
    setJoinStatus('The server is full right now. Try again in a bit.');
  });

  // Full state: sent on every (re)connect.
  socket.on('init', (d) => {
    cols = d.cols;
    rows = d.rows;
    BLOCK = d.block;
    grid = new Uint8Array(toArrayBuffer(d.grid));
    myId = d.id;

    others.clear();
    for (const p of d.players) {
      if (p.id !== myId) others.set(p.id, makeOther(p));
    }

    resizeCanvas(windowWidth, windowHeight);
    noSmooth();
    const first = !ready;
    computeLayout();
    if (first) cam = Math.max(0, (cols - visCols) / 2);   // start in the middle of the world
    clampCam();

    applyWind(d.wind);
    lastQx = null;                                         // make sure our cursor gets re-sent
    ready = true;
    if (joined) socket.emit('join', { name: myName });     // reconnects keep your name
  });

  // Changed cells only.
  socket.on('delta', (buf) => {
    if (!grid) return;
    const u = new Uint32Array(toArrayBuffer(buf));
    for (let k = 0; k < u.length; k++) {
      const v = u[k];
      grid[v >>> 3] = v & 7;
    }
  });

  // Whole grid (the server sends this instead of a delta when most cells changed).
  socket.on('snapshot', (buf) => {
    if (!grid) return;
    grid.set(new Uint8Array(toArrayBuffer(buf)));
  });

  socket.on('wind', applyWind);

  socket.on('joined', (p) => {
    if (p.id === myId) {
      myName = p.name;
      myColor = p.color;
    } else {
      others.set(p.id, makeOther({ name: p.name, color: p.color, x: -1, y: -1, tool: 0 }));
    }
  });

  socket.on('left', (id) => {
    others.delete(id);
  });

  socket.on('cursors', (list) => {
    for (const [id, qx, qy, t] of list) {
      const o = others.get(id);
      if (!o) continue;
      o.x = qx < 0 ? -1 : qx / 4;
      o.y = qx < 0 ? -1 : qy / 4;
      o.tool = t;
    }
  });
}

// Runs every 33 ms: pours sand while you hold the mouse button or SPACE, and sends it.
function tickInput() {
  if (!ready || !joined) return;

  const pouringNow = tool === 'sand' && (pouring || spaceHeld) && mouseInCanvas() && !uiHover;
  if (pouringNow) {
    queueSandTo(Math.floor(mouseX / w) + Math.floor(cam), Math.floor((mouseY - offY) / w));
  } else {
    lastPour = null;
  }

  flushSand();
}

function flushSand() {
  if (!pendingSand.length) return;
  if (socket.connected) {
    // Server accepts at most 64 points (128 numbers) per message.
    for (let k = 0; k < pendingSand.length; k += 128) {
      socket.emit('sand', pendingSand.slice(k, k + 128));
    }
  }
  pendingSand = [];
}

function pushPoint(c, r) {
  if (c >= -1 && c <= cols && r >= -1 && r <= rows) pendingSand.push(c, r);
}

// Adds the current cell, plus a few cells in between if the mouse moved fast.
function queueSandTo(c, r) {
  if (lastPour) {
    const dx = c - lastPour.c;
    const dy = r - lastPour.r;
    const dist = Math.hypot(dx, dy);
    if (dist > 3 && dist <= 60) {
      const n = Math.min(4, Math.ceil(dist / 3));
      for (let k = 1; k < n; k++) {
        pushPoint(lastPour.c + Math.round((dx * k) / n), lastPour.r + Math.round((dy * k) / n));
      }
    }
  }
  pushPoint(c, r);
  lastPour = { c, r };
}

// Runs every 66 ms: tells everyone where your cursor is (only when it changed).
function sendCursor() {
  if (!ready || !joined || !socket.connected) return;
  let qx = -1, qy = -1;
  if (mouseInCanvas() && !uiHover) {
    const x = Math.round((mouseX / w + Math.floor(cam)) * 4);
    const y = Math.round(((mouseY - offY) / w) * 4);
    if (y >= 0 && y <= rows * 4) { qx = x; qy = y; }
  }
  const t = tool === 'concrete' ? 1 : 0;
  if (qx === lastQx && qy === lastQy && t === lastQt) return;
  lastQx = qx; lastQy = qy; lastQt = t;
  socket.emit('cursor', [qx, qy, t]);
}

function dropConcrete() {
  if (!socket.connected) return;
  const { c, r } = blockOrigin();
  socket.emit('concrete', [c, r]);
}

function adminReset() {
  if (!socket || !socket.connected) return;
  const key = window.prompt('Admin key (this wipes the world for everyone):');
  if (!key) return;
  socket.emit('admin:reset', key, (res) => {
    window.alert(res && res.ok ? 'The world was reset.' : 'Reset failed: ' + ((res && res.error) || 'no answer from the server'));
  });
}

// ---------- Wind status ----------
function applyWind(s) {
  wind = { active: s.active, dir: s.dir, remainingMs: s.remainingMs, at: performance.now() };
}

function refreshInfo() {
  const count = others.size + (joined ? 1 : 0);
  let html = 'ONLINE: ' + count +
    '<br>SPACE: DROP AT CURSOR' +
    '<br>PAN: ARROWS / SCROLL / RIGHT-DRAG';
  if (wind.active) {
    const remaining = Math.max(0, wind.remainingMs - (performance.now() - wind.at));
    html += '<br>WIND ' + (wind.dir > 0 ? '&rarr;' : '&larr;') + ' ' + Math.ceil(remaining / 1000) + 'S';
  }
  if (html !== lastInfo) {
    lastInfo = html;
    infoLabel.html(html);
  }
}

// ---------- View ----------
// Pick a cell size so the world's full height fits in the window, and
// bottom-align the world so the ground is always visible.
function computeLayout() {
  w = constrain(Math.floor(height / rows), 2, 6);
  offY = height - rows * w;
  visCols = Math.min(cols, Math.ceil(width / w));
  img = createImage(visCols, rows);
  clampCam();
}

function clampCam() {
  cam = constrain(cam, 0, Math.max(0, cols - visCols));
}

function windowResized() {
  resizeCanvas(windowWidth, windowHeight);
  noSmooth();
  if (ready) computeLayout();
}

// ---------- Concrete helpers ----------
// Top-left cell of the block, centered on the mouse, in world coordinates.
function blockOrigin() {
  return {
    c: constrain(round(mouseX / w) - 1 + Math.floor(cam), 0, cols - BLOCK),
    r: constrain(round((mouseY - offY) / w) - 1, 0, rows - BLOCK)
  };
}

function mouseInCanvas() {
  return !mouseOut && mouseX >= 0 && mouseX < width && mouseY >= 0 && mouseY < height;
}

// ---------- Input ----------
function mousePressed() {
  if (!ready || !joined || uiHover || mouseButton !== LEFT || !mouseInCanvas()) return;
  if (tool === 'sand') {
    pouring = true;                              // the 33 ms tick keeps pouring while held
    queueSandTo(Math.floor(mouseX / w) + Math.floor(cam), Math.floor((mouseY - offY) / w));
    flushSand();                                 // drop sand right now, even for a very quick click
  } else {
    dropConcrete();
  }
}

function mouseReleased() {
  pouring = false;
}

function mouseDragged() {
  if (!ready || uiHover) return;
  if (mouseButton === RIGHT) {
    cam -= movedX / w;
    clampCam();
  }
}

function mouseWheel(e) {
  if (!ready) return;
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  cam += d / w;
  clampCam();
  return false;
}

function isTyping(e) {
  const t = e && e.target;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');
}

function keyPressed(e) {
  if (!joined || isTyping(e) || keyCode !== 32) return;
  if (!(e && e.repeat)) {
    spaceHeld = true;                                  // sand: pours while held
    if (tool === 'concrete' && mouseInCanvas() && !uiHover) dropConcrete();   // concrete: one per press
  }
  return false;                                        // don't scroll the page
}

function keyReleased() {
  if (keyCode === 32) spaceHeld = false;
}

// ---------- Drawing ----------
function renderWorld() {
  const c0 = Math.floor(cam);
  img.loadPixels();
  const px = img.pixels;
  let p = 0;
  for (let j = 0; j < rows; j++) {
    const rowStart = j * cols + c0;
    for (let i = 0; i < visCols; i++, p += 4) {
      const s = grid[rowStart + i];
      let c;
      if (s === 0) {
        c = bg;
      } else if (s === CONCRETE) {
        c = concreteColors[((c0 + i) + j) & 1];
      } else {
        c = palette[s - 1];
      }
      px[p]     = c[0];
      px[p + 1] = c[1];
      px[p + 2] = c[2];
      px[p + 3] = 255;
    }
  }
  img.updatePixels();
  image(img, 0, offY, visCols * w, rows * w);
}

function drawStatus(msg) {
  noStroke();
  fill(255);
  textFont('Courier New');
  textStyle(BOLD);
  textSize(18);
  textAlign(CENTER, CENTER);
  text(msg, width / 2, height / 2);
}

// A name label in the player's color.
function drawTag(name, color, x, y) {
  const ctx = drawingContext;
  ctx.save();
  ctx.font = 'bold 11px "Courier New", monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const tw = Math.ceil(ctx.measureText(name).width);
  const bx = Math.round(x);
  const by = Math.round(y);
  ctx.fillStyle = '#1f2d3a';
  ctx.fillRect(bx - 1, by - 13, tw + 12, 18);
  ctx.fillStyle = color;
  ctx.fillRect(bx, by - 12, tw + 10, 16);
  ctx.fillStyle = '#10202c';
  ctx.fillText(name, bx + 5, by);
  ctx.restore();
}

function drawCursors() {
  const c0 = Math.floor(cam);
  const ctx = drawingContext;

  for (const o of others.values()) {
    if (o.x < 0) continue;
    const sx = (o.x - c0) * w;
    const sy = o.y * w + offY;
    if (sx < -80 || sx > width + 80 || sy < -40 || sy > height + 40) continue;

    if (o.tool === 1) {
      // They're holding concrete: show the block they're about to drop.
      const bc = Math.round(o.x) - 1;
      const br = Math.round(o.y) - 1;
      push();
      strokeWeight(1);
      stroke(o.color);
      fill(150, 150, 150, 50);
      rect((bc - c0) * w + 0.5, br * w + offY + 0.5, BLOCK * w - 1, BLOCK * w - 1);
      pop();
    }

    const arrow = getArrow(o.color);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(arrow, Math.round(sx), Math.round(sy), arrow.width * ARROW_SCALE, arrow.height * ARROW_SCALE);
    drawTag(o.name, o.color, sx + 14, sy + 26);
  }

  // Your own name, next to your own (system) cursor.
  if (joined && mouseInCanvas() && !uiHover) {
    drawTag(myName, myColor, mouseX + 14, mouseY + 26);
  }
}

function draw() {
  background(bg[0], bg[1], bg[2]);

  if (!ready) {
    drawStatus(serverFull ? 'SERVER FULL - TRY AGAIN LATER' : 'CONNECTING...');
    return;
  }

  // Keyboard panning
  if (!isTypingNow()) {
    if (keyIsDown(LEFT_ARROW) || keyIsDown(65)) cam -= PAN_SPEED;
    if (keyIsDown(RIGHT_ARROW) || keyIsDown(68)) cam += PAN_SPEED;
    clampCam();
  }

  renderWorld();
  drawCursors();

  // Faint placement preview for the concrete block
  if (joined && tool === 'concrete' && !uiHover && mouseInCanvas()) {
    const { c, r } = blockOrigin();
    push();
    strokeWeight(1);
    stroke(255, 255, 255, 140);
    fill(150, 150, 150, 60);
    rect((c - Math.floor(cam)) * w + 0.5, r * w + offY + 0.5, BLOCK * w - 1, BLOCK * w - 1);
    pop();
  }

  // Where you (and everyone else) are in the world
  if (cols > visCols) {
    noStroke();
    fill(0, 0, 0, 70);
    rect(0, height - 6, width, 6);
    fill(255, 255, 255, 180);
    rect((cam / cols) * width, height - 6, (visCols / cols) * width, 6);
    for (const o of others.values()) {
      if (o.x < 0) continue;
      fill(o.color);
      rect(constrain((o.x / cols) * width - 2, 0, width - 4), height - 6, 4, 6);
    }
  }

  refreshInfo();

  if (!connected) {
    noStroke();
    fill(0, 0, 0, 120);
    rect(0, 0, width, height);
    drawStatus('RECONNECTING...');
  }
}

function isTypingNow() {
  const a = document.activeElement;
  return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
}
