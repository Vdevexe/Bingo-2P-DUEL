# Architecture

## Components
| Part | Path | Role |
|---|---|---|
| Web client | `apps/web/` | Vanilla HTML/CSS/JS, no build step. Future Capacitor `webDir`. |
| Game server | `server/src/server.js` | Express (static files + `/health`) + Socket.IO (game protocol). |
| Android app | `apps/android/` | Planned Capacitor wrapper (placeholder only). |
| Protocol doc | `shared/PROTOCOL.md` | Socket event contract shared by all clients. |
| Tests | `tests/` | Socket-level integration suites, run via `npm test`. |
| Runtime data | `data/rooms.json` | Created at runtime, gitignored. Override with `BINGO_DATA_FILE`. |

## Data flow
1. Browser loads static client from Express (`apps/web/`).
2. Client opens a Socket.IO connection (same origin on web; configured
   `wss://` URL in the future Android app).
3. All game state lives server-side in rooms (max 2 players, 5-character
   room code). Clients render from sanitized `room_state` broadcasts —
   a player never receives the opponent's grid before game over.
4. Rooms persist to `data/rooms.json` (debounced, atomic rename) so a
   server restart can restore live rooms.

## Game rules (server-enforced)
Each player secretly arranges 1–25 on a 5×5 grid. Players alternate calling
numbers; a called number is crossed on both boards. Completing
rows/columns/diagonals earns B-I-N-G-O letters; first to 5 lines wins
(caller wins ties). Surrender/disconnect-forfeit awards the win to the
opponent. Match score is tracked per room across rematches.

## Security model
- Identity is bound to the socket; players also get a crypto session token
  (only its hash is stored server-side) for reconnect. Knowing an opponent's
  player id is not enough to act as them.
- Server validates every payload (types, ranges, state machine: grids only
  change in lobby, calls only on your turn, start only by host when both
  ready, etc.) and returns error codes.
- Same-origin CORS, per-IP rate limits, 16 KB payload cap.
- Room codes and display names are validated/deduplicated server-side.

## Persistence limits
- Single-process, file-based persistence: fine for one small instance.
- On hosts with ephemeral disks (e.g. Render free tier) `data/` is wiped on
  redeploy/restart of the container filesystem — live rooms are lost.
- No accounts: identity is per-room session token only; match score is
  per-room, there is no global leaderboard.
- Scaling beyond one instance would need a shared store + Socket.IO adapter.
