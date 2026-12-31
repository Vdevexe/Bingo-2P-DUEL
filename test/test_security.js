/**
 * Security / regression tests:
 * - identity spoofing via opponent playerId must fail for every action
 * - host cannot restart mid-game or after game over
 * - filledCount is server-derived (client lie corrected)
 * - string-number grids are normalized and playable
 * - call_number rejects non-integers like 20.9
 * - rematch-request + leave does not dead-end the remaining player
 * - a socket already in a room cannot create/join another (orphan rooms)
 */
const { io } = require('socket.io-client');

const PORT = process.env.PORT || 3000;
const SERVER_URL = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else { failed++; console.log(`✗ FAIL: ${name} ${extra}`); }
}

function connectSocket() {
  return new Promise((resolve, reject) => {
    const socket = io(SERVER_URL, { transports: ['websocket'], forceNew: true });
    socket._state = null;
    socket._errors = [];
    socket.on('room_state', (s) => { socket._state = s; });
    socket.on('error_message', (e) => socket._errors.push(e.message));
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function waitForState(socket, pred, timeoutMs = 5000) {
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

async function makeRoom() {
  const a = await connectSocket();
  const created = await new Promise((resolve) => {
    a.once('room_created', resolve);
    a.emit('create_room', { playerName: 'Alice' });
  });
  const b = await connectSocket();
  const joined = await new Promise((resolve) => {
    b.once('room_joined', resolve);
    b.emit('join_room', { roomCode: created.roomCode, playerName: 'Bob' });
  });
  await waitForState(a, (s) => s.playerCount === 2);
  return { a, b, code: created.roomCode, aliceId: created.playerId, bobId: joined.playerId, aliceToken: created.sessionId, bobToken: joined.sessionId };
}

async function run() {
  console.log('\n--- Testing Security & Regressions ---');

  // Session tokens are server-issued and strong
  {
    const { a, b, aliceToken } = await makeRoom();
    check('server issues strong session token', typeof aliceToken === 'string' && aliceToken.length >= 32);
    // Orphan-room prevention: bound socket cannot create/join another room
    a._errors.length = 0;
    a.emit('create_room', { playerName: 'Alice2' });
    await sleep(250);
    check('create_room while in a room rejected', a._errors.some((m) => /already in a room/i.test(m)), a._errors.join('|'));
    a._errors.length = 0;
    a.emit('join_room', { roomCode: 'ABCDE', playerName: 'Alice2' });
    await sleep(250);
    check('join_room while in a room rejected', a._errors.some((m) => /already in a room/i.test(m)), a._errors.join('|'));
    a.disconnect(); b.disconnect();
  }

  // Spoofing: Bob claims Alice's playerId for every action
  {
    const { a, b, code, aliceId } = await makeRoom();
    const spoof = { roomCode: code, playerId: aliceId, sessionId: 'fake' };

    // update_grid spoof (Bob unbound identity claim): Alice must stay unready,
    // and Bob's own grid is what changes (he is bound as himself).
    b.emit('update_grid', { ...spoof, grid: gridSeq, filledCount: 25, ready: true });
    await sleep(300);
    check('spoof update_grid does not ready Alice', a._state.me.ready === false && a._state.me.filledCount === 0,
      JSON.stringify(a._state.me));
    check('spoof update_grid only affects Bob himself', b._state.me.ready === true);

    // Alice fills legitimately, then Bob tries to reset her
    a.emit('update_grid', { roomCode: code, grid: gridRev });
    await waitForState(a, (s) => s.bothReady === true);
    b.emit('reset_grid', spoof);
    await sleep(300);
    check('spoof reset_grid does not reset Alice', a._state.me.ready === true && a._state.me.filledCount === 25);
    check('victim not blinded (Alice still receives state)', a._state.opponent.ready === false);

    // Bob refills, then tries to start as host
    b.emit('update_grid', { roomCode: code, grid: gridSeq });
    await waitForState(a, (s) => s.bothReady === true);
    b._errors.length = 0;
    b.emit('start_game', spoof);
    await sleep(300);
    check('spoof start_game as host rejected', a._state.status === 'lobby' &&
      b._errors.some((m) => /creator/i.test(m)), b._errors.join('|'));

    // Legit start by Alice
    a.emit('start_game', { roomCode: code });
    await waitForState(a, (s) => s.status === 'playing');
    const turnId = a._state.currentTurnPlayerId;
    const wrongSocket = turnId === aliceId ? b : a;
    const wrongSpoofId = turnId; // claim to be the player whose turn it is
    wrongSocket._errors.length = 0;
    wrongSocket.emit('call_number', { roomCode: code, number: 13, playerId: wrongSpoofId, sessionId: 'fake' });
    await sleep(300);
    check('spoof call_number on opponent turn rejected',
      a._state.calledNumbers.length === 0 &&
      wrongSocket._errors.some((m) => /not your turn/i.test(m)), wrongSocket._errors.join('|'));

    // Host restart mid-game rejected, called numbers preserved
    const turnSocket = turnId === aliceId ? a : b;
    turnSocket.emit('call_number', { roomCode: code, number: 13 });
    await waitForState(a, (s) => s.calledNumbers.includes(13));
    a._errors.length = 0;
    a.emit('start_game', { roomCode: code });
    await sleep(300);
    check('host restart mid-game rejected', a._state.status === 'playing' &&
      a._state.calledNumbers.length === 1 &&
      a._errors.some((m) => /already started/i.test(m)), a._errors.join('|'));

    // Strict integer calls
    const curTurn = a._state.currentTurnPlayerId;
    const curSocket = curTurn === aliceId ? a : b;
    curSocket._errors.length = 0;
    curSocket.emit('call_number', { roomCode: code, number: 20.9 });
    await sleep(200);
    curSocket.emit('call_number', { roomCode: code, number: '20.9' });
    await sleep(300);
    check('call 20.9 and "20.9" rejected', !a._state.calledNumbers.includes(20) &&
      curSocket._errors.filter((m) => /invalid/i.test(m)).length === 2, curSocket._errors.join('|'));

    // Play to completion (call remaining numbers in order)
    let gameOver = null;
    a.once('game_over', (d) => { gameOver = d; });
    for (let n = 1; n <= 25 && !gameOver; n++) {
      if (a._state.calledNumbers.includes(n)) continue;
      const t = a._state.currentTurnPlayerId;
      (t === aliceId ? a : b).emit('call_number', { roomCode: code, number: n });
      await sleep(90);
    }
    await sleep(300);
    check('game completed for rematch-spoof test', Boolean(gameOver), JSON.stringify(gameOver));

    // Host restart after game over rejected (no rematch bypass)
    a._errors.length = 0;
    a.emit('start_game', { roomCode: code });
    await sleep(300);
    check('host restart after gameover rejected', a._state.status === 'gameover' &&
      a._errors.some((m) => /already started/i.test(m)), a._errors.join('|'));

    // Rematch spoof: Bob claims Alice's consent
    b.emit('request_rematch', spoof);
    await sleep(300);
    check('spoof rematch consent not registered for Alice',
      !a._state.rematchRequests.includes(aliceId) && a._state.status === 'gameover',
      JSON.stringify(a._state.rematchRequests));

    a.disconnect(); b.disconnect();
  }

  // filledCount lie + string grid normalization
  {
    const { a, b, code } = await makeRoom();
    const partial = [[1, 2, 3, null, null],
      [null, null, null, null, null], [null, null, null, null, null],
      [null, null, null, null, null], [null, null, null, null, null]];
    a.emit('update_grid', { roomCode: code, grid: partial, filledCount: 25, ready: true });
    await sleep(300);
    check('filledCount lie corrected to 3, not ready',
      b._state.opponent.filledCount === 3 && b._state.opponent.ready === false,
      JSON.stringify(b._state.opponent));

    const stringGrid = gridSeq.map((row) => row.map(String));
    a.emit('update_grid', { roomCode: code, grid: stringGrid });
    const st = await waitForState(a, (s) => s.me.ready === true);
    check('string-number grid normalized to integers',
      st.me.grid[0][0] === 1 && st.me.grid[4][4] === 25 && st.me.filledCount === 25);
    a.disconnect(); b.disconnect();
  }

  // Dead-end: rematch request then leave -> remaining player in clean lobby,
  // new player can join
  {
    const { a, b, code, aliceId } = await makeRoom();
    a.emit('update_grid', { roomCode: code, grid: gridSeq });
    b.emit('update_grid', { roomCode: code, grid: gridRev });
    await waitForState(a, (s) => s.bothReady === true);
    a.emit('start_game', { roomCode: code });
    await waitForState(a, (s) => s.status === 'playing');
    let gameOver = null;
    a.once('game_over', (d) => { gameOver = d; });
    for (let n = 1; n <= 25 && !gameOver; n++) {
      const t = a._state.currentTurnPlayerId;
      (t === aliceId ? a : b).emit('call_number', { roomCode: code, number: n });
      await sleep(80);
    }
    await sleep(250);
    check('dead-end setup game finished', Boolean(gameOver));

    b.emit('request_rematch', { roomCode: code });
    await sleep(200);
    b.emit('leave_room', { roomCode: code });
    const st = await waitForState(a, (s) => s.status === 'lobby' && s.playerCount === 1);
    check('remaining player back in clean lobby after rematch-leave',
      st.me.ready === false && st.me.filledCount === 0 && st.calledNumbers.length === 0 &&
      st.rematchRequests.length === 0, JSON.stringify(st));

    const c = await connectSocket();
    const joined = await new Promise((resolve) => {
      c.once('room_joined', resolve);
      c.emit('join_room', { roomCode: code, playerName: 'Carol' });
    });
    check('new player can join after dead-end fix', Boolean(joined.playerId));
    a.disconnect(); b.disconnect(); c.disconnect();
  }

  console.log(`\nSecurity/regression: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error('Security test error:', err);
  process.exit(1);
});
