# V audio — Migration, Verification & Stress-Test Checklist (Phase 7)

Release gate for the refactored wireless-audio pipeline (protocol **v2**). It covers
migration off v1, functional verification of every hardened component, and the
stress-test procedure to run before tagging a release.

Companion docs: **`PROTOCOL.md`** (the wire/control contract), **`RELEASE-PLAN.md`**
(distribution channels + Play-Store reality), **`AUDIO-AUDIT.md`** (the v1 root
causes that v2 fixes).

## How to use this

- Run on the real machine with the PC host up and ≥1 Android phone on the **same
  LAN/Wi-Fi**. Work top-to-bottom; tick each box; note failures in §7.
- Host-side ports: dashboard `http://127.0.0.1:8765`, control TCP `9100`,
  discovery UDP `5200`, stream UDP → phone `listen_port` (default `9600`).
- Phone-side checks use `adb logcat` filtered to `com.wpaudio` (USB or wireless adb).
- The shipped probes `pc_host/selftest.py` and `pc_host/lantest.py` speak **v1**
  (`{"hello":…}`). They prove basic discovery/handshake/ping and v1 fallback —
  they do **not** exercise the v2 pipeline. Use the v2-specific steps below for that.
- **pps note:** the old destructive-delta-counter bug (rapid `/api/status` polling
  under-reporting pps) is fixed — `status()` is now a pure read and telemetry
  solely owns the rate computation (d6ba44c). Live check 2026-12-20: five rapid
  polls of the running host all reported a stable 100.0 pps at frame_ms=10.

---

## 0. Pre-flight / baseline health

- [ ] Host starts clean (no traceback in `host_err.log`); dashboard `:8765` loads.
- [ ] `/api/status` shows `capture_error` empty and `device` = the intended
      loopback (e.g. `CABLE Input (VB-Audio Virtual Cable)`).
- [ ] Host log line: `host started: ip=… stream=… control=9100 discovery=5200`.
- [ ] Phone connects: dashboard "connected" pill lights; `client_addr` = phone IP.
- [ ] Steady-state telemetry: host `hb` pps ≈ 50.0 (20 ms frames) or 100.0 (10 ms);
      bitrate ≈ sample_rate × 2 ch × 2 B ≈ 192 kB/s (1.54 Mbps) at 48 kHz — this is
      independent of frame size; frame_ms only changes packets-per-second, not the bit
      rate. Per-frame payload = rate × frame_ms/1000 × 4 B (20 ms @ 48 kHz = 3840 B).
- [ ] Phone `phb`: `buf_fill_ms` near target (~60), `loss_pct` ≈ 0, `drift_ppm`
      small, `rtt_ms` sane for Wi-Fi.

---

## 1. Migration (v1 → v2)

### 1.1 Protocol
- [ ] A v2 phone ↔ v2 host negotiates via `v2_hello`/`v2_ack` (host log shows the
      v2 handshake; phone log shows `negotiated` rate/frame_ms).
- [ ] Media datagrams begin with magic `0x56` + version `0x02` (phone `StreamFrame`
      accepts them; anything else is counted corrupt, not played).
- [ ] **v1 fallback:** run `selftest.py` (sends a v1 `hello`) against the v2 host →
      expect an ack + pong (degraded path stays alive).
- [ ] v2 phone ↔ v1 host (if an old host is available): phone times out after 1.5 s,
      retries a v1 `hello`, logs "host is v1". Otherwise mark N/A.
- [ ] Forward-compat: a control probe with extra unknown keys does not crash the host.

### 1.2 Settings
- [ ] Migration marker `host_settings.json.v2migrated` exists next to the settings
      file (written on first v2 start).
- [ ] A legacy settings file **without** `device_name` still loads (defaults to `""`;
      host resolves by `device_index`/default). No crash, no silent wrong device.
- [ ] `send_when_idle` migration honours the marker (a user who re-enables it is not
      silently flipped back on every start).
- [ ] New `device_name` **persists across a restart** (set via dashboard → restart →
      still selected).

