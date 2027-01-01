/**
 * BINGO 2-Player Realtime Duel - Frontend Client
 * Pure Vanilla JS + Socket.IO + Web Audio API
 */

// ==========================================================================
// 1. STATE & INITIALIZATION
// ==========================================================================
const STORAGE_KEY_SESSION = 'bingo_duel_session_id';
const STORAGE_KEY_NAME = 'bingo_duel_player_name';
const STORAGE_KEY_ROOM = 'bingo_duel_last_room';
const STORAGE_KEY_SOUND = 'bingo_duel_sound_enabled';

// Per-page-load tab id (in memory only, so a duplicated tab gets a new one)
const TAB_ID = 'tab_' + Date.now() + '_' + Math.random().toString(36).substring(2, 10);

// Client State
const state = {
  socket: null,
  // Server-issued session token (null until create/join/reconnect returns one).
  // Restored from storage so closing and reopening the tab can reconnect.
  sessionId: restoreSessionId(),
  playerName: Array.from(localStorage.getItem(STORAGE_KEY_NAME) || '').slice(0, 5).join(''),
  currentRoomCode: null,
  isOwner: false,
  soundEnabled: localStorage.getItem(STORAGE_KEY_SOUND) !== 'false',
  
  // Setup grid state
  setupGrid: Array.from({ length: 5 }, () => Array(5).fill(null)),
  setupNextNum: 1,
  isReady: false,

  // Active game state from server
  roomState: null,
  calledNumbersSet: new Set(),
  
  // Tab view for post-game reveal
  activeRevealTab: 'me', // 'me' | 'opp'
  callPending: false, // a call_number emit awaiting server state
};

function restoreSessionId() {
  // Per-tab copy first (refresh), then the localStorage mirror (tab was
  // closed and reopened). The token itself is issued by the server.
  return sessionStorage.getItem(STORAGE_KEY_SESSION) ||
    localStorage.getItem(STORAGE_KEY_SESSION) || null;
}

function saveSession(sessionId, roomCode) {
  if (sessionId) {
    state.sessionId = sessionId;
    sessionStorage.setItem(STORAGE_KEY_SESSION, sessionId);
    localStorage.setItem(STORAGE_KEY_SESSION, sessionId);
  }
  if (roomCode) localStorage.setItem(STORAGE_KEY_ROOM, roomCode);
}

function clearSession() {
  state.sessionId = null;
  sessionStorage.removeItem(STORAGE_KEY_SESSION);
  localStorage.removeItem(STORAGE_KEY_SESSION);
  localStorage.removeItem(STORAGE_KEY_ROOM);
}

// Two tabs, same browser: if another live tab is already using our saved
// session token in a room, this tab must not hijack it via auto-reconnect.
// We ask over BroadcastChannel and wait briefly for a reply. Tradeoff: if
// this tab then creates/joins its own room, its new token overwrites the
// localStorage mirror, so tab-close recovery afterwards points at the
// most recently active tab's session. Each live tab keeps its own token
// in sessionStorage, so live play is unaffected.
const sessionChannel = ('BroadcastChannel' in window)
  ? new BroadcastChannel('bingo_duel_session') : null;
let sessionClaimPromise = null;

if (sessionChannel) {
  sessionChannel.onmessage = (event) => {
    const msg = event.data || {};
    if (msg.type === 'session-query' && msg.tabId !== TAB_ID &&
        state.sessionId && msg.sessionId === state.sessionId &&
        state.currentRoomCode && state.socket && state.socket.connected) {
      sessionChannel.postMessage({ type: 'session-in-use', nonce: msg.nonce, tabId: TAB_ID });
    }
  };
}

function claimSavedSession() {
  if (sessionClaimPromise) return sessionClaimPromise;
  sessionClaimPromise = new Promise((resolve) => {
    const savedRoom = localStorage.getItem(STORAGE_KEY_ROOM);
    if (!state.sessionId || !savedRoom || !sessionChannel) {
      resolve(Boolean(state.sessionId && savedRoom));
      return;
    }
    const nonce = TAB_ID + '_' + Date.now();
    let settled = false;
    const finish = (canUse) => {
      if (settled) return;
      settled = true;
      sessionChannel.removeEventListener('message', onReply);
      if (!canUse) state.sessionId = null; // another tab owns it; don't hijack
      resolve(canUse);
    };
    const onReply = (event) => {
      const msg = event.data || {};
      if (msg.type === 'session-in-use' && msg.nonce === nonce) finish(false);
    };
    sessionChannel.addEventListener('message', onReply);
    sessionChannel.postMessage({
      type: 'session-query', nonce, tabId: TAB_ID, sessionId: state.sessionId,
    });
    setTimeout(() => finish(true), 350);
  });
  return sessionClaimPromise;
}

// ==========================================================================
// 2. AUDIO SYNTHESIZER (WEB AUDIO API - ZERO ASSET DEPENDENCY)
// ==========================================================================
class SoundFX {
  constructor() {
    this.ctx = null;
  }

  init() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
  }

  playTone(freq, type = 'sine', duration = 0.1, delay = 0, gain = 0.15) {
    if (!state.soundEnabled) return;
    try {
      this.init();
      if (!this.ctx) return;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      const t = this.ctx.currentTime + delay;

      osc.type = type;
      osc.frequency.setValueAtTime(freq, t);

      g.gain.setValueAtTime(gain, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + duration);

      osc.connect(g);
      g.connect(this.ctx.destination);

      osc.start(t);
      osc.stop(t + duration);
    } catch (e) {
      // Audio autoplay policy fallback
    }
  }

  click() {
    this.playTone(600, 'triangle', 0.05, 0, 0.1);
  }

  placeNumber(n) {
    // Pitch rises slightly with each placed number
    const baseFreq = 300 + (n * 16);
    this.playTone(baseFreq, 'square', 0.08, 0, 0.08);
  }

  callNumber() {
    this.playTone(520, 'square', 0.08, 0, 0.15);
    this.playTone(780, 'square', 0.12, 0.07, 0.15);
  }

  lineComplete() {
    // Fanfare chords
    const notes = [440, 554.37, 659.25, 880];
    notes.forEach((freq, idx) => {
      this.playTone(freq, 'triangle', 0.25, idx * 0.08, 0.2);
    });
  }

  victory() {
    const melody = [
      { f: 523.25, d: 0.12, t: 0 },
      { f: 659.25, d: 0.12, t: 0.12 },
      { f: 783.99, d: 0.12, t: 0.24 },
      { f: 1046.50, d: 0.35, t: 0.36 },
      { f: 783.99, d: 0.12, t: 0.52 },
      { f: 1046.50, d: 0.5, t: 0.65 },
    ];
    melody.forEach((note) => {
      this.playTone(note.f, 'square', note.d, note.t, 0.15);
    });
  }

  defeat() {
    const notes = [400, 370, 340, 300];
    notes.forEach((freq, idx) => {
      this.playTone(freq, 'sawtooth', 0.25, idx * 0.14, 0.15);
    });
  }
}

const sounds = new SoundFX();

// ==========================================================================
// 3. HAPTICS & SCREEN SHAKE
// ==========================================================================
function triggerHapticFeedback() {
  if (!state.soundEnabled) return; // vibration follows the sound toggle
  if ('vibrate' in navigator) {
    try {
      navigator.vibrate([200]);
    } catch (e) {
      // Ignore vibration error
    }
  }
  // Fallback / complement: CSS Screen Shake
  triggerScreenShake();
}

