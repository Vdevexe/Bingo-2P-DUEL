# 🎮 BINGO! - 2-Player Realtime Duel

---

## 📁 Project Structure

```
Bingo-fresh/
├── apps/
│   ├── web/          # Web client (HTML/CSS/JS, no build step; future Capacitor webDir)
│   └── android/      # Planned Android app (placeholder — see docs/ANDROID.md)
├── server/
│   └── src/server.js # Express + Socket.IO game server
├── shared/
│   └── PROTOCOL.md   # Socket event contract for all clients
├── tests/            # Integration test suites (npm test)
├── docs/
│   ├── ARCHITECTURE.md
│   └── ANDROID.md    # Future Android (Capacitor) plan
├── data/             # Runtime room persistence (created automatically, gitignored)
├── package.json
└── README.md
```

## ▶️ Run Locally

```bash
npm install
npm start          # http://localhost:3000
npm run dev        # same, with auto-restart on changes
npm test           # all test suites
```

Environment: `PORT` (default 3000), `BINGO_DATA_FILE` (default `data/rooms.json`).

## 📱 Android (planned)

The Android app will wrap `apps/web/` with Capacitor
(app id `com.vdevexe.bingo2pduel`) and connect to the hosted server over
`wss://` — multiplayer needs the server online. Full plan: `docs/ANDROID.md`.


A fast-paced, 2-player head-to-head online Bingo game built as a single deployable web app optimized for **Render's free tier**. Features a bold **Neobrutalism** visual identity, real-time multiplayer via Socket.IO, zero database dependencies, responsive mobile-first gameplay, audio effects synthesized with the Web Audio API, and haptic/screen-shake feedback.

---

## 🚀 Live Deployment to Render (Free Tier)

Deploying to Render takes under 2 minutes:

### Step-by-Step Instructions:

