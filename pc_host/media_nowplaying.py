"""
media_nowplaying.py - reads the Windows media session (SMTC) so the phone can show
what is actually playing on the PC: title, artist, album, playback position, and
the album art.

SMTC is what Spotify, Music, Foobar, Brave/Chrome (YouTube, Music), VLC etc. all
publish, so anything that shows up in the Windows volume flyout shows up here.

The winrt bindings are optional: if they are missing (pip install
winrt-Windows.Media.Control winrt-Windows.Storage.Streams) the host keeps running
and simply reports no track.
"""

import asyncio
import hashlib
import io
import time

ART_MAX_PX = 360          # phone card is ~120dp; 360px covers 3x density
ART_MAX_BYTES = 90_000    # keep the control-channel frame small

try:
    from winrt.windows.media.control import (
        GlobalSystemMediaTransportControlsSessionManager as _SessionMgr,
    )
    from winrt.windows.storage.streams import DataReader as _DataReader
    _WINRT_OK = True
except ImportError:  # pragma: no cover - host must still run without it
    _WINRT_OK = False

try:
    from PIL import Image as _Image
except ImportError:
    _Image = None


class NowPlaying:
    """Snapshot of the current media session, refreshed by poll()."""

    def __init__(self):
        self._loop = None
        self._thread = None
        self._mgr = None
        self._session = None
        self._art_id = ""
        self._art_b64 = ""
        self._art_fetched_at = 0.0
        self._pos_anchor = None   # (title, position_ms, sampled_at)
        self.state = {"present": False}

    # ---------- public ----------

    def start(self):
        """Spin up a private event loop; WinRT calls must stay on one thread."""
        if not _WINRT_OK:
            return

        def run():
            self._loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self._loop)
            self._loop.run_forever()

        self._thread = __import__("threading").Thread(target=run, daemon=True, name="wpaudio-smtc")
        self._thread.start()

    def poll(self):
        """Refresh the snapshot; returns the dict the phone receives."""
        if not _WINRT_OK or self._loop is None:
            return self.state
        try:
            fut = asyncio.run_coroutine_threadsafe(self._read(), self._loop)
            state = fut.result(timeout=3.0)
        except Exception:
            # A media app closing mid-read is routine; keep the last known track
            # rather than blanking the card.
            return self.state
        self.state = state
        return state

    def transport(self, action):
        """Forward play/pause/skip to whatever app owns the session."""
        if not _WINRT_OK or self._loop is None:
            return False
        try:
            fut = asyncio.run_coroutine_threadsafe(self._transport(action), self._loop)
            return bool(fut.result(timeout=3.0))
        except Exception:
            return False

    # ---------- internals ----------

    def _smooth_position(self, out):
        """Advance the playhead locally between SMTC updates.

        Browsers (Brave/YouTube) only push timeline changes on seek/play-pause, so
        the reported position can sit frozen for minutes. Re-anchor whenever the
        app reports a position that jumps backwards or is clearly newer, otherwise
        count elapsed time while the status says 'playing'.
        """
        now = time.time()
        title = out["title"]
        reported = out["position_ms"]
        anchor = self._pos_anchor
        if (anchor is None or anchor[0] != title or abs(reported - anchor[1]) > 3000
                or out["status"] != 4):
            self._pos_anchor = (title, reported, now)
            return reported
        elapsed = int((now - anchor[2]) * 1000)
        pos = anchor[1] + elapsed
        if out["duration_ms"] and pos > out["duration_ms"]:
            pos = reported
            self._pos_anchor = (title, pos, now)
        return pos

    async def _read(self):
        if self._mgr is None:
            self._mgr = await _SessionMgr.request_async()
        session = self._mgr.get_current_session()
        if session is None:
            self._session = None
            return {"present": False}
        self._session = session

        props = await session.try_get_media_properties_async()
        info = session.get_playback_info()
        timeline = session.get_timeline_properties()

        title = (props.title or "").strip()
        if not title:
            return {"present": False}

        out = {
            "present": True,
            "title": title,
            "artist": (props.artist or "").strip(),
            "album": (props.album_title or "").strip(),
            "status": int(info.playback_status),   # 4 = playing, 3 = paused, 5 = stopped
            "app": (session.source_app_user_model_id or "").split("!")[0],
            "position_ms": int(timeline.position.total_seconds() * 1000) if timeline else 0,
            "duration_ms": int(timeline.end_time.total_seconds() * 1000) if timeline else 0,
        }
        out["position_ms"] = self._smooth_position(out)

        art = await self._artwork(props)
        if art:
            art_id, art_b64 = art
            out["art_id"] = art_id
            # Only ship the bytes once per artwork; the phone caches by art_id.
            if art_id != self._art_id:
                self._art_id = art_id
                self._art_b64 = art_b64
                self._art_fetched_at = time.time()
            out["art_b64"] = self._art_b64
        return out

    async def _artwork(self, props):
        ref = props.thumbnail
        if ref is None:
            return None
        try:
            stream = await ref.open_read_async()
            size = stream.size
            if not size or size > 8 * 1024 * 1024:
                return None
            # pywinrt read_bytes() fills a caller-supplied writable buffer;
            # DataReader must be built on an input stream taken at position 0.
            reader = _DataReader(stream.get_input_stream_at(0))
            await reader.load_async(size)
            buf = bytearray(size)
            reader.read_bytes(buf)
            raw = bytes(buf)
        except Exception:
            return None
        if not raw:
            return None

        if _Image is not None:
            try:
                img = _Image.open(io.BytesIO(raw))
                img.thumbnail((ART_MAX_PX, ART_MAX_PX))
                if img.mode not in ("RGB", "L"):
                    img = img.convert("RGB")
                buf = io.BytesIO()
                img.save(buf, "JPEG", quality=82)
                raw = buf.getvalue()
            except Exception:
                pass  # fall back to whatever the app gave us

        if len(raw) > ART_MAX_BYTES:
            return None
        import base64
        digest = hashlib.sha1(raw).hexdigest()[:16]
        return digest, base64.b64encode(raw).decode("ascii")

    async def _transport(self, action):
        s = self._session or self._mgr.get_current_session()
        if s is None:
            return False
        try:
            if action == "playpause":
                info = s.get_playback_info()
                if int(info.playback_status) == 4:
                    await s.try_pause_async()
                else:
                    await s.try_play_async()
            elif action == "next":
                await s.try_skip_next_async()
            elif action == "prev":
                await s.try_skip_previous_async()
            elif action == "stop":
                await s.try_stop_async()
            else:
                return False
            return True
        except Exception:
            return False