function triggerScreenShake() {
  if (prefersReducedMotion()) return;
  document.body.classList.remove('shake-effect');
  // Trigger DOM reflow to restart animation
  void document.body.offsetWidth;
  document.body.classList.add('shake-effect');
  setTimeout(() => {
    document.body.classList.remove('shake-effect');
  }, 450);
}

// ==========================================================================
// 4. CONFETTI EFFECT (NEOBRUTALIST RECTANGLES)
// ==========================================================================
class Confetti {
  constructor(canvasId) {
    this.canvas = document.getElementById(canvasId);
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;
    this.particles = [];
    this.animationId = null;
    this.colors = ['#FFDE59', '#FF6B9D', '#4D96FF', '#6BCB77', '#FF9F43', '#121212'];
    
    if (this.canvas) {
      this.resize();
      window.addEventListener('resize', () => this.resize());
    }
  }

  resize() {
    if (!this.canvas) return;
    this.canvas.width = window.innerWidth;
    this.canvas.height = window.innerHeight;
  }

  fire(count = 90) {
    if (!this.canvas || !this.ctx || prefersReducedMotion()) return;
    this.resize();
    this.particles = [];
    for (let i = 0; i < count; i++) {
      this.particles.push({
        x: this.canvas.width / 2 + (Math.random() - 0.5) * 200,
        y: this.canvas.height / 2 + (Math.random() - 0.5) * 50,
        vx: (Math.random() - 0.5) * 14,
        vy: -Math.random() * 14 - 6,
        size: Math.random() * 12 + 8,
        color: this.colors[Math.floor(Math.random() * this.colors.length)],
        rotation: Math.random() * 360,
        rotSpeed: (Math.random() - 0.5) * 10,
        gravity: 0.45,
      });
    }

    if (!this.animationId) {
      this.loop();
    }
  }

  stop() {
    this.particles = [];
    if (this.animationId) cancelAnimationFrame(this.animationId);
    this.animationId = null;
    if (this.ctx && this.canvas) this.ctx.clearRect(0,0,this.canvas.width,this.canvas.height);
  }

  loop() {
    if (!this.ctx || !this.canvas) return;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.x += p.vx;
      p.y += p.vy;
      p.vy += p.gravity;
      p.rotation += p.rotSpeed;

      this.ctx.save();
      this.ctx.translate(p.x, p.y);
      this.ctx.rotate((p.rotation * Math.PI) / 180);
      this.ctx.fillStyle = p.color;
      this.ctx.strokeStyle = '#121212';
      this.ctx.lineWidth = 2;
      this.ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
      this.ctx.strokeRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
      this.ctx.restore();

      if (p.y > this.canvas.height + 50) {
        this.particles.splice(i, 1);
      }
    }

    if (this.particles.length > 0) {
      this.animationId = requestAnimationFrame(() => this.loop());
    } else {
      this.animationId = null;
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }
}

let confetti = null;
const prefersReducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let pendingAction = null; // 'create' | 'join' | 'start' while awaiting server
function setPending(action) {
  pendingAction = action;
  const c=document.getElementById('btn-create-room'), j=document.getElementById('btn-join-room'), st=document.getElementById('btn-start-game');
  if(c) c.disabled = action==='create';
  if(j) j.disabled = action==='join';
  if(st && action==='start') st.disabled = true;
}
function clearPending() {
  const was=pendingAction; pendingAction=null;
  const c=document.getElementById('btn-create-room'), j=document.getElementById('btn-join-room');
  if(c) c.disabled=false; if(j) j.disabled=false;
  return was;
}

// ==========================================================================
// 5. TOAST NOTIFICATIONS
// ==========================================================================
function clearToasts() {
  const container = document.getElementById('toast-container');
  if (container) container.innerHTML = '';
}

function showToast(title, message, type = 'info', duration = 1200) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  // Never stack: a single toast, so it cannot cover board/footer controls.
  while (container.children.length >= 1) {
    container.firstElementChild.remove();
  }

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `
    <div class="toast-title">${escapeHTML(title)}</div>
    <div class="toast-msg">${escapeHTML(message)}</div>
  `;

  container.appendChild(toast);

  setTimeout(() => {
    // Remove outright: no faded remnant lingering over controls.
    toast.remove();
  }, duration);
}

function escapeHTML(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ==========================================================================
// 6. VIEW NAVIGATION (SINGLE-PAGE APPLICATION)
// ==========================================================================
const screens = {
  home: document.getElementById('screen-home'),
  lobby: document.getElementById('screen-lobby'),
  game: document.getElementById('screen-game'),
  result: document.getElementById('screen-result'),
};

let currentView = 'home';
let historyGuardActive = false;
let exitConfirmOpen = false;
let exitConfirmOnYes = null;
let exitConfirmReturnFocus = null;

function switchView(viewName) {
  if (viewName === 'result') clearToasts();
  if (viewName !== 'result' && confetti) confetti.stop();
  if (viewName === 'home') {
    document.getElementById('join-error').style.display = 'none';
    clearLocalBoard();
  } else if (screens.home.classList.contains('active')) {
    document.activeElement?.blur();
  }
  Object.keys(screens).forEach((name) => {
    if (screens[name]) {
      screens[name].classList.remove('active');
    }
  });

  if (screens[viewName]) {
    screens[viewName].classList.add('active');
  }
  currentView = viewName;
  // Game ended / left while the modal was up: it no longer applies.
  if ((viewName === 'home' || viewName === 'result') && exitConfirmOpen) {
    closeExitConfirm(false);
  } else if (exitConfirmOpen) {
    refreshExitConfirmCopy();
  }
  updateHistoryGuard(viewName);
}

// --------------------------------------------------------------------------
// Exit confirmation: Back (browser / Android hardware) in lobby or game
// asks first, so a mistouch never throws the player out of a match.
// --------------------------------------------------------------------------
function exitConfirmCopy() {
  const inGame = currentView === 'game' || state.roomState?.status === 'playing';
  return inGame
    ? {
        title: 'Exit Game?',
        text: 'Are you sure you want to leave this match? Your opponent will win the game.',
        yes: 'YES, EXIT',
        no: 'NO, KEEP PLAYING',
      }
    : {
        title: 'Leave Room?',
        text: 'Are you sure you want to leave this room?',
        yes: 'YES, LEAVE',
        no: 'NO, STAY',
      };
}

function refreshExitConfirmCopy() {
  const copy = exitConfirmCopy();
  document.getElementById('exit-confirm-title').textContent = copy.title;
  document.getElementById('exit-confirm-text').textContent = copy.text;
  document.getElementById('exit-confirm-yes').textContent = copy.yes;
  document.getElementById('exit-confirm-no').textContent = copy.no;
}

function openExitConfirm(onYes) {
  if (exitConfirmOpen) return; // repeated Back presses keep asking
  exitConfirmOpen = true;
  exitConfirmOnYes = onYes || leaveRoomToHome;
  exitConfirmReturnFocus = document.activeElement;
  refreshExitConfirmCopy();
  document.getElementById('exit-confirm-overlay').hidden = false;
  // Safe default against mistouch: focus the stay option.
  document.getElementById('exit-confirm-no').focus();
}

function closeExitConfirm(restoreFocus = true) {
  if (!exitConfirmOpen) return;
  exitConfirmOpen = false;
  exitConfirmOnYes = null;
  document.getElementById('exit-confirm-overlay').hidden = true;
  if (restoreFocus && exitConfirmReturnFocus?.focus) {
    exitConfirmReturnFocus.focus();
  }
  exitConfirmReturnFocus = null;
}

function leaveRoomToHome() {
  if (state.socket && state.currentRoomCode) {
    state.socket.emit('leave_room', { roomCode: state.currentRoomCode });
  }
  clearSession();
  state.currentRoomCode = null;
  state.roomState = null;
  switchView('home');
}

function updateHistoryGuard(viewName) {
  try {
    if (viewName === 'lobby' || viewName === 'game') {
      const entry = { bingoGuard: true, bingoView: viewName };
      if (historyGuardActive) {
        history.replaceState(entry, '', window.location.href);
      } else {
        history.pushState(entry, '', window.location.href);
        historyGuardActive = true;
      }
    } else if (historyGuardActive) {
      // Result/home: neutralise the guard entry so Back is free again.
      history.replaceState(
        { bingoGuard: false, bingoView: viewName }, '', window.location.href);
      historyGuardActive = false;
    } else if (viewName === 'home' && !history.state?.bingoView) {
      history.replaceState({ bingoView: 'home' }, '', window.location.href);
    }
  } catch (_) { /* history unavailable (e.g. sandboxed frame): modal still works via buttons */ }
}

function handleBackPress() {
  if (exitConfirmOpen) return; // keep asking; never escape past the modal
  if (currentView === 'lobby' || currentView === 'game') {
    sounds.click();
    openExitConfirm(leaveRoomToHome);
  } else if (currentView === 'result') {
    leaveRoomToHome(); // match already over: straight to main menu
  }
}

window.addEventListener('popstate', () => {
  if (currentView === 'lobby' || currentView === 'game') {
    // The guard entry was popped: restore it so the next Back asks again,
    // whether the player taps NO or keeps pressing Back with modal open.
    historyGuardActive = false;
    updateHistoryGuard(currentView);
    handleBackPress();
  } else if (currentView === 'result') {
    handleBackPress();
  } else {
    // Home: this Back popped our neutral entry; continue leaving the page.
    history.back();
  }
});

// Android hardware back inside Capacitor (guarded: no-op on plain web).
try {
  const capApp = window.Capacitor?.Plugins?.App;
  if (capApp?.addListener) {
    capApp.addListener('backButton', () => {
      if (currentView === 'home' && !exitConfirmOpen) {
        capApp.exitApp?.();
      } else {
        handleBackPress();
      }
    });
  }
} catch (_) { /* not running under Capacitor */ }

document.getElementById('exit-confirm-no').addEventListener('click', () => {
  sounds.click();
  closeExitConfirm();
});
document.getElementById('exit-confirm-yes').addEventListener('click', () => {
  sounds.click();
  const onYes = exitConfirmOnYes;
  closeExitConfirm(false);
  if (onYes) onYes();
});
document.getElementById('exit-confirm-overlay').addEventListener('click', (e) => {
  if (e.target.id === 'exit-confirm-overlay') closeExitConfirm(); // backdrop = stay
});
document.addEventListener('keydown', (e) => {
  if (!exitConfirmOpen) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeExitConfirm();
  } else if (e.key === 'Tab') {
    // Focus trap: cycle between the two choices.
    e.preventDefault();
    const yes = document.getElementById('exit-confirm-yes');
    const no = document.getElementById('exit-confirm-no');
    (document.activeElement === no ? yes : no).focus();
  }
});

