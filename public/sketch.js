/*
 * Browser side. The world is simulated on the server; this file only
 *   - draws the part of the world you're looking at,
 *   - sends what you do (sand, concrete, wind),
 *   - applies the changes the server sends back.
 *
 * Which tool you have selected (sand / concrete) is local to your browser, so
 * everyone can pick their own.
 */

const w = 5;                       // screen pixels per grid cell
const PAN_SPEED = 4;               // cells per frame while an arrow key is held

// Filled in when the server says hello
let cols = 0, rows = 0, BLOCK = 2;
let grid = null;                   // Uint8Array, index = row * cols + col

// View
let cam = 0;                       // left edge of the screen, in cells (can be fractional)
let visCols = 0;                   // how many columns fit on screen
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

// Connection
let socket = null;
let connected = false;
let ready = false;                 // true once the first 'init' has arrived
let online = 1;
let pendingSand = [];              // [col, row, col, row, ...] waiting to be sent

// ---------- Tool state ----------
let tool = 'sand';                 // 'sand' | 'concrete'
let toolbar, sandBtn, concreteBtn, windButton, infoLabel;
let sandIcon, concreteIcon;
let uiHover = false;               // true while the mouse is over any UI button

// ---------- Wind state (mirrors the server) ----------
let wind = { active: false, dir: 1, stopping: false, remainingMs: 0, at: 0 };
let lastWindLabel = 'WIND';
let windIconOff, windIconR, windIconL;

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

// Wind icon points right; the left-blowing version is the mirror image.
const WIND_ICON = [
  '............',
  '.wwwwww.....',
  '............',
  '.........w..',
  '.........ww.',
  '.wwwwwwwwwww',
  '.........ww.',
  '.........w..',
  '............',
  '.wwwwwww....',
  '............',
  '............'
];
const WIND_ICON_OFF_COLORS = { w: [96, 115, 132] };
const WIND_ICON_ON_COLORS = { w: [31, 111, 176] };

function mirrorIcon(map) {
  return map.map((row) => row.split('').reverse().join(''));
}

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

// Keeps clicks on UI elements from also reaching the canvas handlers.
function guardUI(el) {
  el.elt.addEventListener('mousedown', (e) => e.stopPropagation());
  el.elt.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  el.elt.addEventListener('mouseenter', () => { uiHover = true; });
  el.elt.addEventListener('mouseleave', () => { uiHover = false; });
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

// ---------- Setup ----------
function setup() {
  pixelDensity(1);
  createCanvas(windowWidth, 400);
  noSmooth();
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());   // right-drag pans

  sandIcon = makeIcon(SAND_ICON, SAND_ICON_COLORS);
  concreteIcon = makeIcon(CONCRETE_ICON, CONCRETE_ICON_COLORS);
  windIconOff = makeIcon(WIND_ICON, WIND_ICON_OFF_COLORS);
  windIconR = makeIcon(WIND_ICON, WIND_ICON_ON_COLORS);
  windIconL = makeIcon(mirrorIcon(WIND_ICON), WIND_ICON_ON_COLORS);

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

  windButton = createButton('WIND');
  windButton.parent(toolbar);
  windButton.mousePressed(() => { if (socket && socket.connected) socket.emit('wind'); });
  guardUI(windButton);

  infoLabel = createDiv('');
  infoLabel.position(14, 108);
  infoLabel.style('font-family', '"Courier New", monospace');
  infoLabel.style('font-size', '12px');
  infoLabel.style('font-weight', 'bold');
  infoLabel.style('color', '#ffffff');
  infoLabel.style('text-shadow', '1px 1px 0 #1f2d3a');
  infoLabel.style('pointer-events', 'none');

  selectTool('sand');
  updateWindButton();
  updateInfoLabel();

  connect();
  setInterval(flushSand, 33);
}

// ---------- Networking ----------
function toArrayBuffer(data) {
  if (data instanceof ArrayBuffer) return data;
  // Typed array / Node-style Buffer: copy out exactly its bytes.
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
}