### 1.3 Device selection (name-first resolution)
- [ ] With `device_name` set, the host captures **that** device by name even after a
      Windows index reshuffle (see §5c).
- [ ] With `device_name` stale/missing, the host falls back to `device_index`, then to
      the default loopback — never crashes; a clear note appears in the host log.
- [ ] Dashboard picker round-trips the **name**: choose a device → Save → reload →
      the choice persists (options now carry the name; index is a fallback hint).

---

## 2. Protocol conformance

### 2.1 Handshake & negotiation
- [ ] `v2_hello` carries `proto:2`, `device`, `listen_port`, `caps` (rates/codecs/
      frame_ms), `recv_buf_bytes`.
- [ ] `v2_ack` carries `negotiated` {sample_rate, channels, bit_depth, codec,
      frame_ms, buffer_target_ms}, `session_id`, `host_us`, `settings_digest`.
- [ ] Negotiation picks the highest common rate; on a rate mismatch the phone
      **rebuilds its output chain** from `negotiated` (audit B4 fix) — no skips.
- [ ] `resume`: a reconnecting phone sends `resume.session_id`; host returns
      `resume_ok` true (phone keeps buffer) / false (phone clears buffer) correctly.

### 2.2 Control message set
- [ ] `time_sync`/`time_sync_reply`: 5× at start, then every 30 s; phone keeps the
      min-RTT offset.
- [ ] `volume`: host→phone scalar 0.0–1.0 with `ramp_ms:15`; gain is **never** baked
      into the payload (bit-perfect). Verify: change host gain → phone scalar moves,
      payload bytes unchanged.
- [ ] `mute`: applied as scalar 0 with a 15 ms ramp, not payload zeros.
- [ ] `hb` / `phb` at 1 Hz both directions with the documented fields.
- [ ] `ping`/`pong` every 2 s for RTT.
- [ ] `stream_event` fires on `capture_restarted`/`device_changed`/`rate_changed`/
      `gain_removed`; phone rebuilds buffer on rate/frame change and clears PLC state
      on `capture_restarted`.
- [ ] `cfg_push` on a host settings change → phone replies `cfg_ack`.
- [ ] `track` / `vstate` now-playing relay still works (v1 semantics).
- [ ] `transport` / `cmd` phone→host navigation still works.

### 2.3 Liveness contract
- [ ] Each side declares the peer dead after **2.5× the heartbeat interval** with no
      heartbeat *and* no pong (~5 s).
- [ ] On death: phone fades out (30 ms), enters reconnect backoff (1, 2, 4, 8, 15 s
      cap) when `auto_reconnect` is on, and shows "reconnecting"; host expires
      `client_addr` and stops unicasting.
- [ ] Verify by killing the phone app / dropping Wi-Fi: host detects within ~5 s and
      the phone recovers when the link returns.

---

## 3. Capture robustness (PC host)

- [ ] WASAPI loopback capture opens on the resolved device (name-first);
      `capture_error` stays empty.
- [ ] **Rate-snap:** if the device's default rate ≠ `cfg.sample_rate`, the host
      detects it, switches `cfg.sample_rate`, persists, and restarts capture — with a
      clear log line, never a silent kill.
- [ ] Single gain authority: `host_gain_db` is applied once on the PC before send;
      the phone never re-applies it to the payload.
- [ ] `seq` increments once per frame **even while idle-muted** (silence frames are
      real frames) → a seq gap always means network loss.
- [ ] `ts_us` is stamped at capture, before gain/encoding/queueing.

---

## 4. Phone receive chain (Android)

- [ ] Reorder window holds up to 2 frames keyed by `seq` and emits in order.
- [ ] **PLC:** a seq gap of N emits N concealed frames (previous payload repeated with
      a 5 ms raised-cosine fade at both edges) — audible continuity, no clicks;
      flag bit0 set so telemetry distinguishes PLC from host silence.
