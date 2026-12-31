const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.BINGO_DATA_FILE
  ? path.resolve(process.env.BINGO_DATA_FILE)
  : path.join(__dirname, '..', '..', 'data', 'rooms.json');
const INACTIVITY_LIMIT = 30 * 60 * 1000;
// Operator-tunable (tests use a short grace); default 60s.
const DISCONNECT_GRACE_MS = (() => {
  const v = parseInt(process.env.BINGO_DISCONNECT_GRACE_MS, 10);
  return Number.isInteger(v) && v >= 100 && v <= 10 * 60 * 1000 ? v : 60 * 1000;
})();

// CORS: same-origin by default (no CORS headers needed). Set
// CORS_ORIGIN=https://example.com,https://other.example to allow
// specific cross-origin clients.
const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: corsOrigins.length ? corsOrigins : false },
  pingInterval: 10000,
  pingTimeout: 5000,
  // Game payloads are tiny (a 5x5 grid is the largest). Cap frames so a
  // client cannot make the server buffer/parse megabytes per event.
  maxHttpBufferSize: 16 * 1024,
});

// Map<roomCode, RoomObject>
const rooms = new Map();

// ---------------------------------------------------------------------------
// Identity helpers
// Identity is bound to the socket server-side (socket.data) at
// create/join/reconnect time. Client-supplied playerId/sessionId in action
// payloads are NEVER trusted. The session token is server-generated; only
// its SHA-256 hash is stored (in memory and on disk).
// ---------------------------------------------------------------------------
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function newSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function tokenMatches(player, token) {
  if (!player || !player.sessionTokenHash || !token || typeof token !== 'string') return false;
  const a = Buffer.from(player.sessionTokenHash, 'hex');
  const b = Buffer.from(hashToken(token), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function makePlayer(name, socketId) {
  const sessionToken = newSessionToken();
  const player = {
    id: crypto.randomUUID(),
    sessionTokenHash: hashToken(sessionToken),
    socketId,
    name,
    ready: false,
    grid: null,
    filledCount: 0,
    completedLines: [],
    lineCount: 0,
    connected: true,
    departed: false,
    disconnectTimer: null,
  };
  return { player, sessionToken };
}

function bindSocket(socket, room, player) {
  // If this player was bound to an older socket (reconnect), fully
  // supersede it: unbind + leave the room channel so the stale socket
  // receives no further room broadcasts and its disconnect is a no-op.
  if (player.socketId && player.socketId !== socket.id) {
    const old = io.sockets.sockets.get(player.socketId);
    if (old) {
      old.data.roomCode = null;
      old.data.playerId = null;
      old.leave(room.code);
    }
  }
  socket.data.roomCode = room.code;
  socket.data.playerId = player.id;
  player.socketId = socket.id;
  player.connected = true;
  if (player.disconnectTimer) {
    clearTimeout(player.disconnectTimer);
    player.disconnectTimer = null;
  }
  socket.join(room.code);
}

function unbindSocket(socket) {
  socket.data.roomCode = null;
  socket.data.playerId = null;
}

// Resolve the acting player ONLY from the server-side socket binding.
// Returns null if unbound, room gone, or this socket was superseded by a
// reconnect on a newer socket.
function getBound(socket) {
  const { roomCode, playerId } = socket.data || {};
  if (!roomCode || !playerId) return null;
  const room = rooms.get(roomCode);
  if (!room) return null;
  const player = room.players.find((p) => p.id === playerId);
  if (!player || player.socketId !== socket.id) return null;
  return { room, player };
}

// ---------------------------------------------------------------------------
// Rate limiting (per IP, in-memory, generous limits)
// ---------------------------------------------------------------------------
const RATE_LIMITS = {
  create_room: { max: 30, windowMs: 60 * 1000 },
  join_room: { max: 60, windowMs: 60 * 1000 },
  reconnect_session: { max: 60, windowMs: 60 * 1000 },
};
const rateBuckets = new Map(); // ip -> Map<action, number[]>

// Drop expired rate-limit buckets so the map cannot grow unboundedly.
const rateCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, byAction] of rateBuckets.entries()) {
    for (const [action, stamps] of byAction.entries()) {
      const kept = stamps.filter((t) => now - t < RATE_LIMITS[action].windowMs);
      if (kept.length) byAction.set(action, kept);
      else byAction.delete(action);
    }
    if (byAction.size === 0) rateBuckets.delete(ip);
  }
}, 60 * 1000);
if (rateCleanupTimer.unref) rateCleanupTimer.unref();

function rateLimitOk(socket, action) {
  const limit = RATE_LIMITS[action];
  if (!limit) return true;
  const ip = socket.handshake.address || 'unknown';
  const now = Date.now();
  let byAction = rateBuckets.get(ip);
  if (!byAction) {
    byAction = new Map();
    rateBuckets.set(ip, byAction);
  }
  const stamps = (byAction.get(action) || []).filter((t) => now - t < limit.windowMs);
  if (stamps.length >= limit.max) {
    byAction.set(action, stamps);
    return false;
  }
  stamps.push(now);
  byAction.set(action, stamps);
  return true;
}

