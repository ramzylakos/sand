# Sandbox (multiplayer)

A shared falling-sand world. Everyone drops sand or concrete blocks into the same world and sees each other's cursors. Each person picks their own tool. The world loops around left to right, so you can keep scrolling in one direction forever.

The simulation runs on the Node server; browsers send what you did and draw what comes back (Socket.IO).

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000 in two or more tabs. To try the admin reset locally: `ADMIN_KEY=test npm start` (on Windows PowerShell: `$env:ADMIN_KEY="test"; npm start`).

## Controls

- **Name screen**: type a name when you arrive. It's shown next to your cursor, and everyone else sees your cursor with your name.
- **SAND / CONCRETE buttons**: pick your own tool (only affects you).
- **Sand**: press the mouse button (a click drops sand; hold or drag to keep pouring).
- **Concrete**: click to drop a 2x2 block (a faint outline shows where).
- **Spacebar**: drops the selected tool at your cursor. Sand pours while you hold it; concrete drops one block per press.
- **Wind**: blows by itself every 2 minutes for 30 seconds (it can swing around mid-gust). A "WIND" line appears under the buttons while it's blowing.
- **Pan** the world: arrow keys (or A/D), mouse wheel, or right-mouse drag. It never ends, it wraps back around (sand, wind and concrete cross the seam too). The bar at the bottom shows where you and others are.

## Resetting the world (admin)

Press **Alt + Shift + R** in the browser, type the admin key, and the world is wiped for everyone (sand, concrete and wind).

The key is the `ADMIN_KEY` environment variable on the server. If it isn't set, the shortcut does nothing, so nobody can reset it. The check happens on the server, so just knowing the shortcut isn't enough.

You can also reset by restarting or redeploying the service (the world lives in memory), but the shortcut is instant and doesn't kick anyone off.

## Deploy on Render

Option A: Blueprint (easiest)

1. Push this folder to a GitHub repo (`render.yaml` must be at the repo root).
2. In Render: **New -> Blueprint**, pick the repo, enter a value for `ADMIN_KEY` when asked, and click **Apply**.
3. When the deploy finishes, open the `onrender.com` URL Render gives you.

Option B: by hand

1. In Render: **New -> Web Service**, pick the repo.
2. Runtime **Node**, Build Command `npm ci`, Start Command `npm start`.
3. Under Advanced, set Health Check Path to `/health`.
4. Under **Environment**, add `ADMIN_KEY` with a secret value only you know.

To update after changing files on GitHub: Render redeploys automatically on every commit (Auto-Deploy). Adding or changing an environment variable also triggers a redeploy.

Notes:

- Render sets `PORT` for you (the server already listens on it).
- WebSockets work on Render web services with no extra setup.
- Keep it at **one instance**. The world lives in that process's memory, so a redeploy or restart clears it.
- The **Free** instance type spins down after 15 minutes without incoming traffic (the world is cleared and the next visit takes about a minute to wake it). For an always-on world, use a paid instance type (change `plan: free` to `plan: starter` in `render.yaml`, or pick it in the dashboard).

## How many people at once?

There's no limit in the code unless you set `MAX_PLAYERS`. In practice the limit is the server's CPU and memory: the simulation is cheap (a fraction of a millisecond per tick), and what grows with the player count is how much data is sent to each person while things are moving. If you want a safety cap, set `MAX_PLAYERS` (for example `50`); people past the cap see "server full".

## Settings (environment variables, all optional except ADMIN_KEY if you want resets)

| Variable             | Default | Meaning                                                     |
|----------------------|---------|-------------------------------------------------------------|
| `ADMIN_KEY`          | (none)  | Secret for the Alt+Shift+R reset. No key = reset disabled   |
| `WIND_EVERY_SECONDS` | 120     | How often a gust starts. `0` turns wind off                 |
| `MAX_PLAYERS`        | 0       | Cap on people connected at once. `0` = no limit             |
| `WORLD_COLS`         | 1600    | World width in cells (100-4000)                             |
| `WORLD_ROWS`         | 160     | World height in cells (20-400)                              |

Simulation tuning (gust length, block fall speed, and so on) is at the top of `simulation.js`.

## Files

- `render.yaml`: Render Blueprint
- `server.js`: Express + Socket.IO server, game loop, players and cursors, admin reset, input validation and rate limits
- `simulation.js`: the sand, concrete and wind simulation (no networking)
- `public/index.html`, `public/sketch.js`: the page, name screen and p5 client
