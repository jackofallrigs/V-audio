import asyncio
import traceback
import winrt.windows.storage.streams as S
from winrt.windows.media.control import GlobalSystemMediaTransportControlsSessionManager as Mgr

cache = {}


async def main():
    mgr = await Mgr.request_async()
    s = mgr.get_current_session()
    p = await s.try_get_media_properties_async()
    stream = await p.thumbnail.open_read_async()
    size = stream.size
    try:
        reader = S.DataReader(stream.get_input_stream_at(0))
        await reader.load_async(size)
        buf = bytearray(size)
        reader.read_bytes(buf)
        print("bytes:", len(buf), bytes(buf[:8]))
        open("_art_probe.bin", "wb").write(bytes(buf))
    except Exception:
        traceback.print_exc()

    def on_tl(sess, args):
        tl = sess.get_timeline_properties()
        cache["pos"] = tl.position
        print("EVENT pos:", tl.position)

    token = s.add_timeline_properties_changed(on_tl)
    for i in range(3):
        print("polled pos:", s.get_timeline_properties().position, "event pos:", cache.get("pos"))
        await asyncio.sleep(2)
    s.remove_timeline_properties_changed(token)


asyncio.run(main())
