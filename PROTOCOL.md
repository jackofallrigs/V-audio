# V-audio Wireless Protocol v2 — Unified Specification

The single contract shared by the PC host (`pc_host/`) and the Android client
(`android/`). Version 2 replaces the v1 wire format (4-byte sequence header +
raw PCM, JSON control with hello/ack/set/get/transport/ping/cmd). Everything in
v1 that still makes sense is kept; everything the Phase 1 audit flagged as a
root cause is fixed here. Both sides MUST implement v2; v1 is supported only as
a compatibility fallback (see §7).

Channels:
- **Media**: UDP, host → phone, one datagram per audio frame.
- **Control**: TCP, newline-delimited JSON, bidirectional, port 9100.
- **Discovery**: UDP broadcast 5200 (v1 compatible) **plus** mDNS
  `_wpaudio._tcp` (new in v2).
- **Dashboard**: HTTP 127.0.0.1:8765 (PC local only, unchanged role).

---

## 1. Media datagram (wire format, big-endian header fields)

```
offset  size  field    notes
0       1     magic    0x56 ('V') — distinguishes v2 from v1 (v1 had no magic)
1       1     version  0x02
2       1     flags    bit0 = payload is concealed/PLC fill (host-generated);
                       bit1 = first frame of a new track; bits2-7 reserved, 0
3       1     codec    0 = PCM16-LE stereo 48k | 1 = PCM16-LE stereo 44.1k |
                       2 = PCM24-LE stereo | 3 = Opus 48k mono-capable (future)
4       4     seq      u32 monotonic per stream, starts at 0, wraps at 2^32
                       (at 100 pkt/s that is ~1.4 years; wrap handled mod 2^32)
8       8     ts_us    u64 host monotonic microseconds (perf_counter_ns/1000)
                       of the FIRST sample in the frame
16      ...   payload  interleaved little-endian samples for exactly
                       frame_ms milliseconds at the negotiated rate
```

Frame payload sizes (stereo 16-bit): 10 ms = 1920 B, 20 ms = 3840 B.
Maximum datagram at 20 ms/44.1 kHz ≈ 3.5 KB — well under any MTU concern on LAN
(no fragmentation in practice; receiver MUST drop datagrams > 8 KB as corrupt).

Rules:
- Host stamps `ts_us` **at capture**, before any gain, encoding or queueing.
  Gain is NEVER baked into the payload in v2 (bit-perfect reference); level is
  a control-channel scalar (§3 volume).
- Host increments `seq` once per frame even while idle-muted (silence frames are
  real frames, codec-payload zeros) so seq gaps always mean network loss.
- Phone MUST verify magic+version; a datagram failing either is counted as
  corrupt, not played.

## 2. Handshake & capability negotiation (control)

Phone → host:

```json
{"v2_hello": {
  "proto": 2,
  "device": "Pixel 8",
  "listen_port": 9600,
  "caps": {"rates": [44100, 48000], "codecs": [0], "frame_ms": [5, 10, 20]},
  "recv_buf_bytes": 524288,
  "pair_token": "optional-6-digit",
  "resume": {"session_id": "…"}          // only when reconnecting
}}
```

Host → phone:

```json
{"v2_ack": {
  "proto": 2,
  "session_id": "8f2c…",
  "negotiated": {
    "sample_rate": 48000, "channels": 2, "bit_depth": 16,
    "codec": 0, "frame_ms": 10,
    "buffer_target_ms": 60               // phone's suggested starting target
  },
  "host_id": "DESKTOP-ABC",
  "resume_ok": false,
  "host_us": 123456789012,                // host monotonic now (clock offset)
  "settings_digest": "sha1-of-stream-cfg"
}}
```

Negotiation rule: host picks the highest-rate codec both sides list and its own
`frame_ms` preference; if the phone's stored rate differs from negotiated, the
phone MUST rebuild its output chain from `negotiated` (this kills audit bug B4).
`resume_ok: true` means the host kept the old session's seq/ts continuity and
the phone may keep its jitter buffer; `false` means clear the buffer.

Clock offset: phone runs 5 `time_sync` exchanges (§3) and keeps the
min-RTT sample; `offset_us = t1 + rtt/2 − t0`. Used for drift telemetry and for
converting `ts_us` into a common timeline; the actual drift *correction* is the
buffer-level PI loop in §4 (clock offset alone is not trusted enough to drive
speed).

