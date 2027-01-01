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
const STORAGE_KEY_HAPTIC = 'bingo_duel_haptic_enabled';
const STORAGE_KEY_REDUCED_MOTION = 'bingo_duel_reduced_motion';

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
  hapticEnabled: localStorage.getItem(STORAGE_KEY_HAPTIC) !== 'false',
  // null = follow OS preference; true/false = explicit user choice.
  reducedMotionPref: (() => { const v = localStorage.getItem(STORAGE_KEY_REDUCED_MOTION);
    return v === 'true' ? true : v === 'false' ? false : null; })(),
  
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
  pendingCallNumber: null,
  // Board animation tracking: animated X + line sweep, exactly once
  // per newly called number / newly completed line per round.
  prevCalledSet: new Set(),
  animatedCalls: new Set(),
  prevCompletedLines: new Set(),
  expectSnapshot: true,
  // Non-board polish tracking (letters / turn / last-call bar).
  prevLineCount: 0,
  prevTurnPlayerId: null,
  prevLastCalledNumber: null,
  celebratedKey: null,
  waitingTabShown: false,
};

// Effective reduced-motion: explicit setting wins, else OS preference.
function prefersReducedMotion() {
  if (state.reducedMotionPref !== null) return state.reducedMotionPref;
  return Boolean(window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}
function applyReducedMotionClass() {
  document.body?.classList.toggle('reduced-motion', prefersReducedMotion());
}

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
    this.lastPlayed = {}; // dedupe identical socket-driven sounds
    this.noiseBuffer = null;
  }

  init() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) this.ctx = new AudioCtx();
    }
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  // Returns false when sound is off / page hidden / duplicate within 70ms.
  gate(name) {
    if (!state.soundEnabled || document.hidden) return false;
    const now = performance.now();
    if (this.lastPlayed[name] && now - this.lastPlayed[name] < 70) return false;
    this.lastPlayed[name] = now;
    return Boolean(this.init());
  }

  playTone(freq, type = 'sine', duration = 0.1, delay = 0, gain = 0.1, endFreq = null) {
    try {
      const ctx = this.ctx; if (!ctx) return;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      const t = ctx.currentTime + delay;
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t);
      if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
      g.gain.setValueAtTime(gain, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + duration);
      osc.connect(g); g.connect(ctx.destination);
      osc.start(t); osc.stop(t + duration + 0.02);
    } catch (e) { /* autoplay policy fallback */ }
  }

  click() { if (this.gate('click')) this.playTone(620, 'triangle', 0.045, 0, 0.05, 520); }
  button() { this.click(); }
  create() { if (this.gate('create')) { this.playTone(523, 'triangle', 0.09, 0, 0.07); this.playTone(784, 'triangle', 0.12, 0.07, 0.07); } }
  join() { if (this.gate('join')) { this.playTone(659, 'triangle', 0.09, 0, 0.07); this.playTone(880, 'triangle', 0.12, 0.07, 0.06); } }
  placeNumber(n) { if (this.gate('place')) this.playTone(320 + n * 14, 'triangle', 0.06, 0, 0.045); }
  quickFill() { if (this.gate('quickfill')) [440, 554, 659, 880].forEach((f, i) => this.playTone(f, 'triangle', 0.09, i * 0.045, 0.05)); }
  ready() { if (this.gate('ready')) { this.playTone(784, 'triangle', 0.1, 0, 0.06); this.playTone(1047, 'triangle', 0.14, 0.08, 0.06); } }
  start() { if (this.gate('start')) [523, 659, 784].forEach((f, i) => this.playTone(f, 'triangle', 0.11, i * 0.06, 0.07)); }
  // Soft marker stroke synced to the single diagonal cut animation.
  playStroke(delay = 0, gain = 0.05) {
    try {
      const ctx = this.ctx; if (!ctx) return;
      if (!this.noiseBuffer) {
        const len = Math.floor(ctx.sampleRate * 0.12);
        this.noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
        const data = this.noiseBuffer.getChannelData(0);
        for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
      }
      const src = ctx.createBufferSource(); src.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass'; filter.frequency.value = 2600; filter.Q.value = 0.7;
      const g = ctx.createGain(); const t = ctx.currentTime + delay;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(gain, t + 0.018);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.085);
      src.connect(filter); filter.connect(g); g.connect(ctx.destination);
      src.start(t); src.stop(t + 0.12);
    } catch (e) { /* ignore */ }
  }
  marker() { if (this.gate('marker')) this.playStroke(0, 0.055); }
  lineSweep() {
    if (!this.gate('linesweep')) return;
    this.playTone(500, 'sine', 0.26, 0, 0.05, 980);
    this.playStroke(0.02, 0.035);
  }
  callNumber() {
    if (!this.gate('call')) return;
    this.playTone(520, 'triangle', 0.07, 0, 0.06);
    this.playTone(780, 'triangle', 0.1, 0.06, 0.055);
  }
  turn() { if (this.gate('turn')) { this.playTone(880, 'sine', 0.08, 0, 0.05); this.playTone(1175, 'sine', 0.1, 0.07, 0.045); } }
  invalid() { if (this.gate('invalid')) this.playTone(220, 'square', 0.09, 0, 0.035, 185); }
  rematch() { if (this.gate('rematch')) { this.playTone(659, 'triangle', 0.09, 0, 0.06); this.playTone(988, 'triangle', 0.13, 0.07, 0.06); } }
  lineComplete() {
    if (!this.gate('line')) return;
    [440, 554.37, 659.25, 880].forEach((f, i) => this.playTone(f, 'triangle', 0.22, i * 0.07, 0.09));
  }
  victory() {
    if (!this.gate('victory')) return;
    [{ f: 523.25, d: 0.12, t: 0 }, { f: 659.25, d: 0.12, t: 0.12 },
     { f: 783.99, d: 0.12, t: 0.24 }, { f: 1046.5, d: 0.35, t: 0.36 },
     { f: 783.99, d: 0.12, t: 0.52 }, { f: 1046.5, d: 0.5, t: 0.65 }]
      .forEach((n) => this.playTone(n.f, 'triangle', n.d, n.t, 0.09));
  }
  defeat() {
    if (!this.gate('defeat')) return;
    [400, 370, 340, 300].forEach((f, i) => this.playTone(f, 'sine', 0.22, i * 0.13, 0.07));
  }
}

const sounds = new SoundFX();

