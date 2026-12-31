/**
 * Core-logic hardening tests:
 * - fuzz payloads (null/number/string/array) never crash or corrupt state
 * - state-machine transitions + error codes
 * - line counting verified against an independent implementation
 * - matchScore across rematches, reset for a new opponent, forfeit win
 * - wrong-token reconnect, old-socket disconnect, leave-then-reconnect
 * - corrupt persistence file startup, SIGTERM save + restart restore
 */
const { io } = require('socket.io-client');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const PORT = parseInt(process.env.PORT || '3000', 10);
const SERVER_URL = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else { failed++; console.log(`✗ FAIL: ${name} ${extra}`); }
}

function connectSocket(url = SERVER_URL) {
  return new Promise((resolve, reject) => {
    const socket = io(url, { transports: ['websocket'], forceNew: true });
    socket._state = null;
    socket._errors = [];
    socket.on('room_state', (s) => { socket._state = s; });
    socket.on('error_message', (e) => socket._errors.push(e));
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function waitForState(socket, pred, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    if (socket._state && pred(socket._state)) return resolve(socket._state);
    const timer = setTimeout(() => {
      socket.off('room_state', onState);
      reject(new Error(`waitForState timeout; latest=${JSON.stringify(socket._state)}`));
    }, timeoutMs);
    function onState(s) {
      if (pred(s)) { clearTimeout(timer); socket.off('room_state', onState); resolve(s); }
    }
    socket.on('room_state', onState);
  });
}

const gridSeq = Array.from({ length: 5 }, (_, r) =>
  Array.from({ length: 5 }, (_, c) => r * 5 + c + 1));
const gridRev = Array.from({ length: 5 }, (_, r) =>
  Array.from({ length: 5 }, (_, c) => 25 - (r * 5 + c)));

// Deterministic shuffle for the line-count property check.
function shuffled(seed) {
  const arr = Array.from({ length: 25 }, (_, i) => i + 1);
  let x = seed;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
const toGrid = (flat) => Array.from({ length: 5 }, (_, r) => flat.slice(r * 5, r * 5 + 5));

// Independent line counter (does not share code with the server).
function countLines(grid, called) {
  const set = new Set(called);
  const lines = [];
  for (let r = 0; r < 5; r++) lines.push(grid[r]);
  for (let c = 0; c < 5; c++) lines.push(grid.map((row) => row[c]));
  lines.push([0, 1, 2, 3, 4].map((i) => grid[i][i]));
  lines.push([0, 1, 2, 3, 4].map((i) => grid[i][4 - i]));
  return lines.filter((line) => line.every((v) => set.has(v))).length;
}

async function makeRoom(url = SERVER_URL, names = ['Alice', 'Bob']) {
  const a = await connectSocket(url);
  const created = await new Promise((resolve) => {
    a.once('room_created', resolve);
    a.emit('create_room', { playerName: names[0] });
  });
  const b = await connectSocket(url);
  const joined = await new Promise((resolve) => {
    b.once('room_joined', resolve);
    b.emit('join_room', { roomCode: created.roomCode, playerName: names[1] });
  });
  await waitForState(a, (s) => s.playerCount === 2);
  return {
    a, b, code: created.roomCode,
    aliceId: created.playerId, bobId: joined.playerId,
    aliceToken: created.sessionId, bobToken: joined.sessionId,
  };
}

async function fillAndStart({ a, b, code }, gridA = gridSeq, gridB = gridRev) {
  a.emit('update_grid', { roomCode: code, grid: gridA });
  b.emit('update_grid', { roomCode: code, grid: gridB });
  await waitForState(a, (s) => s.bothReady === true);
  a.emit('start_game', { roomCode: code });
  await waitForState(a, (s) => s.status === 'playing');
}

// Play numbers in `order` (skipping already-called) until game over.
// Returns the game_over payload.
async function playToEnd(room, order) {
  const { a, b, code, aliceId } = room;
  let gameOver = null;
  a.once('game_over', (d) => { gameOver = d; });
  for (const n of order) {
    if (gameOver) break;
    if (a._state.calledNumbers.includes(n)) continue;
    const turn = a._state.currentTurnPlayerId;
    (turn === aliceId ? a : b).emit('call_number', { roomCode: code, number: n });
    const before = a._state.calledNumbers.length;
    await waitForState(a, (s) => s.calledNumbers.length > before || s.status === 'gameover')
      .catch(() => {});
    await sleep(20);
  }
  await sleep(250);
  return gameOver;
}

function health(port) {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:${port}/health`, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body) }); }
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

async function waitHealth(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const h = await health(port);
      if (h.status === 200) return h.json;
    } catch { /* retry */ }
    if (Date.now() > deadline) throw new Error(`server on ${port} not healthy`);
    await sleep(150);
  }
}

async function run() {
  console.log('\n--- Testing Core Logic Hardening ---');

  // Health shape
  {
    const h = await health(PORT);
    check('health reports rooms/players/status breakdown',
      h.status === 200 && h.json.status === 'ok' &&
      typeof h.json.activeRooms === 'number' &&
      typeof h.json.players === 'number' &&
      h.json.roomsByStatus && typeof h.json.roomsByStatus.lobby === 'number',
      JSON.stringify(h.json));
  }

  // Name sanitization + invalid room code error code
  {
    const s = await connectSocket();
    const created = await new Promise((resolve) => {
      s.once('room_created', resolve);
      s.emit('create_room', { playerName: '  A\n\tB\u0007C   ' + 'x'.repeat(40) });
    });
    await waitForState(s, (st) => st.me && st.me.name);
    const name = s._state.me.name;
    check('playerName control chars stripped + length capped',
      !/[\u0000-\u001F\u007F]/.test(name) && Array.from(name).length <= 5, JSON.stringify(name));
    s.emit('leave_room', {});
    await sleep(150);
    s._errors.length = 0;
    s.emit('join_room', { roomCode: 'IO012', playerName: 'X' });
    await sleep(250);
    check('invalid room code format -> INVALID_ROOM_CODE',
      s._errors.some((e) => e.code === 'INVALID_ROOM_CODE'), JSON.stringify(s._errors));
    s.disconnect();
    void created;
  }

  // Fuzz payloads: unbound + bound sockets, every event, wrong types
  {
    const room = await makeRoom();
    const { a, b, code } = room;
    a.emit('update_grid', { roomCode: code, grid: gridSeq });
    await waitForState(a, (s) => s.me.ready === true);

    const fuzz = [null, undefined, 42, 'boom', [], [1, 2], { grid: 'nope' },
      { grid: [[1]] }, { number: { x: 1 } }, { roomCode: 12345 }];
    const events = ['create_room', 'join_room', 'reconnect_session', 'update_grid',
      'reset_grid', 'start_game', 'call_number', 'request_rematch', 'leave_room'];
    const stranger = await connectSocket();
    for (const ev of events) {
      for (const payload of fuzz.slice(0, 4)) stranger.emit(ev, payload);
    }
    // Bound Alice fuzzes grid/call/rematch (leave_room excluded: it is a
    // valid no-payload action). Her ready grid must survive.
    for (const payload of fuzz) {
      a.emit('update_grid', payload);
      a.emit('call_number', payload);
      a.emit('request_rematch', payload);
    }
    await sleep(600);
    const h = await health(PORT);
    check('server survives fuzz payloads', h.status === 200 && h.json.status === 'ok');
    check('fuzz update_grid does not destroy ready grid',
      a._state.me.ready === true && a._state.me.filledCount === 25 &&
      a._state.status === 'lobby', JSON.stringify(a._state.me));
    check('fuzz errors carry codes',
      a._errors.length > 0 && a._errors.every((e) => typeof e.code === 'string'),
      JSON.stringify(a._errors.slice(0, 3)));
    check('rematch in lobby -> INVALID_STATE',
      a._errors.some((e) => e.code === 'INVALID_STATE'), JSON.stringify(a._errors));
    stranger.disconnect();

    // Oversized payload: connection may drop, server must not.
    const big = await connectSocket();
    big.emit('update_grid', { grid: 'x'.repeat(200 * 1024) });
    await sleep(500);
    const h2 = await health(PORT);
    check('server survives oversized payload', h2.status === 200);
    big.disconnect();
    a.disconnect(); b.disconnect();
  }

  // State transitions + line-count property + matchScore across rematch
  {
    const room = await makeRoom();
    const { a, b, code, aliceId, bobId } = room;
    check('matchScore starts 0-0 in room_state',
      a._state.matchScore[aliceId] === 0 && a._state.matchScore[bobId] === 0,
      JSON.stringify(a._state.matchScore));

    const gridA = toGrid(shuffled(12345));
    const gridB = toGrid(shuffled(67890));
    await fillAndStart(room, gridA, gridB);

    // Illegal transitions during play
    a._errors.length = 0;
    a.emit('update_grid', { roomCode: code, grid: gridSeq });
    a.emit('reset_grid', { roomCode: code });
    a.emit('request_rematch', { roomCode: code });
    await sleep(350);
    check('grid change + rematch during play rejected INVALID_STATE',
      a._errors.filter((e) => e.code === 'INVALID_STATE').length >= 3 &&
      JSON.stringify(a._state.me.grid) === JSON.stringify(gridA),
      JSON.stringify(a._errors));

    // Stranger cannot join a playing room
    const stranger = await connectSocket();
    stranger.emit('join_room', { roomCode: code, playerName: 'Eve' });
    await sleep(300);
    check('stranger join during play -> GAME_IN_PROGRESS',
      stranger._errors.some((e) => e.code === 'GAME_IN_PROGRESS'),
      JSON.stringify(stranger._errors));
    stranger.disconnect();

    // Play with per-step line-count verification + turn alternation
    const order = shuffled(999);
    let gameOver = null;
    a.once('game_over', (d) => { gameOver = d; });
    let linesOk = true;
    let turnsOk = true;
    let prevTurn = null;
    for (const n of order) {
      if (gameOver) break;
      const turn = a._state.currentTurnPlayerId;
      if (prevTurn !== null && turn === prevTurn) turnsOk = false;
      prevTurn = turn;
      (turn === aliceId ? a : b).emit('call_number', { roomCode: code, number: n });
      const before = a._state.calledNumbers.length;
      await waitForState(a, (s) => s.calledNumbers.length > before || s.status === 'gameover')
        .catch(() => {});
      const called = a._state.calledNumbers;
      if (new Set(called).size !== called.length) linesOk = false;
      const mine = a._state.players.find((p) => p.id === aliceId).lineCount;
      const theirs = a._state.players.find((p) => p.id === bobId).lineCount;
      // Own progress is always visible; opponent progress is hidden during
      // play and revealed only in the gameover state for the result screen.
      const expectedTheirs = a._state.status === 'gameover' ? countLines(gridB, called) : 0;
      if (
        mine !== countLines(gridA, called) ||
        theirs !== expectedTheirs ||
        a._state.opponent.lineCount !== expectedTheirs ||
        (a._state.status !== 'gameover' && a._state.opponent.completedLines.length !== 0)
      ) {
        linesOk = false;
        console.log(`  line mismatch after ${JSON.stringify(called)}: server ${mine}/${theirs}, expected ${countLines(gridA, called)}/${expectedTheirs} (${a._state.status})`);
      }
      await sleep(20);
    }
    await sleep(250);
    check('own line count matches; opponent progress hidden until gameover', linesOk);
    check('turns strictly alternate', turnsOk);
    check('property game finished', Boolean(gameOver));
    check('both line counts revealed at gameover',
      a._state.me.lineCount === countLines(gridA, a._state.calledNumbers) &&
      a._state.opponent.lineCount === countLines(gridB, a._state.calledNumbers),
      JSON.stringify({ me: a._state.me.lineCount, opponent: a._state.opponent.lineCount }));
    const winner1 = gameOver.winnerId;
    const loser1 = winner1 === aliceId ? bobId : aliceId;
    check('matchScore increments winner exactly once',
      a._state.matchScore[winner1] === 1 && a._state.matchScore[loser1] === 0,
      JSON.stringify(a._state.matchScore));

    // Call after game over rejected
    a._errors.length = 0;
    a.emit('call_number', { roomCode: code, number: 1 });
    await sleep(250);
    check('call after gameover -> INVALID_STATE',
      a._errors.some((e) => e.code === 'INVALID_STATE'), JSON.stringify(a._errors));

    // Rematch preserves score; second game adds exactly one more win
    a.emit('request_rematch', { roomCode: code });
    b.emit('request_rematch', { roomCode: code });
    await waitForState(a, (s) => s.status === 'lobby');
    check('matchScore preserved across rematch',
      a._state.matchScore[winner1] === 1, JSON.stringify(a._state.matchScore));
    await fillAndStart(room);
    const gameOver2 = await playToEnd(room, Array.from({ length: 25 }, (_, i) => i + 1));
    check('second game finished', Boolean(gameOver2));
    const total = a._state.matchScore[aliceId] + a._state.matchScore[bobId];
    check('matchScore total = 2 after two games', total === 2,
      JSON.stringify(a._state.matchScore));

    // Leave after game over: remaining player lobby + score reset
    b.emit('leave_room', { roomCode: code });
    await waitForState(a, (s) => s.status === 'lobby' && s.playerCount === 1);
    check('matchScore reset for new opponent after leave',
      a._state.matchScore[aliceId] === 0, JSON.stringify(a._state.matchScore));
    a.disconnect(); b.disconnect();
  }

  // Reconnect edges: wrong token, old socket, leave-then-reconnect
  {
    const room = await makeRoom();
    const { a, b, code, aliceToken } = room;
    await fillAndStart(room);

    const wrong = await connectSocket();
    const failed = await new Promise((resolve) => {
      wrong.once('reconnect_failed', resolve);
      wrong.emit('reconnect_session', { roomCode: code, sessionId: 'f'.repeat(64) });
    });
    check('wrong-token reconnect rejected INVALID_SESSION',
      failed.code === 'INVALID_SESSION', JSON.stringify(failed));
    wrong.disconnect();

    // Alice reconnects on a new socket; old socket disconnect must not
    // mark her disconnected, and old socket actions must do nothing.
    const a2 = await connectSocket();
    a2._state = null;
    const rec = await new Promise((resolve) => {
      a2.once('reconnect_success', resolve);
      a2.emit('reconnect_session', { roomCode: code, sessionId: aliceToken });
    });
    check('reconnect with token succeeds', Boolean(rec.playerId));
    await waitForState(a2, (s) => s.status === 'playing');
    a.disconnect(); // stale socket
    await sleep(450);
    check('old socket disconnect does not disconnect player',
      b._state.opponent.connected === true, JSON.stringify(b._state.opponent));

    // Bob leaves mid-game = surrender: Alice wins (gameover, Bob kept
    // as departed record); his token no longer reconnects.
    const bobToken = room.bobToken;
    b.emit('leave_room', { roomCode: code });
    const surrenderState = await waitForState(a2,
      (s) => s.status === 'gameover' && s.opponent && s.opponent.departed === true);
    check('mid-game leave surrenders: remaining player wins',
      surrenderState.winnerId === room.aliceId &&
      surrenderState.matchScore[room.aliceId] === 1,
      JSON.stringify({ winner: surrenderState.winnerId, score: surrenderState.matchScore }));
    const b2 = await connectSocket();
    const failed2 = await new Promise((resolve) => {
      b2.once('reconnect_failed', resolve);
      b2.emit('reconnect_session', { roomCode: code, sessionId: bobToken });
    });
    check('leave-then-reconnect rejected', failed2.code === 'INVALID_SESSION',
      JSON.stringify(failed2));
    a2.disconnect(); b.disconnect(); b2.disconnect();
  }

  // Subprocess: corrupt persistence + forfeit score + SIGTERM save/restart
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-core-'));
    const dataFile = path.join(dir, 'rooms.json');
    fs.writeFileSync(dataFile, '{"rooms":[{"code":"ABCDE","players":['); // truncated
    const subPort = PORT + 201;
    const env = {
      ...process.env,
      PORT: String(subPort),
      BINGO_DATA_FILE: dataFile,
      BINGO_DISCONNECT_GRACE_MS: '500',
    };
    const url = `http://localhost:${subPort}`;
    let proc = spawn('node', [path.join(__dirname, '..', 'server', 'src', 'server.js')], { env, stdio: 'pipe' });
    try {
      await waitHealth(subPort);
      check('corrupt persistence: server starts clean', true);
      const backups = fs.readdirSync(dir).filter((f) => f.includes('.corrupt-'));
      check('corrupt persistence: backup file preserved', backups.length === 1,
        fs.readdirSync(dir).join(','));

      // Forfeit: Bob disconnects mid-game, grace expires, Alice scores.
      const room = await makeRoom(url);
      const { a, b, code, aliceId, aliceToken } = room;
      await fillAndStart(room);
      b.disconnect();
      const st = await waitForState(a, (s) => s.status === 'gameover', 8000);
      check('forfeit win counts in matchScore',
        st.winnerId === aliceId && st.matchScore[aliceId] === 1,
        JSON.stringify({ winner: st.winnerId, score: st.matchScore }));

      // New opponent joins the reopened room: clean lobby, score reset.
      const c = await connectSocket(url);
      const joined = await new Promise((resolve) => {
        c.once('room_joined', resolve);
        c.emit('join_room', { roomCode: code, playerName: 'Carol' });
      });
      await waitForState(a, (s) => s.status === 'lobby' && s.playerCount === 2);
      check('new opponent joins after forfeit, score reset',
        Boolean(joined.playerId) && a._state.matchScore[aliceId] === 0 &&
        a._state.matchScore[joined.playerId] === 0,
        JSON.stringify(a._state.matchScore));

      // SIGTERM: state flushed to disk, restart restores room + reconnect.
      a.disconnect(); c.disconnect();
      await sleep(200);
      proc.kill('SIGTERM');
      await new Promise((resolve) => proc.on('exit', resolve));
      const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const savedRoom = saved.rooms.find((r) => r.code === code);
      check('SIGTERM saves rooms.json with matchScore, hash-only tokens',
        Boolean(savedRoom) && savedRoom.matchScore !== undefined &&
        !JSON.stringify(saved).includes(aliceToken),
        JSON.stringify(savedRoom && Object.keys(savedRoom)));

      proc = spawn('node', [path.join(__dirname, '..', 'server', 'src', 'server.js')], { env, stdio: 'pipe' });
      await waitHealth(subPort);
      const a3 = await connectSocket(url);
      const rec = await new Promise((resolve) => {
        a3.once('reconnect_success', resolve);
        a3.once('reconnect_failed', resolve);
        a3.emit('reconnect_session', { roomCode: code, sessionId: aliceToken });
      });
      check('restart restores room, token reconnect works',
        rec.playerId === aliceId, JSON.stringify(rec));
      await waitForState(a3, (s) => s.playerCount === 2);
      check('restored room_state carries matchScore',
        a3._state.matchScore && a3._state.matchScore[aliceId] === 0,
        JSON.stringify(a3._state.matchScore));
      a3.disconnect();
    } finally {
      try { proc.kill('SIGTERM'); } catch { /* gone */ }
      await sleep(300);
      try { proc.kill('SIGKILL'); } catch { /* gone */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log(`\nCore logic: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error('Core test error:', err);
  process.exit(1);
});
