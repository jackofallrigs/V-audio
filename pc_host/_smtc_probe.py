import asyncio
from winrt.windows.media.control import GlobalSystemMediaTransportControlsSessionManager as Mgr


async def main():
    mgr = await Mgr.request_async()
    print("apps:", [s.source_app_user_model_id for s in mgr.get_sessions()])
    s = mgr.get_current_session()
    if not s:
        print("no active session")
        return
    md = await s.try_get_media_properties_async()
    print("app:", s.source_app_user_model_id)
    print("title:", md.title)
    print("artist:", md.artist)
    print("album:", md.album_title)
    print("playback:", s.get_playback_info().playback_status)
    tl = s.get_timeline_properties()
    if tl:
        print("position:", tl.position, "end:", tl.end_time)
    print("thumbnail:", md.thumbnail)


asyncio.run(main())
