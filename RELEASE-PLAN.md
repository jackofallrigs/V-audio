# RELEASE-PLAN — Distributing "V audio / youtube-storm"

**App profile:** Electron desktop app (Windows) + Android app (Kotlin/Compose) that plays YouTube Music by driving the real `music.youtube.com` web app inside a WebView/Electron engine and scraping its DOM. Sign-in works by importing the user's own Google session cookies from their browser (because Google blocks embedded/WebView sign-in). No official YouTube API is used.

**The question:** can it be launched "officially" (Play Store etc.), where are the loopholes, and how do we work on them?

**Honest headline:** the current app, as designed, cannot pass a Google Play review and using it at scale carries real account-ban and IP risk. There are legitimate, risk-managed paths that get you a working "official-ish" distribution (GitHub Releases, direct download, a clean Play-compliant build). "Loopholes" below are framed strictly as risk-reduction options, not ways to trick Google.

---

## 1. Google Play Store reality for this kind of app

### 1.1 Which policies apply

| Policy | What it says | How this app hits it |
|---|---|---|
| **Spam / Minimal functionality** (Device and Network Abuse + "minimum functionality" clauses in the Developer Content Policy, https://play.google.com/about/developer-content-policy.html) | Apps must offer meaningful, unique functionality; thin wrappers around a website or an existing service are rejected. Play explicitly rejects apps that just load a third-party site/app in a WebView with little native value. | A WebView pointed at `music.youtube.com` with DOM scraping is the textbook case: the functionality belongs to YouTube, not to you. Reviewers reproduce the app in minutes. |
| **Impersonation / IP** | You must not imply affiliation with or official status of a third party, and must not distribute apps that infringe third-party IP or facilitate circumvention of another service. | The app presents YouTube Music content through an unofficial engine; naming/branding near "YouTube" makes it worse. |
| **YouTube Terms of Service** (https://www.youtube.com/t/terms) | Users may only use the Service "as expressly authorized." Prohibited: (1) accessing/reproducing/downloading/distributing any part of the Service or Content except as expressly authorized; (2) circumventing or interfering with any part of the Service, including features that limit use; (3) **accessing the Service using any automated means (robots, scrapers) except public search engines per robots.txt or with YouTube's written permission**; (9) listening to Content other than for personal, non-commercial use. | Driving `music.youtube.com` in a WebView and scraping the DOM is automated access + interference with a service feature (embedded sign-in is deliberately blocked). Cookie import to bypass that block is circumvention. This is a breach of YouTube's ToS regardless of where the app is distributed. |
| **YouTube API Services Developer Policies** (https://developers.google.com/youtube/terms/developer-policies) | API clients must not collect or store YouTube login credentials, must not scrape, must not use unapproved access methods. (This app doesn't use the API at all — which is exactly why none of these protections/permissions apply to it.) | Confirms that the cookie-import + scraping design is outside everything YouTube permits. |

### 1.2 Are unofficial YouTube clients allowed on Play at all?

No meaningful precedent says yes:

- **NewPipe** (the best-known open YouTube front-end) distributes only via its own site/F-Droid/IzzyOnDroid and has never been on Play; it would be rejected under the same wrapper/ToS rules. See https://newpipe.net/ and https://github.com/TeamNewPipe/NewPipe.
- **Unofficial YouTube Music clients** (InnerTune/OuterTune lineage, e.g. InterTune — https://github.com/ItzSkyeYT/InterTune) all distribute via GitHub/APKMirror/IzzyOnDroid, never Play. Their existence is tolerated by YouTube in practice for personal use, but "tolerated on GitHub" ≠ "allowed on Play."
- Play review has repeatedly removed "YouTube video downloader/player" and music-wrapper apps; the pattern of takedowns for downloader/wrapper apps is long-standing. Expect a rejection citing minimal functionality / IP, and a possible strike pattern against the developer account if resubmitted unchanged.

### 1.3 New personal developer account requirements (2023→2026)

- **Fee:** US$25 one-time registration (still current).
- **Closed-testing gate** (https://support.google.com/googleplay/android-developer/answer/14151465): personal accounts created **after Nov 13, 2023** must run a **closed test with at least 12 testers continuously opted in for 14 days** before applying for production access. (The original Nov 2023 policy required 20 testers; Google later lowered it to 12. Community reference: https://support.google.com/googleplay/android-developer/community-guide/255621488.)
- **Identity verification** is required for new developers (name/address/ID checks), plus a verified email/phone as publisher contact.
- **AAB requirement:** new apps and updates must be Android App Bundles (`.aab`), not APKs.
- **Privacy policy URL** is mandatory in the store listing, and the **Data safety form** must be completed for every app.
- **Target API level:** as of **Aug 31, 2025**, new apps/updates must target **API 35 (Android 15)**; from **Aug 31, 2026**, **API 36 (Android 16)** (https://support.google.com/googleplay/android-developer/answer/11926878, https://developer.android.com/google/play/requirements/target-sdk).
- **Unlisted distribution is not an escape hatch for new accounts:** unlisted releases are capped per-developer and, for accounts subject to the testing policy, you must complete the closed-testing gate before production **or unlisted** distribution (same help page as above). So "publish unlisted to stay hidden" does not work for a 2023+ personal account.

### 1.4 Account-ban risk from the engine itself

- YouTube's ToS reserve the right to suspend/terminate Google accounts for material or repeated breach (https://www.youtube.com/t/terms — "Account Suspension & Termination"). Cookie-import + WebView automation is detectable server-side (odd traffic patterns, missing client hints, embedded-context anomalies).
- The realistic worst case for **personal use**: YouTube serves captchas/blocks, the engine silently breaks whenever YouTube changes its DOM (this happens constantly — that's why InnerTune-family projects have short release cycles), or in a bad case a Google account gets flagged. For **distribution to others**, you additionally ship a tool whose primary function is circumventing Google's access controls, which raises both legal exposure (DMCA §1201-style anti-circumvention arguments exist in some jurisdictions) and the chance that Google acts against the developer account and any Google APIs it uses.
- Importing the user's cookies also means your app handles Google session credentials — a security and trust liability even if the user consents.

---

## 2. Alternative "official-ish" channels

| Channel | Verdict for this app |
|---|---|
| **Google Play (as-is)** | ❌ Will be rejected (minimal functionality / wrapper / IP). Resubmitting unchanged risks account strikes. See §3 for the only variant that can pass. |
| **GitHub Releases + direct APK download** | ✅ The standard channel for this app class (NewPipe, InnerTune, InterTune all do this). Zero review, zero store risk. Users sideload: enable "Install unknown apps", download APK, install. Desktop: download installer from Releases. Add checksums + a signing key so users can verify. This is your realistic "official" front door. |
| **F-Droid (main repo)** | ❌ Effectively rejected. F-Droid requires 100% FLOSS with buildable-from-source, forbids proprietary dependencies (Play Services etc.), requires the app to "provide native features and enhancements when it wraps a website" and "unique value", and forbids apps that infringe third-party rights (https://f-droid.org/docs/Inclusion_Policy/, https://f-droid.org/docs/Anti-Features/). A YouTube-DOM-scraping WebView wrapper fails the wrapper-value test and the ToS/IP test. A **custom F-Droid-compatible repo** (or IzzyOnDroid) hosting your APK is possible and common for these apps, though. |
| **Amazon Appstore** | ⚠️ Possible but pointless: free developer account, lighter review than Play, but mainly reaches Fire tablets/Fire TV. Your audience is normal Android phones. Keep as optional extra. |
| **Samsung Galaxy Store** | ⚠️ Same story: Samsung Seller portal is free, review is lighter than Google's, but it only helps Samsung users and a YouTube wrapper would still raise review questions. Not worth it for a personal app. |
| **iOS** | ❌ Not viable: wrapping YouTube Music would be rejected under App Store guidelines (minimum functionality 4.2, IP/legality 5.x), and sideloading (AltStore/Sidely) is a whole extra project. Skip unless priorities change. |
| **PWA** | ✅ Zero-store option, two variants: (a) just tell users to install **YouTube Music's own PWA** (music.youtube.com → browser menu → Install app) — 100% ToS-clean; (b) build your own installable PWA — but if it embeds/iframes YouTube Music it inherits the same ToS problems and Google blocks iframe embedding of the music app, so a custom PWA only makes sense as a **local/library player UI** (see §3). |

---

## 3. "Loopholes" — legitimate, risk-labeled mitigations

### A. Keep it personal, distribute only off-store — Risk: Low (ToS), Low (store)
Distribute via **GitHub Releases only**; never put the YouTube engine build on any store. Play/F-Droid never see it. Remaining risk: YouTube ToS breach via the engine itself (personal use, detectable, engine breaks periodically). This is what every comparable project does.

### B. Two-flavor build strategy — the real "loophole" — Risk: Low
Split the codebase into:
1. **"V audio Core" (store build):** a fully clean local music player — plays the user's **own local audio files**, or uses sources with clear rights (e.g. own library, CC-licensed archives, or a licensed catalog API like the **Jamendo/Audius** free-music APIs). No cookie import, no scraping, no YouTube. This build can pass Play review under minimal-functionality rules because it has genuine native functionality (offline library, playlists, EQ, Android Auto, etc.). It's also F-Droid-eligible if fully FLOSS.
2. **"V audio YouTube engine" (sideload build):** today's app, distributed only via GitHub Releases to people who opt in knowingly.
This is the only architecture where you get a legitimate Play presence *and* keep the feature.

### C. Use official YouTube surfaces where they exist — Risk: Minimal
- **Official YouTube Music PWA** (music.youtube.com install) for streaming/subscription playback.
- **Official YouTube Data API v3 + IFrame Player API** for *metadata + embedded playback only*: the IFrame API officially allows embedding a video and basic programmatic control (play/pause/seek/volume/playlists) inside a page you own, with ads and YouTube chrome intact (https://developers.google.com/youtube/iframe_api_reference). It does **not** allow: background/audio-only playback, downloading, hiding the player, removing ads/branding, custom UI over the controls, or driving music.youtube.com. So it cannot replace your engine — but it can legally power a "search + preview" feature in a store build.
- **YouTube Music Premium** subscription + official app/PWA = the ToS-clean way for the user to get ad-free background listening; your app should not try to replace that.

### D. What would make a Play review actually pass
- No cookie import, no DOM scraping, no WebView of a third-party service.
- Content from: the user's own files, user-provided URLs to *licensed* sources they own, or APIs with redistribution rights.
- Real native functionality beyond a browser shell.
- Honest listing: no "YouTube" in name/description/icons; data-safety form accurate; privacy policy URL live.

### E. Things that are **not** loopholes (do not do)
- Re-submitting the wrapper to Play with different branding hoping review misses it → strike risk, account risk.
- Fake "12 tester" rings to game the closed-testing gate → violates Play testing policy, account termination risk.
- Shipping the cookie importer in a store build → IP/credentials handling; also violates YouTube API policies' credential rules if any Google API is used.
- Public "download YouTube audio" features → clear copyright + ToS violation beyond the personal-use gray zone.

---

## 4. Recommendation matrix

| Channel | Effort | Approval chance (as-is app) | Approval chance (clean Core build) | Ongoing risk | User install steps |
|---|---|---|---|---|---|
| **Play Store — YouTube engine build** | High (14-day test + review cycles) | ~0% | n/a | Account strikes, ban, engine breaks | — |
| **Play Store — clean local-player build** | Medium (AAB, data safety, testing gate) | n/a | High (if genuinely functional & original) | Low; store policy drift only | Standard Play install |
| **GitHub Releases (APK + Windows installer)** | Low | n/a (no review) | n/a | ToS risk stays with user's personal use; engine breaks when YouTube changes | Enable unknown apps → download APK → install; download .exe from Releases |
| **F-Droid main repo** | Medium (FLOSS compliance, build infra) | Very low | Medium (if fully FLOSS + native value) | Low | Add repo → install |
| **IzzyOnDroid / custom repo** | Low-Medium | n/a | n/a | Same as GitHub | Add repo URL in F-Droid client → install |
| **Amazon Appstore / Galaxy Store** | Medium | Low-medium | Medium | Low | Store install |
| **PWA (official YouTube Music)** | Zero | n/a | n/a | None | Open music.youtube.com → Install app |
| **iOS** | High | ~0% | Low | — | — |

**Recommended play:** GitHub Releases as the primary channel now (option A), invest in the two-flavor split (option B) if/when you want a store presence, and point streaming fans to the official PWA (option C).

---

## 5. Technical checklist for a (clean) Play release

- [x] **Keystore plumbing:** `android/app/build.gradle` already reads an optional `android/keystore.properties` + `android/wpaudio-release.jks`, falling back to unsigned when absent. **Remaining action:** generate the keystore once, back it up, never commit it.
- [x] **applicationId:** `com.wpaudio` — clean, no trademark strings. Keep it; fixed forever once published.
- [ ] **Versioning:** currently `versionCode 10` / `versionName "2.0"` — bump `versionCode` for every future upload.
- [ ] **Target SDK:** currently compileSdk/targetSdk **34**. Play requires **API 35 now, API 36 from 2026-08-31**. Bump deliberately with a real phone in hand: targetSdk 35 forces edge-to-edge on Android 15+ and can shift the UI — verify insets before shipping.
- [x] **Bundle:** ship `.aab` — pipeline proven: `gradlew bundleRelease` builds a clean unsigned AAB (R8 + shrinkResources pass, ~3.2 MB) without a keystore.
- [ ] **Privacy policy:** PRIVACY.md drafted at workspace root (2026-12-19) - fill in the contact, publish (GitHub Pages is fine), link in the store listing.
- [ ] **Data safety form:** declare every data type collected/shared; for a local player it should be "no data collected" — keep it true.
- [ ] **Content rating questionnaire (IARC):** answer honestly; a local player is usually Everyone.
- [ ] **Assets:** 512px icon, feature graphic (1024×500), screenshots (min 2, phone), promo graphic optional.
- [ ] **Closed testing:** 12 opted-in testers × 14 continuous days before production access (personal accounts created after Nov 13, 2023).
- [ ] **Identity verification + $25 fee** done on the developer account before first publish.
- [ ] **App name/description:** no YouTube/Google marks; state clearly what it does.
- [ ] **Desktop (Electron):** no store needed; sign the Windows installer if you want to reduce SmartScreen warnings (EV/OV code-signing cert), publish via GitHub Releases with SHA-256 checksums.

---

## Sources

- YouTube Terms of Service (permissions/restrictions, account suspension): https://www.youtube.com/t/terms
- YouTube API Services Developer Policies: https://developers.google.com/youtube/terms/developer-policies
- YouTube IFrame Player API reference (what embedding officially allows): https://developers.google.com/youtube/iframe_api_reference
- Play: app testing requirements for new personal accounts (12 testers / 14 days): https://support.google.com/googleplay/android-developer/answer/14151465
- Play: 12-testers community guide: https://support.google.com/googleplay/android-developer/community-guide/255621488
- Play: target API level requirements (API 35 → 36 deadlines): https://support.google.com/googleplay/android-developer/answer/11926878 and https://developer.android.com/google/play/requirements/target-sdk
- Play policies hub: https://developer.android.com/distribute/play-policies ; Developer Content Policy: https://play.google.com/about/developer-content-policy.html
- WebView-wrapper rejection guidance (practitioner view): https://nativeappai.com/blog/webview-app-rejected-play-store
- F-Droid Inclusion Policy (FLOSS, wrapper-value, IP rules): https://f-droid.org/docs/Inclusion_Policy/ ; Anti-Features: https://f-droid.org/docs/Anti-Features/
- NewPipe (distribution model for unofficial YouTube clients): https://newpipe.net/ , https://github.com/TeamNewPipe/NewPipe
- Example InnerTune-lineage client (GitHub-only distribution): https://github.com/ItzSkyeYT/InterTune

*Report generated 2026-12-19. Policies change; re-verify Play help-center pages before submitting.*