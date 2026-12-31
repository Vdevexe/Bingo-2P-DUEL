# Socket Protocol

Transport: Socket.IO. Web client connects same-origin; future Android client
connects to the hosted server over `wss://`. All payloads are JSON objects.
The server is authoritative — clients render from `room_state`.

## Client → Server
| Event | Payload | Notes |
|---|---|---|
| `create_room` | `{ playerName }` | Host creates room. Names are capped at five Unicode code points for both players. |
| `join_room` | `{ playerName, roomCode }` | Code is case-insensitive, 5 chars. |
| `reconnect_session` | `{ roomCode, sessionId }` | Restores identity after refresh/tab close. |
| `update_grid` | `{ grid }` | Five rows of five cells (1–25 or null). Lobby only. |
| `reset_grid` | `{}` | Clears own grid; lobby only. |
| `start_game` | `{}` | Host only, both players ready. |
| `call_number` | `{ number }` | 1–25, only on caller's turn, not already called. |
| `request_rematch` | `{}` | Both players must accept. |
| `leave_room` | `{ roomCode }` | Mid-game leave = surrender, opponent wins. |

## Server → Client
| Event | Payload | Notes |
|---|---|---|
| `room_created` | `{ roomCode, playerId, sessionId }` | `sessionId` is the reconnect token — store it, never share. |
| `room_joined` | `{ roomCode, playerId, sessionId }` | |
| `reconnect_success` | `{ roomCode, playerId, sessionId }` | |
| `reconnect_failed` | `{ message, code }` | e.g. `ROOM_NOT_FOUND`, `INVALID_SESSION`, `RATE_LIMITED`. |
| `room_state` | sanitized room snapshot | Own grid, players (name/ready/connected/departed), turn, `calledNumbers`, `lastCalled {number, callerId, callerName}`, `matchScore`, status. Opponent grid and completed lines only revealed at game over. |
| `number_called` | `{ calledNumber, callerId, callerName, nextTurnPlayerId }` | |
| `game_over` | `{ winnerId, winnerName, winReason, calledNumbers, ... }` | Includes surrender/forfeit wins. |
| `toast_message` | `{ title, message, type }` | Opponent joined/ready/disconnected/surrendered etc. |
| `error_message` | `{ message, code }` | Validation/state errors with machine-readable code. |
