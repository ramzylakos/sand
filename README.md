# Sand Sandbox (multiplayer)

A shared falling-sand world. Everyone drops sand or concrete blocks into the same world, and the wind is shared. Each person picks their own tool.

The simulation runs on the Node server; browsers send what you did and draw what comes back (Socket.IO).

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000 in two or more tabs.

## Controls

- **SAND / CONCRETE**: pick your own tool (only affects you).
- **Sand**: click and drag.
- **Concrete**: click to drop a 2x2 block (faint outline shows where).
- **WIND**: toggles the shared wind for everyone. It also gusts on its own now and then.
- **Pan** the world: arrow keys (or A/D), mouse wheel, or right-mouse drag.

## Deploy on Render

Option A: Blueprint (easiest)

1. Push this folder to a GitHub repo (`render.yaml` must be at the repo root).
2. In Render: **New -> Blueprint**, pick the repo, and click **Apply**.
3. When the deploy finishes, open the `onrender.com` URL Render gives you.

Option B: by hand

1. In Render: **New -> Web Service**, pick the repo.
2. Runtime **Node**, Build Command `npm ci`, Start Command `npm start`.
3. Under Advanced, set Health Check Path to `/health`.

Notes:

- Render sets `PORT` for you (the server already listens on it).
- WebSockets work on Render web services with no extra setup.
- Keep it at **one instance**. The world lives in that process's memory, so a redeploy or restart clears it.
- The **Free** instance type spins down after 15 minutes without incoming traffic (the world is cleared and the next visit takes a while to wake it). For an always-on world, use a paid instance type (change `plan: free` to `plan: starter` in `render.yaml`, or pick it in the dashboard).

## Settings (environment variables, all optional)

| Variable     | Default | Meaning                                         |
|--------------|---------|-------------------------------------------------|
| `WORLD_COLS` | 1600    | World width in cells (100-4000)                 |
| `WORLD_ROWS` | 80      | World height in cells (20-400)                  |
| `AUTO_WIND`  | on      | Set to `false` to stop random gusts             |

Simulation tuning (wind timing, block fall speed, and so on) is at the top of `simulation.js`.

## Files

- `render.yaml`: Render Blueprint
- `server.js`: Express + Socket.IO server, game loop, input validation and rate limits
- `simulation.js`: the sand, concrete and wind simulation (no networking)
- `public/index.html`, `public/sketch.js`: the p5 client
