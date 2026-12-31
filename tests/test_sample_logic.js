/**
 * Sample logic-fix tests (UI QA 2026-12-31):
 * - surrender/leave mid-game -> opponent wins (gameover, score once,
 *   departed record kept for result, new player can replace, no dead-end)
 * - lastCalled in room_state, restored on reconnect + server restart
 * - duplicate/empty names get distinct display names
 * - leave toast wording (no misleading "Game ended" after gameover)
 * - opponent.connected accurate on disconnect/reconnect; ready flags
 *   correct in room_state after reconnect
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
    socket._toasts = [];
    socket.on('room_state', (s) => { socket._state = s; });
    socket.on('error_message', (e) => socket._errors.push(e));
    socket.on('toast_message', (t) => socket._toasts.push(t));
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

async function makeRoom(names = ['Alice', 'Bob'], url = SERVER_URL) {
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

async function fillAndStart({ a, b, code }) {
  a.emit('update_grid', { roomCode: code, grid: gridSeq });
  b.emit('update_grid', { roomCode: code, grid: gridRev });
  await waitForState(a, (s) => s.bothReady === true);
  a.emit('start_game', { roomCode: code });
  await waitForState(a, (s) => s.status === 'playing');
}

async function callNext(room, number) {
  const turn = room.a._state.currentTurnPlayerId;
  (turn === room.aliceId ? room.a : room.b)
    .emit('call_number', { roomCode: room.code, number });
  await waitForState(room.a, (s) => s.calledNumbers.includes(number));
  return turn;
}

function waitHealth(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      http.get(`http://localhost:${port}/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      }).on('error', retry);
    };
    const retry = () => {
      if (Date.now() > deadline) return reject(new Error('not healthy'));
      setTimeout(attempt, 150);
    };
    attempt();
  });
}

async function run() {
  console.log('\n--- Testing Sample Logic Fixes ---');

  // Duplicate / empty names
  {
    const room = await makeRoom(['Player', 'Player']);
    check('duplicate "Player" names made distinct',
      room.a._state.me.name === 'Player' &&
      room.a._state.opponent.name === 'Player 2',
      JSON.stringify(room.a._state.players.map((p) => p.name)));
    room.a.disconnect(); room.b.disconnect();
  }
  {
    const room = await makeRoom(['', '   ']);
    check('empty names become Player 1 / Player 2',
      room.a._state.me.name === 'Player 1' &&
      room.a._state.opponent.name === 'Player 2',
      JSON.stringify(room.a._state.players.map((p) => p.name)));
    room.a.disconnect(); room.b.disconnect();
  }
  {
    const room = await makeRoom(['alice', 'ALICE']);
    check('case-insensitive duplicate gets suffix, length preserved',
      room.a._state.opponent.name === 'ALICE 2' &&
      Array.from(room.a._state.opponent.name).length <= 16,
      JSON.stringify(room.a._state.players.map((p) => p.name)));
    room.a.disconnect(); room.b.disconnect();
  }

  // Surrender mid-game -> opponent wins properly
  {
    const room = await makeRoom();
    const { a, b, code, aliceId, bobId } = room;
    await fillAndStart(room);
    check('lastCalled null before first call', a._state.lastCalled === null);
    const caller1 = await callNext(room, 14);
    check('lastCalled in room_state after call',
      a._state.lastCalled && a._state.lastCalled.number === 14 &&
      a._state.lastCalled.callerId === caller1 &&
      typeof a._state.lastCalled.callerName === 'string',
      JSON.stringify(a._state.lastCalled));

    // Bob surrenders (leave_room mid-game)
    const gameOverP = new Promise((resolve) => a.once('game_over', resolve));
    b.emit('leave_room', { roomCode: code });
    const gameOver = await gameOverP;
    const st = await waitForState(a, (s) => s.status === 'gameover');
    check('surrender: opponent gets game_over win',
      gameOver.winnerId === aliceId && /surrendered/i.test(gameOver.winReason),
      JSON.stringify(gameOver));
    check('surrender: winner room_state is gameover, not empty lobby',
      st.status === 'gameover' && st.winnerId === aliceId &&
      st.playerCount === 2 && st.opponent && st.opponent.departed === true &&
      st.opponent.connected === false && Array.isArray(st.opponent.grid),
      JSON.stringify({ status: st.status, opp: st.opponent }));
    check('surrender: matchScore credited exactly once',
      st.matchScore[aliceId] === 1 && st.matchScore[bobId] === 0,
      JSON.stringify(st.matchScore));
    check('surrender: lastCalled preserved on result',
      st.lastCalled && st.lastCalled.number === 14,
      JSON.stringify(st.lastCalled));
    check('surrender toast says surrendered/you win',
      a._toasts.some((t) => /SURRENDERED/.test(t.title) && /You win/.test(t.message)),
      JSON.stringify(a._toasts));

    // Rematch against departed opponent: clear error, no dead-end
    a._errors.length = 0;
    a.emit('request_rematch', { roomCode: code });
    await sleep(300);
    check('rematch vs departed -> WAITING_FOR_OPPONENT error',
      a._errors.some((e) => e.code === 'WAITING_FOR_OPPONENT'),
      JSON.stringify(a._errors));

    // Surrendered player's token no longer reconnects
    const b2 = await connectSocket();
    const failedP = new Promise((resolve) => b2.once('reconnect_failed', resolve));
    b2.emit('reconnect_session', { roomCode: code, sessionId: room.bobToken });
    const failedMsg = await failedP;
    check('surrendered token cannot reconnect',
      failedMsg.code === 'INVALID_SESSION', JSON.stringify(failedMsg));
    b2.disconnect();

    // New player replaces departed slot -> clean lobby, score reset
    const c = await connectSocket();
    const joined = await new Promise((resolve) => {
      c.once('room_joined', resolve);
      c.emit('join_room', { roomCode: code, playerName: 'Carol' });
    });
    const st2 = await waitForState(a, (s) => s.status === 'lobby' && s.playerCount === 2);
    check('new player replaces departed, clean lobby, score reset',
      Boolean(joined.playerId) && st2.opponent.name === 'Carol' &&
      st2.matchScore[aliceId] === 0 && st2.lastCalled === null &&
      st2.calledNumbers.length === 0,
      JSON.stringify({ opp: st2.opponent, score: st2.matchScore }));
    a.disconnect(); b.disconnect(); c.disconnect();
  }

  // Gameover leave: accurate toast, remaining back to joinable lobby
  {
    const room = await makeRoom();
    const { a, b, code } = room;
    await fillAndStart(room);
    // Play to a win quickly (sequential calls end by 21)
    for (let n = 1; n <= 25 && a._state.status === 'playing'; n++) {
      await callNext(room, n);
    }
    await waitForState(a, (s) => s.status === 'gameover');
    a._toasts.length = 0;
    b.emit('leave_room', { roomCode: code });
    const st = await waitForState(a, (s) => s.status === 'lobby' && s.playerCount === 1);
    check('gameover leave: remaining in clean lobby',
      st.status === 'lobby' && st.lastCalled === null, JSON.stringify(st.status));
    check('gameover leave toast does not claim "Game ended"',
      a._toasts.some((t) => t.title === 'PLAYER LEFT' &&
        !/Game ended/.test(t.message) && /open for a new player/.test(t.message)),
      JSON.stringify(a._toasts));
    a.disconnect(); b.disconnect();
  }

  // Disconnect indicator + reconnect restores lastCalled and ready flags
  {
    const room = await makeRoom();
    const { a, b, code, bobId } = room;
    await fillAndStart(room);
    await callNext(room, 7);
    b.disconnect();
    const stDisc = await waitForState(a, (s) => s.opponent && s.opponent.connected === false);
    check('opponent.connected=false after disconnect (banner data)',
      stDisc.opponent.connected === false && stDisc.opponent.departed === false);
    const b2 = await connectSocket();
    const recP = new Promise((resolve) => b2.once('reconnect_success', resolve));
    b2.emit('reconnect_session', { roomCode: code, sessionId: room.bobToken });
    await recP;
    const stRec = await waitForState(b2, (s) => s.status === 'playing');
    check('reconnect restores lastCalled',
      stRec.lastCalled && stRec.lastCalled.number === 7,
      JSON.stringify(stRec.lastCalled));
    check('reconnect room_state ready flags correct',
      stRec.me.ready === true && stRec.opponent.ready === true &&
      stRec.bothReady === true,
      JSON.stringify({ me: stRec.me.ready, opp: stRec.opponent.ready }));
    const stA = await waitForState(a, (s) => s.opponent && s.opponent.connected === true);
    check('opponent.connected=true after reconnect',
      stA.opponent.connected === true && stA.opponent.id === bobId);
    a.disconnect(); b2.disconnect();
  }

  // Persistence: lastCalled + surrendered state survive restart
  {
    const port = PORT + 77;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-sample-'));
    const dataFile = path.join(dir, 'rooms.json');
    const env = { ...process.env, PORT: String(port), BINGO_DATA_FILE: dataFile };
    const url = `http://localhost:${port}`;
    let proc = spawn('node', [path.join(__dirname, '..', 'server', 'src', 'server.js')], { env, stdio: 'ignore' });
    try {
      await waitHealth(port);
      const room = await makeRoom(['Alice', 'Bob'], url);
      await fillAndStart(room);
      await callNext(room, 9);
      room.b.emit('leave_room', { roomCode: room.code }); // surrender
      await waitForState(room.a, (s) => s.status === 'gameover');
      await sleep(400); // debounced save
      const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const savedRoom = saved.rooms.find((r) => r.code === room.code);
      check('lastCalled + departed persisted to disk',
        savedRoom && savedRoom.lastCalled && savedRoom.lastCalled.number === 9 &&
        savedRoom.players.some((p) => p.departed === true),
        JSON.stringify(savedRoom && savedRoom.lastCalled));
      room.a.disconnect(); room.b.disconnect();
      proc.kill('SIGTERM');
      await sleep(600);
      proc = spawn('node', [path.join(__dirname, '..', 'server', 'src', 'server.js')], { env, stdio: 'ignore' });
      await waitHealth(port);
      const a2 = await connectSocket(url);
      const recP = new Promise((resolve) => a2.once('reconnect_success', resolve));
      a2.emit('reconnect_session', { roomCode: room.code, sessionId: room.aliceToken });
      await recP;
      const st = await waitForState(a2, (s) => s.status === 'gameover');
      check('after restart: gameover + lastCalled + score restored',
        st.lastCalled && st.lastCalled.number === 9 &&
        st.matchScore[room.aliceId] === 1 &&
        st.opponent && st.opponent.departed === true,
        JSON.stringify({ lastCalled: st.lastCalled, score: st.matchScore }));
      a2.disconnect();
    } finally {
      try { proc.kill('SIGTERM'); } catch { /* gone */ }
      await sleep(300);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log(`\nSample logic: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('test_sample_logic crashed:', err);
  process.exit(1);
});