// ---------------------------------------------------------------------------
// Persistence: rooms serialized to JSON (session token HASH only, no
// socketIds/timers). Survives a server restart on the same disk. NOTE:
// on hosts with ephemeral disks (e.g. Render free tier) the file does not
// survive a redeploy/restart of the instance itself.
// ---------------------------------------------------------------------------
let saveTimer = null;

function serializeRooms() {
  return {
    savedAt: Date.now(),
    rooms: Array.from(rooms.values()).map((room) => ({
      code: room.code,
      createdAt: room.createdAt,
      lastActivity: room.lastActivity,
      status: room.status,
      ownerId: room.ownerId,
      calledNumbers: room.calledNumbers,
      currentTurnIndex: room.currentTurnIndex,
      winnerId: room.winnerId,
      winReason: room.winReason,
      rematchRequests: Array.from(room.rematchRequests),
      matchScore: room.matchScore || {},
      lastCalled: room.lastCalled || null,
      winRecorded: Boolean(room.winRecorded),
      players: room.players.map((p) => ({
        id: p.id,
        sessionTokenHash: p.sessionTokenHash,
        name: p.name,
        ready: p.ready,
        grid: p.grid,
        filledCount: p.filledCount,
        completedLines: p.completedLines,
        lineCount: p.lineCount,
        departed: Boolean(p.departed),
      })),
    })),
  };
}

function saveRoomsNow() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializeRooms()));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('[Persistence] Failed to save rooms:', err.message);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveRoomsNow();
  }, 100);
  if (saveTimer.unref) saveTimer.unref();
}

function loadRooms() {
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE, 'utf8');
  } catch {
    return; // no saved state yet
  }
  let data;
  try {
    data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || !Array.isArray(data.rooms)) {
      throw new Error('unexpected persistence shape');
    }
  } catch (err) {
    // Corrupt/truncated file must never crash startup: preserve it for
    // forensics and start clean.
    const backup = `${DATA_FILE}.corrupt-${Date.now()}`;
    try { fs.renameSync(DATA_FILE, backup); } catch { /* keep starting */ }
    console.error(`[Persistence] Corrupt rooms file (${err.message}); backed up to ${backup}, starting clean.`);
    return;
  }
  const now = Date.now();
  let loaded = 0;
  for (const r of data.rooms) {
    try {
      const room = sanitizeLoadedRoom(r, now);
      if (!room || rooms.has(room.code)) continue;
      rooms.set(room.code, room);
      loaded++;
      // Everyone starts disconnected; give them the normal grace period
      // to reconnect with their session token.
      for (const player of room.players) {
        if (!player.departed) scheduleDisconnectExpiry(room.code, player.id);
      }
    } catch (err) {
      console.error('[Persistence] Skipping invalid saved room:', err.message);
    }
  }
  if (loaded) console.log(`[Persistence] Restored ${loaded} room(s) from ${DATA_FILE}`);
}