// ==========================================================================
// 7. SETUP PHASE LOGIC
// ==========================================================================
function initSetupGrid() {
  const container = document.getElementById('setup-grid');
  if (!container) return;
  container.innerHTML = '';

  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      const cell = document.createElement('div');
      cell.className = 'grid-cell empty';
      cell.dataset.row = r;
      cell.dataset.col = c;
      cell.setAttribute('role', 'button');
      cell.setAttribute('tabindex', '0');

      const val = state.setupGrid[r][c];
      if (val !== null) {
        cell.className = 'grid-cell filled';
        cell.textContent = val;
        cell.setAttribute('aria-label', `Cell row ${r+1} column ${c+1}, number ${val} placed`);
      } else {
        cell.setAttribute('aria-label', `Place number ${state.setupNextNum} at row ${r+1} column ${c+1}`);
      }

      cell.addEventListener('click', () => handleSetupCellClick(r, c));
      cell.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSetupCellClick(r, c); }
      });
      container.appendChild(cell);
    }
  }

  updateSetupStatusUI();
}

function countPlacedCells() {
  let count = 0;
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      if (state.setupGrid[r][c] !== null && state.setupGrid[r][c] !== undefined) {
        count++;
      }
    }
  }
  return count;
}

function handleSetupCellClick(row, col) {
  if (state.setupGrid[row][col] !== null) {
    showToast('ALREADY PLACED', `Number ${state.setupGrid[row][col]} is there. Tap an empty cell for ${state.setupNextNum}.`, 'warning', 1600);
    return;
  }
  if (state.setupNextNum > 25) return;

  sounds.init();
  sounds.placeNumber(state.setupNextNum);

  state.setupGrid[row][col] = state.setupNextNum;
  state.setupNextNum++;

  const filledCount = countPlacedCells();
  const isComplete = filledCount === 25;
  state.isReady = isComplete;

  // Render updated grid cell
  const container = document.getElementById('setup-grid');
  const index = row * 5 + col;
  const cell = container.children[index];
  if (cell) {
    cell.className = 'grid-cell filled';
    cell.textContent = state.setupGrid[row][col];
    cell.setAttribute('aria-label', `Cell row ${row+1} column ${col+1}, number ${state.setupGrid[row][col]} placed`);
  }
  document.querySelectorAll('#setup-grid .grid-cell.empty').forEach((el)=>{
    el.setAttribute('aria-label', `Place number ${state.setupNextNum} at row ${Number(el.dataset.row)+1} column ${Number(el.dataset.col)+1}`);
  });

  updateSetupStatusUI();

  // Send update to server with playerId and sessionId
  if (state.socket && state.currentRoomCode) {
    state.socket.emit('update_grid', {
      roomCode: state.currentRoomCode,
      playerId: state.roomState?.me?.id,
      sessionId: state.sessionId,
      grid: state.setupGrid,
      filledCount,
      ready: state.isReady,
    });
  }

  if (isComplete) {
    sounds.lineComplete();
    showToast('GRID READY!', 'All 25 numbers placed. Ready for battle!', 'success');
  }
}

function smallestMissingNumber() {
  const placed = new Set();
  state.setupGrid.forEach((row) => row.forEach((v) => { if (v !== null) placed.add(v); }));
  for (let n = 1; n <= 25; n++) {
    if (!placed.has(n)) return n;
  }
  return 26;
}

function clearLocalBoard() {
  state.setupGrid = Array.from({ length: 5 }, () => Array(5).fill(null));
  state.setupNextNum = 1;
  state.isReady = false;
  initSetupGrid();
}

function resetSetupGrid() {
  sounds.click();
  clearLocalBoard();
  if (state.socket && state.currentRoomCode) state.socket.emit('reset_grid', {});
}

function quickFillGrid() {
  const placed = countPlacedCells();
  if (placed > 0 && placed < 25 && !confirm(`Quick Fill will replace your ${placed} manually placed numbers. Continue?`)) return;
  sounds.click();
  const nums = Array.from({ length: 25 }, (_, i) => i + 1);
  // Fisher-Yates shuffle
  for (let i = nums.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [nums[i], nums[j]] = [nums[j], nums[i]];
  }

  let idx = 0;
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      state.setupGrid[r][c] = nums[idx++];
    }
  }

  state.setupNextNum = 26;
  state.isReady = true;
  initSetupGrid();
  sounds.lineComplete();

  if (state.socket && state.currentRoomCode) {
    state.socket.emit('update_grid', {
      roomCode: state.currentRoomCode,
      playerId: state.roomState?.me?.id,
      sessionId: state.sessionId,
      grid: state.setupGrid,
      filledCount: 25,
      ready: true,
    });
  }

  showToast('RANDOMIZED!', 'Board auto-filled with numbers 1 to 25!', 'success');
}

