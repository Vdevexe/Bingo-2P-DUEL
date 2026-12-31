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
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function wait(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

async function testReconnect() {
  console.log('\n--- Testing Reconnect Session Flow ---');
  const p1 = await connectSocket();
  let sessionId = null; // server-issued token, returned by room_created

  let roomCode = null;
  await new Promise((resolve) => {
    p1.once('room_created', (data) => {
      roomCode = data.roomCode;
      sessionId = data.sessionId;
      resolve();
    });
    p1.emit('create_room', { playerName: 'Reconnector' });
  });
  if (!sessionId) throw new Error('Server did not return a session token');

  console.log(`Room created: ${roomCode}. Disconnecting P1 socket...`);
  p1.disconnect();
  await wait(300);

  console.log('P1 re-opening new socket and emitting reconnect_session...');
  const p1New = await connectSocket();

  await new Promise((resolve, reject) => {
    p1New.once('reconnect_success', (data) => {
      console.log('✓ Reconnect success verified:', data);
      resolve();
    });
    p1New.once('reconnect_failed', (err) => {
      reject(new Error(err.message));
    });
    p1New.emit('reconnect_session', { roomCode, sessionId });
  });

  p1New.disconnect();
  console.log('✓ Reconnect test passed!\n');
  process.exit(0);
}

testReconnect().catch((err) => {
  console.error('Reconnect test error:', err);
  process.exit(1);
});