// ==========================================================================
// 3. HAPTICS & SCREEN SHAKE
// ==========================================================================
// Reusable haptic system. Capacitor Haptics when present (future Android
// app), else the Vibration API. Never blocks, never throws, no stacking:
// a higher-priority pattern replaces a minor one inside the same window.
const HAPTIC_PATTERNS = {
  button:    { pattern: [10], priority: 1 },
  placement: { pattern: [9], priority: 1 },
  select:    { pattern: [12], priority: 2 },
  opponent:  { pattern: [10], priority: 1 },
  turn:      { pattern: [18], priority: 2 },
  line:      { pattern: [18, 30, 18], priority: 3 },
  invalid:   { pattern: [12, 30, 12], priority: 2 },
  victory:   { pattern: [25, 40, 35, 40, 60], priority: 4 },
  defeat:    { pattern: [25], priority: 3 },
};
let lastHapticAt = 0;
let lastHapticPriority = 0;
function hapticsSupported() {
  return Boolean(window.Capacitor?.Plugins?.Haptics) || ('vibrate' in navigator);
}
function haptic(name) {
  if (!state.hapticEnabled || document.hidden) return;
  const spec = HAPTIC_PATTERNS[name];
  if (!spec) return;
  const now = performance.now();
  // Avoid stacking/repeats: within 90ms only a strictly higher
  // priority pattern may replace the previous one.
  if (now - lastHapticAt < 90 && spec.priority <= lastHapticPriority) return;
  lastHapticAt = now;
  lastHapticPriority = spec.priority;
  try {
    const cap = window.Capacitor?.Plugins?.Haptics;
    if (cap?.vibrate) { cap.vibrate({ duration: spec.pattern[0] }); return; }
    if ('vibrate' in navigator) navigator.vibrate(spec.pattern);
  } catch (e) { /* unsupported: fail silently */ }
}
function triggerHapticFeedback() { haptic('opponent'); }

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
let pendingAction = null; // 'create' | 'join' | 'start' while awaiting server
const LOADING_LABELS = { create: 'Creating…', join: 'Joining…', start: 'Starting…' };
const LOADING_BUTTONS = { create: 'btn-create-room', join: 'btn-join-room', start: 'btn-start-game' };
let loadingLabelTimer = null;
let loadingSafetyTimer = null;
let loadingOriginalHTML = null;
let loadingLabelShown = false;

function setPending(action) {
  pendingAction = action;
  const btn = document.getElementById(LOADING_BUTTONS[action]);
  // Disable duplicate submissions immediately; the request itself has
  // already been (or is about to be) emitted with no artificial delay.
  if (btn) btn.disabled = true;
  loadingLabelShown = false;
  loadingOriginalHTML = btn ? btn.innerHTML : null;
  clearTimeout(loadingLabelTimer);
  clearTimeout(loadingSafetyTimer);
  // Only show the loading label if the operation takes noticeable time,
  // so fast operations never flash "Creating…" for one frame.
  loadingLabelTimer = setTimeout(() => {
    if (pendingAction !== action || !btn) return;
    loadingLabelShown = true;
    btn.classList.add('is-loading');
    btn.textContent = LOADING_LABELS[action];
  }, 150);
  // Safety: never leave a button stuck if the server reply is lost.
  loadingSafetyTimer = setTimeout(() => {
    if (pendingAction === action) {
      clearPending();
      showToast('NO RESPONSE', 'The server did not reply. Please try again.', 'error', 2200);
    }
  }, 12000);
}
function clearPending() {
  const was = pendingAction;
  pendingAction = null;
  clearTimeout(loadingLabelTimer);
  clearTimeout(loadingSafetyTimer);
  if (was) {
    const btn = document.getElementById(LOADING_BUTTONS[was]);
    if (btn) {
      btn.classList.remove('is-loading');
      if (loadingLabelShown && loadingOriginalHTML !== null && was !== 'start') {
        btn.innerHTML = loadingOriginalHTML;
      }
      if (was !== 'start') btn.disabled = false;
      // Start button enablement/label is owned by updateLobbyUI.
    }
  }
  loadingLabelShown = false;
  loadingOriginalHTML = null;
  return was;
}

// ==========================================================================
// 5. TOAST NOTIFICATIONS
// ==========================================================================
let toastTimer = null;
function clearToasts() {
  clearTimeout(toastTimer);
  const container = document.getElementById('toast-container');
  if (container) container.textContent = '';
}

function showToast(title, message, type = 'info', duration = 1600) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  // Never stack: one toast at a time, in a safe area that does not cover
  // the room code, headings, banner, start/leave/surrender controls.
  clearTimeout(toastTimer);
  container.textContent = '';
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  const titleEl = document.createElement('div');
  titleEl.className = 'toast-title';
  titleEl.textContent = title;
  const msgEl = document.createElement('div');
  msgEl.className = 'toast-msg';
  msgEl.textContent = message;
  toast.append(titleEl, msgEl);
  container.appendChild(toast);
  toastTimer = setTimeout(() => toast.remove(), duration);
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

let viewTransitionTimer = null;
function switchView(viewName) {
  if (viewName === currentView && screens[viewName]?.classList.contains('active')) {
    return; // same-screen room_state update: no transition replay
  }
  if (viewName === 'result' || viewName === 'game') clearToasts();
  if (viewName !== 'result' && confetti) confetti.stop();
  if (viewName !== 'home') {
    document.querySelectorAll('#screen-home dialog[open]').forEach((d) => d.close());
  }
  if (viewName === 'home') {
    const je = document.getElementById('join-error');
    if (je) je.style.display = 'none';
    clearLocalBoard();
    resetPolishState();
  } else if (screens.home.classList.contains('active')) {
    document.activeElement?.blur();
  }
  Object.keys(screens).forEach((name) => {
    if (screens[name]) screens[name].classList.remove('active', 'view-enter');
  });
  const incoming = screens[viewName];
  if (incoming) {
    incoming.classList.add('active');
    // Fade + rise entrance. Purely decorative: input and socket traffic
    // are never blocked, and a rapid next switch cancels this cleanly.
    if (!prefersReducedMotion()) {
      void incoming.offsetWidth; // restart animation reliably
      incoming.classList.add('view-enter');
      clearTimeout(viewTransitionTimer);
      viewTransitionTimer = setTimeout(() => incoming.classList.remove('view-enter'), 280);
    }
  }
  currentView = viewName;
  if ((viewName === 'home' || viewName === 'result') && exitConfirmOpen) {
    closeExitConfirm(false);
  } else if (exitConfirmOpen) {
    refreshExitConfirmCopy();
  }
  updateHistoryGuard(viewName);
}

function resetPolishState() {
  state.prevCalledSet = new Set();
  state.animatedCalls = new Set();
  state.prevCompletedLines = new Set();
  state.pendingCallNumber = null;
  state.prevLineCount = 0;
  state.prevTurnPlayerId = null;
  state.prevLastCalledNumber = null;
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
  const overlay = document.getElementById('exit-confirm-overlay');
  overlay.hidden = false;
  overlay.classList.remove('modal-closing');
  if (!prefersReducedMotion()) {
    overlay.classList.remove('modal-opening');
    void overlay.offsetWidth;
    overlay.classList.add('modal-opening');
  }
  // Safe default against mistouch: focus the stay option.
  document.getElementById('exit-confirm-no').focus();
}