function updateSetupStatusUI() {
  const nextNumBadge = document.getElementById('setup-next-num');
  const instruction = document.getElementById('setup-instruction');
  const filledCount = countPlacedCells();

  if (nextNumBadge) {
    const gridFull = state.isReady || state.setupNextNum > 25;
    document.getElementById('next-label').hidden = gridFull;
    nextNumBadge.textContent = gridFull ? '✓ DONE' : state.setupNextNum;
    nextNumBadge.closest('.next-num-pill')?.classList.toggle('ready', state.isReady);
  }

  if (instruction) {
    if (state.isReady) {
      instruction.textContent = 'Awesome! Your 5×5 grid is full and ready.';
    } else {
      instruction.textContent = `Tap empty cells to place ${state.setupNextNum} of 25`;
    }
  }

  // Update "You" status badge in lobby
  const meStatus = document.getElementById('lobby-player-me-status');
  if (meStatus) {
    if (state.isReady) {
      meStatus.className = 'player-badge badge-green';
      meStatus.textContent = '✓ READY';
    } else {
      meStatus.className = 'player-badge badge-orange';
      meStatus.textContent = `${filledCount}/25 FILLED`;
    }
  }
}

// ==========================================================================
// 8. GAME SCREEN LOGIC (TURN, BOARD & PROGRESS)
// ==========================================================================
// Directional marking (prompt sections 9-11): pink called = full X
// (falling + rising); green completed-line cells show only the stroke(s)
// of the line(s) they belong to, all directions at intersections.
function markCell(cell, num, row, col, lines = []) {
  cell.classList.remove('crossed', 'line-member', 'latest',
    'horizontal', 'vertical', 'falling', 'rising');
  if (!state.calledNumbersSet.has(num)) return;
  cell.classList.add('crossed');
  cell.classList.toggle('latest', num === state.roomState.lastCalled?.number);
  const directions = [];
  if (lines.includes(`row-${row}`)) directions.push('horizontal');
  if (lines.includes(`col-${col}`)) directions.push('vertical');
  if (row === col && lines.includes('diag-main')) directions.push('falling');
  if (row + col === 4 && lines.includes('diag-anti')) directions.push('rising');
  if (directions.length) cell.classList.add('line-member', ...directions);
  else cell.classList.add('falling', 'rising'); // pink: complete X
}

function renderGameBoard() {
  const container = document.getElementById('game-grid');
  if (!container || !state.roomState?.me?.grid) return;
  const myGrid = state.roomState.me.grid;
  const calledSet = state.calledNumbersSet;
  const isMyTurn = state.roomState.currentTurnPlayerId === state.roomState.me.id;
  const myLines = state.roomState.me.completedLines || [];
  // Red-dot eligibility (prompt section 8): playing + own turn + connected
  // + no pending call. Uncalled is checked per cell below.
  const canCall = state.roomState.status === 'playing' && isMyTurn &&
    Boolean(state.socket?.connected) && !state.callPending;
  container.innerHTML = '';

  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      const num = myGrid[r][c];
      const isCrossed = calledSet.has(num);

      const cell = document.createElement('div');
      cell.className = 'grid-cell';
      cell.innerHTML = `<span class="cell-num">${num}</span>`;
      cell.dataset.number = num;
      cell.setAttribute('role', 'button');
      const eligible = canCall && !isCrossed;
      cell.setAttribute('tabindex', eligible ? '0' : '-1');
      cell.setAttribute('aria-label', isCrossed ? `Number ${num}, already called` : (eligible ? `Call number ${num}` : `Number ${num}, waiting for opponent`));
      cell.setAttribute('aria-disabled', String(!eligible));

      markCell(cell, num, r, c, myLines);
      if (!isMyTurn) cell.classList.add('not-my-turn');

      if (eligible) {
        cell.addEventListener('click', () => callNumber(num));
        cell.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); callNumber(num); }
        });
      }

      container.appendChild(cell);
    }
  }

  // Update Turn Banner
  const turnBanner = document.getElementById('game-turn-banner');
  const turnText = document.getElementById('game-turn-text');
  if (turnBanner && turnText) {
    if (isMyTurn) {
      turnBanner.className = 'card turn-banner my-turn tilt-left';
      turnText.textContent = 'YOUR TURN \u00b7 TAP YELLOW';
    } else {
      const oppName = state.roomState.opponent ? state.roomState.opponent.name : 'Opponent';
      turnBanner.className = 'card turn-banner opp-turn tilt-right';
      turnText.textContent = `${oppName.toUpperCase()}'S TURN \u00b7 WAITING`;
    }
  }

  // Update BINGO Letters Progress
  updateBingoLettersProgress();
}

function updateBingoLettersProgress() {
  if (!state.roomState) return;

  // During play, show only the current player's progress. Both players'
  // line counts are revealed side by side on the result screen.
  const player = state.roomState.me;
  const count = Math.min(5, player?.lineCount || 0);
  document.getElementById('game-my-name').textContent = player?.name || 'Guest';
  document.getElementById('game-my-lines-count').textContent = `${count}/5`;
  document.querySelectorAll('#my-bingo-letters .bingo-tile').forEach((tile, index) => {
    tile.classList.toggle('struck', index < count);
  });
}

function callNumber(num) {
  if (!state.socket?.connected || !state.currentRoomCode || state.callPending) return;
  if (state.roomState?.status !== 'playing') return;
  if (state.roomState.currentTurnPlayerId !== state.roomState.me?.id) return;
  if (state.calledNumbersSet.has(num)) return;
  state.callPending = true;
  sounds.callNumber();
  state.socket.emit('call_number', {
    roomCode: state.currentRoomCode,
    number: num,
  });
  renderGameBoard(); // dots vanish immediately while the call is pending
  // Safety: never leave the board locked if the server reply is lost.
  setTimeout(() => {
    if (state.callPending) { state.callPending = false; renderGameBoard(); }
  }, 5000);
}