- [ ] **Adaptive jitter buffer:** target = clamp(2 × jitter-peak + 2 × frame_ms, 40,
      400) — jitter-peak is a slow-decaying running max (a p95-ish proxy); servoed
      **only** by the resampler ratio, never by dropping frames. The v1 8×-trim
      and 500 ms starvation re-prime are gone.
- [ ] **Drift compensation:** resampler ratio constrained to 0.995–1.005, driven by a
      PI loop on buffer-level error (~5 s time constant, 0.02 %/s slew). No
      `setPlaybackParams` speed hacks, no ±1 % wobble.
- [ ] Gain: one float scalar with a 15 ms linear ramp on every change; no hard-clip
      surprise.
- [ ] A dedicated max-priority playback thread writes to an Oboe/AAudio low-latency
      track; rx/control threads never touch AudioTrack.
- [ ] `phb` reports `buf_fill_ms`, `jitter_p95_ms`, `loss_pct`, `drift_ppm`.

---

## 5. Stress-test procedure

Run each long enough to be meaningful; record pass/fail + observations in §7.

### 5a. Wi-Fi instability / packet loss
- [ ] Induce loss (router QoS, interference, distance, or a traffic shaper). Verify:
      PLC fills gaps (continuity), `loss_pct` rises then recovers, no stall/crash.
- [ ] Burst loss (a few hundred ms): the jitter buffer absorbs it, the resampler
      servos, and recovery happens without a re-prime glitch.

### 5b. Reconnect / lifecycle
- [ ] Phone app backgrounded/killed mid-stream → host detects (~5 s); on resume the
      phone reconnects (backoff) and either resumes (`resume_ok:true`) or clears the
      buffer (`resume_ok:false`).
- [ ] Host restart mid-stream → phone reconnects, re-negotiates, resumes playback.
- [ ] Phone screen-off/sleep → playback survives or re-primes cleanly; no zombie stream.
- [ ] Network flap (Wi-Fi off/on ×10): backoff caps at 15 s; no socket/thread/fd leak
      (check process handle + thread counts after).

### 5c. Device-graph changes (the index-reshuffle case)
- [ ] Unplug/replug a USB audio device or toggle one → Windows re-enumerates and
      indices shift. With name-based resolution the host keeps the **right** device
      (or falls back cleanly); the status `device` name is still correct.
- [ ] Change the default output device mid-stream → host stays sane (keeps the named
      device or falls back with a note).
- [ ] Rename the capture device → name match misses, host falls back to index/default
      with a clear note (never a silent wrong device, never a crash).

### 5d. Sample-rate / format changes while streaming
- [ ] Change host `sample_rate` (44100 ↔ 48000) via dashboard while connected →
      `stream_event: rate_changed` → phone rebuilds → continuous, correct-pitch audio.
- [ ] Change `frame_ms` (5/10/20) → phone rebuilds; no drift accumulation.
- [ ] Change `host_gain_db` mid-stream → ramp applied, no click.

### 5e. Long soak
- [ ] ≥2 h continuous stream: no memory growth (host **and** phone), no buffer creep,
      no fd/thread leak, `seq`/`ts_us` monotonic, loss ≈ 0 on a stable LAN.
- [ ] Watch host CPU (capture + UDP send should be modest) and confirm the phone
      playback thread keeps its priority.

### 5f. Instances & clients
- [ ] **Single-instance guard:** a second host refuses to start (instance-lock port
      busy) with a clear message — no double capture, no port fight.
      Verified live 2026-12-20: a second host exited at once with "cannot start:
      another V audio host is already running (instance lock port 47931 busy)";
      the running host was unaffected.
