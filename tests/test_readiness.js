const { io } = require('socket.io-client');

const PORT = process.env.PORT || 3000;
const SERVER_URL = `http://localhost:${PORT}`;

function connectSocket() {
  return new Promise((resolve, reject) => {
    const socket = io(SERVER_URL, {
      transports: ['websocket'],
      forceNew: true,
      autoConnect: true,
    });
    socket._latestState = null;
    socket.on('room_state', (s) => { socket._latestState = s; });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

// Predicate-based wait: resolves only when a state matching `pred`
// arrives (or the latest state already matches). The old version used
// once('room_state'), which captured the stale join broadcast
// (ready=false) instead of the update_grid broadcast.
function waitForState(socket, pred, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (socket._latestState && pred(socket._latestState)) {
      return resolve(socket._latestState);
    }
    const timer = setTimeout(() => {
      socket.off('room_state', onState);
      reject(new Error(`waitForState timeout; latest=${JSON.stringify(socket._latestState)}`));
    }, timeoutMs);
    function onState(s) {
      if (pred(s)) {
        clearTimeout(timer);
        socket.off('room_state', onState);
        resolve(s);
      }
    }
    socket.on('room_state', onState);
  });
}

async function testReadinessFlow() {
  console.log('\n--- Testing Realtime Grid Fill and Readiness Sync ---');
  const p1 = await connectSocket();
  const p2 = await connectSocket();

  const created = await new Promise((resolve) => {
    p1.once('room_created', resolve);
    p1.emit('create_room', { playerName: 'HostAlice' });
  });
  const roomCode = created.roomCode;

  await new Promise((resolve) => {
    p2.once('room_joined', resolve);
    p2.emit('join_room', { roomCode, playerName: 'GuestBob' });
  });

  // P1 fills grid first
  const grid1 = Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c) => r * 5 + c + 1)
  );
  p1.emit('update_grid', { roomCode, grid: grid1 });

  const p1After = await waitForState(p1, (s) => s.me && s.me.ready === true);
  const p2After = await waitForState(p2, (s) => s.opponent && s.opponent.ready === true);
  console.log(`After P1 fills: P1 me.ready=${p1After.me.ready}, bothReady=${p1After.bothReady}; P2 opp.ready=${p2After.opponent.ready}`);
  if (p1After.bothReady) throw new Error('bothReady should be false before P2 fills');
  console.log('✓ P1 readiness correctly updated and broadcast to both players');

  // P2 fills grid
  const grid2 = Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c) => 25 - (r * 5 + c))
  );
  p2.emit('update_grid', { roomCode, grid: grid2 });

  const p1Both = await waitForState(p1, (s) => s.bothReady === true);
  const p2Both = await waitForState(p2, (s) => s.bothReady === true);
  if (!p1Both.me.ready || !p1Both.opponent.ready) {
    throw new Error('P1 should see both players ready');
  }
  if (!p2Both.me.ready || !p2Both.opponent.ready) {
    throw new Error('P2 should see both players ready');
  }
  console.log('✓ bothReady is TRUE on room owner P1! Start button becomes enabled!');

  // Start game
  p1.emit('start_game', { roomCode });
  await waitForState(p1, (s) => s.status === 'playing');
  console.log('✓ Game successfully started by owner!');

  p1.disconnect();
  p2.disconnect();
  console.log('✓ All readiness tests passed!\n');
  process.exit(0);
}

testReadinessFlow().catch((err) => {
  console.error('Readiness test failed:', err);
  process.exit(1);
});
