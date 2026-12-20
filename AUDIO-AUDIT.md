# V-audio Wireless Pipeline — Phase 1 Root-Cause Audit

Scope inspected (current working tree, 2026-12-20):

| File | Role | Lines |
|---|---|---|
| `pc_host/pc_host.py` | PC host: WASAPI loopback capture → UDP PCM + TCP JSON control | 713 |
| `pc_host/config.py` | Host settings schema/persistence | 130 |
| `android/.../net/StreamClient.kt` | Phone: UDP recv + TCP control client | 296 |
| `android/.../AudioStreamService.kt` | Phone: rx/play/ping threads, AudioTrack output | 394 |
| `android/.../dsp/Routing.kt` | Phone: channel routing + dB gain DSP | 92 |
| `android/.../data/SettingsStore.kt` | Phone: DataStore preferences schema | 111 |
| `android/app/src/main/AndroidManifest.xml` | Permissions / service types | — |

Current pipeline in one line: Python thread blocks on `stream.read()` → optional per-frame Python gain loop → `4-byte seq + raw PCM` datagram per 10 ms → phone FIFO queue → routing+gain copy → `AudioTrack.write()` → crude ±1 % speed nudge once per second.

---

## A. Causes of volume jumping

**A1. Two independent, hard-clipping gain stages with no ramping.**
PC applies `host_gain_db` per frame in a pure-Python per-sample loop with hard clip (`pc_host.py:657-666`, called at `:249-251`); phone applies its own `gainDb` per frame with hard clip (`Routing.kt:70-80`, called at `AudioStreamService.kt:245`). The shipped `host_settings.json` carries `host_gain_db: 2.0`, so *every* frame goes through the Python loop today. There is no interpolation anywhere: any level change is an instantaneous step, and any stage that clips turns loud passages into flat-top bursts — perceived as loudness jumps.

**A2. Silent buffer trim = amplitude discontinuity.**
`AudioStreamService.kt:190` sets `maxQueuedBytes = jitterBytes * 8`; the rx thread drops the *oldest* frames past that limit (`:211-214`) with no fade, no logging, no counter. Every trim event is an audible jump/skip.

**A3. Starvation → re-prime silence gap.**
The play thread polls the queue with a 500 ms timeout (`AudioStreamService.kt:235`); on timeout it marks itself un-primed and waits for `rePrimeBytes` (≤100 ms) before writing again (`:226-242`). While it waits, AudioTrack drains to silence → gap; when writing resumes the level steps back up. Every Wi-Fi hiccup therefore produces *silence-then-jump*, not a smooth degradation.

**A4. Clock-slip speed wobble.**
`AudioStreamService.kt:256-274` nudges playback speed within ±1 % once per second based on buffer-level error, via `setPlaybackParams`. Pitch and timing wobble every second (audible as warble/quality jump), and the error signal uses `playbackHeadPosition`, which on some devices reports in coarse chunks — the controller can overshoot and oscillate.

**A5. No volume control channel exists at all.**
Gain is frozen into `StartRequest` at session start (`AudioStreamService.kt:82-85`) and re-applied forever (`:245`). Neither side can change volume live; two separate authorities (host `host_gain_db`, phone `gain_db` in DataStore) with no agreement, no sync message, no shared reference. "Volume sync" today = coincidence.

**A6. Routing-mode amplitude shift.**
Mono mixdown averages L+R (`Routing.kt:44`), halving apparent level vs stereo; left/right-only changes energy again. Switching routing mid-session is a perceived volume jump.

**A7. Environmental (must be normalized away in the new design).**
WASAPI loopback captures the *post-mix endpoint* stream: Windows audio enhancements (loudness equalization, Dolby), the playing app's own volume, and exclusive-mode takeovers all modulate captured amplitude mid-song. Shared-mode capture at a rate different from the endpoint mix rate adds a resampling stage (`pc_host.py:233-238` opens at the configured rate and relies on shared-mode conversion). Bit-perfect capture plus an explicit float scalar on a control channel is the only way to get a stable reference.

---

## B. Causes of jitter & dropouts

**B1. Capture runs on an ordinary Python thread under the GIL.**
`stream.read(frames, exception_on_overflow=False)` in a plain `threading.Thread` (`pc_host.py:246-247`) shares the GIL with control, discovery, track, bridge-poll, dashboard and telemetry threads, plus per-frame JSON and the gain loop (`:249-251`). Any GC or lock hold on another thread delays the read; PortAudio's internal buffer hides a little, but arrival jitter on the wire is real. No callback-based capture into a ring buffer, no thread priority, no lock-free handoff.

**B2. Sequence numbers are sent but thrown away; no loss/reorder/PLC handling.**
The header exists (`pc_host.py:252-254`) but the phone strips and discards it (`StreamClient.kt:188-192`). A lost datagram is a missing 10 ms frame: no detection, no concealment, no retransmit, no loss counter anywhere. Wi-Fi loss therefore surfaces as ticks/gaps in the output, invisibly.

**B3. The "jitter buffer" is an unbounded FIFO with one crude trim rule.**
`LinkedBlockingQueue` with a byte counter (`AudioStreamService.kt:45, 207-214`), fixed target math (`:166-190`), 500 ms starvation poll (`:235`), 8× trim (`:190`). No adaptive target from measured jitter, no drain-rate control, no distinction between "network jitter" and "playback clock drift" (the latter is hacked by A4 instead).

**B4. Sample-rate mismatch is a latent dropout machine.**
The phone advertises its own rate in `hello` (`StreamClient.kt:97`) and then *ignores the host ack entirely* (`handshake()` only checks `ack != null`, `:107-108`). The host never resamples capture to the phone's rate (`pc_host.py:221`). If the two settings ever differ (44.1 vs 48), the phone plays 48 kHz-shaped data at the wrong clock: constant pitch/speed error plus buffer creep until the A2 trim fires — periodic skips, exactly the "glitter" reported. Masked today only because both sides default to 48000.