// Validate/repair one persisted room. Anything inconsistent is normalized
// to a safe state (or dropped) rather than trusted: a hand-edited or
// partially-written file cannot create impossible states (1-player
// "playing" rooms, duplicate called numbers, malformed grids...).
function sanitizeLoadedRoom(r, now) {
  if (!r || typeof r !== 'object') return null;
  if (typeof r.code !== 'string' || !ROOM_CODE_RE.test(r.code)) return null;
  if (!Array.isArray(r.players) || r.players.length < 1 || r.players.length > 2) return null;
  const lastActivity = Number.isFinite(r.lastActivity) ? r.lastActivity : 0;
  if (now - lastActivity > INACTIVITY_LIMIT) return null; // stale

  const seenIds = new Set();
  const players = [];
  for (const p of r.players) {
    if (!p || typeof p.id !== 'string' || !p.id || seenIds.has(p.id)) return null;
    if (typeof p.sessionTokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(p.sessionTokenHash)) return null;
    seenIds.add(p.id);
    const normalized = normalizeGrid(p.grid);
    players.push({
      id: p.id,
      sessionTokenHash: p.sessionTokenHash,
      socketId: null,
      name: cleanName(p.name, ''),
      ready: Boolean(normalized && normalized.filledCount === 25),
      grid: normalized ? normalized.grid : null,
      filledCount: normalized ? normalized.filledCount : 0,
      completedLines: [],
      lineCount: 0,
      connected: false,
      departed: Boolean(p.departed),
      disconnectTimer: null,
    });
  }

  // Distinct display names even for hand-edited/legacy files.
  players.forEach((p, i) => {
    p.name = distinctName(players.slice(0, i), p.name, i + 1);
  });

  let status = ['lobby', 'playing', 'gameover'].includes(r.status) ? r.status : 'lobby';
  // A departed (surrendered/forfeited) player only makes sense in a
  // finished game; a live game with a departed player is repaired to
  // gameover for the remaining player below.
  if (status === 'lobby') {
    for (const p of players) p.departed = false;
  }
  const calledNumbers = [];
  if (Array.isArray(r.calledNumbers)) {
    for (const n of r.calledNumbers) {
      if (Number.isInteger(n) && n >= 1 && n <= 25 && !calledNumbers.includes(n)) {
        calledNumbers.push(n);
      }
    }
  }
  // State consistency: a live/finished game needs two ready players; a
  // finished game needs a winner who is actually in the room.
  if (status !== 'lobby' && (players.length !== 2 || !players.every((p) => p.ready))) {
    status = 'lobby';
  }
  let winnerId = typeof r.winnerId === 'string' ? r.winnerId : null;
  if (status === 'gameover' && !players.some((p) => p.id === winnerId)) status = 'lobby';
  if (status === 'lobby') winnerId = null;
  if (status === 'playing' && players.some((p) => p.departed)) {
    const remaining = players.find((p) => !p.departed);
    if (remaining && players.length === 2) {
      status = 'gameover';
      winnerId = remaining.id;
    } else {
      status = 'lobby';
      winnerId = null;
      for (const p of players) p.departed = false;
    }
  }

  const matchScore = {};
  if (r.matchScore && typeof r.matchScore === 'object' && !Array.isArray(r.matchScore)) {
    for (const p of players) {
      const v = r.matchScore[p.id];
      if (Number.isInteger(v) && v >= 0 && v <= 100000) matchScore[p.id] = v;
    }
  }

  const room = {
    code: r.code,
    createdAt: Number.isFinite(r.createdAt) ? r.createdAt : now,
    lastActivity,
    status,
    ownerId: players.some((p) => p.id === r.ownerId) ? r.ownerId : players[0].id,
    calledNumbers: status === 'lobby' ? [] : calledNumbers,
    currentTurnIndex: r.currentTurnIndex === 1 && players.length === 2 ? 1 : 0,
    winnerId,
    winReason: status === 'gameover' && typeof r.winReason === 'string' ? r.winReason.slice(0, 200) : null,
    rematchRequests: new Set(
      (Array.isArray(r.rematchRequests) ? r.rematchRequests : [])
        .filter((id) => players.some((p) => p.id === id))
    ),
    matchScore,
    lastCalled: sanitizeLastCalled(r.lastCalled, players, status === 'lobby' ? [] : calledNumbers),
    // A restored finished game must never be scored a second time.
    winRecorded: status === 'gameover' ? true : Boolean(r.winRecorded),
    players,
  };
  if (status === 'lobby') {
    for (const p of players) { p.ready = p.filledCount === 25; }
  } else {
    const calledSet = new Set(room.calledNumbers);
    for (const p of players) {
      const result = evaluateGrid(p.grid, calledSet);
      p.completedLines = result.completedLines;
      p.lineCount = result.lineCount;
    }
  }
  return room;
}

// ---------------------------------------------------------------------------
// Game helpers
// ---------------------------------------------------------------------------
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_CODE_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  if (rooms.has(code)) return generateRoomCode();
  return code;
}

function evaluateGrid(grid, calledNumbersSet) {
  if (!grid || !Array.isArray(grid) || grid.length !== 5) {
    return { completedLines: [], lineCount: 0 };
  }
  if (!grid.every((row) => Array.isArray(row) && row.length === 5)) {
    return { completedLines: [], lineCount: 0 };
  }
  const completedLines = [];
  for (let r = 0; r < 5; r++) {
    if (grid[r].every((v) => calledNumbersSet.has(v))) completedLines.push(`row-${r}`);
  }
  for (let c = 0; c < 5; c++) {
    let complete = true;
    for (let r = 0; r < 5; r++) {
      if (!calledNumbersSet.has(grid[r][c])) { complete = false; break; }
    }
    if (complete) completedLines.push(`col-${c}`);
  }
  if ([0, 1, 2, 3, 4].every((i) => calledNumbersSet.has(grid[i][i]))) {
    completedLines.push('diag-main');
  }
  if ([0, 1, 2, 3, 4].every((i) => calledNumbersSet.has(grid[i][4 - i]))) {
    completedLines.push('diag-anti');
  }
  return { completedLines, lineCount: completedLines.length };
}

// Normalize a client grid: integer-like cells ("7", 7) become integers,
// empty/invalid/duplicate cells become null. Returns null for a grid that
// is not a 5x5 array at all. filledCount is derived here, never trusted
// from the client.
function normalizeGrid(grid) {
  if (!Array.isArray(grid) || grid.length !== 5) return null;
  const seen = new Set();
  const normalized = [];
  for (let r = 0; r < 5; r++) {
    if (!Array.isArray(grid[r]) || grid[r].length !== 5) return null;
    const row = [];
    for (let c = 0; c < 5; c++) {
      const raw = grid[r][c];
      let val = null;
      if (typeof raw === 'number' && Number.isInteger(raw)) val = raw;
      else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) val = parseInt(raw.trim(), 10);
      if (val === null || val < 1 || val > 25 || seen.has(val)) {
        row.push(null);
      } else {
        seen.add(val);
        row.push(val);
      }
    }
    normalized.push(row);
  }
  return { grid: normalized, filledCount: seen.size };
}

