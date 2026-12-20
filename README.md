# V audio

A local YouTube Music player with a custom neon-glass UI, built as three pieces that
work together:

| Piece | Folder | What it is |
| --- | --- | --- |
| PC app | `youtube-storm/` | Electron desktop app. A hidden WebView runs music.youtube.com while a custom Compose-style glass UI (built in the renderer) drives playback, library, playlists and queue. |
| Phone app | `android/` | Android app (minSdk 24). Same idea: a hidden 1x1 WebView engine plus a native Jetpack Compose neon-glass UI. Playback, library, shuffle/repeat, local tracks. |
| Wireless hub | `pc_host/` | Python server that runs next to the PC app. Streams the PC's playback audio to phones on the LAN and relays remote commands (play/pause/shuffle/repeat) back. Dashboard on `:8765`, control on `:9100`. Can be started/stopped from the PC app's settings. |

## Features

- YouTube Music playback driven through a real web engine — no scraping client, no API key
- Library, playlists, queue, search, "listen again" history
- Now-playing card with shuffle and repeat, mirrored between phone and PC in wireless mode
- Wireless mode: phone becomes a remote + audio streamer for the PC app
- Local mode: play local audio files from the phone
- Neon-glass UI throughout, custom backgrounds, no stock widget look

## Signing in

Google refuses sign-in inside embedded browsers ("this browser or app may not be
secure"), so neither app shows a working Google login page. Instead the apps borrow
the session from a browser you control:

- **PC:** `scripts/import-login.js` reads the cookie jar of your installed browser
  (Brave/Chrome/Edge) and injects it into the app's session. Wired to a tray item and
  a settings button; runs automatically at startup.
- **Phone:** *Settings → Import session from PC* pulls the session straight from
  the wireless hub — the host runs the same importer against this PC's browsers
  and the V app's profile. The app injects the cookies into its WebView and
  reloads. A manually dropped `session.json` still works as a fallback; set
  `session_export: false` in `host_settings.json` to switch the pull off.

Only ever import cookies from browsers you own. The importer reads your local cookie
database; nothing is uploaded anywhere.

## Building

**PC app** (Node 18+):

```
cd youtube-storm
npm install
npm run build     # tsc + asset copy; output in dist/
```

**Phone app** (Android SDK 34, Gradle wrapper included):

```
cd android
.\gradlew.bat assembleDebug      # APK in app/build/outputs/apk/debug/
```

**Wireless hub:** ships inside the PC app's resources, or run standalone:

```
python pc_host/pc_host.py
```

The hub is configured from the PC app: *Settings → Wireless Hub → Start*.

## Docs

- `PRIVACY.md` — what the apps store and send (spoiler: nothing leaves your devices)
- `RELEASE-PLAN.md` — distribution notes, including why the Play Store is not a
  realistic channel for this app class and where releases should go instead

## Disclaimer

Personal project, not affiliated with Google or YouTube. YouTube Music content is
served by YouTube to your own session; review `RELEASE-PLAN.md` for the terms-of-service
and platform-policy considerations before distributing builds.