**B5. `send_when_idle: True` broadcasts full PCM into the air.**
`config.py:21` default-on; when no client is connected the host unicasts nothing but *broadcasts* every frame to `255.255.255.255` and every subnet broadcast (`pc_host.py:259-261, 314-330`). That consumes Wi-Fi airtime on the same radio the phone uses, and a client connecting mid-broadcast overlaps unicast + broadcast streams. Wasted RF, extra contention bursts → loss events at connect time.

**B6. Per-frame heap allocation in the audio path.**
`routeFrames` and `applyGain` each allocate a fresh `ByteArray` per frame (`Routing.kt:22, 39, 50, 57, 72`), 100×/s per thread, plus `ByteArray.copyOf` in rx accounting. GC pauses land inside the play loop → micro-dropouts.

**B7. No jitter/loss telemetry; ping measures only RTT.**
The 2 s ping (`AudioStreamService.kt:278-283`) yields RTT only. Neither UI can show jitter, loss %, buffer fill, or clock offset, so adaptive behaviour is impossible and users see "connected" while audio is crumbling. Host-side `dropped` is a dead field, never incremented (`pc_host.py:88, 542`) — the dashboard reports a fake 0 % loss.

**B8. Wi-Fi lock is the deprecated one and guarantees nothing.**
`WIFI_MODE_FULL_LOW_LATENCY` (`AudioStreamService.kt:349`) is deprecated and does not reserve airtime; nothing adapts the buffer to observed Wi-Fi jitter.

---

## C. Causes of sync failures / dead sessions

**C1. `autoReconnect` exists but is implemented nowhere.**
The setting is stored (`SettingsStore.kt:26, 47, 63`) and never read by the service. When the UDP socket dies, rx breaks (`AudioStreamService.kt:203-204`) and play starves forever while the UI still says connected. No watchdog, no reconnect, no session teardown. Host side mirrors the blindness: `client_addr` stays set until TCP closes (`pc_host.py:444, 505-517`), so a phone that vanished without a clean `disconnect` keeps being unicast into a dead port forever.

**C2. Control-channel silence is not noticed.**
`soTimeout = 6000` (`StreamClient.kt:90`) kills the reader thread if the host goes quiet for 6 s, but the thread exits silently (`:156-158`) and `connected` stays `true`. Half-dead sessions persist indefinitely.

**C3. No state-sync contract.**
The ack carries `sample_rate/channels/bit_depth/host_gain_db` (`pc_host.py:447-450`) and the phone discards it. Volume, mute, buffer target, codec, heartbeat, reconnect tokens: none exist. Latency shown = RTT only. The two UIs can therefore disagree about everything except "TCP is open".

**C4. Host config changes tear down capture without telling the phone.**
`_on_config_change` restarts capture (`pc_host.py:143-146, 190-210`) but emits no frame; the phone plays silence until starvation (A3). Users perceive "sync broke".

**C5. Discovery is broadcast-only.**
No mDNS/Zeroconf; phones must catch the 10 s announce window (`pc_host.py:40, 289-297`) or type an IP. Dual-NIC/hotspot cases are patched ad hoc (`local_ip_for`, `pc_host.py:62-71, 304-308`). No QR pairing.

**C6. Bridge/state relay is 1 Hz file polling.**
`track_thread` polls SMTC and `bridge.json` once a second (`pc_host.py:341-351`). Fine for UI metadata; it is *not* part of any audio contract and adds a second, unsynchronized truth for "what is playing".

---

## D. Release-readiness gaps spotted (Phase 6 inputs)

- Manifest is already correct on paper: `mediaPlayback` FGS type on both services, `POST_NOTIFICATIONS` declared (`AndroidManifest.xml:8-10, 30, 37`). Runtime request flow for POST_NOTIFICATIONS not yet verified — check in Phase 6.
- Untimed `PARTIAL_WAKE_LOCK` (`AudioStreamService.kt:342`) is a battery-review risk; replace with FGS ownership + bounded lock.
- PC host has no single-instance guard beyond socket bind (a second instance dies with an opaque bind error); tray/onboarding exists only via `wpaudio_launcher.py`.
- Device-unplug fallback exists and is good (`_pick_loopback`, `pc_host.py:164-186`), but there is no live device-change notification — capture keeps running on a fallback device silently.

## E. What is already right (keep in the refactor)

- Dual-channel skeleton: UDP for media, TCP for control — correct, keep.
- 4-byte sequence header already on the wire — the new design finally uses it.
- Pre-roll/re-prime concept, 512 KB receive buffer with truncation detection (`StreamClient.kt:30-38, 184-187`), handshake retry with backoff (`AudioStreamService.kt:117-141`), capture-restart gate (`pc_host.py:197-209`), loopback fallback logic.

---

## Phase 2 preview (unified protocol v2)

Packet header v2 (12 B): `magic u8 | version u8 | seq u32 | capture_ts_us u64-lo` + payload; control channel gains: capability negotiation in hello/ack (rates, codec, buffer targets), `volume` scalar messages with 15 ms ramp, host heartbeat carrying jitter/loss/buffer telemetry, `stream_restart` frames, session tokens + reconnect protocol, and mDNS `_wpaudio._tcp` advertisement alongside the existing broadcast for compatibility. Phone side: sequence-ordered adaptive jitter buffer, PLC by frame-repeat + crossfade on loss, integer-ratio resampler for clock drift on a dedicated high-priority playback thread (Oboe/AAudio), single-source gain = bit-perfect PCM × one float scalar ramped over 15 ms.