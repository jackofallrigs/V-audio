#!/usr/bin/env python3
"""
pc_host.py - Windows PC Audio Host (wpaudio)

WASAPI loopback capture -> 16-bit PCM over UDP on the LAN, with a TCP JSON control
channel (handshake + latency ping), UDP broadcast discovery, and a local web
dashboard for changing host settings while it runs.

Usage:
    py pc_host.py                       # defaults, dashboard at http://127.0.0.1:8765
    py pc_host.py --list-devices        # see loopback device indexes
    py pc_host.py --device-index 3      # capture from a specific output device
    py pc_host.py --sample-rate 44100 --frame-ms 20

Dependencies: pip install pyaudiowpatch
"""

import argparse
import collections
import json
import os
import socket
import struct
import sys
import threading
import time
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

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "host_settings.json")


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
        if args.sample_rate is not None:
            self.cfg.update({"sample_rate": args.sample_rate})
        if args.frame_ms is not None:
            self.cfg.update({"frame_ms": args.frame_ms})

        self.seq = 0
        self.packets = 0
        self.last_packets = 0
        self.dropped = 0
        self.client_addr = None
        self.connected = False
        self.latency_ms = None
        self.local_ip = get_local_ip()
        self.hostname = socket.gethostname()
        self.devices = []
        self.log = collections.deque(maxlen=LOG_LINES)
        self._log_lock = threading.Lock()
        self._gate = threading.Lock()      # serialises capture restarts
        self._stop_audio = threading.Event()
        self._audio_thread_obj = None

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
        if "sample_rate" in changed or "device_index" in changed or "frame_ms" in changed:
            threading.Thread(target=self.restart_capture, daemon=True).start()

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
        """Resolve the configured device index, falling back to the default loopback.

        A stale index (device unplugged, enumeration shifted) must NOT kill the
        pipeline: if the configured index cannot be resolved, note it and fall
        through to the default WASAPI loopback instead of raising.
        """
        p = pyaudio.PyAudio()
        try:
            idx = int(self.cfg.get("device_index") or 0)
            if idx:
                try:
                    info = p.get_device_info_by_index(idx)
                except Exception as exc:
                    self.note(f"device {idx} unavailable ({exc}); using default loopback")
                    info = None
                if info and info.get("isLoopbackDevice", False):
                    return info
                if info is not None:
                    self.note(f"device {idx} is not a loopback endpoint; using default loopback")
            return p.get_default_wasapi_loopback()
        finally:
            p.terminate()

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
        """WASAPI loopback capture -> framed UDP packets."""
        rate = int(self.cfg.get("sample_rate"))
        frame_ms = int(self.cfg.get("frame_ms"))
        frames = max(1, int(rate * frame_ms / 1000))
        try:
            dev = self._pick_loopback()
        except Exception as exc:
            self.note(f"no loopback device available: {exc}")
            return
        self.device_name = dev["name"]
        p = pyaudio.PyAudio()
        stream = None
        try:
            stream = p.open(rate=rate,
                            channels=2,
                            format=pyaudio.paInt16,
                            input=True,
                            frames_per_buffer=frames,
                            input_device_index=dev["index"])
        except Exception as exc:
            self.note(f"could not open {self.device_name} at {rate} Hz: {exc}")
            p.terminate()
            return
        self.note(f"capturing '{self.device_name}' @ {rate} Hz, {frame_ms} ms frames")

        try:
            while not stop.is_set():
                data = stream.read(frames, exception_on_overflow=False)
                # Host-side gain is applied here; the phone applies its own on top.
                g = float(self.cfg.get("host_gain_db"))
                if abs(g) > 1e-3:
                    data = _apply_gain(data, g)
                header = struct.pack("!I", self.seq & 0xFFFFFFFF)
                self.seq = (self.seq + 1) & 0xFFFFFFFF
                packet = header + data
                target = self.client_addr
                if target:
                    self.stream_sock.sendto(packet, target)
                    self.packets += 1
                elif self.cfg.get("send_when_idle"):
                    self.stream_sock.sendto(packet, ("255.255.255.255", self.args.stream_port))
                    self.packets += 1
        except Exception as exc:
            if not stop.is_set():
                self.note(f"audio loop stopped: {exc}")
        finally:
            try:
                stream.stop_stream()
            except Exception:
                pass
            stream.close()
            p.terminate()

    # ---------- discovery ----------

    def _host_payload(self, msg, ip=None):
        return {
            "msg": msg,
            "host": self.hostname,
            "ip": ip or self.local_ip,
            "stream_port": self.args.stream_port,
            "control_port": self.args.control_port,
            "sample_rate": int(self.cfg.get("sample_rate")),
            "channels": 2,
        }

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
                buf = b""
                if "hello" in msg:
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
                elif "disconnect" in msg:
                    self.connected = False
                    self.client_addr = None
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

    # ---------- dashboard ----------

    def status(self):
        delta = self.packets - self.last_packets
        self.last_packets = self.packets
        pps = delta / TELEMETRY_INTERVAL
        rate = int(self.cfg.get("sample_rate"))
        frame_ms = int(self.cfg.get("frame_ms"))
        frame_bytes = int(rate * frame_ms / 1000) * 2 * 2
        bitrate_kbps = (delta * frame_bytes * 8) / (TELEMETRY_INTERVAL * 1000)
        return {
            "hostname": self.hostname,
            "ip": self.local_ip,
            "device": getattr(self, "device_name", "-"),
            "pps": pps,
            "bitrate_kbps": bitrate_kbps,
            "latency_ms": self.latency_ms,
            "connected": self.connected,
            "client_addr": f"{self.client_addr[0]}:{self.client_addr[1]}" if self.client_addr else "",
            "dropped": self.dropped,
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
        while True:
            time.sleep(TELEMETRY_INTERVAL)
            s = self.status()
            latency = f"{s['latency_ms']:.1f}ms" if s["latency_ms"] else "n/a"
            print(f"[telemetry] device={s['device']} pps={s['pps']:.1f} "
                  f"bitrate={s['bitrate_kbps']:.1f}kbps latency={latency} "
                  f"gain={s['settings']['host_gain_db']}dB "
                  f"client={'connected' if s['connected'] else 'waiting'}", flush=True)

    def shutdown(self):
        self.note("quit requested")
        time.sleep(0.3)  # let the HTTP response flush first
        os._exit(0)

    def run(self):
        threads = [
            threading.Thread(target=self.discovery_thread, daemon=True, name="wpaudio-discovery"),
            threading.Thread(target=self.control_thread, daemon=True, name="wpaudio-control"),
            threading.Thread(target=self.telemetry, daemon=True, name="wpaudio-telemetry"),
            threading.Thread(target=self.track_thread, daemon=True, name="wpaudio-track"),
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
    print("WASAPI loopback devices (use --device-index <index>):")
    for dev in p.get_loopback_device_info_generator():
        print(f"  [{dev['index']}] {dev['name']}  default {int(dev['defaultSampleRate'])} Hz")
    p.terminate()


def main():
    ap = argparse.ArgumentParser(description="wpaudio PC host")
    ap.add_argument("--sample-rate", type=int, default=None, help=f"one of {', '.join(map(str, SUPPORTED_RATES))}")
    ap.add_argument("--frame-ms", type=int, default=None, help="5, 10 or 20 ms frames")
    ap.add_argument("--device-index", type=int, default=None, help="loopback device index (see --list-devices)")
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
    args = ap.parse_args()

    if args.list_devices:
        list_devices()
        return
    if args.sample_rate is not None and args.sample_rate not in SUPPORTED_RATES:
        ap.error(f"--sample-rate must be one of {', '.join(map(str, SUPPORTED_RATES))}")

    host = Host(args)
    host.run()


if __name__ == "__main__":
    main()