function parseCalledNumber(number) {
  if (typeof number === 'number' && Number.isInteger(number)) return number;
  if (typeof number === 'string' && /^\d+$/.test(number.trim())) {
    return parseInt(number.trim(), 10);
  }
  return null;
}

// Payloads are untrusted: clients may emit null, numbers, strings or
// arrays where an object is expected. Every handler funnels through
// asObject() so a malformed payload can never throw inside a handler.
function asObject(payload) {
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
}

// error_message carries a stable machine-readable `code` alongside the
// human message (additive; existing clients just show the message).
function emitError(socket, code, message) {
  socket.emit('error_message', { message, code });
}

function getSanitizedRoomState(room, targetPlayerId) {
  const me = room.players.find((p) => p.id === targetPlayerId);
  const opponent = room.players.find((p) => p.id !== targetPlayerId);
  const bothReady = room.players.length === 2 && room.players.every((p) => Boolean(p.ready));
  // Anti-cheat / suspense: a player may see only their own Bingo progress
  // while the game is live. Opponent line counts (and completed lines/grid)
  // are revealed only once the game is over, for the result screen.
  const visibleLineCount = (player) => (
    player.id === targetPlayerId || room.status === 'gameover'
      ? player.lineCount || 0
      : 0
  );
  return {
    roomCode: room.code,
    status: room.status,
    ownerId: room.ownerId,
    calledNumbers: room.calledNumbers,
    lastCalled: room.lastCalled || null,
    currentTurnPlayerId: room.players[room.currentTurnIndex]?.id || null,
    winnerId: room.winnerId,
    winReason: room.winReason,
    rematchRequests: Array.from(room.rematchRequests),
    matchScore: Object.fromEntries(
      room.players.map((p) => [p.id, (room.matchScore && room.matchScore[p.id]) || 0])
    ),
    playerCount: room.players.length,
    bothReady,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      isOwner: p.id === room.ownerId,
      ready: Boolean(p.ready),
      filledCount: p.filledCount || 0,
      lineCount: visibleLineCount(p),
      connected: p.connected,
      departed: Boolean(p.departed),
    })),
    me: me
      ? {
          id: me.id,
          name: me.name,
          isOwner: me.id === room.ownerId,
          ready: Boolean(me.ready),
          grid: me.grid,
          filledCount: me.filledCount || 0,
          completedLines: me.completedLines || [],
          lineCount: me.lineCount || 0,
          connected: me.connected,
        }
      : null,
    opponent: opponent
      ? {
          id: opponent.id,
          name: opponent.name,
          isOwner: opponent.id === room.ownerId,
          ready: Boolean(opponent.ready),
          // Do not send grid/progress unless status is 'gameover'
          completedLines: room.status === 'gameover' ? opponent.completedLines : [],
          grid: room.status === 'gameover' ? opponent.grid : null,
          filledCount: opponent.filledCount || 0,
          lineCount: visibleLineCount(opponent),
          connected: opponent.connected,
          departed: Boolean(opponent.departed),
        }
      : null,
  };
}

function broadcastRoomUpdate(room) {
  room.lastActivity = Date.now();
  for (const player of room.players) {
    if (player.connected && player.socketId) {
      io.to(player.socketId).emit('room_state', getSanitizedRoomState(room, player.id));
    }
  }
  scheduleSave();
}

function removeRoom(roomCode) {
  const room = rooms.get(roomCode);
  if (room) {
    for (const player of room.players) {
      if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
    }
    rooms.delete(roomCode);
    console.log(`[Room ${roomCode}] Closed and removed.`);
    scheduleSave();
  }
}

// Reset a room back to a clean, joinable lobby. Match score survives a
// rematch between the same two players, but is reset when the room is
// being reopened for a new opponent (keepScore=false).
function resetRoomToLobby(room, { keepScore = true } = {}) {
  if (!keepScore) room.matchScore = {};
  room.winRecorded = false;
  room.status = 'lobby';
  room.calledNumbers = [];
  room.lastCalled = null;
  room.winnerId = null;
  room.winReason = null;
  room.rematchRequests.clear();
  room.currentTurnIndex = 0;
  for (const p of room.players) {
    p.departed = false;
    p.ready = false;
    p.grid = null;
    p.filledCount = 0;
    p.completedLines = [];
    p.lineCount = 0;
  }
}

// Single gameover transition: records the win in matchScore exactly
// once (winRecorded guard + status check), however the game ends
// (winning call or disconnect forfeit).
function finishGame(room, winner, winReason) {
  if (room.status === 'gameover') return false;
  room.status = 'gameover';
  room.winnerId = winner.id;
  room.winReason = winReason;
  if (!room.winRecorded) {
    room.winRecorded = true;
    if (!room.matchScore) room.matchScore = {};
    room.matchScore[winner.id] = (room.matchScore[winner.id] || 0) + 1;
  }
  return true;
}