// ==========================================================================
// 9. RESULT SCREEN & BOARD REVEAL
// ==========================================================================
function renderResultScreen(firstRender) {
  if (!state.roomState) return;

  const heroCard = document.getElementById('result-hero-card');
  const emoji = document.getElementById('result-emoji');
  const title = document.getElementById('result-title');
  const reason = document.getElementById('result-reason');
  const myLinesScore = document.getElementById('result-my-lines');
  const oppLinesScore = document.getElementById('result-opp-lines');

  const isWinner = state.roomState.winnerId === state.roomState.me?.id;

  if (isWinner) {
    if (firstRender) sounds.victory();
    // Original celebration: 120 neobrutalist rectangles. Keyed once per
    // finished game so a missed firstRender can never swallow it, and
    // repeat room_state updates (rematch requests) never refire it.
    const celebrationKey = [state.currentRoomCode, state.roomState.winnerId,
      state.roomState.calledNumbers?.length,
      ...Object.values(state.roomState.matchScore || {})].join('|');
    if (state.celebratedKey !== celebrationKey) {
      state.celebratedKey = celebrationKey;
      if (!confetti) confetti = new Confetti('confetti-canvas');
      confetti.fire(120); // fire() itself respects reduced-motion
    }
    heroCard.className = 'card result-card bg-green tilt-left';
    emoji.innerHTML = '<svg viewBox="0 0 120 84" aria-hidden="true"><defs><linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe27a"/><stop offset=".55" stop-color="#f5b301"/><stop offset="1" stop-color="#c47f02"/></linearGradient></defs><g fill="none" stroke="#b8860b" stroke-width="3" stroke-linecap="round"><path d="M28 74C16 62 12 46 15 28M92 74c12-12 16-28 13-46"/></g><g fill="#d9a514"><ellipse cx="14" cy="24" rx="3.6" ry="7" transform="rotate(-18 14 24)"/><ellipse cx="17" cy="34" rx="4" ry="8" transform="rotate(-32 17 34)"/><ellipse cx="19" cy="50" rx="4" ry="8" transform="rotate(-48 19 50)"/><ellipse cx="21" cy="57" rx="3.6" ry="7" transform="rotate(-56 21 57)"/><ellipse cx="25" cy="64" rx="4" ry="8" transform="rotate(-62 25 64)"/><ellipse cx="106" cy="24" rx="3.6" ry="7" transform="rotate(18 106 24)"/><ellipse cx="103" cy="34" rx="4" ry="8" transform="rotate(32 103 34)"/><ellipse cx="101" cy="50" rx="4" ry="8" transform="rotate(48 101 50)"/><ellipse cx="99" cy="57" rx="3.6" ry="7" transform="rotate(56 99 57)"/><ellipse cx="95" cy="64" rx="4" ry="8" transform="rotate(62 95 64)"/></g><path d="M40 8h40v18a20 20 0 0 1-40 0z" fill="url(#gold)" stroke="#8a5d00" stroke-width="2"/><path d="M40 13H28a13 13 0 0 0 15 16M80 13h12a13 13 0 0 1-15 16" fill="none" stroke="#d9a514" stroke-width="5" stroke-linecap="round"/><ellipse cx="51" cy="19" rx="5" ry="10" fill="rgba(255,255,255,.55)" transform="rotate(-12 51 19)"/><path d="M48 8h24" stroke="#fff0b3" stroke-width="3" stroke-linecap="round"/><path d="M60 46v8M46 76h28M50 54h20l3 22H47z" fill="url(#gold)" stroke="#8a5d00" stroke-width="2" stroke-linejoin="round"/></svg>'; emoji.classList.remove('result-ball');
    title.textContent = 'BINGO! YOU WON!';
  } else {
    if (firstRender) sounds.defeat();
    heroCard.className = 'card result-card bg-pink tilt-right';
    emoji.innerHTML = '<svg viewBox="0 0 120 84" aria-hidden="true"><defs><linearGradient id="silver" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f4f6f8"/><stop offset=".55" stop-color="#b9c1ca"/><stop offset="1" stop-color="#7e8894"/></linearGradient></defs><path d="M48 4l12 24L72 4h13L66 42H54L35 4z" fill="#3a3f47"/><g fill="none" stroke="#8b96a1" stroke-width="3" stroke-linecap="round"><path d="M30 78C18 66 14 50 17 32M90 78c12-12 16-28 13-46"/></g><g fill="#9aa5b1"><ellipse cx="19" cy="38" rx="4" ry="8" transform="rotate(-32 19 38)"/><ellipse cx="21" cy="54" rx="4" ry="8" transform="rotate(-48 21 54)"/><ellipse cx="101" cy="38" rx="4" ry="8" transform="rotate(32 101 38)"/><ellipse cx="99" cy="54" rx="4" ry="8" transform="rotate(48 99 54)"/></g><circle cx="60" cy="54" r="24" fill="url(#silver)" stroke="#6e7883" stroke-width="2"/><circle cx="60" cy="54" r="18" fill="none" stroke="#eef1f4" stroke-width="2"/><text x="60" y="65" text-anchor="middle" font-size="30" font-weight="800" font-style="italic" fill="#2e343c">2</text></svg>'; emoji.classList.remove('result-ball');

    title.textContent = state.roomState.opponent.name + ' wins!';
  }

  const { me, opponent, lastCalled, matchScore } = state.roomState;
  reason.textContent = me.lineCount >= 5 && opponent.lineCount >= 5 && lastCalled
    ? `Both reached 5. ${lastCalled.callerName} called ${lastCalled.number}, so the caller wins.`
    : state.roomState.winReason;
  document.getElementById('result-my-name').textContent = me.name;
  document.getElementById('result-opp-name').textContent = opponent.name;
  document.getElementById('match-score').innerHTML =
    `<span>MATCH SCORE</span><span class="match-pill mine">${escapeHTML(me.name)} ${matchScore[me.id]}</span><span>–</span><span class="match-pill theirs">${escapeHTML(opponent.name)} ${matchScore[opponent.id]}</span>`;
  myLinesScore.textContent = `${Math.min(5, state.roomState.me?.lineCount || 0)} / 5`;
  oppLinesScore.textContent = `${Math.min(5, state.roomState.opponent?.lineCount || 0)} / 5`;

  // Rematch request status
  const rematchBtn = document.getElementById('btn-rematch');
  const rematchText = document.getElementById('rematch-status-text');
  const myAccepted = state.roomState.rematchRequests?.includes(state.roomState.me?.id);
  const oppAccepted = state.roomState.rematchRequests?.includes(state.roomState.opponent?.id);

  if (opponent.departed) {
    rematchBtn.disabled = true;
    rematchBtn.textContent = 'PLAYER LEFT';
    rematchText.textContent = 'Invite a new player with code ' + state.currentRoomCode;
  } else if (myAccepted && !oppAccepted) {
    heroCard.className = 'card result-card bg-blue tilt-left';
    emoji.innerHTML = '<svg viewBox="0 0 120 84" aria-hidden="true"><defs><linearGradient id="gold2" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe27a"/><stop offset=".55" stop-color="#f5b301"/><stop offset="1" stop-color="#c47f02"/></linearGradient></defs><g stroke="#d9a514" stroke-width="3" stroke-linecap="round"><path d="M30 20l-9-7M25 42H13M30 64l-9 7M90 20l9-7M95 42h12M90 64l9 7"/></g><rect x="40" y="4" width="40" height="8" rx="4" fill="url(#gold2)" stroke="#8a5d00" stroke-width="1.6"/><rect x="40" y="72" width="40" height="8" rx="4" fill="url(#gold2)" stroke="#8a5d00" stroke-width="1.6"/><path d="M45 12h30c0 13-6 19-11 24-2.4 2.4-5.6 2.4-8 0C51 31 45 25 45 12zM45 72h30c0-13-6-19-11-24-2.4-2.4-5.6-2.4-8 0C51 53 45 59 45 72z" fill="rgba(255,244,200,.55)" stroke="#8a5d00" stroke-width="2.4" stroke-linejoin="round"/><path d="M50 17h20c-.8 7-4 11-10 15-6-4-9.2-8-10-15z" fill="url(#gold2)"/><path d="M60 42v14" stroke="#e8a90c" stroke-width="2.4" stroke-linecap="round"/><path d="M49 71c2.5-8 6-12 11-12s8.5 4 11 12z" fill="url(#gold2)"/><path d="M49 16c.6 8 3 13 6 17" fill="none" stroke="rgba(255,255,255,.8)" stroke-width="2.4" stroke-linecap="round"/></svg>'; emoji.classList.remove('result-ball');
    title.textContent = opponent.name.toUpperCase() + "'S BOARD"; reason.textContent = 'Waiting for rematch';
    if (!state.waitingTabShown) { state.waitingTabShown = true; state.activeRevealTab = 'opp'; document.getElementById('tab-my-board').classList.remove('active'); document.getElementById('tab-opp-board').classList.add('active'); }
    rematchBtn.disabled = true;
    rematchBtn.textContent = '◌ WAITING…';
    rematchText.textContent = 'Waiting for your opponent';
  } else {
    rematchBtn.disabled = false;
    state.waitingTabShown = false;
    rematchBtn.innerHTML = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="#16130f" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3v5h-5"/></svg> REMATCH';
    if (oppAccepted) {
      rematchText.textContent = `${state.roomState.opponent.name} wants a rematch! Tap to accept.`;
    } else {
      rematchText.textContent = 'Both players must accept';
    }
  }

  renderRevealGrid();
}