function connect() {
  socket = io();

  socket.on('connect', () => { connected = true; });
  socket.on('disconnect', () => { connected = false; });

  // Full state: sent on every (re)connect.
  socket.on('init', (d) => {
    cols = d.cols;
    rows = d.rows;
    BLOCK = d.block;
    grid = new Uint8Array(toArrayBuffer(d.grid));
    online = d.players;

    resizeCanvas(windowWidth, rows * w);
    noSmooth();
    const first = !ready;
    rebuildView();
    if (first) cam = Math.max(0, (cols - visCols) / 2);   // start in the middle of the world
    clampCam();

    applyWind(d.wind);
    updateInfoLabel();
    ready = true;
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

  socket.on('players', (n) => {
    online = n;
    updateInfoLabel();
  });
}

function flushSand() {
  if (!pendingSand.length) return;
  if (socket && socket.connected) {
    // Server accepts at most 64 points per message.
    for (let k = 0; k < pendingSand.length; k += 128) {
      socket.emit('sand', pendingSand.slice(k, k + 128));
    }
  }
  pendingSand = [];
}

// ---------- Wind UI ----------
function applyWind(s) {
  wind = { active: s.active, dir: s.dir, stopping: s.stopping, remainingMs: s.remainingMs, at: performance.now() };
  updateWindButton();
}

function setWindLabel(txt) {
  if (txt === lastWindLabel) return;
  lastWindLabel = txt;
  windButton.html(txt);
}

function updateWindButton() {
  const on = wind.active && !wind.stopping;
  const icon = !wind.active ? windIconOff : (wind.dir > 0 ? windIconR : windIconL);
  styleToolButton(windButton, icon, on);
  if (!wind.active) setWindLabel('WIND');
}

function updateWindLabel() {
  if (!wind.active) return;
  const remaining = Math.max(0, wind.remainingMs - (performance.now() - wind.at));
  setWindLabel('WIND ' + Math.ceil(remaining / 1000) + 's');
}

function updateInfoLabel() {
  infoLabel.html(
    'ONLINE: ' + online +
    '<br>PAN: ARROWS / SCROLL / RIGHT-DRAG'
  );
}

// ---------- View ----------
function rebuildView() {
  visCols = Math.min(cols, Math.ceil(width / w));
  img = createImage(visCols, rows);
  clampCam();
}

function clampCam() {
  cam = constrain(cam, 0, Math.max(0, cols - visCols));
}

function windowResized() {
  if (!ready) {
    resizeCanvas(windowWidth, height);
    noSmooth();
    return;
  }
  resizeCanvas(windowWidth, rows * w);
  noSmooth();
  rebuildView();
}

// ---------- Concrete helpers ----------
// Top-left cell of the block, centered on the mouse, in world coordinates.
function blockOrigin() {
  const c0 = Math.floor(cam);
  return {
    c: constrain(round(mouseX / w) - 1 + c0, 0, cols - BLOCK),
    r: constrain(round(mouseY / w) - 1, 0, rows - BLOCK)
  };
}

function mouseInCanvas() {
  return mouseX >= 0 && mouseX < width && mouseY >= 0 && mouseY < height;
}

// ---------- Input ----------
function mouseDragged() {
  if (!ready || uiHover) return;

  if (mouseButton === RIGHT) {
    cam -= movedX / w;
    clampCam();
    return;
  }
  if (mouseButton !== LEFT || tool !== 'sand') return;

  pendingSand.push(Math.floor(mouseX / w) + Math.floor(cam), Math.floor(mouseY / w));
}

function mousePressed() {
  if (!ready || uiHover || mouseButton !== LEFT) return;
  if (tool === 'concrete' && mouseInCanvas() && socket.connected) {
    const { c, r } = blockOrigin();
    socket.emit('concrete', [c, r]);
  }
}

function mouseWheel(e) {
  if (!ready) return;
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  cam += d / w;
  clampCam();
  return false;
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
  image(img, 0, 0, visCols * w, rows * w);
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

function draw() {
  background(bg[0], bg[1], bg[2]);

  if (!ready) {
    drawStatus('CONNECTING...');
    return;
  }

  // Keyboard panning
  if (keyIsDown(LEFT_ARROW) || keyIsDown(65)) cam -= PAN_SPEED;
  if (keyIsDown(RIGHT_ARROW) || keyIsDown(68)) cam += PAN_SPEED;
  clampCam();

  updateWindLabel();
  renderWorld();

  // Faint placement preview for the concrete block
  if (tool === 'concrete' && !uiHover && mouseInCanvas()) {
    const { c, r } = blockOrigin();
    push();
    strokeWeight(1);
    stroke(255, 255, 255, 140);
    fill(150, 150, 150, 60);
    rect((c - Math.floor(cam)) * w + 0.5, r * w + 0.5, BLOCK * w - 1, BLOCK * w - 1);
    pop();
  }

  // Where you are in the world
  if (cols > visCols) {
    noStroke();
    fill(0, 0, 0, 70);
    rect(0, height - 6, width, 6);
    fill(255, 255, 255, 180);
    rect((cam / cols) * width, height - 6, (visCols / cols) * width, 6);
  }

  if (!connected) {
    noStroke();
    fill(0, 0, 0, 120);
    rect(0, 0, width, height);
    drawStatus('RECONNECTING...');
  }
}