// Shared departure handling for leave_room (surrender) and
// disconnect-grace expiry (forfeit). Returns true if room still exists.
//
// Mid-game departure is a WIN for the remaining player, never an empty
// lobby: the game finishes as gameover, matchScore is credited once via
// finishGame(), and the departed player stays in the room record
// (departed=true, token invalidated, board revealable on the result
// screen) so the winner sees a proper result. No dead-end: a new player
// joining a gameover room replaces the departed slot and reopens a clean
// lobby (see join_room), and the winner can always leave.
function handleDeparture(room, departingPlayer, { viaDisconnectExpiry }) {
  const wasStatus = room.status;
  room.rematchRequests.delete(departingPlayer.id);
  if (departingPlayer.disconnectTimer) {
    clearTimeout(departingPlayer.disconnectTimer);
    departingPlayer.disconnectTimer = null;
  }

  if (wasStatus === 'playing' && room.players.length === 2) {
    const remaining = room.players.find((p) => p.id !== departingPlayer.id);
    departingPlayer.departed = true;
    departingPlayer.connected = false;
    departingPlayer.socketId = null;
    // Surrender/forfeit is final: the old token must not reconnect.
    departingPlayer.sessionTokenHash = hashToken(newSessionToken());
    if (room.ownerId === departingPlayer.id) room.ownerId = remaining.id;
    const winReason = viaDisconnectExpiry
      ? `${departingPlayer.name} disconnected and did not return. ${remaining.name} wins!`
      : `${departingPlayer.name} surrendered. ${remaining.name} wins!`;
    finishGame(room, remaining, winReason);
    io.to(room.code).emit('game_over', {
      winnerId: remaining.id,
      winnerName: remaining.name,
      winReason: room.winReason,
      calledNumbers: room.calledNumbers,
      lastCalled: room.lastCalled || null,
    });
    io.to(room.code).emit('toast_message', {
      type: 'error',
      title: viaDisconnectExpiry ? 'OPPONENT FORFEITED' : 'OPPONENT SURRENDERED',
      message: viaDisconnectExpiry
        ? `${departingPlayer.name} did not reconnect within ${Math.round(DISCONNECT_GRACE_MS / 1000)}s. You win!`
        : `${departingPlayer.name} surrendered. You win!`,
    });
    broadcastRoomUpdate(room);
    return true;
  }

  // Lobby / gameover departure: player is removed. If only a departed
  // record would remain, the room is done.
  room.players = room.players.filter((p) => p.id !== departingPlayer.id);
  if (room.players.length === 0 || room.players.every((p) => p.departed)) {
    removeRoom(room.code);
    return false;
  }
  if (room.ownerId === departingPlayer.id) {
    room.ownerId = room.players.find((p) => !p.departed).id;
  }

  if (wasStatus === 'gameover') {
    // Game was already over (incl. rematch-pending): reset remaining
    // player to a clean, joinable lobby. Message must not claim the
    // game just ended.
    resetRoomToLobby(room, { keepScore: false });
    io.to(room.code).emit('toast_message', {
      type: 'warning',
      title: 'PLAYER LEFT',
      message: viaDisconnectExpiry
        ? `${departingPlayer.name} did not reconnect. Room is open for a new player.`
        : `${departingPlayer.name} left the room. Room is open for a new player.`,
    });
  } else {
    // Lobby departure: remaining player keeps grid/ready state, but the
    // match score belonged to the old pairing - reset it.
    room.matchScore = {};
    room.winRecorded = false;
    io.to(room.code).emit('toast_message', {
      type: 'warning',
      title: 'PLAYER LEFT',
      message: `${departingPlayer.name} left the room.`,
    });
  }

  broadcastRoomUpdate(room);
  return true;
}

function scheduleDisconnectExpiry(roomCode, playerId) {
  const room = rooms.get(roomCode);
  if (!room) return;
  const player = room.players.find((p) => p.id === playerId);
  if (!player) return;
  if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
  player.disconnectTimer = setTimeout(() => {
    const currentRoom = rooms.get(roomCode);
    if (!currentRoom) return;
    const p = currentRoom.players.find((pl) => pl.id === playerId);
    if (p && !p.connected) {
      console.log(`[Room ${roomCode}] Grace expired for ${p.name}.`);
      handleDeparture(currentRoom, p, { viaDisconnectExpiry: true });
    }
  }, DISCONNECT_GRACE_MS);
  if (player.disconnectTimer.unref) player.disconnectTimer.unref();
}

// Inactivity cleanup: sweep rooms older than 30 minutes of inactivity
const sweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.lastActivity > INACTIVITY_LIMIT) {
      console.log(`[Cleanup] Removing stale room ${code}`);
      removeRoom(code);
    }
  }
}, 5 * 60 * 1000);
if (sweepTimer.unref) sweepTimer.unref();

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
app.use(express.static(path.join(__dirname, '..', '..', 'apps', 'web')));

app.get('/health', (req, res) => {
  const byStatus = { lobby: 0, playing: 0, gameover: 0 };
  let players = 0;
  let connectedPlayers = 0;
  for (const room of rooms.values()) {
    if (byStatus[room.status] !== undefined) byStatus[room.status]++;
    players += room.players.length;
    connectedPlayers += room.players.filter((p) => p.connected).length;
  }
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    activeRooms: rooms.size,
    roomsByStatus: byStatus,
    players,
    connectedPlayers,
    timestamp: new Date().toISOString(),
  });
});

