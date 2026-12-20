import time
from media_nowplaying import NowPlaying

np = NowPlaying()
np.start()
time.sleep(1.0)
for i in range(2):
    st = np.poll()
    keys = {k: (len(v) if k == "art_b64" and isinstance(v, str) else v) for k, v in st.items()}
    print(i, keys)
    time.sleep(2.0)
