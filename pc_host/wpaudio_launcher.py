#!/usr/bin/env python3
"""
wpaudio_launcher.py - double-click launcher for the V audio PC host.

Starts (or reuses) the host, keeps it alive in a hidden background process,
opens the dashboard in your browser, and shows a small widget window with
live status plus Start / Open Dashboard / Stop buttons.

Double-click this file (pythonw association) or use the desktop shortcut.
"""

import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser

HOST_SCRIPT = "pc_host.py"
DASHBOARD_PORT = 8765
CONTROL_PORT = 9100
STATUS_URL = f"http://127.0.0.1:{DASHBOARD_PORT}/api/status"
HERE = os.path.dirname(os.path.abspath(__file__))

HTML = """<!doctype html>
<html><head><meta charset="utf-8"><title>V audio</title>
<style>
 body{margin:0;background:#12131a;color:#eef0f6;font-family:'Segoe UI',system-ui,sans-serif;user-select:none}
 .wrap{padding:14px 16px}
 h1{font-size:15px;margin:0 0 8px}
 .row{display:flex;justify-content:space-between;font-size:12.5px;margin:3px 0;color:#c7ccda}
 .row b{color:#fff;font-weight:600}
 .pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:11.5px;margin-left:6px}
 .on{background:#1e4d33;color:#7ff0ad}.off{background:#4d1e28;color:#ff9aae}
 button{width:100%;margin-top:8px;padding:8px 10px;border-radius:9px;border:1px solid #3a3f52;
        background:#262b3d;color:#eef0f6;font-size:13px;cursor:pointer}
 button:hover{background:#303752}
 #err{color:#ff9aae;font-size:12px;margin-top:8px;min-height:14px}
</style></head><body><div class="wrap">
 <h1>V audio <span id="pill" class="pill off">offline</span></h1>
 <div class="row"><span>Capture device</span><b id="dev">-</b></div>
 <div class="row"><span>Packets / sec</span><b id="pps">-</b></div>
 <div class="row"><span>Phone</span><b id="phone">-</b></div>
 <div class="row"><span>Gain</span><b id="gain">-</b></div>
 <button id="open">Open full dashboard</button>
 <button id="start">Start / restart host</button>
 <button id="stop">Stop host</button>
 <div id="err"></div>
</div>
<script>
async function refresh(){
  try{
    const r = await fetch('STATUS_URL_PLACEHOLDER', {cache:'no-store'});
    const s = await r.json();
    set('pill','online','on'); set('dev',s.device); set('pps',(s.pps||0).toFixed(0));
    set('phone', s.connected ? (s.client_addr||'connected') : 'not connected');
    set('gain', (s.settings ? s.settings.host_gain_db : '-') + ' dB'); set('err','');
  }catch(e){
    set('pill','offline','off'); set('dev','-'); set('pps','-'); set('phone','-'); set('gain','-');
  }
}
function set(id,txt,cls){const el=document.getElementById(id);el.textContent=txt;
  if(cls!==undefined){el.className='pill '+cls;}}
document.getElementById('open').onclick=()=>fetch('CMD_open').then(()=>refresh());
document.getElementById('start').onclick=()=>{set('err','starting host...');fetch('CMD_start').then(()=>setTimeout(refresh,2500));};
document.getElementById('stop').onclick=()=>fetch('CMD_stop').then(()=>setTimeout(refresh,800));
refresh(); setInterval(refresh,2000);
</script></body></html>
"""


def pythonw_or_python():
    exe = sys.executable
    if exe.lower().endswith("python.exe"):
        cand = os.path.join(os.path.dirname(exe), "pythonw.exe")
        if os.path.exists(cand):
            return cand
    return exe