function renderRevealGrid() {
  const container = document.getElementById('reveal-grid-container');
  if (!container || !state.roomState) return;

  const player = state.activeRevealTab === 'me' ? state.roomState.me : state.roomState.opponent;
  const gridToShow = player?.grid;
  const playerLines = player?.completedLines || [];

  container.innerHTML = '';

  if (!gridToShow) {
    container.innerHTML = '<div style="grid-column: span 5; text-align: center; padding: 20px;">Board not available.</div>';
    return;
  }

  const calledSet = state.calledNumbersSet;

  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      const num = gridToShow[r][c];
      const isCrossed = calledSet.has(num);

      const cell = document.createElement('div');
      cell.className = 'grid-cell';
      cell.innerHTML = `<span class="cell-num">${num}</span>`;
      cell.setAttribute('aria-label', isCrossed ? `Number ${num}, called` : `Number ${num}`);

      markCell(cell, num, r, c, playerLines);
      const surrendered = /surrender|disconnected|did not/.test(state.roomState.winReason || '');
      if (!surrendered && num === state.roomState.lastCalled?.number) cell.classList.add('winning');
      else cell.classList.remove('latest');

      container.appendChild(cell);
    }
  }
}

// ==========================================================================
// 10. SOCKET.IO EVENT HANDLERS & ROOM STATE SYNC
// ==========================================================================
function initSocket() {
  const connBanner = document.getElementById('conn-banner');
  const connBannerText = document.getElementById('conn-banner-text');

  // Cold start banner shown initially until connected
  if (connBanner) {
    connBanner.style.display = 'flex';
  }

  const socket = io({
    reconnection: true,
    reconnectionAttempts: 25,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    timeout: 15000,
  });

  state.socket = socket;

  socket.on('connect', async () => {
    console.log('[Socket] Connected! ID:', socket.id);
    if (connBanner) {
      connBanner.style.display = 'none';
    }

    // Auto-reconnect to an existing room (works after tab close/reopen),
    // unless another live tab already owns this session.
    const savedRoom = localStorage.getItem(STORAGE_KEY_ROOM);
    if (savedRoom && state.sessionId && !state.currentRoomCode) {
      const canUse = await claimSavedSession();
      if (canUse && state.sessionId && socket.connected) {
        console.log(`[Socket] Attempting session reconnect to room: ${savedRoom}`);
        socket.emit('reconnect_session', {
          roomCode: savedRoom,
          sessionId: state.sessionId,
        });
      }
    } else if (state.currentRoomCode && state.sessionId) {
      // Socket.IO reconnected with a fresh socket: rebind to our room.
      socket.emit('reconnect_session', {
        roomCode: state.currentRoomCode,
        sessionId: state.sessionId,
      });
    }
  });

  socket.on('disconnect', (reason) => {
    console.warn('[Socket] Disconnected:', reason);
    state.callPending = false;
    if (state.roomState?.status === 'playing') renderGameBoard();
    if (connBanner && connBannerText) {
      connBannerText.textContent = 'Reconnecting to server...';
      connBanner.style.display = 'flex';
    }
  });

  socket.on('connect_error', (err) => {
    console.warn('[Socket] Connection error:', err.message);
    if (connBanner && connBannerText) {
      connBannerText.textContent = 'Waking up server... (free tier spin up)';
      connBanner.style.display = 'flex';
    }
  });

  socket.on('error_message', ({ message }) => {
    clearPending();
    if (state.callPending) { state.callPending = false; renderGameBoard(); }
    sounds.click();
    showToast('ALERT', message, 'error');
    const joinError = document.getElementById('join-error');
    const homeActive = document.getElementById('screen-home')?.classList.contains('active');
    if (joinError && homeActive) {
      joinError.textContent = message;
      joinError.style.display = 'block';
    }
  });

  socket.on('toast_message', ({ title, message, type }) => {
    showToast(title, message, type || 'info');
  });

  socket.on('room_created', ({ roomCode, playerId, sessionId }) => {
    clearPending();
    state.currentRoomCode = roomCode;
    state.isOwner = true;
    saveSession(sessionId, roomCode);
    showToast('ROOM CREATED', `Code: ${roomCode}. Waiting for friend to join!`, 'success');
  });

  socket.on('room_joined', ({ roomCode, playerId, sessionId }) => {
    clearPending();
    state.currentRoomCode = roomCode;
    state.isOwner = false;
    saveSession(sessionId, roomCode);
    showToast('ROOM JOINED', `Successfully joined room ${roomCode}!`, 'success');
  });

  socket.on('reconnect_success', ({ roomCode, playerId, sessionId }) => {
    clearPending();
    state.currentRoomCode = roomCode;
    saveSession(sessionId, roomCode);
    showToast('RECONNECTED', `Restored session in room ${roomCode}`, 'success');
  });

  socket.on('reconnect_failed', () => {
    clearPending();
    clearSession();
    state.currentRoomCode = null;
    state.roomState = null;
    switchView('home');
  });

  // Full Room State Sync Broadcast from Server
  socket.on('room_state', (roomData) => {
    syncRoomState(roomData);
  });

  // Specific gameplay events
  socket.on('number_called', ({ calledNumber, callerId, callerName, nextTurnPlayerId }) => {
    state.calledNumbersSet.add(calledNumber);

    const tickerNum = document.getElementById('last-called-badge');
    const tickerName = document.getElementById('last-caller-text');
    if (tickerNum) tickerNum.textContent = calledNumber;
    if (tickerName) tickerName.dataset.num = String(calledNumber);
    if (tickerName) {
      const isMe = callerId === state.roomState?.me?.id;
      tickerName.textContent = isMe ? 'by YOU' : `by\u00a0${callerName}`;
    }

    // If opponent called number, vibrate device and trigger screen shake!
    const isOpponent = callerId !== state.roomState?.me?.id;
    if (isOpponent) {
      triggerHapticFeedback();
      sounds.callNumber();

    } else {
      sounds.callNumber();
    }
  });

  // room_state drives both normal wins and forfeits.

}