- [ ] If/when multiple phones are supported: verify unicast routing and track-client
      pairs never cross streams. (Today's model is effectively single-client; note it.)

---

## 6. Release-readiness gates (Phase 6 tie-in)

- [ ] **Single instance:** pc_host lock works (§5f); confirm Electron + Android
      single-task behaviour too.
- [ ] **Tray / background:** there is **no system-tray icon** today. `wpaudio_launcher.py`
      is the PC control surface: a double-click launcher that runs the host as a hidden
      background process and shows a widget window (Start / Open Dashboard / Stop). Decide
      whether a true minimise-to-tray icon is wanted (would add pystray/pywin32).
- [x] **Discovery:** broadcast (5200) works. **mDNS `_wpaudio._tcp` + QR pairing
      (PROTOCOL §6) implemented and live-verified 2026-12-21:** host advertises
      (d043080), the phone browses while settings are open and accepts
      `wpaudio://pair` QR intents (1000335), the dashboard shows a pairing QR
      with a copy button. The OnePlus CPH2573 (Android 17) listed the host under
      Found on the network, the deep link resolved to MainActivity, and the phone
      reconnected on proto 2 at 100 pps. The first live run exposed a crash
      (discoverServices protocol argument), fixed in afc7d4d — see §7.
- [ ] **Play-Store compliance:** see `RELEASE-PLAN.md` §5. **Strategic constraint:** the
      YouTube-engine build cannot pass Play review (WebView wrapper + cookie import +
      ToS). Channel decided 2026-12-20: **GitHub Releases first**; a clean Play
      "Core" build stays a later option — no Play-asset investment until then.
- [ ] **Versioning / target SDK:** bump `versionCode` per upload; target SDK meets the
      Play deadline (API 35 now, 36 from 2026-08-31) — bump deliberately with a real
      phone in hand (edge-to-edge insets can shift the UI). Decision 2026-12-20: stay
      on targetSdk 34 while the channel is GitHub-only; bump before any Play submission.
- [ ] **Privacy / data-safety:** PRIVACY.md published with a contact; Data-safety form
      accurate (a local LAN streamer should truthfully be "no data collected").
- [ ] **Signing / bundle:** keystore generated once + backed up + never committed;
      `bundleRelease` produces a clean unsigned `.aab`.

---

## 7. Known gaps & caveats (track to closure)

- **Dashboard pps counter bug (cosmetic) — closed.** `/api/status` used to share a
  destructive delta counter with the telemetry thread, so rapid polling under-reported
  pps. Fixed: `status()` is now a pure read and `telemetry()` solely owns the rate
  computation (single writer, many readers) — shipped in d6ba44c. Live-confirmed
  2026-12-20: five rapid `/api/status` polls on the running host all reported a
  stable 100.0 pps (frame_ms=10). *Status: closed (d6ba44c, live-verified).*
- **mDNS + QR pairing — closed, live-verified 2026-12-21.** PROTOCOL §6
  specifies them; decided 2026-12-20 to implement rather than descope.
  Host side (d043080): mDNS advertisement, per-install `host_id`,
  `/api/pair` + `/api/qr.svg`, dashboard pairing card. Phone side
  (1000335): NsdManager browsing in the settings drawer, `wpaudio://pair`
  QR intent handling. The first live run crashed the app on opening
  settings — the three-argument `discoverServices` overload takes a
  protocol constant, not flags — fixed in afc7d4d, with any NSD
  failure now degrading to broadcast/manual discovery. Re-verified
  the same day: host advertised, the phone listed it under Found on
  the network, the `wpaudio://pair` deep link resolved to MainActivity,
  and the phone reconnected on proto 2 at 100 pps.
  *Status: closed (afc7d4d, live-verified).*
- **Name-based device resolution — live-verified.** Implemented + unit-tested
  (config round-trip, `_match_device`); on 2026-12-20 the host captured "CABLE Input
  (VB-Audio Virtual Cable) [Loopback]" by name @ 48 kHz and the end-to-end ear test
  passed. The §5c physical index-reshuffle drill (unplug/replug) is still open.
  *Status: name resolution verified; §5c drill pending.*
- **Stray repo clutter.** Workspace root holds many untracked dev artifacts
  (screenshots, probe scripts, `commit-msg.txt`, test APKs). They are gitignored, but
  a clean checkout/release branch should not carry them. *Status: housekeeping.*