function cleanName(playerName, fallback) {
  if (!playerName || typeof playerName !== 'string') return fallback;
  // Strip control characters (incl. newlines/tabs), collapse whitespace,
  // cap at 5 code points (Array.from avoids splitting emoji).
  const cleaned = playerName
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, 5).join('') || fallback;
}

// Reserve space for a numeric suffix when shortened names collide.
function distinctName(existingPlayers, rawName, slot) {
  let base = cleanName(rawName, '');
  if (!base) base = `P${slot}`;
  const taken = new Set(existingPlayers.map((p) => p.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const suffix = String(n);
    const trimmed = Array.from(base).slice(0, 5 - suffix.length).join('').trimEnd();
    const candidate = `${trimmed}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// Validate a persisted lastCalled; derive the number from calledNumbers
// for legacy files that predate the field.
function sanitizeLastCalled(raw, players, calledNumbers) {
  if (!calledNumbers.length) return null;
  const lastNumber = calledNumbers[calledNumbers.length - 1];
  if (raw && typeof raw === 'object' && raw.number === lastNumber) {
    const caller = players.find((p) => p.id === raw.callerId);
    return {
      number: lastNumber,
      callerId: caller ? caller.id : null,
      callerName: caller
        ? caller.name
        : (typeof raw.callerName === 'string' ? cleanName(raw.callerName, '') || null : null),
    };
  }
  return { number: lastNumber, callerId: null, callerName: null };
}

// ---------------------------------------------------------------------------
// Socket.IO
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  socket.data.roomCode = null;
  socket.data.playerId = null;

  socket.on('create_room', (rawPayload) => {
    const payload = asObject(rawPayload);
    if (!rateLimitOk(socket, 'create_room')) {
      return emitError(socket, 'RATE_LIMITED', 'Too many rooms created. Please wait a minute.');
    }
    if (getBound(socket)) {
      return emitError(socket, 'ALREADY_IN_ROOM', 'You are already in a room. Leave it first.');
    }
    const playerName = distinctName([], payload.playerName, 1);
    const roomCode = generateRoomCode();
    const { player, sessionToken } = makePlayer(playerName, socket.id);
    const room = {
      code: roomCode,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      status: 'lobby',
      ownerId: player.id,
      players: [player],
      calledNumbers: [],
      lastCalled: null,
      currentTurnIndex: 0,
      winnerId: null,
      winReason: null,
      rematchRequests: new Set(),
      matchScore: {},
      winRecorded: false,
    };
    rooms.set(roomCode, room);
    bindSocket(socket, room, player);
    socket.emit('room_created', { roomCode, playerId: player.id, sessionId: sessionToken });
    broadcastRoomUpdate(room);
    console.log(`[Room ${roomCode}] Created by ${playerName}`);
  });

  socket.on('join_room', (rawPayload) => {
    const payload = asObject(rawPayload);
    if (!rateLimitOk(socket, 'join_room')) {
      return emitError(socket, 'RATE_LIMITED', 'Too many join attempts. Please wait a minute.');
    }
    if (getBound(socket)) {
      return emitError(socket, 'ALREADY_IN_ROOM', 'You are already in a room. Leave it first.');
    }
    const { roomCode, playerName, sessionId } = payload;
    if (typeof roomCode !== 'string' || !ROOM_CODE_RE.test(roomCode.trim().toUpperCase())) {
      return emitError(socket, 'INVALID_ROOM_CODE', 'Invalid room code entered.');
    }
    const code = roomCode.trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      return emitError(socket, 'ROOM_NOT_FOUND', 'Room not found. Check the code and try again.');
    }

    // Rejoin as an existing player only with the server-issued token.
    const existingPlayer = room.players.find((p) => tokenMatches(p, sessionId));
    if (existingPlayer) {
      bindSocket(socket, room, existingPlayer);
      socket.emit('room_joined', { roomCode: code, playerId: existingPlayer.id, sessionId });
      broadcastRoomUpdate(room);
      return;
    }

    if (room.status === 'playing') {
      return emitError(socket, 'GAME_IN_PROGRESS', 'Game already in progress in this room.');
    }
    if (room.players.length >= 2) {
      // A surrendered/forfeited player kept only as a result-screen
      // record can be replaced by a new opponent; a genuinely full
      // room cannot.
      const departed = room.status === 'gameover'
        ? room.players.find((p) => p.departed)
        : null;
      if (!departed) {
        return emitError(socket, 'ROOM_FULL', 'Room is already full (max 2 players).');
      }
      room.players = room.players.filter((p) => p.id !== departed.id);
    }
    if (room.status === 'gameover') {
      // Reopen the finished room for this new opponent: clean lobby,
      // fresh match score.
      resetRoomToLobby(room, { keepScore: false });
    }

    const name = distinctName(room.players, playerName, room.players.length + 1);
    const { player, sessionToken } = makePlayer(name, socket.id);
    room.players.push(player);
    bindSocket(socket, room, player);
    socket.emit('room_joined', { roomCode: code, playerId: player.id, sessionId: sessionToken });
    console.log(`[Room ${code}] Joined by ${name}`);
    broadcastRoomUpdate(room);
  });

  socket.on('reconnect_session', (rawPayload) => {
    const payload = asObject(rawPayload);
    if (!rateLimitOk(socket, 'reconnect_session')) {
      return socket.emit('reconnect_failed', { message: 'Too many reconnect attempts. Please wait a minute.', code: 'RATE_LIMITED' });
    }
    const { roomCode, sessionId } = payload;
    if (typeof roomCode !== 'string' || !ROOM_CODE_RE.test(roomCode.trim().toUpperCase()) ||
        typeof sessionId !== 'string' || !sessionId) {
      return socket.emit('reconnect_failed', { message: 'Missing session information.', code: 'INVALID_SESSION' });
    }
    const code = roomCode.trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      return socket.emit('reconnect_failed', { message: 'Room no longer exists or expired.', code: 'ROOM_NOT_FOUND' });
    }
    const player = room.players.find((p) => tokenMatches(p, sessionId));
    if (!player) {
      return socket.emit('reconnect_failed', { message: 'Session not found in room.', code: 'INVALID_SESSION' });
    }
    const bound = getBound(socket);
    if (bound && bound.player.id !== player.id) {
      return socket.emit('reconnect_failed', { message: 'Already in a different room.', code: 'ALREADY_IN_ROOM' });
    }
    bindSocket(socket, room, player);
    socket.emit('reconnect_success', { roomCode: code, playerId: player.id, sessionId });
    console.log(`[Room ${code}] Player ${player.name} reconnected`);
    broadcastRoomUpdate(room);
    socket.to(code).emit('toast_message', {
      type: 'info',
      title: 'OPPONENT RECONNECTED',
      message: `${player.name} is back in the game!`,
    });
  });

  socket.on('update_grid', (rawPayload) => {
    const bound = getBound(socket);
    if (!bound) return;
    if (bound.room.status !== 'lobby') {
      return emitError(socket, 'INVALID_STATE', 'Grid can only be changed in the lobby.');
    }
    const { room, player } = bound;
    const normalized = normalizeGrid(asObject(rawPayload).grid);
    if (!normalized) {
      // Malformed grid: reject without destroying the player's setup.
      return emitError(socket, 'INVALID_GRID', 'Invalid grid. Expected a 5x5 grid.');
    } else {
      player.grid = normalized.grid;
      player.filledCount = normalized.filledCount;
      player.ready = normalized.filledCount === 25;
    }
    broadcastRoomUpdate(room);
  });

  socket.on('reset_grid', () => {
    const bound = getBound(socket);
    if (!bound) return;
    if (bound.room.status !== 'lobby') {
      return emitError(socket, 'INVALID_STATE', 'Grid can only be changed in the lobby.');
    }
    const { room, player } = bound;
    player.grid = null;
    player.filledCount = 0;
    player.ready = false;
    broadcastRoomUpdate(room);
  });

  socket.on('start_game', () => {
    const bound = getBound(socket);
    if (!bound) return;
    const { room, player } = bound;
    if (player.id !== room.ownerId) {
      return emitError(socket, 'NOT_HOST', 'Only the room creator can start the game.');
    }
    if (room.status !== 'lobby') {
      return emitError(socket, 'INVALID_STATE', 'Game has already started.');
    }
    if (room.players.length < 2) {
      return emitError(socket, 'WAITING_FOR_OPPONENT', 'Waiting for a second player to join.');
    }
    if (!room.players.every((p) => p.ready)) {
      return emitError(socket, 'PLAYERS_NOT_READY', 'Both players must complete their 5x5 grid before starting.');
    }
    room.status = 'playing';
    room.calledNumbers = [];
    room.lastCalled = null;
    room.winnerId = null;
    room.winReason = null;
    room.rematchRequests.clear();
    room.winRecorded = false;
    room.currentTurnIndex = crypto.randomInt(2);
    for (const p of room.players) {
      p.completedLines = [];
      p.lineCount = 0;
    }
    const firstPlayer = room.players[room.currentTurnIndex];
    console.log(`[Room ${room.code}] Game Started! First turn: ${firstPlayer.name}`);
    broadcastRoomUpdate(room);
    io.to(room.code).emit('toast_message', {
      type: 'success',
      title: 'GAME STARTED!',
      message: `${firstPlayer.name} goes first!`,
    });
  });

  socket.on('call_number', (rawPayload) => {
    const payload = asObject(rawPayload);
    const bound = getBound(socket);
    if (!bound || bound.room.status !== 'playing' || bound.room.players.length !== 2) {
      return emitError(socket, 'INVALID_STATE', 'Game is not in progress.');
    }
    const { room, player: caller } = bound;
    if (room.players[room.currentTurnIndex]?.id !== caller.id) {
      return emitError(socket, 'NOT_YOUR_TURN', "It's not your turn!");
    }
    const num = parseCalledNumber(payload.number);
    if (num === null || num < 1 || num > 25) {
      return emitError(socket, 'INVALID_NUMBER', 'Invalid number. Choose between 1 and 25.');
    }
    if (room.calledNumbers.includes(num)) {
      return emitError(socket, 'ALREADY_CALLED', `Number ${num} has already been called!`);
    }

    room.calledNumbers.push(num);
    room.lastCalled = { number: num, callerId: caller.id, callerName: caller.name };
    const calledSet = new Set(room.calledNumbers);
    for (const p of room.players) {
      const result = evaluateGrid(p.grid, calledSet);
      p.completedLines = result.completedLines;
      p.lineCount = result.lineCount;
    }
    const opponent = room.players.find((p) => p.id !== caller.id);
    console.log(
      `[Room ${room.code}] ${caller.name} called ${num}. Lines: ${caller.name}=${caller.lineCount}, ${opponent.name}=${opponent.lineCount}`
    );

    const callerWon = caller.lineCount >= 5;
    const opponentWon = opponent.lineCount >= 5;
    let winner = null;
    let winReason = '';
    if (callerWon && opponentWon) {
      winner = caller;
      winReason = `${caller.name} called the winning number ${num} and completed 5 lines!`;
    } else if (callerWon) {
      winner = caller;
      winReason = `${caller.name} completed 5 lines and shouted BINGO!`;
    } else if (opponentWon) {
      winner = opponent;
      winReason = `${opponent.name} completed 5 lines on ${caller.name}'s call!`;
    }

    if (winner) {
      finishGame(room, winner, winReason);
      console.log(`[Room ${room.code}] Game Over! Winner: ${winner.name}`);
      io.to(room.code).emit('number_called', {
        calledNumber: num,
        callerId: caller.id,
        callerName: caller.name,
      });
      broadcastRoomUpdate(room);
      io.to(room.code).emit('game_over', {
        winnerId: winner.id,
        winnerName: winner.name,
        winReason,
        calledNumbers: room.calledNumbers,
        lastCalled: room.lastCalled,
      });
      return;
    }

    room.currentTurnIndex = room.currentTurnIndex === 0 ? 1 : 0;
    const nextTurnPlayer = room.players[room.currentTurnIndex];
    io.to(room.code).emit('number_called', {
      calledNumber: num,
      callerId: caller.id,
      callerName: caller.name,
      nextTurnPlayerId: nextTurnPlayer.id,
    });
    broadcastRoomUpdate(room);
  });

  socket.on('request_rematch', () => {
    const bound = getBound(socket);
    if (!bound) return;
    if (bound.room.status !== 'gameover') {
      return emitError(socket, 'INVALID_STATE', 'Rematch is only available after the game ends.');
    }
    if (bound.room.players.length !== 2 ||
        bound.room.players.some((p) => p.departed)) {
      return emitError(socket, 'WAITING_FOR_OPPONENT', 'Opponent has left. Share the room code with a new player.');
    }
    const { room, player } = bound;
    room.rematchRequests.add(player.id);
    const opponent = room.players.find((p) => p.id !== player.id);
    console.log(`[Room ${room.code}] Rematch requested by ${player.name}`);

    if (room.players.length === 2 && room.rematchRequests.size >= 2) {
      resetRoomToLobby(room);
      console.log(`[Room ${room.code}] Both accepted rematch! Resetting to setup.`);
      io.to(room.code).emit('toast_message', {
        type: 'success',
        title: 'REMATCH ACCEPTED!',
        message: 'Fill your grids for the next round!',
      });
      broadcastRoomUpdate(room);
    } else {
      if (opponent && opponent.socketId) {
        io.to(opponent.socketId).emit('toast_message', {
          type: 'info',
          title: 'REMATCH REQUESTED',
          message: `${player.name} wants to play again!`,
        });
      }
      broadcastRoomUpdate(room);
    }
  });

  socket.on('leave_room', () => {
    const bound = getBound(socket);
    if (!bound) return;
    const { room, player } = bound;
    unbindSocket(socket);
    socket.leave(room.code);
    handleDeparture(room, player, { viaDisconnectExpiry: false });
  });

  socket.on('disconnect', () => {
    const bound = getBound(socket);
    if (!bound) return;
    const { room, player } = bound;
    player.connected = false;
    player.socketId = null;
    console.log(`[Room ${room.code}] Player ${player.name} disconnected. Starting ${DISCONNECT_GRACE_MS}ms grace period.`);
    socket.to(room.code).emit('toast_message', {
      type: 'warning',
      title: 'PLAYER DISCONNECTED',
      message: `${player.name} disconnected. Holding room for ${Math.round(DISCONNECT_GRACE_MS / 1000)}s...`,
    });
    broadcastRoomUpdate(room);
    scheduleDisconnectExpiry(room.code, player.id);
  });
});

loadRooms();

// Flush persistence on graceful shutdown (deploy/restart signals) so the
// debounced save window cannot lose the last state change.
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] ${signal} received, saving rooms and shutting down.`);
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  saveRoomsNow();
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, () => {
  console.log(`===============================================`);
  console.log(`  BINGO 2-Player Server is Running!`);
  console.log(`  Listening on Port: ${PORT}`);
  console.log(`  URL: http://localhost:${PORT}`);
  console.log(`  Health Check: http://localhost:${PORT}/health`);
  console.log(`===============================================`);
});