function closeExitConfirm(restoreFocus = true) {
  if (!exitConfirmOpen) return;
  exitConfirmOpen = false;
  exitConfirmOnYes = null;
  const overlay = document.getElementById('exit-confirm-overlay');
  overlay.classList.remove('modal-opening');
  overlay.hidden = true;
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
  clearPending();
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
    if (state.setupNextNum > 25) {
      showToast('GRID FULL', 'All 25 numbers are placed. You are ready!', 'success', 1600);
    } else {
      showToast('ALREADY PLACED', `Number ${state.setupGrid[row][col]} is there. Tap an empty cell for ${state.setupNextNum}.`, 'warning', 1600);
    }
    return;
  }
  if (state.setupNextNum > 25) return;

  sounds.init();
  sounds.placeNumber(state.setupNextNum);
  haptic('placement');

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
    if (!prefersReducedMotion()) {
      cell.animate([{ transform: 'scale(.82)' }, { transform: 'scale(1.08)', offset: .65 },
        { transform: 'scale(1)' }], { duration: 110, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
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
    sounds.ready();
    haptic('line');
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
  const container = document.getElementById('setup-grid');
  const filled = container ? Array.from(container.querySelectorAll('.grid-cell.filled')) : [];
  // Logical state clears and syncs immediately; only the visual refresh
  // waits for the short fade-out.
  state.setupGrid = Array.from({ length: 5 }, () => Array(5).fill(null));
  state.setupNextNum = 1;
  state.isReady = false;
  if (state.socket && state.currentRoomCode) state.socket.emit('reset_grid', {});
  if (filled.length && !prefersReducedMotion() && currentView === 'lobby') {
    filled.forEach((cell) => cell.animate(
      [{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.9)' }],
      { duration: 140, easing: 'ease-out', fill: 'forwards' }));
    setTimeout(() => initSetupGrid(), 145);
    updateSetupStatusUI();
  } else {
    initSetupGrid();
  }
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
  sounds.quickFill();
  haptic('placement');
  if (!prefersReducedMotion()) {
    document.querySelectorAll('#setup-grid .grid-cell').forEach((cell, i) => {
      cell.animate([{ transform: 'scale(.6)', opacity: .3 },
        { transform: 'scale(1.07)', opacity: 1, offset: .7 }, { transform: 'scale(1)', opacity: 1 }],
        { duration: 150, delay: i * 5, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
    });
  }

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

let prevSetupReady = false;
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

  // READY badge pop on the transition into ready (not on every update).
  if (state.isReady && !prevSetupReady && !prefersReducedMotion()) {
    const pill = document.querySelector('.next-num-pill');
    pill?.animate([{ transform: 'scale(.88)' }, { transform: 'scale(1.12)', offset: .6 },
      { transform: 'scale(1)' }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  prevSetupReady = state.isReady;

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
// Board animation scope (user-approved, only these two changes):
// 1) animated single diagonal cut (\ TL->BR) on confirmed calls, both players;
// 2) smooth directional line sweep across newly completed lines.
// Colours/markings otherwise exactly as main: yellow available, pink
// called pink with single \ cut over the number, completed pink + directional
// line over the numbers (no green ring), blue last-called, no dots.
// Stable cells exist only so in-progress stroke animations survive
// room_state updates without being rebuilt.
const CELL_X_SVG =
  '<svg class="cell-mark" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">' +
  '<path class="mark-path p-fall" d="M8 8 L92 92" pathLength="1"/></svg>' +
  '<span class="cell-num"></span>';

function buildStableCells(container) {
  if (container.children.length === 25 && container.dataset.stable === '1') {
    return Array.from(container.children);
  }
  container.textContent = '';
  container.dataset.stable = '1';
  const cells = [];
  for (let i = 0; i < 25; i++) {
    const cell = document.createElement('div');
    cell.className = 'grid-cell';
    cell.dataset.row = Math.floor(i / 5);
    cell.dataset.col = i % 5;
    cell.innerHTML = CELL_X_SVG;
    container.appendChild(cell);
    cells.push(cell);
  }
  return cells;
}

// Completed-line membership (directional sweep line distinction).
function isLineMember(lines, row, col) {
  return lines.includes(`row-${row}`) || lines.includes(`col-${col}`) ||
    (row === col && lines.includes('diag-main')) ||
    (row + col === 4 && lines.includes('diag-anti'));
}

function updateBoardCell(cell, num, row, col, opts) {
  const { calledSet, lines = [], latestNumber = null, eligible = false,
    pending = false, animateCross = false, winning = false,
    interactive = false } = opts;
  const called = calledSet.has(num);
  const lineMember = called && isLineMember(lines, row, col);
  const key = [num, called ? 1 : 0, lineMember ? 1 : 0,
    num === latestNumber ? 1 : 0, eligible ? 1 : 0, pending ? 1 : 0,
    winning ? 1 : 0].join('|');
  if (cell._stateKey === key && !animateCross) return;
  cell._stateKey = key;
  const numEl = cell.querySelector('.cell-num');
  if (numEl.textContent !== String(num)) numEl.textContent = num;
  cell.dataset.number = num;
  cell.classList.toggle('crossed', called);
  cell.classList.toggle('line-member', lineMember);
  cell.classList.toggle('latest', called && num === latestNumber && !winning);
  cell.classList.toggle('winning', winning);
  cell.classList.toggle('eligible', eligible);
  cell.classList.toggle('pending-cell', pending);
  cell.classList.remove('pressed', 'not-my-turn');
  if (interactive) {
    cell.setAttribute('role', 'button');
    cell.setAttribute('tabindex', eligible ? '0' : '-1');
    cell.setAttribute('aria-disabled', String(!eligible));
    cell.setAttribute('aria-label', called
      ? `Number ${num}, already called`
      : eligible ? `Call number ${num}` : `Number ${num}, waiting for opponent`);
  } else {
    cell.removeAttribute('role');
    cell.removeAttribute('tabindex');
    cell.removeAttribute('aria-disabled');
    cell.setAttribute('aria-label', called ? `Number ${num}, called` : `Number ${num}`);
  }
  if (animateCross && called && !prefersReducedMotion()) {
    cell.classList.add('animate-cross');
    clearTimeout(cell._animTimer);
    const cleanup = () => cell.classList.remove('animate-cross');
    cell._animTimer = setTimeout(cleanup, 320);
    cell.querySelector('.p-fall')?.addEventListener('animationend', cleanup, { once: true });
  }
}

// Continuous line-sweep overlay: one path per completed line, drawn
// start-to-end through the five cell centres in the line's direction.
// Intersections keep every direction. Final lines stay visible.
const LINE_COORDS = (line) => {
  if (line.startsWith('row-')) { const y = 50 + Number(line.slice(4)) * 100; return `M10 ${y} L490 ${y}`; }
  if (line.startsWith('col-')) { const x = 50 + Number(line.slice(4)) * 100; return `M${x} 10 L${x} 490`; }
  if (line === 'diag-main') return 'M50 50 L450 450';
  if (line === 'diag-anti') return 'M450 50 L50 450';
  return null;
};
function syncLineOverlay(svg, lines, animateLines = new Set()) {
  if (!svg) return;
  const wanted = new Set(lines.filter((l) => LINE_COORDS(l)));
  Array.from(svg.children).forEach((path) => {
    if (!wanted.has(path.dataset.line)) path.remove();
  });
  wanted.forEach((line) => {
    let path = svg.querySelector(`path[data-line="${line}"]`);
    if (!path) {
      path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', LINE_COORDS(line));
      path.setAttribute('pathLength', '1');
      path.dataset.line = line;
      path.classList.add('sweep-line');
      svg.appendChild(path);
      if (animateLines.has(line) && !prefersReducedMotion()) {
        path.classList.add('animate-sweep');
        path.addEventListener('animationend',
          () => path.classList.remove('animate-sweep'), { once: true });
        setTimeout(() => path.classList.remove('animate-sweep'), 420);
      }
    }
  });
}

let gameCells = [];
let lastSelectHapticAt = 0;
let callTimeoutTimer = null;
function ensureGameCells() {
  const container = document.getElementById('game-grid');
  if (!container) return null;
  gameCells = buildStableCells(container);
  if (!container.dataset.bound) {
    container.dataset.bound = '1';
    container.addEventListener('pointerdown', (e) => {
      const cell = e.target.closest('.grid-cell');
      if (!cell || !cell.classList.contains('eligible')) return;
      cell.classList.add('pressed');
      lastSelectHapticAt = performance.now();
      haptic('select');
      sounds.init();
    });
    const release = (e) => e.target.closest?.('.grid-cell')?.classList.remove('pressed');
    container.addEventListener('pointerup', release);
    container.addEventListener('pointercancel', release);
    container.addEventListener('pointerleave', release, true);
    container.addEventListener('click', (e) => {
      const cell = e.target.closest('.grid-cell');
      if (cell && cell.classList.contains('eligible')) callNumber(Number(cell.dataset.number));
    });
    container.addEventListener('keydown', (e) => {
      const cell = e.target.closest('.grid-cell');
      if (cell && cell.classList.contains('eligible') &&
          (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        callNumber(Number(cell.dataset.number));
      }
    });
  }
  return container;
}

function renderGameBoard(anim = {}) {
  const container = ensureGameCells();
  if (!container || !state.roomState?.me?.grid) return;
  const myGrid = state.roomState.me.grid;
  const calledSet = state.calledNumbersSet;
  const isMyTurn = state.roomState.currentTurnPlayerId === state.roomState.me.id;
  const myLines = state.roomState.me.completedLines || [];
  const canCall = state.roomState.status === 'playing' && isMyTurn &&
    Boolean(state.socket?.connected) && !state.callPending;
  const latestNumber = state.roomState.lastCalled?.number ?? null;
  const newlyCalled = anim.newlyCalled || new Set();

  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      const num = myGrid[r][c];
      updateBoardCell(gameCells[r * 5 + c], num, r, c, {
        calledSet, lines: myLines, latestNumber,
        eligible: canCall && !calledSet.has(num),
        pending: state.callPending && state.pendingCallNumber === num,
        animateCross: newlyCalled.has(num),
        interactive: true,
      });
    }
  }
  syncLineOverlay(document.getElementById('game-line-overlay'),
    myLines, anim.newlyLines || new Set());

  const turnBanner = document.getElementById('game-turn-banner');
  const turnText = document.getElementById('game-turn-text');
  if (turnBanner && turnText) {
    const oppName = state.roomState.opponent ? state.roomState.opponent.name : 'Opponent';
    const text = isMyTurn ? 'YOUR TURN \u00b7 TAP YELLOW'
      : `${oppName.toUpperCase()}'S TURN \u00b7 WAITING`;
    const cls = isMyTurn ? 'card turn-banner my-turn tilt-left'
      : 'card turn-banner opp-turn tilt-right';
    if (turnText.textContent !== text) turnText.textContent = text;
    if (turnBanner.className !== cls) turnBanner.className = cls;
  }
  updateBingoLettersProgress(anim);
}

function updateBingoLettersProgress(anim = {}) {
  if (!state.roomState) return;

  // During play, show only the current player's progress. Both players'
  // line counts are revealed side by side on the result screen.
  const player = state.roomState.me;
  const count = Math.min(5, player?.lineCount || 0);
  document.getElementById('game-my-name').textContent = player?.name || 'Guest';
  document.getElementById('game-my-lines-count').textContent = `${count}/5`;
  document.querySelectorAll('#my-bingo-letters .bingo-tile').forEach((tile, index) => {
    const wasStruck = tile.classList.contains('struck');
    tile.classList.toggle('struck', index < count);
    if (index < count && !wasStruck && anim.lettersFrom !== undefined &&
        index >= anim.lettersFrom && !prefersReducedMotion()) {
      tile.animate([{ transform: 'scale(.9)' }, { transform: 'scale(1.1)', offset: .55 },
        { transform: 'scale(1)' }],
        { duration: 195, delay: (index - anim.lettersFrom) * 40,
          easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  });
}

function callNumber(num) {
  if (!state.socket?.connected || !state.currentRoomCode || state.callPending) return;
  if (state.roomState?.status !== 'playing') return;
  if (state.roomState.currentTurnPlayerId !== state.roomState.me?.id) return;
  if (state.calledNumbersSet.has(num)) return;
  state.callPending = true;
  state.pendingCallNumber = num;
  if (performance.now() - lastSelectHapticAt > 350) haptic('select');
  // Emit immediately; never wait for press/cross animations.
  state.socket.emit('call_number', { roomCode: state.currentRoomCode, number: num });
  renderGameBoard(); // pending acknowledgement, duplicates blocked
  clearTimeout(callTimeoutTimer);
  callTimeoutTimer = setTimeout(() => {
    if (state.callPending && state.pendingCallNumber === num) {
      state.callPending = false;
      state.pendingCallNumber = null;
      haptic('invalid');
      sounds.invalid();
      showToast('CALL NOT CONFIRMED', 'Connection hiccup. Tap the number again.', 'error', 2200);
      renderGameBoard();
    }
  }, 5000);
}

function clearCallPending() {
  state.callPending = false;
  state.pendingCallNumber = null;
  clearTimeout(callTimeoutTimer);
}

// ==========================================================================
// 9. RESULT SCREEN & BOARD REVEAL
// ==========================================================================
function renderResultScreen(firstRender, anim = {}) {
  if (!state.roomState) return;

  const heroCard = document.getElementById('result-hero-card');
  const emoji = document.getElementById('result-emoji');
  const title = document.getElementById('result-title');
  const reason = document.getElementById('result-reason');
  const myLinesScore = document.getElementById('result-my-lines');
  const oppLinesScore = document.getElementById('result-opp-lines');

  const isWinner = state.roomState.winnerId === state.roomState.me?.id;

  if (isWinner) {
    if (firstRender) { sounds.victory(); haptic('victory'); }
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
    if (firstRender) { sounds.defeat(); haptic('defeat'); }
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
    rematchBtn.classList.remove('is-loading');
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

let revealCells = [];
function renderRevealGrid() {
  const container = document.getElementById('reveal-grid-container');
  if (!container || !state.roomState) return;
  const player = state.activeRevealTab === 'me' ? state.roomState.me : state.roomState.opponent;
  const gridToShow = player?.grid;
  const playerLines = player?.completedLines || [];
  const overlay = document.getElementById('reveal-line-overlay');
  if (!gridToShow) {
    container.dataset.stable = '';
    container.innerHTML = '<div style="grid-column: span 5; text-align: center; padding: 20px;">Board not available.</div>';
    revealCells = [];
    syncLineOverlay(overlay, []);
    return;
  }
  revealCells = buildStableCells(container);
  const surrendered = /surrender|disconnected|did not/.test(state.roomState.winReason || '');
  const latestNumber = state.roomState.lastCalled?.number ?? null;
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      const num = gridToShow[r][c];
      updateBoardCell(revealCells[r * 5 + c], num, r, c, {
        calledSet: state.calledNumbersSet, lines: playerLines, latestNumber,
        winning: !surrendered && num === latestNumber, interactive: false,
      });
    }
  }
  // Final directional lines shown instantly in final state: no sweep or
  // cross replay on result entry or tab switch. (The old tab fade also
  // transformed the grid container, which trapped the number chips in a
  // stacking context and flipped sweep/number paint order mid-fade —
  // numbers flashed "cut" then snapped back. No animation here now:
  // switching boards is an instant, stable swap.)
  syncLineOverlay(overlay, playerLines);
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
        state.expectSnapshot = true;
        // Socket.IO reconnected with a fresh socket: rebind to our room.
      socket.emit('reconnect_session', {
        roomCode: state.currentRoomCode,
        sessionId: state.sessionId,
      });
    }
  });

  socket.on('disconnect', (reason) => {
    console.warn('[Socket] Disconnected:', reason);
    clearCallPending();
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
    if (state.callPending) { clearCallPending(); renderGameBoard(); }
    haptic('invalid');
    sounds.invalid();
    showToast('ALERT', message, 'error');
    const joinError = document.getElementById('join-error');
    const homeActive = document.getElementById('screen-home')?.classList.contains('active');
    if (joinError && homeActive) {
      joinError.textContent = message;
      joinError.style.display = 'block';
    }
  });

  socket.on('toast_message', ({ title, message, type }) => {
    // The turn banner already announces game start; a toast would only
    // cover the board.
    if (/game started/i.test(title || '')) return;
    showToast(title, message, type || 'info');
  });

  socket.on('room_created', ({ roomCode, playerId, sessionId }) => {
    clearPending();
    state.currentRoomCode = roomCode;
    state.isOwner = true;
    saveSession(sessionId, roomCode);
    sounds.create();
  });

  socket.on('room_joined', ({ roomCode, playerId, sessionId }) => {
    clearPending();
    state.currentRoomCode = roomCode;
    state.isOwner = false;
    saveSession(sessionId, roomCode);
    sounds.join();
  });

  socket.on('reconnect_success', ({ roomCode, playerId, sessionId }) => {
    clearPending();
    state.expectSnapshot = true;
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
    if (state.prevLastCalledNumber !== calledNumber && !prefersReducedMotion()) {
      tickerNum?.animate([{ transform: 'scale(.85)' },
        { transform: 'scale(1.06)', offset: .6 }, { transform: 'scale(1)' }],
        { duration: 175, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
    state.prevLastCalledNumber = calledNumber;

    // Exactly once per newly called number per round. If room_state
    // arrived first, animatedCalls already contains it.
    if (state.animatedCalls.has(calledNumber)) return;
    state.animatedCalls.add(calledNumber);
    sounds.marker();
    const isOpponent = callerId !== state.roomState?.me?.id;
    if (isOpponent) haptic('opponent');
    // Locate the number on THIS player's board and draw the cut now;
    // the following room_state normalises ring/latest/turn state on
    // the same stable cell without restarting the strokes.
    ensureGameCells();
    const cell = gameCells.find((el) => Number(el.dataset.number) === calledNumber);
    if (cell && currentView === 'game') {
      gameCells.forEach((el) => el.classList.remove('latest'));
      cell.classList.remove('eligible', 'pressed', 'pending-cell');
      cell.classList.add('crossed', 'latest');
      cell._stateKey = null;
      if (!prefersReducedMotion()) {
        cell.classList.add('animate-cross');
        clearTimeout(cell._animTimer);
        cell._animTimer = setTimeout(() => cell.classList.remove('animate-cross'), 320);
      }
    }
  });

  // room_state drives both normal wins and forfeits.

}

function syncRoomState(roomData) {
  const hadPrevState = Boolean(state.roomState && state.roomState.roomCode === roomData.roomCode);
  const prevOppReady = Boolean(state.roomState?.opponent?.ready);
  const prevOpponentPresent = Boolean(state.roomState?.opponent);
  const prevOppRematch = Boolean(state.roomState?.rematchRequests?.includes(state.roomState?.opponent?.id));
  const prevStatus = state.roomState?.status;
  if (roomData.status === 'playing') clearPending();
  if (roomData.status !== 'gameover') state.celebratedKey = null;
  if (roomData.status === 'gameover' && prevStatus !== 'gameover') {
    state.activeRevealTab = 'me';
    document.getElementById('tab-my-board').classList.add('active');
    document.getElementById('tab-opp-board').classList.remove('active');
  }
  if (hadPrevState && roomData.status === 'playing' && prevStatus === 'lobby') {
    resetPolishState();
    sounds.start();
    haptic('turn');
  } else if (hadPrevState && roomData.status === 'lobby' &&
             (prevStatus === 'playing' || prevStatus === 'gameover')) {
    resetPolishState();
    sounds.rematch();
  }

  // Non-board polish diffs: BINGO letters, turn change, last-call bar.
  const lineCount = Math.min(5, roomData.me?.lineCount || 0);
  const lettersFrom = (hadPrevState && roomData.status === 'playing' &&
    lineCount > state.prevLineCount) ? state.prevLineCount : undefined;
  const turnChanged = Boolean(hadPrevState && state.prevTurnPlayerId &&
    roomData.currentTurnPlayerId &&
    state.prevTurnPlayerId !== roomData.currentTurnPlayerId &&
    roomData.status === 'playing');
  const myTurnBegan = turnChanged && roomData.currentTurnPlayerId === roomData.me?.id;
  const lastCalledNumber = roomData.lastCalled?.number ?? null;
  const lastCalledChanged = hadPrevState && lastCalledNumber !== null &&
    state.prevLastCalledNumber !== lastCalledNumber;

  state.roomState = roomData;
  state.currentRoomCode = roomData.roomCode;
  state.calledNumbersSet = new Set(roomData.calledNumbers || []);
  state.isOwner = roomData.ownerId === roomData.me?.id;

  // Restore local setup grid if server already has it (e.g. on reconnect).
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
    state.setupGrid = Array.from({ length: 5 }, () => Array(5).fill(null));
    state.setupNextNum = 1;
    state.isReady = false;
    initSetupGrid();
  }

  // Opponent joined / became ready / wants rematch.
  if (hadPrevState && !prevOpponentPresent && roomData.opponent &&
      roomData.status === 'lobby') {
    sounds.join();
    haptic('turn');
    const nameEl = document.getElementById('lobby-player-opp-name');
    if (nameEl && !prefersReducedMotion()) {
      requestAnimationFrame(() => nameEl.animate(
        [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 220, easing: 'cubic-bezier(.22,1,.36,1)' }));
    }
  }
  const currentOppReady = Boolean(roomData.opponent?.ready);
  if (hadPrevState && prevStatus === 'lobby' && !prevOppReady && currentOppReady) {
    sounds.ready();
    showToast('OPPONENT READY!', `${roomData.opponent.name} completed their grid!`, 'success');
  }
  const oppRematch = Boolean(roomData.rematchRequests?.includes(roomData.opponent?.id));
  if (hadPrevState && !prevOppRematch && oppRematch && roomData.status === 'gameover') {
    sounds.rematch();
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

  if (lettersFrom !== undefined) {
    sounds.lineComplete();
    haptic('line');
  } else if (myTurnBegan) {
    sounds.turn();
    haptic('turn');
  }

  // Board animation diffs (authoritative): newly called numbers not
  // already animated via number_called, and newly completed lines.
  const isSnapshot = state.expectSnapshot || !hadPrevState;
  const newCalledSet = new Set(roomData.calledNumbers || []);
  const newlyCalled = new Set();
  if (isSnapshot) {
    state.animatedCalls = new Set(newCalledSet);
  } else {
    newCalledSet.forEach((n) => {
      if (!state.prevCalledSet.has(n) && !state.animatedCalls.has(n)) {
        newlyCalled.add(n);
        state.animatedCalls.add(n);
      }
    });
  }
  const myLinesNow = roomData.me?.completedLines || [];
  const newlyLines = new Set(isSnapshot ? []
    : myLinesNow.filter((l) => !state.prevCompletedLines.has(l)));
  if (newlyCalled.size && roomData.status === 'playing') sounds.marker();
  if (newlyLines.size) sounds.lineSweep();

  const anim = { lettersFrom, turnChanged, lastCalledChanged, newlyCalled, newlyLines };
  if (roomData.status === 'lobby') {
    switchView('lobby');
    updateLobbyUI(roomData);
  } else if (roomData.status === 'playing') {
    switchView('game');
    updateGameUI(roomData, anim);
  } else if (roomData.status === 'gameover') {
    switchView('result');
    renderResultScreen(prevStatus !== 'gameover', anim);
  }

  if (turnChanged && roomData.status === 'playing' && !prefersReducedMotion()) {
    document.getElementById('game-turn-text')?.animate(
      [{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 170, easing: 'cubic-bezier(.22,1,.36,1)' });
  }
  state.prevCalledSet = newCalledSet;
  state.prevCompletedLines = new Set(myLinesNow);
  state.expectSnapshot = false;
  if (state.callPending &&
      (newCalledSet.has(state.pendingCallNumber) || roomData.status !== 'playing' ||
       roomData.currentTurnPlayerId !== roomData.me?.id)) {
    clearCallPending();
  }
  state.prevLineCount = lineCount;
  state.prevTurnPlayerId = roomData.currentTurnPlayerId || null;
  state.prevLastCalledNumber = lastCalledNumber;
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
  if (pendingAction === 'start' && loadingLabelShown) {
    startBtn.textContent = 'Starting…';
    return;
  }
  // Brief readiness cue when START first becomes available.
  if (canStart && !updateLobbyUI._wasCanStart && !prefersReducedMotion()) {
    startBtn.animate([{ transform: 'scale(.97)' }, { transform: 'scale(1.03)', offset: .6 },
      { transform: 'scale(1)' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  updateLobbyUI._wasCanStart = canStart;
  if (!room.opponent) startBtn.textContent = '◌ WAITING FOR PLAYER';
  else if (!room.opponent.connected) startBtn.textContent = 'Reconnecting…';
  else if (!room.me.ready) startBtn.textContent = '◌ COMPLETE YOUR GRID';
  else if (!bothReady) startBtn.textContent = '◌ WAITING FOR ' + room.opponent.name.toUpperCase();
  else startBtn.textContent = state.isOwner ? '▶ START GAME' : '◌ WAITING FOR HOST';
}

function updateGameUI(room, anim = {}) {
  const roomTag = document.getElementById('game-room-code');
  if (roomTag && roomTag.textContent !== room.roomCode) roomTag.textContent = room.roomCode;
  const called = room.calledNumbers || [];
  const tickerNum = document.getElementById('last-called-badge');
  const tickerName = document.getElementById('last-caller-text');
  if (tickerNum && tickerName) {
    if (called.length) {
      const last = String(called[called.length - 1]);
      if (tickerNum.textContent !== last) tickerNum.textContent = last;
      const caller = room.lastCalled ? 'by\u00a0' + room.lastCalled.callerName : '';
      if (tickerName.textContent !== caller &&
          !(room.lastCalled?.callerId === room.me?.id && tickerName.textContent === 'by YOU')) {
        tickerName.textContent = caller;
      }
      if (anim.lastCalledChanged && !prefersReducedMotion()) {
        tickerNum.animate(
          [{ transform: 'scale(.85)' }, { transform: 'scale(1.06)', offset: .6 },
           { transform: 'scale(1)' }],
          { duration: 175, easing: 'cubic-bezier(.2,.8,.2,1)' });
      }
    } else {
      tickerNum.textContent = '—';
      tickerName.textContent = 'Waiting for first turn';
    }
  }
  const bt = document.getElementById('game-board-title');
  if (bt) {
    const title = (room.me?.name || 'Your') + "'s board";
    if (bt.textContent !== title) bt.textContent = title;
  }
  renderGameBoard(anim);
}

// ==========================================================================
// 11. DOM EVENT LISTENERS & BINDINGS
// ==========================================================================
document.addEventListener('DOMContentLoaded', () => {
  applyReducedMotionClass();
  try {
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => {
      if (state.reducedMotionPref === null) applyReducedMotionClass();
      if (window.syncSettingsUI) window.syncSettingsUI();
    });
  } catch (e) {}
  // Home entrance: short fade/rise, interactive immediately.
  if (!prefersReducedMotion()) {
    document.getElementById('screen-home')?.classList.add('view-enter');
    setTimeout(() => document.getElementById('screen-home')?.classList.remove('view-enter'), 320);
  }
  // Every button: light haptic on pointer-down (visual press is CSS
  // :active). Actions still fire through the normal click path, so
  // destructive actions never trigger on pointer-down and nothing
  // can double-fire.
  document.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('button');
    if (btn && !btn.disabled) { sounds.init(); haptic('button'); }
  }, true);
  document.getElementById('rules').onclick = () => {
    sounds.click();
    openMenuDialog(document.getElementById('help'));
  };
  document.getElementById('help-close')?.addEventListener('click', () => {
    sounds.click();
    closeMenuDialog(document.getElementById('help'));
  });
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

  // ---- Main-menu dialogs (nickname / join sheet / settings / help) ----
  let pendingMenuAction = null; // 'create' | 'join' after nickname save
  const openMenuDialog = (dlg) => {
    if (!dlg || dlg.open) return;
    dlg.classList.remove('dialog-closing');
    dlg.showModal();
    if (!prefersReducedMotion()) {
      const sheet = dlg.classList.contains('menu-sheet');
      dlg.animate(sheet
        ? [{ opacity: 0, transform: 'translateY(28px)' },
           { opacity: 1, transform: 'translateY(0)' }]
        : [{ opacity: 0, transform: 'translateY(10px) scale(.98)' },
           { opacity: 1, transform: 'translateY(0) scale(1)' }],
        { duration: sheet ? 230 : 200, easing: 'cubic-bezier(.22,1,.36,1)' });
    }
  };
  const closeMenuDialog = (dlg) => {
    if (!dlg || !dlg.open) return;
    if (prefersReducedMotion()) { dlg.close(); return; }
    dlg.classList.add('dialog-closing');
    setTimeout(() => { dlg.classList.remove('dialog-closing'); if (dlg.open) dlg.close(); }, 140);
  };
  // Backdrop click closes (native Esc already does).
  document.querySelectorAll('#screen-home dialog').forEach((dlg) => {
    dlg.addEventListener('click', (e) => {
      if (e.target !== dlg) return;
      const r = dlg.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right ||
          e.clientY < r.top || e.clientY > r.bottom) closeMenuDialog(dlg);
    });
  });

  const nameInput = document.getElementById('player-name-input');
  const profileName = document.getElementById('profile-name');
  const syncProfile = () => {
    if (profileName) profileName.textContent = state.playerName || 'Player';
  };
  const syncNameCount = () => {
    const nc = document.getElementById('name-count');
    if (nc && nameInput) nc.textContent = Array.from(nameInput.value).length + '/5';
  };
  if (nameInput) {
    nameInput.value = state.playerName;
    syncNameCount();
    nameInput.addEventListener('input', () => {
      const shortName = Array.from(nameInput.value).slice(0, 5).join('');
      if (shortName !== nameInput.value) nameInput.value = shortName;
      syncNameCount();
      const ne = document.getElementById('nickname-error');
      if (ne) ne.style.display = 'none';
    });
  }
  syncProfile();

  const nicknameDialog = document.getElementById('nickname-dialog');
  const openNickname = (action) => {
    pendingMenuAction = action || null;
    if (nameInput) nameInput.value = state.playerName;
    syncNameCount();
    const ne = document.getElementById('nickname-error');
    if (ne) ne.style.display = 'none';
    openMenuDialog(nicknameDialog);
    // Focus after entrance so the keyboard does not fight the animation;
    // on first load this still lands in the field for quick entry.
    setTimeout(() => nameInput?.focus({ preventScroll: true }), prefersReducedMotion() ? 0 : 220);
  };
  document.getElementById('profile-badge')?.addEventListener('click', () => {
    sounds.click();
    openNickname(null);
  });
  document.getElementById('nickname-cancel')?.addEventListener('click', () => {
    sounds.click();
    pendingMenuAction = null;
    closeMenuDialog(nicknameDialog);
  });
  document.getElementById('nickname-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = (nameInput?.value || '').trim();
    if (!v || Array.from(v).length > 5) {
      const ne = document.getElementById('nickname-error');
      if (ne) { ne.textContent = 'Enter a name of 1–5 characters.'; ne.style.display = 'block'; }
      haptic('invalid');
      nameInput?.focus();
      return;
    }
    state.playerName = v;
    localStorage.setItem(STORAGE_KEY_NAME, v);
    syncProfile();
    sounds.click();
    const action = pendingMenuAction;
    pendingMenuAction = null;
    closeMenuDialog(nicknameDialog);
    if (action === 'create') doCreateRoom();
    else if (action === 'join') openJoinSheet();
  });

  const joinDialog = document.getElementById('join-dialog');
  const joinInput = document.getElementById('join-code-input');
  const openJoinSheet = () => {
    const je = document.getElementById('join-error');
    if (je) je.style.display = 'none';
    openMenuDialog(joinDialog);
    setTimeout(() => joinInput?.focus({ preventScroll: true }), prefersReducedMotion() ? 0 : 240);
  };
  document.getElementById('btn-open-join')?.addEventListener('click', () => {
    sounds.init(); sounds.click();
    if (!state.playerName) { openNickname('join'); return; }
    openJoinSheet();
  });
  document.getElementById('join-cancel')?.addEventListener('click', () => {
    sounds.click();
    closeMenuDialog(joinDialog);
  });
  if (joinInput) {
    joinInput.addEventListener('input', () => {
      const clean = joinInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
      if (clean !== joinInput.value) joinInput.value = clean;
      const je = document.getElementById('join-error');
      if (je) je.style.display = 'none';
    });
  }
  const pasteBtn = document.getElementById('btn-paste-code');
  if (pasteBtn) {
    if (!navigator.clipboard?.readText) pasteBtn.hidden = true;
    pasteBtn.addEventListener('click', async () => {
      sounds.click();
      try {
        const text = await navigator.clipboard.readText();
        const match = String(text || '').toUpperCase().match(/[A-Z0-9]{5}/);
        if (!match) throw new Error('no code');
        joinInput.value = match[0];
        joinInput.dispatchEvent(new Event('input'));
        joinInput.focus();
      } catch (err) {
        const je = document.getElementById('join-error');
        if (je) { je.textContent = 'Paste not available — type the code.'; je.style.display = 'block'; }
        joinInput?.focus();
      }
    });
  }

  document.getElementById('menu-settings-btn')?.addEventListener('click', () => {
    sounds.click();
    syncSettingsUI();
    openMenuDialog(document.getElementById('menu-settings-dialog'));
  });
  document.getElementById('menu-settings-close')?.addEventListener('click', () => {
    sounds.click();
    closeMenuDialog(document.getElementById('menu-settings-dialog'));
  });

  // Invite link ?room=CODE: prefill + open join sheet (nickname first
  // if none saved). Session restore takes priority: if a saved session
  // may reconnect into a room, do not pop dialogs over it.
  const urlParams = new URLSearchParams(window.location.search);
  const roomParam = urlParams.get('room');
  const mayRestore = Boolean(state.sessionId && localStorage.getItem(STORAGE_KEY_ROOM));
  if (roomParam && joinInput) {
    joinInput.value = roomParam.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
  }
  if (!mayRestore) {
    if (!state.playerName) openNickname(roomParam ? 'join' : null);
    else if (roomParam) openJoinSheet();
  }

  // Theme toggle (persisted; default from system, applied pre-paint in index.html)
  const themeBtn = document.getElementById('theme-toggle-btn');
  const applyTheme = (theme, persist) => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    if (persist) { try { localStorage.setItem('bingo_theme', theme); } catch (e) {} }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#141824' : '#FFF8E7');
    const lt = document.getElementById('menu-theme-light');
    const dt = document.getElementById('menu-theme-dark');
    if (lt) lt.setAttribute('aria-pressed', String(theme !== 'dark'));
    if (dt) dt.setAttribute('aria-pressed', String(theme === 'dark'));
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
  document.getElementById('menu-theme-light')?.addEventListener('click', () => {
    applyTheme('light', true); sounds.click();
  });
  document.getElementById('menu-theme-dark')?.addEventListener('click', () => {
    applyTheme('dark', true); sounds.click();
  });
  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
      let saved = null;
      try { saved = localStorage.getItem('bingo_theme'); } catch (err) {}
      if (saved !== 'dark' && saved !== 'light') applyTheme(e.matches ? 'dark' : 'light', false);
    });
  } catch (e) {}

  // Settings popover (sound button): Sound / Haptic / Reduced motion.
  // Header keeps exactly two buttons; preferences persist locally.
  const soundBtn = document.getElementById('sound-toggle-btn');
  const settingsPop = document.getElementById('settings-pop');
  window.syncSettingsUI = function syncSettingsUI() {
    if (soundBtn) {
      soundBtn.classList.toggle('muted', !state.soundEnabled);
      soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
      soundBtn.title = state.soundEnabled ? 'Sound on — settings' : 'Sound off — settings';
      soundBtn.setAttribute('aria-label', soundBtn.title);
    }
    const values = { sound: state.soundEnabled, haptic: state.hapticEnabled,
      motion: prefersReducedMotion() };
    document.querySelectorAll('[data-setting]').forEach((el) => {
      el.setAttribute('aria-checked', String(Boolean(values[el.dataset.setting])));
      if (el.dataset.setting === 'haptic' && !hapticsSupported()) el.hidden = true;
    });
  };
  syncSettingsUI();
  if (soundBtn && settingsPop) {
    soundBtn.setAttribute('aria-haspopup', 'true');
    soundBtn.setAttribute('aria-expanded', 'false');
    const closeSettings = () => {
      settingsPop.hidden = true;
      soundBtn.setAttribute('aria-expanded', 'false');
    };
    soundBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = settingsPop.hidden;
      settingsPop.hidden = !opening;
      soundBtn.setAttribute('aria-expanded', String(opening));
      if (opening && !prefersReducedMotion()) {
        settingsPop.animate([{ opacity: 0, transform: 'translateY(-6px) scale(.98)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' }],
          { duration: 170, easing: 'cubic-bezier(.22,1,.36,1)' });
      }
      sounds.click();
    });
    document.addEventListener('click', (e) => {
      if (!settingsPop.hidden && !settingsPop.contains(e.target)) closeSettings();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !settingsPop.hidden) closeSettings();
    });
  }
  document.querySelectorAll('[data-setting]').forEach((row) => {
    row.addEventListener('click', () => {
      const key = row.dataset.setting;
      if (key === 'sound') {
        state.soundEnabled = !state.soundEnabled;
        localStorage.setItem(STORAGE_KEY_SOUND, state.soundEnabled ? 'true' : 'false');
        syncSettingsUI();
        sounds.click(); // audible confirmation when turning sound on
      } else if (key === 'haptic') {
        state.hapticEnabled = !state.hapticEnabled;
        localStorage.setItem(STORAGE_KEY_HAPTIC, state.hapticEnabled ? 'true' : 'false');
        syncSettingsUI();
        if (state.hapticEnabled) haptic('turn');
        sounds.click();
      } else if (key === 'motion') {
        state.reducedMotionPref = !prefersReducedMotion();
        localStorage.setItem(STORAGE_KEY_REDUCED_MOTION, String(state.reducedMotionPref));
        applyReducedMotionClass();
        syncSettingsUI();
        sounds.click();
      }
    });
  });

  // Home: Create / Join (menu). Nickname comes from the profile dialog.
  const validNickname = () => Boolean(state.playerName) &&
    Array.from(state.playerName).length <= 5;

  const doCreateRoom = () => {
    if (pendingAction) return;
    sounds.init();
    if (!validNickname()) { openNickname('create'); return; }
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
  };
  const btnCreate = document.getElementById('btn-create-room');
  if (btnCreate) {
    btnCreate.addEventListener('click', () => {
      sounds.click();
      doCreateRoom();
    });
  }

  const btnJoin = document.getElementById('btn-join-room');
  if (btnJoin && joinInput) {
    const handleJoin = () => {
      if (pendingAction) return;
      sounds.init();
      sounds.click();
      const je = document.getElementById('join-error');
      if (je) { je.textContent = ''; je.style.display = 'none'; }
      if (!validNickname()) { closeMenuDialog(joinDialog); openNickname('join'); return; }
      const code = joinInput.value.trim().toUpperCase();
      if (!code || code.length < 5) {
        if (je) { je.textContent = 'Enter a valid 5-character room code.'; je.style.display = 'block'; }
        showToast('INVALID CODE', 'Please enter a valid 5-character room code.', 'error');
        haptic('invalid');
        joinInput.focus();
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
    document.getElementById('join-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleJoin();
    });
  }

  // Copy Code Button
  const btnCopy = document.getElementById('btn-copy-code');
  if (btnCopy) {
    btnCopy.addEventListener('click', () => {
      sounds.click();
      if (!state.currentRoomCode) return;
      navigator.clipboard.writeText(state.currentRoomCode).then(() => {
        const orig = btnCopy.innerHTML;
        btnCopy.textContent = '✓ COPIED!';
        showToast('COPIED!', `Room code ${state.currentRoomCode} copied to clipboard!`, 'success');
        setTimeout(() => { btnCopy.innerHTML = orig; }, 2000);
      }).catch(() => showToast('COPY FAILED', 'Copy the code manually: ' + state.currentRoomCode, 'error'));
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
  if (btnReset) btnReset.addEventListener('click', () => { sounds.click(); resetSetupGrid(); });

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
      if (btnRematch.disabled) return;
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
        // Loading label only if the wait is noticeable (no flash).
        setTimeout(() => {
          if (btnRematch.disabled && currentView === 'result') {
            btnRematch.classList.add('is-loading');
            btnRematch.textContent = 'Waiting…';
          }
        }, 150);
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
