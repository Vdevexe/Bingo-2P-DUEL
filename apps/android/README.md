# Android App (planned, not yet created)

This folder is a placeholder for the future Android app. There is no Android
project here yet — do not expect it to build.

## Approach: Capacitor
Wrap the existing web client in [Capacitor](https://capacitorjs.com/):
- `apps/web/` becomes Capacitor's `webDir` (it is already plain HTML/CSS/JS,
  no build step).
- Suggested app id: `com.vdevexe.bingo2pduel`
- Suggested app name: **Bingo 2P Duel**

## Critical requirement: hosted game server
Bingo is realtime multiplayer. The Android app is only a client — it must
connect over `wss://` to a hosted instance of `server/` (e.g. Render).
The web client currently connects same-origin, so before wrapping we must
add a configurable server URL (build-time config in the web client) and
point the app at the production server. See `docs/ANDROID.md`.

## Steps to initialise later
1. Deploy `server/` to a public HTTPS host; confirm `wss://` works.
2. Add server-URL config to `apps/web/app.js` (web keeps same-origin default).
3. `npm i @capacitor/core @capacitor/cli`, `npx cap init`, set `webDir: apps/web`.
4. `npx cap add android` (generates the project in this folder).
5. Icons, splash, back-button handling, signing — see `docs/ANDROID.md`.
