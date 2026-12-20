#!/usr/bin/env python3
"""
Runtime configuration for the wpaudio PC host.

A tiny JSON-backed settings object that can be changed while the host is running,
either from the local dashboard (http://127.0.0.1:8765) or over the TCP control
channel with a {"set": {...}} message.
"""

import json
import os
import secrets
import threading

DEFAULTS = {
    # Stable per-install identity, minted once on first start and read-only after.
    # Advertised in the mDNS TXT record (sid) and encoded in the pairing QR (hid),
    # per PROTOCOL.md section 6.
    "host_id": "",
    # 0 means "use the default output device's loopback" (see --list-devices).
    "device_index": 0,
    # Durable key for the capture device: WASAPI loopback indexes reshuffle when
    # the device graph changes (plug/unplug, reboot, driver update), so the name
    # the user picked is preferred at resolve time and device_index is a fallback.
    "device_name": "",
    "sample_rate": 48000,
    "channels": 2,
    "frame_ms": 10,
    "host_gain_db": 0.0,      # applied by the PC before sending
    "send_when_idle": False,  # v2: PCM only flows to a connected phone (audit D-fix)
    "verbose": False,         # log every control/discovery message
    # Sign-in bridge: let a paired phone pull this PC's YouTube/Google session
    # cookies over the control channel ({"get":"session"}). The control channel
    # is unauthenticated - every LAN device can already drive the host - so
    # this follows the same trust model; switch it off on untrusted networks.
    "session_export": True,
}

SUPPORTED_RATES = (44100, 48000)
VALID_FRAME_MS = (5, 10, 20)
GAIN_DB_MIN, GAIN_DB_MAX = -24.0, 12.0


class Config:
    """Thread-safe settings with change listeners and on-disk persistence."""

    def __init__(self, path=None):
        self._lock = threading.RLock()
        self._values = dict(DEFAULTS)
        self._listeners = []
        self.path = path
        if path and os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    stored = json.load(fh)
                if isinstance(stored, dict):
                    for key in DEFAULTS:
                        if key in stored:
                            self._values[key] = stored[key]
                    self._migrate_v2(stored)
            except (OSError, ValueError):
                pass
        if not self._values.get("host_id"):
            # First start on this machine: mint the stable identity used by
            # mDNS (sid) and the pairing QR (hid).
            self._values["host_id"] = secrets.token_hex(4)
            self._save()

    def _migrate_v2(self, stored):
        """One-time v2 migration: idle PCM broadcast off by default (audit D-fix).

        Marker file next to the config so a user who deliberately re-enables
        send_when_idle later is not silently flipped back on every start.
        """
        marker = self.path + ".v2migrated"
        if os.path.exists(marker):
            return
        try:
            if stored.get("send_when_idle") is True:
                self._values["send_when_idle"] = False
            with open(marker, "w", encoding="utf-8") as fh:
                fh.write("1")
        except OSError:
            pass

    def add_listener(self, fn):
        """fn(changed: dict) runs after every accepted change."""
        with self._lock:
            self._listeners.append(fn)

    def get(self, key):
        with self._lock:
            return self._values.get(key, DEFAULTS.get(key))

    def snapshot(self):
        with self._lock:
            return dict(self._values)

    def _save(self):
        """Persist to disk (best effort) so settings survive a host restart."""
        if not self.path:
            return
        try:
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(self.snapshot(), fh, indent=2)
            os.replace(tmp, self.path)
        except OSError:
            pass

    def update(self, changes):
        """Apply validated changes. Returns (applied, rejected) as dicts."""
        applied, rejected = {}, {}
        with self._lock:
            for key, raw in changes.items():
                if key not in DEFAULTS:
                    rejected[key] = "unknown setting"
                    continue
                if key == "host_id":
                    rejected[key] = "read-only (minted once per install)"
                    continue
                try:
                    value = _coerce(key, raw)
                except (TypeError, ValueError) as exc:
                    rejected[key] = str(exc)
                    continue
                if self._values[key] != value:
                    self._values[key] = value
                    applied[key] = value
        if applied:
            self._save()
            for fn in list(self._listeners):
                try:
                    fn(applied)
                except Exception:  # a listener must never break the caller
                    pass
        return applied, rejected


def _coerce(key, raw):
    if key == "device_index":
        value = int(raw)
        if value < 0 or value > 65535:
            raise ValueError("device_index out of range")
        return value
    if key == "device_name":
        if not isinstance(raw, str):
            raise ValueError("device_name must be a string")
        return raw.strip()
    if key == "sample_rate":
        value = int(raw)
        if value not in SUPPORTED_RATES:
            raise ValueError("sample_rate must be one of " + ", ".join(map(str, SUPPORTED_RATES)))
        return value
    if key == "channels":
        value = int(raw)
        if value != 2:
            # Loopback capture is stereo; the phone does mono/left/right routing.
            raise ValueError("channels is fixed at 2 (routing happens on the phone)")
        return value
    if key == "frame_ms":
        value = int(raw)
        if value not in VALID_FRAME_MS:
            raise ValueError("frame_ms must be one of " + ", ".join(map(str, VALID_FRAME_MS)))
        return value
    if key == "host_gain_db":
        value = float(raw)
        if value < GAIN_DB_MIN or value > GAIN_DB_MAX:
            raise ValueError(f"gain_db must be between {GAIN_DB_MIN} and {GAIN_DB_MAX}")
        return round(value, 1)
    if key in ("send_when_idle", "verbose", "session_export"):
        if isinstance(raw, str):
            return raw.strip().lower() in ("1", "true", "yes", "on")
        return bool(raw)
    return raw