1. **Push this repository to GitHub or GitLab**.
2. Go to your [Render Dashboard](https://dashboard.render.com/) and click **New +** → **Web Service**.
3. Connect your repository.
4. Configure the Web Service settings:
   - **Name**: `bingo-online` (or your preferred name)
   - **Environment**: `Node`
   - **Region**: Any region closest to your players (e.g., Oregon, Frankfurt, Singapore)
   - **Branch**: `main`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: **Free**
5. (Optional) In Advanced / Environment Variables, `PORT` is automatically injected by Render (defaults to 10000 or custom port).
6. Click **Deploy Web Service**!

Render will build and deploy your app. The `/health` endpoint is provided for uptime monitoring and zero-downtime health probes.

### Free Tier Cold Start Handling:
Render spins down free-tier instances after 15 minutes of inactivity. When a player opens the homepage, the client automatically displays a playful Neobrutalist **"Waking up server... (free tier spin up)"** indicator until the WebSocket connects, and features auto-reconnect with exponential backoff.

---

## 🛠️ Tech Stack

- **Runtime & Server**: Node.js + Express
- **Real-time WebSockets**: Socket.IO
- **Frontend**: Plain HTML5, CSS3, and Vanilla JavaScript (served directly by Express from `apps/web/` — **no build step, no webpack/vite bundling**)
- **State Store**: In-memory `Map` with JSON-file persistence (`data/rooms.json`, no database needed)
- **Audio**: Web Audio API synthesizer (procedural tones and chords, 0 external audio asset dependencies)
- **Haptics**: `navigator.vibrate` with graceful fallback to CSS screen-shake animation
- **Typography**: Google Fonts (*Archivo Black*, *Space Grotesk*, and *Space Mono*)

---

## 🎨 UI Theme: Neobrutalism

Designed with the vibrant, bold **Neobrutalism** aesthetic:
- **Cream Background**: `#FFF8E7` with subtle geometric dot grid pattern.
- **Thick Solid Black Borders**: 3–4px high-contrast ink borders on all cards, buttons, inputs, and tiles.
- **Hard Offset Drop Shadows**: No blur (`box-shadow: 5px 5px 0 #121212`).
- **Saturated Flat Colors**:
  - Yellow: `#FFDE59` (Filled tiles & host cards)
  - Pink: `#FF6B9D` (Crossed-off numbers & struck letters)
  - Blue: `#4D96FF` (Join cards & opponent turn banner)
  - Green: `#6BCB77` (Victory banner & ready badges)
  - Orange: `#FF9F43` (Action cards & alerts)
  - Purple: `#B39DDB` (Rules & host badge)
- **Playful Tilts & Press Effects**: Tactile button presses (`translate(3px, 3px)`), tilted stickers, and confetti celebrations.
- **Mobile-First Responsive**: Minimum 52px touch targets, zero horizontal scrolling, tested on 360px viewport widths.

---

## 🎲 Game Rules & Flow

1. **Create Room**:
   - Host generates a unique 5-character room code (e.g., `K7M9X`). Confusing characters (`0/O`, `1/I`) are excluded.
   - The creator becomes the room Host.
2. **Join Room**:
   - Opponent enters the 5-character code or clicks an invite link (`?room=CODE`).
   - Max 2 players per room; instant validation prevents invalid codes or full room joins.
3. **Setup Phase (5×5 Grid Preparation)**:
   - Each player fills their empty 5×5 grid by tapping cells in sequence (1 through 25).
   - "RESET" clears the grid to start over; "UNDO" removes the last placed number (after Quick Fill it removes 25 first).
   - "QUICK FILL" instantly randomizes numbers 1–25.
   - Each player only sees their own grid; opponent status is displayed as `Filling (X/25)` or `READY`.
4. **Host Starts Game**:
   - The START button activates once both players are READY.
   - Server randomly selects who goes first.
5. **Gameplay (Taking Turns)**:
   - Only the active player can tap an uncalled number on their grid.
   - Server marks the number called and broadcasts to both players.
   - Both players' boards cross out that number with a bold black **X** on pink tiles.
   - Opponent's phone vibrates (`navigator.vibrate([200])`) or triggers a screen shake.
   - Turn alternates to the other player.
6. **Scoring (B-I-N-G-O Letters)**:
   - Server calculates completed lines (5 rows + 5 columns + 2 diagonals = 12 total lines).
   - 1 completed line strikes **B**, 2 strikes **I**, 3 strikes **N**, 4 strikes **G**, 5 strikes **O**.
   - Completed lines are highlighted with a glowing green border on the board.
   - **First player to achieve 5 lines wins!**
   - **Tie-Breaker Rule**: If both reach 5 lines on the same call, the caller who made the move wins.
7. **Game Over & Reveal**:
   - Winner is crowned with confetti.
   - Both players can inspect the opponent's final board.
   - **Rematch**: Either player can request a rematch. When both accept, players return to the setup phase in the same room.
   - **Surrender**: Leaving mid-game surrenders — the opponent immediately wins, sees the result screen, and is credited in the match score. A new player can then join the same room code, replacing the departed player in a clean lobby.

---

## 🛡️ Server Rules & Robustness

- **Server is the Single Source of Truth**:
  - Opponent grid layouts are never sent over the wire during lobby or play.
  - Line counts, winning condition, and valid turns are strictly enforced on the server.
- **Identity & Session Tokens**:
  - The server binds each socket to a player at create/join/reconnect time; action payloads cannot claim another player's identity.
  - Session tokens are server-generated (crypto-random); only their SHA-256 hash is stored server-side. The client keeps the token in `sessionStorage` plus a `localStorage` mirror, so closing and reopening the tab reconnects. A BroadcastChannel check stops a second tab in the same browser from hijacking a session that is live in another tab (tradeoff: the `localStorage` mirror always points at the most recently active tab's session).
- **Disconnect & Reconnect Grace Period**:
  - If a player drops, their spot is reserved for 60 seconds (override with `BINGO_DISCONNECT_GRACE_MS`).
  - If disconnected past 60s during a game, the remaining player is awarded victory (same result/score handling as a surrender). In the lobby or after game over, the room instead resets to a clean, joinable lobby, and the departure message says so accurately.
  - `room_state` carries `opponent.connected` / `opponent.departed` so the client can show a persistent disconnected indicator, plus `lastCalled: { number, callerId, callerName }` (persisted), so LAST CALLED is restored after refresh, reconnect, or server restart.
  - Display names are made distinct server-side: empty names become `Player 1`/`Player 2` by join order, and duplicates (e.g. both clients prefilled `Player`) get a numeric suffix (`Player 2`), capped at 16 characters.
- **Persistence**:
  - Rooms are saved to `data/rooms.json` (override with `BINGO_DATA_FILE`) and restored on server restart; restored players get the normal 60s grace to reconnect. Rooms inactive over 30 minutes are dropped. Note: on hosts with ephemeral disks (e.g. Render free tier) the file does not survive an instance redeploy/restart.
  - Writes are atomic (temp file + rename) and flushed on `SIGTERM`/`SIGINT`. A corrupt/truncated file never crashes startup: it is renamed to `rooms.json.corrupt-<timestamp>` and the server starts clean. Restored rooms are validated/repaired (impossible states are normalized to a clean lobby).
- **Abuse Protection**:
  - Per-IP rate limits: 30 room creations/min, 60 joins/min, 60 reconnects/min.
  - A socket already in a room cannot create or join another room.
  - CORS is same-origin by default; set `CORS_ORIGIN=https://example.com` (comma-separated for several) to allow specific cross-origin clients.
  - Socket payloads are type-validated (malformed/fuzz payloads are rejected with an error, never crash a handler), frames are capped at 16 KB, player names are stripped of control characters and capped at 16 characters, and room codes must match the issued format.
- **Match Score**:
  - `room_state.matchScore` maps each player ID to wins in this room, counting surrender/forfeit wins, preserved across rematches and server restarts. It resets when the room reopens for a new opponent after a player leaves.
- **State Machine**:
  - Rooms move `lobby → playing → gameover → lobby` (rematch, or reopening after a departure). Every action checks the current state; illegal actions return `error_message` with a machine-readable `code` (e.g. `INVALID_STATE`, `NOT_YOUR_TURN`, `ROOM_FULL`, `RATE_LIMITED`).
- **Inactivity Cleanup**:
  - Stale or inactive rooms are cleaned up every 5 minutes (rooms inactive > 30 minutes).

---

## 📡 API & Socket Events

### HTTP Endpoints
- `GET /` — Serves the frontend single-page application.
- `GET /health` — Returns server uptime and active room count:
  ```json
  {
    "status": "ok",
    "uptime": 124.5,
    "activeRooms": 3,
    "roomsByStatus": { "lobby": 1, "playing": 2, "gameover": 0 },
    "players": 5,
    "connectedPlayers": 5,
    "timestamp": "2026-11-25T11:30:00.000Z"
  }
  ```

### Socket.IO Events
- **Client to Server**:
  - `create_room`: `{ playerName }` (server returns `sessionId` token in `room_created`)
  - `join_room`: `{ roomCode, playerName, sessionId? }` (`sessionId` only to rejoin a seat you already hold; server returns a fresh token in `room_joined` otherwise)
  - `reconnect_session`: `{ roomCode, sessionId }`
  - `update_grid`: `{ roomCode, grid }` (server derives filled count/ready itself)
  - `reset_grid`: `{ roomCode }`
  - `start_game`: `{ roomCode }`
  - `call_number`: `{ roomCode, number }`
  - `request_rematch`: `{ roomCode }`
  - `leave_room`: `{ roomCode }`
- **Server to Client**:
  - `room_created`, `room_joined`, `reconnect_success`, `reconnect_failed`
  - `room_state` (sanitized room snapshot, incl. `matchScore: { [playerId]: wins }`, `lastCalled: { number, callerId, callerName } | null`, and per-player `connected`/`departed` flags)
  - `number_called`: `{ calledNumber, callerId, callerName, nextTurnPlayerId }`
  - `game_over`: `{ winnerId, winnerName, winReason, calledNumbers, lastCalled }`
  - `toast_message`: `{ title, message, type }`
  - `error_message`: `{ message, code }` (`code` is a stable machine-readable string)

---

## 💻 Local Development

```bash
# 1. Clone the repo
git clone https://github.com/your-username/bingo-online.git
cd bingo-online

# 2. Install dependencies
npm install

# 3. Start local development server
npm start
# or with auto-restart on changes:
npm run dev

# 4. Open in browser
http://localhost:3000

# 5. Run automated test suite
npm test
```

---

## 📄 License
MIT License. Built for fun and head-to-head competition!
