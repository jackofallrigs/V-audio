#!/usr/bin/env python3
"""
pc_host.py - Windows PC Audio Host (wpaudio)

WASAPI loopback capture -> 16-bit PCM over UDP on the LAN, with a TCP JSON control
channel (handshake + latency ping), UDP broadcast discovery, and a local web
dashboard for changing host settings while it runs.

Protocol v2 (see PROTOCOL.md): the PortAudio callback only memcpy's captured
frames into a lock-protected ring; a dedicated packetizer thread builds
16-byte-header v2 datagrams (magic/version/flags/codec/seq/capture-ts) and
sends them bit-perfect - gain is never baked into the payload. The control
channel negotiates capabilities in v2_hello/v2_ack, syncs volume as a float
scalar, exchanges 1 Hz heartbeats with jitter/loss telemetry in both
directions, and declares a dead peer after 2.5x the heartbeat interval.
v1 phones (4-byte-seq headers, gain baked in) are still served per-connection.

Usage:
    py pc_host.py                       # defaults, dashboard at http://127.0.0.1:8765
    py pc_host.py --list-devices        # see loopback device indexes
    py pc_host.py --device-index 3      # capture from a specific output device
    py pc_host.py --sample-rate 44100 --frame-ms 20

Dependencies: pip install pyaudiowpatch
"""

import argparse
import collections
import io
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pyaudiowpatch as pyaudio

from config import Config, SUPPORTED_RATES
from media_nowplaying import NowPlaying

DEFAULT_SAMPLE_RATE = 48000
DEFAULT_FRAME_MS = 10
STREAM_PORT = 9500
CONTROL_PORT = 9100
DISCOVERY_PORT = 5200
DASHBOARD_PORT = 8765
ANNOUNCE_INTERVAL = 10.0
TELEMETRY_INTERVAL = 2.0
TRACK_INTERVAL = 1.0
LOG_LINES = 60
# Protocol v2 timing (PROTOCOL.md sections 3 and 8).
HB_INTERVAL = 1.0                 # host heartbeat cadence, seconds
STALE_AFTER = 10.0                # phone declared stale after this much silence
RING_CUSHION_FRAMES = 40          # capture ring depth (~40 frames = 400 ms)
RATE_TO_CODEC = {48000: 0, 44100: 1}
# Single-instance guard: a lock socket on this fixed loopback port, bound
# WITHOUT SO_REUSEADDR so a second host process cannot steal it (Windows lets
# SO_REUSEADDR sockets rebind an in-use port, so the control port can't guard).
INSTANCE_LOCK_PORT = 47931

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "host_settings.json")

# Sign-in bridge: scripts/import-login.js lifts YouTube/Google cookies out of
# the PC's browsers (or the V desktop app's own profile) and a phone pulls them
# over the control channel with {"get":"session"} (PROTOCOL.md section 2). A
# source only counts when the payload actually carries one of these auth
# cookies - a stray VISITOR_INFO alone would leave the phone "signed in" to
# nothing. Mirrors AUTH_COOKIE_NAMES in youtube-storm/src/main.ts.
AUTH_COOKIE_NAMES = frozenset({
    "LOGIN_INFO", "__Secure-LOGIN_INFO", "SAPISID", "__Secure-1PSID",
    "__Secure-1PSIDTS", "__Secure-3PSID", "SSID", "HSID", "APISID",
})
IMPORTER_TIMEOUT_S = 40


def get_local_ip():
    """Get the primary LAN IP without sending real traffic."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except OSError:
        ip = "127.0.0.1"
    finally:
        s.close()
    return ip


def local_ip_for(peer_ip):
    """Which of this host's IPv4 addresses can reach peer_ip (routing table, no traffic sent)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect((peer_ip, 9))  # UDP connect: no packets, just route selection
        return s.getsockname()[0]
    except OSError:
        return None
    finally:
        s.close()