class WidgetBridge:
    """Tiny local HTTP server the widget page calls for Start/Stop/Open."""

    def __init__(self, app):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        self.app = app
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _text(self, code, body):
                data = body.encode()
                self.send_response(code)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path in ("/", "/index.html"):
                    html = (HTML
                            .replace("STATUS_URL_PLACEHOLDER", f"/api/status")
                            .replace("CMD_open", "/cmd/open")
                            .replace("CMD_start", "/cmd/start")
                            .replace("CMD_stop", "/cmd/stop"))
                    self._text(200, html)
                elif self.path.startswith("/api/status"):
                    # Proxy the host's status so the widget stays same-origin (no CORS).
                    try:
                        with urllib.request.urlopen(STATUS_URL, timeout=1.5) as resp:
                            body = resp.read()
                    except OSError:
                        body = b'{"offline": true}'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path.startswith("/cmd/"):
                    cmd = self.path.split("/")[-1]
                    if cmd == "open":
                        bridge.app.open_dashboard()
                    elif cmd == "start":
                        bridge.app.start_host()
                    elif cmd == "stop":
                        bridge.app.stop_host()
                    self._text(200, "ok")
                else:
                    self._text(404, "nope")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


class App:
    def __init__(self):
        self.proc = None
        self.lock = threading.Lock()

    # ---------- host process management ----------

    def port_open(self, port=CONTROL_PORT):
        s = socket.socket()
        s.settimeout(0.4)
        try:
            return s.connect_ex(("127.0.0.1", port)) == 0
        finally:
            s.close()

    def start_host(self):
        with self.lock:
            if self.proc and self.proc.poll() is None:
                return  # our own child, still running
            if self.port_open():
                return  # host already running elsewhere; don't double it up
            creation = 0x8  # DETACHED_PROCESS
            try:
                self.proc = subprocess.Popen(
                    [pythonw_or_python(), HOST_SCRIPT],
                    cwd=HERE,
                    creationflags=creation,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            except OSError as e:
                print("failed to start host:", e)

    def stop_host(self):
        with self.lock:
            if self.proc and self.proc.poll() is None:
                self.proc.terminate()
                self.proc = None
                return
        # Host started outside this launcher (console window): ask it to quit.
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{DASHBOARD_PORT}/api/quit", method="POST")
            with urllib.request.urlopen(req, timeout=1.5):
                pass
        except OSError:
            pass

    def open_dashboard(self):
        webbrowser.open(f"http://127.0.0.1:{DASHBOARD_PORT}/")


# ---------- widget window via Edge app mode ----------

def find_msedge():
    for p in (
        os.path.join(os.environ.get("PROGRAMFILES(X86)", ""), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(os.environ.get("PROGRAMFILES", ""), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Microsoft\Edge\Application\msedge.exe"),
    ):
        if p and os.path.exists(p):
            return p
    return None


def open_widget_window(url):
    """Open the widget as a standalone Edge app window (no tabs, no address bar)."""
    edge = find_msedge()
    if not edge:
        webbrowser.open(url)
        return
    subprocess.Popen(
        [edge, f"--app={url}", "--window-size=340,420", "--window-position=60,60"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def main():
    # Single instance: if a launcher is already up, just surface its widget.
    marker = os.path.join(HERE, ".launcher_port")
    try:
        with open(marker) as fh:
            old_port = int(fh.read().strip())
        s = socket.socket()
        s.settimeout(0.4)
        alive = s.connect_ex(("127.0.0.1", old_port)) == 0
        s.close()
        if alive:
            webbrowser.open(f"http://127.0.0.1:{old_port}/")
            return
    except (OSError, ValueError):
        pass

    app = App()
    bridge = WidgetBridge(app)
    try:
        with open(marker, "w") as fh:
            fh.write(str(bridge.port))
    except OSError:
        pass

    app.start_host()
    # wait for the dashboard to answer, then show widget + full page
    deadline = time.time() + 12
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", DASHBOARD_PORT), timeout=0.5):
                break
        except OSError:
            time.sleep(0.5)

    open_widget_window(f"http://127.0.0.1:{bridge.port}/")
    app.open_dashboard()

    # keep the launcher alive while its child host runs; exit when it dies
    try:
        while True:
            if app.proc and app.proc.poll() is not None:
                app.proc = None
            time.sleep(2)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
