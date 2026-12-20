# Privacy Policy — V audio

*Template drafted 2026-12-19. Fill in the contact address before publishing.
This file is written to be honest for both build flavors; delete the sections
that do not apply to the build you publish.*

**Effective date:** ____-__-__
**Developer:** [your name / handle]
**Contact:** [email or repo issue URL]

## Summary

V audio is a music player. It does not collect, transmit, sell, or share any
personal data from you. All playback state, playlists you build, and imported
session material stay on your own device (or, in the desktop/wireless setup, on
your own PC).

## What the app stores, and where

| Data | Where it lives | Leaves your device? |
|---|---|---|
| Playback state, volume, EQ, theme, UI preferences | Local app storage (DataStore / settings file) on your device | No |
| "Listen again" history (track titles + cover art snapshots) | Local app storage on your device | No |
| Your Google/YouTube session cookies (**sideload build only**, imported from your own browser at your request) | Local app storage on your device / your own PC | Only back to Google/YouTube's own servers as part of normal playback traffic |
| Local audio files you point the app at | Stay in their original folders | No |

## Network traffic

The app connects directly to the servers it plays content from (for the
YouTube-engine build: `music.youtube.com` and Google's media/cookie
endpoints). These connections are made by the app on your device; there is no
intermediate server operated by the developer. Standard HTTPS requests carry
the usual metadata (IP address, user agent) that any web request carries.

## What the developer collects

Nothing. There is no analytics, no advertising SDK, no crash reporting, no
account system, and no telemetry of any kind in this app.

## Third parties

- **Google / YouTube** — content and session providers. Their own policies
  govern what they see when you play content: https://policies.google.com/privacy
- No other third parties receive any data from this app.

## Children

The app does not knowingly collect information from anyone, including children.

## Changes

Any change to this policy will be published at this same URL with a new
effective date.

## Data safety form (Play Console) guidance

For the clean local-player build: "No data collected" / "Data is not shared" /
"Data is encrypted in transit" (HTTPS to content servers only). For the
sideload build, answer honestly about Google-session cookies being stored
locally — they never leave the user's devices except to Google itself.