## 3. Control-channel message set

All messages are one JSON object per line. Unknown keys are ignored (forward
compat). Every message carries the sender's monotonic time where noted.

| Message | Dir | Cadence | Purpose |
|---|---|---|---|
| `v2_hello` / `v2_ack` | P→H / H→P | on connect | §2 |
| `time_sync` / `time_sync_reply` | P→H / H→P | 5× at start, then 30 s | clock offset (§2) |
| `volume` | H→P | on change | `{"volume":{"scalar":0.0–1.0,"ramp_ms":15,"source":"host"}}` — single gain authority; 1.0 = bit-perfect reference |
| `volume_local` | P→H | on change | phone's own scalar when "independent volume" is on; host shows it, never applies it to payload |
| `volume_ack` | P→H / H→P | after apply | echo of applied scalar for UI parity |
| `mute` | both | on change | `{"mute":{"on":bool}}` — implemented as scalar 0 with 15 ms ramp, never as payload zeros |
| `hb` (host heartbeat) | H→P | 1 Hz | `{"hb":{"host_us":…,"pps":…,"lost_frames":…,"uptime_s":…,"device":"…","state":"streaming\|idle"}}` |
| `phb` (phone heartbeat) | P→H | 1 Hz | `{"phb":{"buf_fill_ms":…,"jitter_p95_ms":…,"loss_pct":…,"drift_ppm":…,"rtt_ms":…,"rate":…}}` |
| `ping` / `pong` | P→H / H→P | 2 s | RTT (v1 semantics kept; `sent_us` echoed) |
| `stream_event` | H→P | on event | `{"stream_event":{"event":"capture_restarted\|device_changed\|rate_changed\|gain_removed","negotiated":{…}}}` — phone rebuilds buffer on rate/frame changes; clears PLC state on capture_restarted |
| `stream_cmd` | H→P | user action | `{"stream_cmd":{"cmd":"start\|stop\|restart"}}` from PC UI/tray |
| `cfg_push` | H→P | on host settings change | subset of host config that affects the stream; phone replies `cfg_ack` |
| `track` | H→P | on change | v1 now-playing push (unchanged) |
| `vstate` | H→P | on change | V desktop bridge state (unchanged) |
| `transport` | P→H | on tap | v1 transport command (unchanged) |
| `cmd` / `cmd_ack` | P→H / H→P | on tap | v1 navigation command (unchanged) |
| `get` session | P→H | on tap | one-shot sign-in bridge: host lifts YouTube/Google cookies off the PC and replies `{"session":{"ok":bool,"cookies":[…],"browser":…,"source":…}}` on the same socket |
| `disconnect` | P→H | on close | v1 semantics |

Liveness contract: each side declares the peer dead after **2.5× the
heartbeat interval without a heartbeat AND without pong** (≈5 s for 1 Hz hb /
2 s ping). On death: phone tears down playback (fade out 30 ms), enters
reconnect backoff (1 s, 2 s, 4 s, 8 s, cap 15 s) **iff** `auto_reconnect` is on,
and reports `reconnecting` state in its UI; host expires `client_addr` and
stops unicasting. This is the fix for audit bugs C1/C2.