function syncRoomState(roomData) {
  state.callPending = false;
  const hadPrevState = Boolean(state.roomState && state.roomState.roomCode === roomData.roomCode);
  const prevOppReady = Boolean(state.roomState?.opponent?.ready);
  const prevStatus = state.roomState?.status;
  if (roomData.status === 'playing') clearPending();
  if (roomData.status !== 'gameover') state.celebratedKey = null;
  if (roomData.status === 'gameover' && prevStatus !== 'gameover') {
    state.activeRevealTab = 'me';
    document.getElementById('tab-my-board').classList.add('active');
    document.getElementById('tab-opp-board').classList.remove('active');
  }
  state.roomState = roomData;
  state.currentRoomCode = roomData.roomCode;
  state.calledNumbersSet = new Set(roomData.calledNumbers || []);
  state.isOwner = roomData.ownerId === roomData.me?.id;

  // Restore local setup grid if server already has it (e.g. on reconnect).
  // Only when the local board is empty: a partial grid echoed back by the
  // server must never clobber in-progress manual placement.
  if (roomData.status === 'lobby' && roomData.me?.grid &&
      (!state.isReady || state.setupNextNum === 1) &&
      countPlacedCells() === 0) {
    state.setupGrid = roomData.me.grid;
    state.setupNextNum = smallestMissingNumber();
    state.isReady = Boolean(roomData.me.ready);
    initSetupGrid();
  } else if (roomData.status === 'lobby' &&
             (prevStatus === 'playing' || prevStatus === 'gameover') &&
             !roomData.me?.grid) {
    // Server reset us to a clean lobby (rematch / opponent left):
    // clear the stale local board to match.
    state.setupGrid = Array.from({ length: 5 }, () => Array(5).fill(null));
    state.setupNextNum = 1;
    state.isReady = false;
    initSetupGrid();
  }

  // Notify if opponent just became ready
  const currentOppReady = Boolean(roomData.opponent?.ready);
  if (hadPrevState && prevStatus === 'lobby' && !prevOppReady && currentOppReady) {
    sounds.lineComplete();
    showToast('OPPONENT READY!', `${roomData.opponent.name} completed their grid!`, 'success');
  }

  // Persistent opponent-disconnected indicator (reuses conn banner)
  const banner = document.getElementById('conn-banner');
  const bannerText = document.getElementById('conn-banner-text');
  if (banner && bannerText && state.socket?.connected) {
    if (roomData.opponent && !roomData.opponent.connected && roomData.status !== 'gameover') {
      bannerText.textContent = `${roomData.opponent.name} disconnected — holding room...`;
      banner.style.display = 'flex';
    } else if (/disconnected — holding/.test(bannerText.textContent)) {
      banner.style.display = 'none';
    }
  }

  // Synchronize view according to server status
  if (roomData.status === 'lobby') {
    switchView('lobby');
    updateLobbyUI(roomData);
  } else if (roomData.status === 'playing') {
    switchView('game');
    updateGameUI(roomData);
  } else if (roomData.status === 'gameover') {
    switchView('result');
    renderResultScreen(prevStatus !== 'gameover');
  }
}

function updateLobbyUI(room) {
  // Update Room Code & Badges
  const codeElem = document.getElementById('lobby-room-code');
  if (codeElem) codeElem.textContent = room.roomCode;

  const roleBadge = document.getElementById('role-badge');
  if (roleBadge) {
    roleBadge.textContent = state.isOwner ? 'HOST' : 'GUEST';
    roleBadge.className = state.isOwner ? 'badge badge-purple' : 'badge badge-green';
  }

  // Me Status
  const meNameElem = document.getElementById('lobby-player-me-name');
  if (meNameElem) meNameElem.textContent = room.me?.name || 'You';

  const meStatusElem = document.getElementById('lobby-player-me-status');
  if (meStatusElem) {
    if (room.me?.ready) {
      meStatusElem.className = 'player-badge badge-green';
      meStatusElem.textContent = '✓ READY';
    } else {
      meStatusElem.className = 'player-badge badge-orange';
      meStatusElem.textContent = `${room.me?.filledCount || 0}/25 FILLED`;
    }
  }

  // Opponent Status
  const oppNameElem = document.getElementById('lobby-player-opp-name');
  const oppStatusElem = document.getElementById('lobby-player-opp-status');
  if (room.opponent) {
    if (oppNameElem) oppNameElem.textContent = room.opponent.name;
    if (oppStatusElem) {
      if (!room.opponent.connected) {
        oppStatusElem.className = 'player-badge badge-disconnected';
        oppStatusElem.textContent = 'DISCONNECTED';
      } else if (room.opponent.ready) {
        oppStatusElem.className = 'player-badge badge-green';
        oppStatusElem.textContent = '✓ READY';
      } else {
        oppStatusElem.className = 'player-badge badge-orange';
        oppStatusElem.textContent = `FILLING (${room.opponent.filledCount || 0}/25)`;
      }
    }
  } else {
    if (oppNameElem) oppNameElem.textContent = 'Waiting';
    if (oppStatusElem) {
      oppStatusElem.className = 'player-badge badge-gray';
      oppStatusElem.textContent = 'WAITING';
    }
  }

  // Only the host can start once both players are ready.
  const startBtn = document.getElementById('btn-start-game');
  const bothReady = Boolean(
    room.bothReady ||
    (room.opponent && room.me?.ready && room.opponent?.ready)
  );

  const canStart = state.isOwner && bothReady && room.opponent?.connected;
  startBtn.disabled = !canStart || pendingAction === 'start';
  if (!room.opponent) startBtn.textContent = '◌ WAITING FOR PLAYER';
  else if (!room.opponent.connected) startBtn.textContent = 'Reconnecting…';
  else if (!room.me.ready) startBtn.textContent = '◌ COMPLETE YOUR GRID';
  else if (!bothReady) startBtn.textContent = '◌ WAITING FOR ' + room.opponent.name.toUpperCase();
  else startBtn.textContent = state.isOwner ? '▶ START GAME' : '◌ WAITING FOR HOST';
}

function updateGameUI(room) {
  const roomTag = document.getElementById('game-room-code');
  if (roomTag) roomTag.textContent = room.roomCode;

  // Restore LAST CALLED after refresh/reconnect from server history.
  const called = room.calledNumbers || [];
  const tickerNum = document.getElementById('last-called-badge');
  const tickerName = document.getElementById('last-caller-text');
  if (tickerNum && tickerName) {
    if (called.length) {
      tickerNum.textContent = called[called.length - 1];
      tickerName.textContent = room.lastCalled ? 'by\u00a0' + room.lastCalled.callerName : '';
    } else {
      tickerNum.textContent = '—';
      tickerName.textContent = 'Waiting for first turn';
    }
  }
  const bt=document.getElementById('game-board-title'); if(bt) bt.textContent=(room.me?.name||'Your')+"'s board";
  renderGameBoard();
}