class Host:
    def __init__(self, args):
        self.args = args
        self.cfg = Config(CONFIG_PATH)
        if args.device_index is not None:
            self.cfg.update({"device_index": args.device_index})
        if args.device_name is not None:
            self.cfg.update({"device_name": args.device_name})
        if args.sample_rate is not None:
            self.cfg.update({"sample_rate": args.sample_rate})
        if args.frame_ms is not None:
            self.cfg.update({"frame_ms": args.frame_ms})

        self.seq = 0
        self.packets = 0
        # Streaming rate owned solely by telemetry(); status() only reads these
        # so dashboard polling can't steal the delta (fixes the pps race).
        self._rate_pps = 0.0
        self._rate_bitrate_kbps = 0.0
        self.overruns = 0          # capture frames dropped locally (ring full)
        self.client_addr = None
        self.connected = False
        self.client_proto = 1      # 1 = legacy v1 phone, 2 = v2 phone
        self.session_id = ""
        self.last_phone_ctl = 0.0  # wall time of the phone's last control traffic
        self.phone_phb = {}        # latest phone heartbeat (buffer/loss/drift)
        self.phone_volume_local = None
        self.volume_scalar = 1.0   # single gain authority; 1.0 = bit-perfect
        self.started_at = time.time()
        self._streaming = False
        self.capture_error = None  # last capture failure reason (None = healthy)
        self._ring = collections.deque()
        self._ring_lock = threading.Lock()
        self.latency_ms = None
        self.local_ip = get_local_ip()
        self.hostname = socket.gethostname()
        self.devices = []
        self.log = collections.deque(maxlen=LOG_LINES)
        self._log_lock = threading.Lock()
        self._gate = threading.Lock()      # serialises capture restarts
        self._stop_audio = threading.Event()
        self._audio_thread_obj = None
        self._mdns_zc = None        # zeroconf instance; None when disabled or failed
        self._mdns_info = None      # the registered _wpaudio._tcp service info

        # Now-playing (SMTC) + the control sockets that want it pushed to them.
        self.now_playing = NowPlaying()
        self.track_clients = []            # [(socket, lock)]
        self._track_lock = threading.Lock()
        self._last_track_key = None

        # V desktop-app bridge: the Electron app writes %APPDATA%\V\bridge.json
        # (now playing + playlists + shelves + queue); we relay it to phones and
        # route phone commands back through cmd.json.
        self._last_bridge_raw = None
        self._last_vstate = None
        self._last_vstate_at = None

        # Single-instance guard first: a dedicated lock socket bound WITHOUT
        # SO_REUSEADDR. Windows lets SO_REUSEADDR sockets rebind an in-use
        # port, so the control port itself cannot detect a duplicate host.
        self._instance_lock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if not getattr(args, "multi_instance", False):
            try:
                self._instance_lock.bind(("127.0.0.1", INSTANCE_LOCK_PORT))
            except OSError as exc:
                self._instance_lock.close()
                raise OSError(f"another V audio host is already running "
                              f"(instance lock port {INSTANCE_LOCK_PORT} busy)") from exc

        self.stream_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.stream_sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        self.discovery_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.discovery_sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        self.control_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.control_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.control_sock.bind(("0.0.0.0", args.control_port))
        self.control_sock.listen(4)
        self.discovery_sock.bind(("0.0.0.0", args.discovery_port))

        self._enumerate_devices()
        self.cfg.add_listener(self._on_config_change)
        self.note(f"host started: ip={self.local_ip} stream={args.stream_port} "
                  f"control={args.control_port} discovery={args.discovery_port}")
        if args.dashboard_port:
            self.note(f"dashboard: http://127.0.0.1:{args.dashboard_port}")
        self.start_mdns()

    # ---------- logging & config plumbing ----------

    def note(self, text):
        line = f"{time.strftime('%H:%M:%S')} {text}"
        with self._log_lock:
            self.log.append(line)
        print(line, flush=True)

    def log_lines(self):
        with self._log_lock:
            return list(self.log)

    def _on_config_change(self, changed):
        self.note(f"settings changed: {json.dumps(changed)}")
        if ("sample_rate" in changed or "device_index" in changed
                or "device_name" in changed or "frame_ms" in changed):
            threading.Thread(target=self.restart_capture, daemon=True).start()
            # Tell the phone so it rebuilds its output chain instead of playing
            # mismatched-rate data until the buffer trim silently skips (audit B4).
            if self.connected and self.client_addr:
                event = ("rate_changed" if "sample_rate" in changed
                         else "device_changed" if ("device_index" in changed
                                                   or "device_name" in changed)
                         else "capture_restarted")
                rate = int(self.cfg.get("sample_rate"))
                self._broadcast_track({"stream_event": {
                    "event": event,
                    "negotiated": {
                        "sample_rate": rate,
                        "channels": 2,
                        "bit_depth": 16,
                        "codec": RATE_TO_CODEC.get(rate, 0),
                        "frame_ms": int(self.cfg.get("frame_ms")),
                        "buffer_target_ms": 60,
                    },
                }})

    def _enumerate_devices(self):
        """List WASAPI loopback-capable devices for the dashboard picker."""
        p = pyaudio.PyAudio()
        self.devices = []
        try:
            for dev in p.get_loopback_device_info_generator():
                self.devices.append({
                    "index": int(dev["index"]),
                    "name": dev["name"],
                    "rate": int(dev["defaultSampleRate"]),
                })
        except Exception as exc:  # never let enumeration kill the host
            self.note(f"device enumeration failed: {exc}")
        finally:
            p.terminate()

    def _pick_loopback(self):
        """Resolve the configured capture device, falling back to the default loopback.

        Preference order, most durable first:
          1. device_name - WASAPI loopback indexes reshuffle whenever the device
             graph changes (plug/unplug, reboot, driver update), so the name the
             user picked is the stable key and is tried first.
          2. device_index - legacy/secondary hint, used when no name is stored.
          3. the system default loopback - a stale or missing choice must NEVER
             kill the pipeline, so note it and fall through instead of raising.

        Resolution scans get_loopback_device_info_generator() instead of
        get_device_info_by_index(), because the latter raises "Invalid device
        info" (-9996) for loopback endpoints that enumerate perfectly well -
        which would otherwise make the configured device silently fall back to
        the system default and ignore the user's picker choice.
        """
        p = pyaudio.PyAudio()
        try:
            try:
                devs = list(p.get_loopback_device_info_generator())
            except Exception as exc:
                self.note(f"device scan failed ({exc}); using default loopback")
                devs = []
            want_name = str(self.cfg.get("device_name") or "").strip()
            if want_name:
                match = self._match_device(devs, want_name)
                if match is not None:
                    return match
                self.note(f"device '{want_name}' not among loopback devices; trying index/default")
            idx = int(self.cfg.get("device_index") or 0)
            if idx:
                match = next((d for d in devs if int(d["index"]) == idx), None)
                if match is not None:
                    return match
                self.note(f"device {idx} not among loopback devices; using default loopback")
            return p.get_default_wasapi_loopback()
        finally:
            p.terminate()

    @staticmethod
    def _match_device(devs, name):
        """Find a device by name: exact match first, then case/whitespace-insensitive."""
        for d in devs:
            if str(d.get("name", "")) == name:
                return d
        target = " ".join(name.lower().split())
        for d in devs:
            if " ".join(str(d.get("name", "")).lower().split()) == target:
                return d
        return None

    # ---------- audio pipeline ----------

    def restart_capture(self):
        """Tear down and rebuild the capture stream with current settings.

        Serialised by _gate so two back-to-back changes cannot leave two live
        pipelines. Each worker owns its own stop flag, so a stale worker can
        never be revived by a newer restart.
        """
        with self._gate:
            self._stop_audio.set()          # ask the current worker (if any) to exit
            worker = self._audio_thread_obj
            if worker is not None and worker.is_alive():
                deadline = time.time() + 3.0
                while worker.is_alive() and time.time() < deadline:
                    time.sleep(0.05)
            stop = threading.Event()
            t = threading.Thread(target=self._audio_worker, args=(stop,),
                                 daemon=True, name="wpaudio-audio")
            self._stop_audio = stop         # publish before the thread starts
            self._audio_thread_obj = t
            t.start()
        self.note("capture restarted")

    def _audio_worker(self, stop):
        """Run one capture pipeline against its own stop flag."""
        try:
            self.audio_thread(stop)
        except Exception as exc:
            self.note(f"capture worker failed: {exc}")

    def audio_thread(self, stop):
        """WASAPI loopback capture -> ring -> v2 packetizer.

        The PortAudio callback runs on the host API thread and only appends
        (capture_ts, bytes) to a lock-protected ring; framing, header building
        and the socket live on the packetizer thread, so capture never waits
        behind the GIL-heavy control, discovery or dashboard paths. Payloads
        stay bit-perfect in v2: gain is a control-channel scalar, and only
        legacy v1 clients still get gain baked into the payload.

        Rate handling is deliberately forgiving. A device whose native mix rate
        differs from the configured sample_rate (VB-Audio's virtual cable runs
        at 48 kHz while the host asked for 44.1 kHz) used to fail to open and
        then die silently, leaving the phone connected but starved. We now try
        the configured rate first, fall back to the device's own
        defaultSampleRate, and snap the setting to whichever rate actually
        opens so the phone is always told the truth. Persistent failures are
        recorded in self.capture_error (surfaced on the dashboard) and retried
        with a capped backoff instead of vanishing.
        """
        frame_ms = int(self.cfg.get("frame_ms"))
        with self._ring_lock:
            self._ring.clear()
        ring_frames = RING_CUSHION_FRAMES

        def callback(in_data, frame_count, time_info, status_flags):
            # Hot path: append to the ring, never touch sockets or JSON here.
            with self._ring_lock:
                if len(self._ring) >= ring_frames:
                    self._ring.popleft()   # drop the oldest frame: latency first
                    self.overruns += 1
                self._ring.append((time.perf_counter_ns() // 1000, in_data))
            return (None, pyaudio.paContinue)

        backoff = 1.0
        while not stop.is_set():
            try:
                dev = self._pick_loopback()
            except Exception as exc:
                self._note_capture_error(f"no loopback device available: {exc}", backoff)
                if stop.wait(backoff):
                    return
                backoff = min(backoff * 2.0, 10.0)
                continue

            self.device_name = dev["name"]
            cfg_rate = int(self.cfg.get("sample_rate"))
            dev_rate = int(round(float(dev.get("defaultSampleRate") or 0)))
            # Configured rate first (respects the user's choice), then the
            # device's native mix rate, which WASAPI loopback always accepts.
            candidates = [r for r in dict.fromkeys((cfg_rate, dev_rate))
                          if r in SUPPORTED_RATES]
            if not candidates:
                candidates = [cfg_rate]

            p = pyaudio.PyAudio()
            stream = None
            used_rate = None
            last_exc = None
            for r in candidates:
                try:
                    stream = p.open(rate=r,
                                    channels=2,
                                    format=pyaudio.paInt16,
                                    input=True,
                                    frames_per_buffer=max(1, int(r * frame_ms / 1000)),
                                    input_device_index=dev["index"],
                                    stream_callback=callback)
                    used_rate = r
                    break
                except Exception as exc:
                    last_exc = exc
            if stream is None:
                self._close_stream(stream, p)
                tried = "/".join(str(r) for r in candidates)
                self._note_capture_error(
                    f"could not open '{dev['name']}' at {tried} Hz: {last_exc}", backoff)
                if stop.wait(backoff):
                    return
                backoff = min(backoff * 2.0, 10.0)
                continue

            # The device forced a rate other than the configured one: persist the
            # rate that actually works. _on_config_change restarts capture once
            # and re-announces the rate to the phone, so close this probe stream
            # and let the fresh worker own the pipeline.
            if used_rate != cfg_rate:
                self.note(f"'{dev['name']}' runs at {used_rate} Hz "
                          f"(configured {cfg_rate} Hz) - switching")
                self._close_stream(stream, p)
                self.capture_error = None
                self.cfg.update({"sample_rate": used_rate})
                return

            if self.capture_error is not None:
                self.note("capture recovered")
            self.capture_error = None
            backoff = 1.0
            codec = RATE_TO_CODEC.get(used_rate, 0)
            self._streaming = True
            self.note(f"capturing '{dev['name']}' @ {used_rate} Hz, {frame_ms} ms frames")

            packer = threading.Thread(target=self._packetizer, args=(stop, codec),
                                      daemon=True, name="wpaudio-packetize")
            packer.start()
            try:
                while not stop.is_set():
                    time.sleep(0.2)
            except Exception as exc:
                if not stop.is_set():
                    self.note(f"audio loop stopped: {exc}")
            finally:
                stop.set()
                packer.join(timeout=2.0)
                self._streaming = False
                self._close_stream(stream, p)
            return

    def _note_capture_error(self, msg, backoff):
        """Record a capture failure and log it only when the reason changes, so
        a persistently broken device cannot flood the log on every retry."""
        if msg != self.capture_error:
            self.note(f"CAPTURE FAILED: {msg} - retrying in {backoff:.0f}s")
        self.capture_error = msg

    @staticmethod
    def _close_stream(stream, p):
        """Tear down a capture stream and its PortAudio instance, ignoring errors."""
        if stream is not None:
            try:
                stream.stop_stream()
            except Exception:
                pass
            try:
                stream.close()
            except Exception:
                pass
        try:
            p.terminate()
        except Exception:
            pass

    def _packetizer(self, stop, codec):
        """Pop ring frames and send them as framed UDP datagrams.

        v2 datagram: 16-byte header (magic, version, flags, codec, seq,
        capture timestamp) + bit-perfect PCM. v1 (legacy phone or idle
        broadcast): 4-byte seq header + gain-baked PCM, per PROTOCOL.md §7.
        """
        while not stop.is_set():
            with self._ring_lock:
                item = self._ring.popleft() if self._ring else None
            if item is None:
                time.sleep(0.001)
                continue
            ts_us, data = item
            target = self.client_addr
            proto = self.client_proto if target else 1
            if proto == 2:
                packet = struct.pack("!BBBBIQ", 0x56, 2, 0, codec,
                                     self.seq & 0xFFFFFFFF, ts_us) + data
            else:
                g = float(self.cfg.get("host_gain_db"))
                if abs(g) > 1e-3:
                    data = _apply_gain(data, g)
                packet = struct.pack("!I", self.seq & 0xFFFFFFFF) + data
            self.seq = (self.seq + 1) & 0xFFFFFFFF
            self.packets += 1
            if target:
                self.stream_sock.sendto(packet, target)
            elif self.cfg.get("send_when_idle"):
                self.stream_sock.sendto(
                    packet, ("255.255.255.255", self.args.stream_port))

    # ---------- discovery ----------

    def _host_payload(self, msg, ip=None):
        return {
            "msg": msg,
            # Protocol major version on every host message (PROTOCOL §7): v2
            # phones may use it, v1 phones never look at it.
            "proto": 2,
            "host": self.hostname,
            "ip": ip or self.local_ip,
            "stream_port": self.args.stream_port,
            "control_port": self.args.control_port,
            "sample_rate": int(self.cfg.get("sample_rate")),
            "channels": 2,
        }

    # ---------- discovery: mDNS advertisement + QR pairing (PROTOCOL §6) ----------

    def _pair_uri(self):
        """Deep link a stock phone camera can open straight into the app:
        wpaudio://pair?proto=2&ip=...&cp=...&dp=...&hid=..."""
        host_id = str(self.cfg.get("host_id") or "")
        return ("wpaudio://pair?proto=2"
                f"&ip={self.local_ip}"
                f"&cp={int(self.args.control_port)}"
                f"&dp={int(self.args.discovery_port)}"
                f"&hid={host_id}")

    def pair_info(self):
        """Everything the dashboard and the QR code need to pair a phone."""
        return {"proto": 2,
                "ip": self.local_ip,
                "cp": int(self.args.control_port),
                "dp": int(self.args.discovery_port),
                "hid": str(self.cfg.get("host_id") or ""),
                "uri": self._pair_uri()}

    def qr_svg(self):
        """Pairing QR as SVG bytes, or None when qrcode is not installed."""
        try:
            import qrcode
            import qrcode.image.svg
        except ImportError:
            return None
        try:
            img = qrcode.make(self._pair_uri(), image_factory=qrcode.image.svg.SvgImage)
            buf = io.BytesIO()
            img.save(buf)
            return buf.getvalue()
        except Exception as exc:
            self.note(f"QR generation failed: {exc}")
            return None

    def start_mdns(self):
        """Advertise _wpaudio._tcp.local. (PROTOCOL §6) so phones find this host
        with no manual IP entry. Optional dependency: without zeroconf the host
        still runs and broadcast discovery keeps working."""
        try:
            from zeroconf import ServiceInfo, Zeroconf
        except ImportError:
            self.note("mDNS disabled: zeroconf not installed (pip install zeroconf)")
            return
        try:
            host_id = str(self.cfg.get("host_id") or "")
            cp = int(self.args.control_port)
            self._mdns_info = ServiceInfo(
                "_wpaudio._tcp.local.",
                f"V audio {host_id}._wpaudio._tcp.local.",
                addresses=[socket.inet_aton(self.local_ip)],
                port=cp,
                properties={"proto": "2", "cp": str(cp), "sid": host_id},
            )
            self._mdns_zc = Zeroconf()
            self._mdns_zc.register_service(self._mdns_info)
            self.note(f"mDNS: advertising _wpaudio._tcp '{self._mdns_info.name}' "
                      f"({self.local_ip}:{cp})")
        except Exception as exc:
            self._mdns_zc = None
            self._mdns_info = None
            self.note(f"mDNS advertisement failed: {exc}")

    def stop_mdns(self):
        """Best-effort withdrawal so phones don't see a ghost host after quit."""
        try:
            if self._mdns_zc is not None and self._mdns_info is not None:
                self._mdns_zc.unregister_service(self._mdns_info)
            if self._mdns_zc is not None:
                self._mdns_zc.close()
        except Exception:
            pass
        self._mdns_zc = None
        self._mdns_info = None

    def discovery_thread(self):
        """UDP broadcast discovery: periodically announce; answer 'discover' queries."""
        self.discovery_sock.settimeout(1.0)
        next_announce = time.time()
        while True:
            try:
                data, addr = self.discovery_sock.recvfrom(2048)
            except socket.timeout:
                if time.time() >= next_announce:
                    payload = json.dumps(self._host_payload("announce")).encode()
                    self.stream_broadcast(payload)
                    next_announce = time.time() + ANNOUNCE_INTERVAL
                continue
            msg = _parse_json(data)
            if not msg:
                continue
            kind = msg.get("msg")
            if kind == "discover":
                # Answer with the address this host has on the *questioner's*
                # network, so phones on a hotspot/second NIC get a usable IP.
                reply_ip = local_ip_for(addr[0]) or self.local_ip
                self.discovery_sock.sendto(
                    json.dumps(self._host_payload("host_info", reply_ip)).encode(), addr)
                if self.cfg.get("verbose"):
                    self.note(f"discovery query from {addr[0]}")
            elif kind == "ping":
                self.discovery_sock.sendto(json.dumps({"msg": "pong", "sent_us": msg.get("sent_us")}).encode(), addr)

    def stream_broadcast(self, payload):
        """Announce on every reasonable broadcast target so dual-NIC hosts still answer."""
        targets = {"255.255.255.255"}
        local_ips = {self.local_ip}
        try:
            local_ips.update(ip for ip in socket.gethostbyname_ex(socket.gethostname())[2])
        except OSError:
            pass
        for ip in local_ips:
            parts = ip.split(".")
            if len(parts) == 4:
                targets.add(".".join(parts[:3]) + ".255")
        for t in targets:
            try:
                self.discovery_sock.sendto(payload, (t, self.args.discovery_port))
            except OSError:
                pass

    # ---------- control channel ----------

    def _track_payload(self):
        """Now-playing state shaped for the phone (art shipped only on change)."""
        st = self.now_playing.poll()
        if not st.get("present"):
            return {"track": {"present": False}}
        return {"track": st}

    def track_thread(self):
        """Poll SMTC and push a 'track' frame whenever the song/art/state changes."""
        while True:
            time.sleep(TRACK_INTERVAL)
            payload = self._track_payload()
            t = payload["track"]
            key = (t.get("title"), t.get("artist"), t.get("art_id"), t.get("status"))
            if key != self._last_track_key:
                self._last_track_key = key
                self._broadcast_track(payload)
            self._bridge_tick()

    # ---------- V app phone bridge ----------

    def _bridge_tick(self):
        """Relay the V desktop app's state file to connected phones.

        The Electron app rewrites %APPDATA%\\V\\bridge.json whenever its
        now-playing, playlists, shelves, queue or page rows change; the frame
        only goes out when the bytes actually moved, so an idle desktop costs
        nothing. Missing file = app not running yet, which is normal.
        """
        try:
            with open(self.args.bridge_file, "r", encoding="utf-8") as f:
                raw = f.read()
        except OSError:
            return
        if not raw or raw == self._last_bridge_raw:
            return
        self._last_bridge_raw = raw
        try:
            data = json.loads(raw)
        except ValueError:
            return  # torn read; the app writes via rename so this is rare
        if not isinstance(data, dict):
            return
        self._last_vstate = data
        self._last_vstate_at = time.time()
        self._broadcast_track({"vstate": data})

    def _broadcast_track(self, payload):
        raw = (json.dumps(payload) + "\n").encode()
        with self._track_lock:
            clients = list(self.track_clients)
        for conn, lock in clients:
            try:
                with lock:
                    conn.sendall(raw)
            except OSError:
                pass  # the reader loop in _handle_control closes it

    def _register_track_client(self, conn):
        pair = (conn, threading.Lock())
        with self._track_lock:
            self.track_clients.append(pair)
        try:
            # Send the current song immediately so the card is populated at once.
            payload = self._track_payload()
            with pair[1]:
                conn.sendall((json.dumps(payload) + "\n").encode())
            self._last_track_key = (
                payload["track"].get("title"), payload["track"].get("artist"),
                payload["track"].get("art_id"), payload["track"].get("status"))
            # And the latest desktop state (playlists/queue/shelves) if we have one.
            if self._last_vstate:
                conn.sendall((json.dumps({"vstate": self._last_vstate}) + "\n").encode())
        except OSError:
            pass
        return pair

    def _unregister_track_client(self, pair):
        with self._track_lock:
            if pair in self.track_clients:
                self.track_clients.remove(pair)

    def control_thread(self):
        """TCP JSON control channel: handshake, then settings / ping requests."""
        while True:
            try:
                conn, addr = self.control_sock.accept()
            except OSError:
                return
            threading.Thread(target=self._handle_control, args=(conn, addr), daemon=True).start()

    def _handle_control(self, conn, addr):
        buf = b""
        pair = None
        send_lock = threading.Lock()
        try:
            while True:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
                # Requests are newline-free JSON blobs; decode greedily and reset.
                msg = _parse_json(buf)
                if msg is None:
                    if len(buf) > 65536:
                        buf = b""
                    continue
                self.last_phone_ctl = time.time()
                buf = b""
                if "v2_hello" in msg:
                    pair = self._handle_v2_hello(msg["v2_hello"] or {}, addr, conn)
                elif "hello" in msg:
                    h = msg["hello"] or {}
                    self.client_addr = (h.get("addr") or addr[0], int(h.get("port") or self.args.stream_port))
                    self.connected = True
                    self.note(f"phone connected: {self.client_addr[0]}:{self.client_addr[1]}")
                    ack = {"ack": {"sample_rate": int(self.cfg.get("sample_rate")),
                                   "channels": 2,
                                   "bit_depth": 16,
                                   "host_gain_db": float(self.cfg.get("host_gain_db"))}}
                    with send_lock:
                        conn.sendall((json.dumps(ack) + "\n").encode())
                    # Subscribe this socket to now-playing pushes (sends the current
                    # track straight away so the phone's card fills in immediately).
                    pair = self._register_track_client(conn)
                elif "set" in msg:
                    applied, rejected = self.cfg.update(msg["set"] or {})
                    with send_lock:
                        conn.sendall((json.dumps({"applied": applied, "rejected": rejected}) + "\n").encode())
                elif "get" in msg:
                    what = msg["get"]
                    if what == "track":
                        payload = self._track_payload()
                    elif what == "art":
                        st = self.now_playing.state or {}
                        payload = {"art": {"art_id": st.get("art_id", ""),
                                           "art_b64": st.get("art_b64", "")}}
                    elif what == "session":
                        t0 = time.time()
                        payload = {"session": self._export_session()}
                        s = payload["session"]
                        self.note(f"session export: {'ok' if s.get('ok') else s.get('error', 'failed')}"
                                  f" (source={s.get('source', '-')}, "
                                  f"{len(s.get('cookies') or [])} cookies, {time.time() - t0:.1f}s)")
                    else:
                        payload = {"settings": self.cfg.snapshot()}
                    with send_lock:
                        conn.sendall((json.dumps(payload) + "\n").encode())
                elif "transport" in msg:
                    action = (msg["transport"] or {})
                    action = action.get("action") if isinstance(action, dict) else action
                    ok = self.now_playing.transport(str(action or ""))
                    if self.cfg.get("verbose"):
                        self.note(f"transport {action}: {'ok' if ok else 'no session'}")
                    with send_lock:
                        conn.sendall((json.dumps({"transport": {"action": action, "ok": ok}}) + "\n").encode())
                elif "ping" in msg:
                    sent_us = (msg["ping"] or {}).get("sent_us")
                    with send_lock:
                        conn.sendall((json.dumps({"pong": {"sent_us": sent_us}}) + "\n").encode())
                    if isinstance(sent_us, (int, float)):
                        self.latency_ms = time.time() * 1000 - sent_us / 1000.0
                elif "cmd" in msg:
                    # Phone -> desktop command (open a playlist/song, go home).
                    # The V app's main process polls cmd.json and routes it into
                    # the renderer; ts marks it as fresh so the app never replays
                    # a command from an older session.
                    cmd = dict(msg["cmd"] or {})
                    cmd.setdefault("ts", int(time.time() * 1000))
                    try:
                        os.makedirs(os.path.dirname(self.args.cmd_file), exist_ok=True)
                        tmp = f"{self.args.cmd_file}.{os.getpid()}.tmp"
                        with open(tmp, "w", encoding="utf-8") as f:
                            json.dump(cmd, f)
                        os.replace(tmp, self.args.cmd_file)
                        ok = True
                    except OSError as exc:
                        self.note(f"cmd write failed: {exc}")
                        ok = False
                    with send_lock:
                        conn.sendall((json.dumps({"cmd_ack": {"ts": cmd.get("ts"), "ok": ok}}) + "\n").encode())
                elif "time_sync" in msg:
                    ts = msg["time_sync"] or {}
                    reply = {"time_sync_reply": {"seq": ts.get("seq"), "t0": ts.get("t0"),
                                                 "t1": time.perf_counter_ns() // 1000}}
                    with send_lock:
                        conn.sendall((json.dumps(reply) + "\n").encode())
                elif "volume_local" in msg:
                    v = msg["volume_local"] or {}
                    self.phone_volume_local = v.get("scalar")
                    reply = {"volume_ack": {"scalar": self.phone_volume_local,
                                            "source": "phone"}}
                    with send_lock:
                        conn.sendall((json.dumps(reply) + "\n").encode())
                elif "volume_ack" in msg:
                    pass  # echo for UI parity; nothing to do host-side
                elif "phb" in msg:
                    self.phone_phb = msg["phb"] or {}
                elif "disconnect" in msg:
                    self.connected = False
                    self.client_addr = None
                    self.client_proto = 1
                    self.note(f"phone disconnected: {addr[0]}")
                    break
        except (ConnectionResetError, BrokenPipeError, OSError):
            pass
        finally:
            if pair is not None:
                self._unregister_track_client(pair)
            if self.connected and self.client_addr and self.client_addr[0] == addr[0]:
                self.connected = False
                self.client_addr = None
            try:
                conn.close()
            except OSError:
                pass

    # ---------- sign-in bridge: session export for phones (PROTOCOL.md section 2) ----------

    def _find_importer(self):
        """Locate scripts/import-login.js: repo checkout first, packaged app second."""
        candidates = [
            os.path.join(HERE, "..", "youtube-storm", "scripts", "import-login.js"),
            # Packaged V app: pc_host ships under resources/ next to resources/scripts.
            os.path.join(HERE, "..", "scripts", "import-login.js"),
            os.path.join(HERE, "scripts", "import-login.js"),
        ]
        for cand in candidates:
            if os.path.exists(cand):
                return os.path.abspath(cand)
        return None

    def _run_importer(self, script, extra_args=()):
        """One importer run; returns the script's JSON verdict or an error dict.

        The script is the same one the desktop app uses to lift cookies out of
        a real browser - Google refuses sign-in inside embedded WebViews, so
        the session has to be borrowed from a browser that can complete the
        flow, never built inside the phone's WebView.
        """
        cmd = ["node", script] + list(extra_args)
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)  # no console flash under pythonw
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True,
                                  timeout=IMPORTER_TIMEOUT_S, creationflags=flags)
        except FileNotFoundError:
            return {"ok": False, "error": "node-missing",
                    "detail": "Node.js is required to read the browser cookie stores"}
        except subprocess.TimeoutExpired:
            return {"ok": False, "error": "importer-timeout",
                    "detail": f"importer did not finish within {IMPORTER_TIMEOUT_S}s"}
        except OSError as exc:
            return {"ok": False, "error": "importer-failed", "detail": str(exc)}
        try:
            result = json.loads((proc.stdout or "").strip())
            return result if isinstance(result, dict) else {"ok": False, "error": "bad-output"}
        except ValueError:
            return {"ok": False, "error": "bad-output",
                    "detail": (proc.stderr or proc.stdout or "")[-200:]}

    def _export_session(self):
        """Answer {"get":"session"}: lift a YouTube/Google session off this PC.

        Tries the installed browsers first (the freshest daily-driver session),
        then the V desktop app's own profile. A source only wins when the
        payload actually carries auth cookies (LOGIN_INFO/SAPISID/...); stray
        tracking cookies alone would leave the phone signed in to nothing.
        """
        if not self.cfg.get("session_export"):
            return {"ok": False, "error": "disabled",
                    "detail": "session export is turned off (session_export in host settings)"}
        script = self._find_importer()
        if not script:
            return {"ok": False, "error": "importer-missing",
                    "detail": "scripts/import-login.js not found next to pc_host"}
        profile = os.path.join(os.environ.get("APPDATA", ""), "V")
        attempts = [((), "browsers")]
        if os.path.isdir(profile):
            attempts.append(((f"--profile={profile}",), "v-app"))
        best = None
        for extra, label in attempts:
            result = self._run_importer(script, extra)
            if not result.get("ok"):
                continue
            result["source"] = label
            cookies = result.get("cookies") or []
            if any(c.get("name") in AUTH_COOKIE_NAMES for c in cookies):
                return result
            if best is None:
                best = result
        if best is not None:
            best["ok"] = False
            best["error"] = "no-auth-cookies"
            best["detail"] = ("found YouTube cookies but no sign-in cookies "
                              "(LOGIN_INFO/SAPISID/...); sign in to music.youtube.com "
                              "in a browser on this PC first")
            return best
        return {"ok": False, "error": "not-logged-in",
                "detail": "no YouTube Music session in any browser or the V app on this PC"}

    # ---------- v2 protocol (PROTOCOL.md) ----------

    def _handle_v2_hello(self, h, addr, conn):
        """Capability negotiation + session bookkeeping (PROTOCOL.md §2)."""
        listen = int(h.get("listen_port") or self.args.stream_port)
        resume = h.get("resume") or {}
        resuming = bool(resume.get("session_id"))
        self.client_addr = (h.get("addr") or addr[0], listen)
        self.client_proto = 2
        self.connected = True
        self.session_id = resume.get("session_id") or uuid.uuid4().hex[:16]
        caps = h.get("caps") or {}
        rates = [r for r in (caps.get("rates") or []) if r in SUPPORTED_RATES]
        cur = int(self.cfg.get("sample_rate"))
        if rates and cur not in rates:
            pick = max(rates)
            self.note(f"phone caps {rates}; host rate {cur} -> {pick}")
            self.cfg.update({"sample_rate": pick})
            cur = pick
        pair = self._register_track_client(conn)
        self._broadcast_track({"v2_ack": {
            "proto": 2,
            "session_id": self.session_id,
            "negotiated": {
                "sample_rate": cur,
                "channels": 2,
                "bit_depth": 16,
                "codec": RATE_TO_CODEC.get(cur, 0),
                "frame_ms": int(self.cfg.get("frame_ms")),
                "buffer_target_ms": 60,
            },
            "host_id": self.hostname,
            "resume_ok": resuming,
            "host_us": time.perf_counter_ns() // 1000,
            "volume_scalar": self.volume_scalar,
        }})
        self.note(f"v2 phone {self.client_addr[0]}:{listen} connected "
                  f"(session {self.session_id[:8]})")
        return pair

    def set_volume(self, scalar):
        """Move the single gain authority and push it to the phone (15 ms ramp there)."""
        self.volume_scalar = max(0.0, min(1.0, float(scalar)))
        if self.connected and self.client_addr:
            self._broadcast_track({"volume": {"scalar": self.volume_scalar,
                                              "ramp_ms": 15, "source": "host"}})
        self.note(f"volume scalar -> {self.volume_scalar:.2f}")
        return self.volume_scalar

    def heartbeat_thread(self):
        """1 Hz host heartbeat + stale-peer detection (PROTOCOL.md §3)."""
        last = self.packets
        while True:
            time.sleep(HB_INTERVAL)
            pps = self.packets - last
            last = self.packets
            if self.connected and self.client_addr:
                self._broadcast_track({"hb": {
                    "host_us": time.perf_counter_ns() // 1000,
                    "pps": pps,
                    "lost_frames": self.overruns,
                    "uptime_s": int(time.time() - self.started_at),
                    "device": getattr(self, "device_name", "-"),
                    "state": "streaming" if self._streaming else "idle",
                    "volume_scalar": self.volume_scalar,
                    "session_id": self.session_id,
                }})
                if time.time() - self.last_phone_ctl > STALE_AFTER:
                    self.note("phone went stale; stopped unicast until it returns")
                    self.connected = False
                    self.client_addr = None
                    self.client_proto = 1

    # ---------- dashboard ----------

    def status(self):
        # Pure read. The streaming rate is computed and owned by telemetry();
        # this method only reads the stored values, so the dashboard HTTP
        # handler can poll it any time without stealing the telemetry delta.
        return {
            "hostname": self.hostname,
            "ip": self.local_ip,
            "device": getattr(self, "device_name", "-"),
            "capture_error": self.capture_error,
            "pps": self._rate_pps,
            "bitrate_kbps": self._rate_bitrate_kbps,
            "latency_ms": self.latency_ms,
            "connected": self.connected,
            "client_addr": f"{self.client_addr[0]}:{self.client_addr[1]}" if self.client_addr else "",
            "overruns": self.overruns,
            "volume_scalar": self.volume_scalar,
            "client_proto": self.client_proto,
            "session_id": self.session_id,
            "phb": self.phone_phb,
            "ports": {"stream": self.args.stream_port,
                      "control": self.args.control_port,
                      "discovery": self.args.discovery_port,
                      "dashboard": self.args.dashboard_port},
            "settings": self.cfg.snapshot(),
            "track": {k: v for k, v in (self.now_playing.state or {}).items() if k != "art_b64"},
            "bridge": {
                "file": self.args.bridge_file,
                "vstate_age_s": (round(time.time() - self._last_vstate_at, 1)
                                 if self._last_vstate_at else None),
                "playlists": len((self._last_vstate or {}).get("playlists") or []),
                "queue": len((self._last_vstate or {}).get("queue") or []),
            },
            "devices": self.devices,
            "supported_rates": list(SUPPORTED_RATES),
            "log": self.log_lines(),
        }

    def make_handler(self):
        host = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):  # keep the console clean
                pass

            def _send(self, code, body, ctype="application/json"):
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                try:
                    self.send_response(code)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # browser went away mid-response; not an error worth logging

            def do_GET(self):
                if self.path.startswith("/api/status"):
                    self._send(200, host.status())
                elif self.path.startswith("/api/pair"):
                    self._send(200, host.pair_info())
                elif self.path.startswith("/api/qr.svg"):
                    svg = host.qr_svg()
                    if svg is None:
                        self._send(501, {"error": "qrcode not installed (pip install qrcode)"})
                    else:
                        self._send(200, svg, "image/svg+xml")
                elif self.path in ("/", "/index.html"):
                    try:
                        with open(os.path.join(HERE, "dashboard.html"), "rb") as fh:
                            self._send(200, fh.read(), "text/html; charset=utf-8")
                    except OSError:
                        self._send(500, {"error": "dashboard.html missing"})
                else:
                    self._send(404, {"error": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                if self.path.startswith("/api/settings"):
                    body = _parse_json(raw) or {}
                    applied, rejected = host.cfg.update(body)
                    if rejected:
                        host.note(f"rejected settings: {json.dumps(rejected)}")
                    self._send(200, {"applied": applied, "rejected": rejected})
                elif self.path.startswith("/api/restart"):
                    threading.Thread(target=host.restart_capture, daemon=True).start()
                    self._send(200, {"ok": True})
                elif self.path.startswith("/api/quit"):
                    self._send(200, {"ok": True})
                    threading.Thread(target=host.shutdown, daemon=True).start()
                elif self.path.startswith("/api/volume"):
                    body = _parse_json(raw) or {}
                    scalar = host.set_volume(body.get("scalar", 1.0))
                    self._send(200, {"volume_scalar": scalar})
                elif self.path.startswith("/api/rescan"):
                    host._enumerate_devices()
                    self._send(200, {"devices": host.devices})
                else:
                    self._send(404, {"error": "not found"})

        return Handler

    def dashboard_thread(self):
        srv = ThreadingHTTPServer(("127.0.0.1", self.args.dashboard_port), self.make_handler())
        srv.serve_forever()

    # ---------- telemetry & run ----------

    def telemetry(self):
        last = self.packets
        while True:
            time.sleep(TELEMETRY_INTERVAL)
            now = self.packets
            delta = now - last
            last = now
            rate = int(self.cfg.get("sample_rate"))
            frame_ms = int(self.cfg.get("frame_ms"))
            frame_bytes = int(rate * frame_ms / 1000) * 2 * 2
            self._rate_pps = delta / TELEMETRY_INTERVAL
            self._rate_bitrate_kbps = (delta * frame_bytes * 8) / (TELEMETRY_INTERVAL * 1000)
            s = self.status()
            latency = f"{s['latency_ms']:.1f}ms" if s["latency_ms"] else "n/a"
            print(f"[telemetry] device={s['device']} pps={s['pps']:.1f} "
                  f"bitrate={s['bitrate_kbps']:.1f}kbps latency={latency} "
                  f"gain={s['settings']['host_gain_db']}dB "
                  f"client={'connected' if s['connected'] else 'waiting'}", flush=True)

    def shutdown(self):
        self.note("quit requested")
        self.stop_mdns()  # withdraw _wpaudio._tcp so phones don't see a ghost host
        time.sleep(0.3)  # let the HTTP response flush first
        os._exit(0)

    def run(self):
        threads = [
            threading.Thread(target=self.discovery_thread, daemon=True, name="wpaudio-discovery"),
            threading.Thread(target=self.control_thread, daemon=True, name="wpaudio-control"),
            threading.Thread(target=self.telemetry, daemon=True, name="wpaudio-telemetry"),
            threading.Thread(target=self.track_thread, daemon=True, name="wpaudio-track"),
            threading.Thread(target=self.heartbeat_thread, daemon=True, name="wpaudio-heartbeat"),
        ]
        self.now_playing.start()
        if self.args.dashboard_port:
            threads.append(threading.Thread(target=self.dashboard_thread, daemon=True, name="wpaudio-dashboard"))
        for t in threads:
            t.start()
        self.restart_capture()
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            self.note("shutting down")
            self._stop_audio.set()


def _apply_gain(pcm, gain_db):
    """Apply dB gain to 16-bit little-endian PCM with hard clipping."""
    import array
    a = array.array("h")
    a.frombytes(pcm)
    factor = 10.0 ** (gain_db / 20.0)
    for i, s in enumerate(a):
        v = int(s * factor)
        a[i] = -32768 if v < -32768 else (32767 if v > 32767 else v)
    return a.tobytes()


def _parse_json(raw):
    try:
        obj = json.loads(raw.decode("utf-8", "ignore"))
        return obj if isinstance(obj, dict) else None
    except (ValueError, UnicodeDecodeError):
        return None


def list_devices():
    p = pyaudio.PyAudio()
    print("WASAPI loopback devices (use --device-name <name> or --device-index <index>):")
    for dev in p.get_loopback_device_info_generator():
        print(f"  [{dev['index']}] {dev['name']}  default {int(dev['defaultSampleRate'])} Hz")
    p.terminate()


def main():
    ap = argparse.ArgumentParser(description="wpaudio PC host")
    ap.add_argument("--sample-rate", type=int, default=None, help=f"one of {', '.join(map(str, SUPPORTED_RATES))}")
    ap.add_argument("--frame-ms", type=int, default=None, help="5, 10 or 20 ms frames")
    ap.add_argument("--device-index", type=int, default=None, help="loopback device index (see --list-devices)")
    ap.add_argument("--device-name", default=None,
                    help="loopback device name; stable across index reshuffles (see --list-devices)")
    ap.add_argument("--stream-port", type=int, default=STREAM_PORT)
    ap.add_argument("--control-port", type=int, default=CONTROL_PORT)
    ap.add_argument("--discovery-port", type=int, default=DISCOVERY_PORT)
    ap.add_argument("--dashboard-port", type=int, default=DASHBOARD_PORT, help="0 disables the web dashboard")
    default_bridge_dir = os.path.join(os.environ.get("APPDATA", HERE), "V")
    ap.add_argument("--bridge-file", default=os.path.join(default_bridge_dir, "bridge.json"),
                    help="state file the V desktop app writes (relayed to phones)")
    ap.add_argument("--cmd-file", default=os.path.join(default_bridge_dir, "cmd.json"),
                    help="command file written for the V desktop app to pick up")
    ap.add_argument("--list-devices", action="store_true", help="print loopback devices and exit")
    ap.add_argument("--multi-instance", action="store_true",
                    help="skip the single-instance lock (dev/testing only)")
    args = ap.parse_args()

    if args.list_devices:
        list_devices()
        return
    if args.sample_rate is not None and args.sample_rate not in SUPPORTED_RATES:
        ap.error(f"--sample-rate must be one of {', '.join(map(str, SUPPORTED_RATES))}")

    try:
        host = Host(args)
    except OSError as exc:
        print(f"cannot start: {exc}", flush=True)
        sys.exit(2)
    host.run()


if __name__ == "__main__":
    main()
