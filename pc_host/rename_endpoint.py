"""Show or rename Windows audio endpoint display names.

Read:    py rename_endpoint.py
Write:   py rename_endpoint.py "CABLE Input" "V audio"    (needs admin)

The name is the REG_SZ value "{a45c254e-df1c-4efd-8020-67d146a850e0},2" under
HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render\{GUID}\Properties.
Windows shows it as "<this name> (<driver name>)", so renaming "CABLE Input" to
"V audio" displays as "V audio (VB-Audio Virtual Cable)". Restart the Windows
Audio service afterwards to make it take effect.
"""
import sys
import winreg

BASE = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render"
FRIENDLY = "{a45c254e-df1c-4efd-8020-67d146a850e0},2"


def out(text):
    sys.stdout.buffer.write((text + "\n").encode("utf-8", "replace"))


def endpoints():
    rows = []
    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, BASE) as root:
        for i in range(winreg.QueryInfoKey(root)[0]):
            guid = winreg.EnumKey(root, i)
            try:
                with winreg.OpenKey(root, guid + r"\Properties") as props:
                    name, kind = winreg.QueryValueEx(props, FRIENDLY)
            except OSError:
                continue
            if kind == winreg.REG_SZ:
                rows.append((guid, name))
    return rows


def main():
    if len(sys.argv) == 1:
        for guid, name in endpoints():
            out(f"{name:34s} {guid}")
        return
    match, new_name = sys.argv[1], sys.argv[2]
    hits = 0
    for guid, name in endpoints():
        if match.lower() not in name.lower():
            continue
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            BASE + "\\" + guid + r"\Properties", 0,
                            winreg.KEY_SET_VALUE) as props:
            winreg.SetValueEx(props, FRIENDLY, 0, winreg.REG_SZ, new_name)
        out(f"renamed {name!r} -> {new_name!r}   ({guid})")
        hits += 1
    if not hits:
        out(f"no endpoint name contains {match!r}")


if __name__ == "__main__":
    main()