// ==========================================================================
// 11. DOM EVENT LISTENERS & BINDINGS
// ==========================================================================
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('rules').onclick = () => document.getElementById('help').showModal();
  const fitViewport = () => {
    const height = window.visualViewport.height;
    document.documentElement.style.setProperty('--height', height + 'px');
    document.body.classList.toggle('compact', height < 500 && innerWidth < 510);
  };
  if (window.visualViewport) {
    fitViewport();
    window.visualViewport.addEventListener('resize', fitViewport);
  }
  confetti = new Confetti('confetti-canvas');

  // Load saved player nickname
  const nameInput = document.getElementById('player-name-input');
  if (nameInput) {
    nameInput.value = state.playerName;
    const nameCount=document.getElementById('name-count'); if(nameCount) nameCount.textContent=Array.from(nameInput.value).length+'/5';
    nameInput.addEventListener('input', (e) => {
      if (e.isComposing) return;
      const shortName = Array.from(nameInput.value).slice(0, 5).join('');
      if (shortName !== nameInput.value) nameInput.value = shortName;
      state.playerName = shortName.trim();
      const nc=document.getElementById('name-count'); if(nc) nc.textContent=Array.from(shortName).length+'/5';
      document.getElementById('join-error').style.display = 'none';
      localStorage.setItem(STORAGE_KEY_NAME, state.playerName);
    });
  }

  // Check URL query param ?room=CODE
  const urlParams = new URLSearchParams(window.location.search);
  const roomParam = urlParams.get('room');
  if (roomParam) {
    const joinInput = document.getElementById('join-code-input');
    if (joinInput) {
      joinInput.value = roomParam.toUpperCase().substring(0, 5);
    }
  }

  // Theme toggle (persisted; default from system, applied pre-paint in index.html)
  const themeBtn = document.getElementById('theme-toggle-btn');
  const applyTheme = (theme, persist) => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    if (persist) { try { localStorage.setItem('bingo_theme', theme); } catch (e) {} }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#141824' : '#FFF8E7');
    if (themeBtn) {
      const dark = theme === 'dark';
      themeBtn.setAttribute('aria-pressed', String(dark));
      themeBtn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
      themeBtn.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
    }
  };
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', false);
  if (themeBtn) themeBtn.addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true);
    sounds.click();
  });
  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
      let saved = null;
      try { saved = localStorage.getItem('bingo_theme'); } catch (err) {}
      if (saved !== 'dark' && saved !== 'light') applyTheme(e.matches ? 'dark' : 'light', false);
    });
  } catch (e) {}

  // Toggle Sound Button
  const soundBtn = document.getElementById('sound-toggle-btn');
  if (soundBtn) {
    soundBtn.classList.toggle('muted', !state.soundEnabled); soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
    soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
    soundBtn.addEventListener('click', () => {
      state.soundEnabled = !state.soundEnabled;
      localStorage.setItem(STORAGE_KEY_SOUND, state.soundEnabled ? 'true' : 'false');
      soundBtn.classList.toggle('muted', !state.soundEnabled); soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
      soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
      sounds.click();
    });
  }

  // Home: Create Room Button
  const validNickname = () => {
    const v = (document.getElementById('player-name-input')?.value || '').trim();
    if (!v || Array.from(v).length > 5) {
      const je = document.getElementById('join-error');
      if (je) { je.textContent = 'Enter a name of 1–5 characters.'; je.style.display = 'block'; }
      showToast('NICKNAME', 'Enter a name of 1–5 characters.', 'warning');
      document.getElementById('player-name-input')?.focus();
      return false;
    }
    state.playerName = v;
    return true;
  };

  const btnCreate = document.getElementById('btn-create-room');
  if (btnCreate) {
    btnCreate.addEventListener('click', () => {
      if (pendingAction) return;
      sounds.init();
      sounds.click();
      if (!validNickname()) return;
      if (!state.socket || !state.socket.connected) {
        showToast('CONNECTING', 'Connecting to server, please wait...', 'warning');
        return;
      }
      setPending('create');
      resetSetupGrid();
      state.socket.emit('create_room', {
        playerName: state.playerName,
        sessionId: state.sessionId,
      });
    });
  }

  // Home: Join Room Button
  const btnJoin = document.getElementById('btn-join-room');
  const joinInput = document.getElementById('join-code-input');
  if (btnJoin && joinInput) {
    const handleJoin = () => {
      if (pendingAction) return;
      sounds.init();
      sounds.click();
      const je = document.getElementById('join-error');
      if (je) { je.textContent=''; je.style.display='none'; }
      if (!validNickname()) return;
      const code = joinInput.value.trim().toUpperCase();
      if (!code || code.length < 5) {
        showToast('INVALID CODE', 'Please enter a valid 5-character room code.', 'error');
        return;
      }
      if (!state.socket || !state.socket.connected) {
        showToast('CONNECTING', 'Connecting to server, please wait...', 'warning');
        return;
      }
      setPending('join');
      resetSetupGrid();
      state.socket.emit('join_room', {
        roomCode: code,
        playerName: state.playerName,
        sessionId: state.sessionId,
      });
    };

    btnJoin.addEventListener('click', handleJoin);
    joinInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') handleJoin();
    });
  }

  // Copy Code Button
  const btnCopy = document.getElementById('btn-copy-code');
  if (btnCopy) {
    btnCopy.addEventListener('click', () => {
      sounds.click();
      if (!state.currentRoomCode) return;
      navigator.clipboard.writeText(state.currentRoomCode).then(() => {
        const orig = btnCopy.textContent;
        btnCopy.textContent = '✓ COPIED!';
        showToast('COPIED!', `Room code ${state.currentRoomCode} copied to clipboard!`, 'success');
        setTimeout(() => {
          btnCopy.textContent = orig;
        }, 2000);
      });
    });
  }

  // Share Link Button
  const btnShare = document.getElementById('btn-share-link');
  if (btnShare) {
    btnShare.addEventListener('click', () => {
      sounds.click();
      if (!state.currentRoomCode) return;
      const shareUrl = `${window.location.origin}${window.location.pathname}?room=${state.currentRoomCode}`;
      if (navigator.share) {
        navigator.share({
          title: 'Join my Bingo duel!',
          text: `Join my BINGO duel with room code: ${state.currentRoomCode}`,
          url: shareUrl,
        }).catch(() => {});
      } else {
        navigator.clipboard.writeText(shareUrl).then(() => {
          showToast('LINK COPIED!', 'Invite link copied to clipboard!', 'success');
        });
      }
    });
  }

  // Setup: Reset & Quick Fill
  const btnReset = document.getElementById('btn-reset-grid');
  if (btnReset) btnReset.addEventListener('click', resetSetupGrid);

  const btnQuickFill = document.getElementById('btn-quick-fill');
  if (btnQuickFill) btnQuickFill.addEventListener('click', quickFillGrid);

  // Setup: Start Game Button (Owner only)
  const btnStart = document.getElementById('btn-start-game');
  if (btnStart) {
    btnStart.addEventListener('click', () => {
      if (pendingAction === 'start' || btnStart.disabled) return;
      sounds.init();
      sounds.click();
      if (state.socket && state.currentRoomCode) {
        setPending('start');
        state.socket.emit('start_game', {
          roomCode: state.currentRoomCode,
          playerId: state.roomState?.me?.id,
          sessionId: state.sessionId,
        });
      }
    });
  }

  // Leave Room / Surrender Buttons: same in-game confirmation as Back.
  const handleLeave = () => {
    sounds.click();
    openExitConfirm(leaveRoomToHome);
  };

  const btnLeaveLobby = document.getElementById('btn-leave-lobby');
  if (btnLeaveLobby) btnLeaveLobby.addEventListener('click', handleLeave);

  const btnLeaveGame = document.getElementById('btn-leave-game');
  if (btnLeaveGame) btnLeaveGame.addEventListener('click', handleLeave);

  // Result Screen: Play Again (Rematch)
  const btnRematch = document.getElementById('btn-rematch');
  if (btnRematch) {
    btnRematch.addEventListener('click', () => {
      sounds.init();
      sounds.click();
      if (state.socket && state.currentRoomCode) {
        resetSetupGrid();
        state.socket.emit('request_rematch', {
          roomCode: state.currentRoomCode,
          playerId: state.roomState?.me?.id,
          sessionId: state.sessionId,
        });
        btnRematch.disabled = true;
        btnRematch.textContent = 'Waiting…';
      }
    });
  }

  // Result Screen: Home Button
  const btnResultHome = document.getElementById('btn-result-home');
  if (btnResultHome) {
    btnResultHome.addEventListener('click', () => {
      sounds.click();
      leaveRoomToHome();
    });
  }

  // Reveal Tabs (Your Board vs Opponent's Board)
  const tabMy = document.getElementById('tab-my-board');
  const tabOpp = document.getElementById('tab-opp-board');
  if (tabMy && tabOpp) {
    tabMy.addEventListener('click', () => {
      sounds.click();
      state.activeRevealTab = 'me';
      tabMy.classList.add('active');
      tabOpp.classList.remove('active');
      renderRevealGrid();
    });

    tabOpp.addEventListener('click', () => {
      sounds.click();
      state.activeRevealTab = 'opp';
      tabOpp.classList.add('active');
      tabMy.classList.remove('active');
      renderRevealGrid();
    });
  }

  // Initialize Setup Grid and Socket
  initSetupGrid();
  initSocket();
});
