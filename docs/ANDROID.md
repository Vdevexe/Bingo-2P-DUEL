# Android App Plan

Status: **planned, not started.** `apps/android/` is a placeholder.

## Approach
Use [Capacitor](https://capacitorjs.com/) to wrap the existing web client:
- `apps/web/` is already plain HTML/CSS/JS with no build step, so it becomes
  Capacitor's `webDir` as-is.
- Suggested app id: `com.vdevexe.bingo2pduel`, name: **Bingo 2P Duel**.

## The one hard requirement: a hosted server
This is a realtime 2-player game. The Android app contains no game server;
it must connect to a publicly hosted instance of `server/` over `wss://`
(HTTPS host required, e.g. Render or similar).

Work needed before wrapping:
1. Deploy `server/` to a public HTTPS host and verify Socket.IO `wss://`.
2. Add a configurable server URL to the web client (`apps/web/app.js`
   currently connects same-origin). Web keeps same-origin by default;
   Android build points at the production URL. Never hardcode a LAN IP.
3. Handle cold-start latency in-app (free-tier hosts sleep) — the web
   client's "waking up server" indicator pattern can be reused.

## Native behaviour to add
- **Back button:** confirm before leaving a room / surrendering mid-game;
  otherwise navigate back instead of exiting abruptly.
- **Splash screen + icon:** generate from the existing favicon/logo art;
  adaptive icon foreground/background.
- **Haptics:** use Capacitor Haptics plugin (web `navigator.vibrate`
  fallback already exists); respect the in-game sound/vibration toggle.
- **Safe areas / status bar:** theme colour matching the cream background,
  notch-safe padding.
- **Session restore:** session token storage must survive app restart
  (web storage inside Capacitor does; verify on device).
- **Keep-awake / lifecycle:** reconnect cleanly after backgrounding;
  server already holds rooms for a disconnect grace period.

## Offline note
There is no offline mode: without the server there is no opponent and no
game. The app should show a clear "connecting / no connection" state
instead of a dead board.

## Build & Play Store checklist (later)
- [ ] Capacitor init + `cap add android`, debug APK on a real phone
- [ ] Release signing keystore (back it up — losing it blocks updates)
- [ ] Version code/name scheme, `targetSdk` per current Play requirements
- [ ] Privacy policy URL (multiplayer + nicknames; no accounts/ads yet)
- [ ] Store listing: icon, feature graphic, screenshots, description
- [ ] Data safety form, content rating questionnaire
- [ ] Internal testing track before production rollout
- [ ] Google Play developer account (one-time fee — flag before paying)
