# Cosmic Four

**Cosmic Four** is a real-time, 2-player, room-code-based online Connect Four game built exclusively with **Node.js built-in modules** (`node:http`, `node:crypto`, `node:fs`, `node:path`, `node:test`) and vanilla HTML/CSS/JavaScript—with **zero external npm dependencies** or build tools.

## Features

- **Server-Authoritative Multiplayer**: All board state, turn validation, gravity drops, win/draw detection, and rematches are enforced on the server over a custom RFC 6455 WebSocket layer (`/ws`).
- **Short Room Codes & Invite Links**: Create a room to get a 6-character code (excluding ambiguous `0/O/1/I/L`) or share a `/?room=CODE` invite link.
- **Private Player Tokens & Reconnects**: Each player receives a cryptographically random private token (`sessionStorage` per tab) that is never exposed to the opponent. Refreshing a tab or recovering from a network drop automatically reconnects the player to their exact seat and board state while notifying the opponent.
- **Illegal Move & Tampering Validation**: Rejects wrong-turn moves, out-of-bounds or non-integer columns, full columns, moves in waiting/finished/closed rooms, room joins when full (2/2), and mismatched player tokens.
- **Fair Rematches**: Mutual rematch agreement clears the board and alternates which player moves first.
- **Responsive Desktop & Mobile UI**: Works smoothly from 360px portrait phones to wide desktop monitors, with column tap targets, drop animations, winning-line highlights, keyboard shortcuts (`1`–`7`), and optional synthesized Web Audio sound effects.

---

## Requirements

- **Node.js 20+** (tested on Node.js 24; uses only Node built-in modules)
- No `npm install` needed.

---

## Local Play

1. Open a terminal in the project folder (`Cosmic Four`):
   ```bash
   node server.js
   ```
   *(Or `npm start`.)*
2. By default the server listens on `0.0.0.0` and port `3000` (or `process.env.PORT` if set).
3. Open **two browser tabs or two browser windows** to:
   ```text
   http://localhost:3000
   ```
4. In Tab 1, enter an optional callsign and click **Create Room** to get a 6-character room code.
5. In Tab 2, enter that room code (or open the copied invite link) and click **Join Room**.

### Same-Wi-Fi (LAN) Play

To play against a phone or second computer on the **same local Wi-Fi network**:
1. Find your computer's local LAN IP address (for example `192.168.1.42` via `ipconfig` on Windows or `ifconfig` / `ip addr` on macOS/Linux).
2. Allow inbound TCP traffic on port `3000` in your OS firewall if prompted.
3. Open `http://192.168.1.42:3000` on the second device.

---

## Why `localhost` Alone Is Not Online

Running the server on `http://localhost:3000` **only makes the game reachable on your own computer**:
- `localhost` (`127.0.0.1`) is a loopback address that never leaves your machine's network interface. Nobody outside your computer can connect to a `localhost` link.
- Even your local Wi-Fi IP (`192.168.x.x` or `10.x.x.x`) is a private address behind your home router's NAT/firewall, so friends on mobile data or in other homes cannot reach it.
- To play with someone over the **internet**, the server must run on a **publicly reachable host** (or behind a public TLS reverse proxy) with a public URL (`https://...`), which automatically upgrades WebSockets to encrypted `wss://...`.

---

## Deploying for Internet Play

Cosmic Four is pre-configured for standard Node.js hosting platforms:
- Reads `process.env.PORT` (defaults to `3000`)
- Binds to `process.env.HOST || '0.0.0.0'`
- Exposes a health check endpoint at `GET /health` (returns HTTP `200` JSON)
- Automatically uses `wss://` in the browser whenever served over `https://`

### Option 1: Managed Node.js PaaS (Render, Railway, Fly.io, etc.)

1. Push this directory to a Git repository (GitHub, GitLab, etc.).
2. Create a new **Web Service** on your chosen Node host pointing to that repository:
   - **Runtime**: Node.js (`>=20`)
   - **Build Command**: *(leave empty — no dependencies to install)*
   - **Start Command**: `node server.js`
   - **Health Check Path**: `/health`
   - **Port**: Managed automatically via the platform's injected `PORT` environment variable.
3. Once deployed, share the public `https://your-app-domain` URL with your friend.

### Option 2: Self-Hosted VPS (Ubuntu/Debian + Caddy or Nginx)

1. Copy the project files onto your VPS and run it under a process manager (such as `systemd` or `pm2`) on e.g. `PORT=3000`.
2. Put **Caddy** or **Nginx** in front of `127.0.0.1:3000` to terminate HTTPS (`443`) and forward WebSocket upgrades (`Upgrade` and `Connection` headers on `/ws`).
   - Example **Caddyfile**:
     ```caddyfile
     cosmicfour.example.com {
       reverse_proxy 127.0.0.1:3000
     }
     ```
   Caddy handles TLS certificates and WebSocket proxying automatically.

> **Note on scaling**: Room state is stored in server memory, so deploy as a **single instance** (or enable sticky sessions if using multiple instances) so both players in a room connect to the same Node process.

---

## Automated Tests

Run the full automated test suite (game rules, room lifecycle, security/token checks, illegal move validation, disconnect/reconnect, rematch, and live HTTP/WebSocket integration tests):

```bash
node --test
```
*(Or `npm test`.)*

---

## Project Structure

```text
Cosmic Four/
├── package.json        # Scripts & Node engine metadata (zero dependencies)
├── server.js           # HTTP static server, /health endpoint, PORT config, WS wiring
├── README.md           # Local play, localhost explanation, & deployment guide
├── src/
│   ├── game.js         # Connect Four 7x6 rules, gravity, win/draw detection
│   ├── rooms.js        # Server-authoritative room lifecycle & private token auth
│   └── ws.js           # Pure Node RFC 6455 WebSocket server & heartbeat
├── public/
│   ├── index.html      # Responsive Lobby & Game Arena markup
│   ├── styles.css      # Cosmic UI theme, animations, & mobile breakpoints
│   └── app.js          # WebSocket client, reconnects, board rendering, sound FX
└── tests/
    ├── game.test.js    # Unit tests for rules & edge cases
    └── server.test.js  # Unit + live WebSocket room lifecycle integration tests
```