Sign-in bridge: `{"get":"session"}` makes the host run `scripts/import-login.js`
(the desktop app's cookie extractor) against the installed browsers and the V
app's own profile, then return the cookies for the phone's WebView to inject —
Google refuses sign-in inside embedded browsers, so the session is borrowed
from a browser, never built in-app. A source only counts when the payload
carries real auth cookies (LOGIN_INFO/SAPISID/…). The control channel is
unauthenticated; this export follows the same trusted-LAN model as every other
control message, and `session_export: false` in host settings turns it off.

## 4. Phone receive chain (contract for the implementation)

1. **Reorder window**: hold up to 2 frames keyed by `seq`; emit in order.
2. **Loss concealment (PLC)**: on a seq gap of N frames, emit N concealed
   frames: previous payload repeated with 5 ms raised-cosine fade at both edges
   (audible continuity, no click). Flag bit0 set on concealment so telemetry
   can distinguish host-silence from PLC.
3. **Adaptive jitter buffer**: target = clamp(2 × jitter-peak + 2 × frame_ms,
   40, 400 ms), where jitter-peak is a slow-decaying running max (a p95-ish
   proxy), starting from `negotiated.buffer_target_ms`.
   Buffer level is servoed **only** by the resampler ratio (next step), never
   by dropping frames; the v1 8×-trim and 500 ms starvation re-prime are
   removed.
4. **Drift compensation**: playback runs through a windowed-sinc / linear-interp
   resampler with ratio constrained to 0.995–1.005, driven by a PI loop on
   buffer-level error (time constant ≈ 5 s, output slew-limited 0.02 %/s).
   This replaces `setPlaybackParams` speed hacks (audit A4) and the ±1 % wobble.
5. **Gain**: one float scalar (host `volume`, or `volume_local` when
   independent-volume is on), applied per sample in float→int16 with a 15 ms
   linear ramp on every change (audit A1/A5). No hard-clip surprise: scalar is
   capped at 1.0 by default; a safety limiter is opt-in off-by-default.
6. **Playback thread**: dedicated thread at max priority writing to an
   Oboe/AAudio low-latency track; rx and control threads never touch AudioTrack.

## 5. State-sync matrix (what both UIs must always agree on)

| Field | Owner | Sync path | Cadence |
|---|---|---|---|
| sample_rate / channels / bit_depth / codec / frame_ms | host | v2_ack, cfg_push+stream_event | on change |
| volume scalar / mute | host (or phone if independent) | volume / volume_local / volume_ack | on change |
| buffer target (adaptive) | phone | phb telemetry | 1 Hz |
| jitter p95 / loss % / drift ppm / rtt | phone | phb | 1 Hz |
| pps / lost_frames / device / state | host | hb | 1 Hz |
| connection state (connected/reconnecting/dead) | both, derived | liveness contract §3 | continuous |
| now playing / queue / playlists | host (SMTC + V bridge) | track / vstate push | on change |
| transport / navigation commands | phone | transport / cmd | on tap |

Both UIs render the same telemetry vocabulary: RTT ms, jitter p95 ms, loss %,
buffer fill ms, drift ppm, codec, sample rate, volume scalar.

## 6. Discovery & pairing (v2 additions)

Implemented: host side in d043080, phone side in 1000335.

- **mDNS**: host advertises `_wpaudio._tcp` with TXT `proto=2`, `cp=9100`,
  `sid=<host_id>`. The phone browses while the settings drawer is open —
  not continuously, since there is no reason to keep the radio awake with
  no UI up — resolving each hit to an IP and control port, shown as
  tappable rows. Replaces manual IP entry in the happy path.
- **Legacy broadcast** (5200) kept, announce payload gains `"proto": 2`.
  The "Discover PC" button merges mDNS hits with the broadcast sweep.
- **QR pairing**: the dashboard shows a QR of
  `wpaudio://pair?proto=2&ip=192.168.x.x&cp=9100&dp=5200&hid=<host_id>`
  — the fields originally specced here as a JSON blob, but as a URI so
  stock camera apps open the link directly. Scan → the app prefills host
  IP/port (cold start or `onNewIntent`) → user presses Connect →
  v2_hello. No token needed on a trusted LAN; `pair_token` in hello is
  reserved for future gated mode.

## 7. Compatibility & versioning

- Phone sends `v2_hello`; a v1 host ignores it (no `v2_hello` key in its parser)
  and stays silent → phone times out after 1.5 s and retries with a v1 `hello`,
  logging "host is v1". A v2 phone talking to a v1 host gets v1 behavior minus
  PLC/adaptive buffer (degraded, flagged in UI).
- Media datagrams with magic ≠ 0x56 are v1 (4-byte seq header); a v2 phone
  playing a v1 stream disables PLC (no ts_us) but keeps reorder + resampler.
- Header `version` byte allows v3 later without a new port; control messages
  must be forward-compatible (ignore unknown keys).

## 8. Constants

| Name | Value |
|---|---|
| stream UDP port (host→phone dest) | phone `listen_port` from hello (default 9600) |
| control TCP port | 9100 |
| discovery UDP port | 5200 |
| dashboard HTTP port | 8765 |
| frame sizes supported | 5 / 10 / 20 ms |
| rates supported | 44100 / 48000 |
| heartbeat interval | 1 s (both directions), death at 2.5× without liveness |
| reconnect backoff | 1, 2, 4, 8, 15 (cap) s |
| volume ramp | 15 ms linear on scalar |
| resampler ratio bounds | 0.995 – 1.005 |
| jitter buffer bounds | 40 – 400 ms |