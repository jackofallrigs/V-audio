#!/usr/bin/env python3
"""One-shot LAN test: discovery on the LAN subnet + TCP control from a fake phone."""
import json, socket, sys

subnet = "192.168.1.255"

d = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
d.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
d.settimeout(3.0)
d.sendto(b'{"msg": "discover"}', (subnet, 5200))
try:
    data, addr = d.recvfrom(4096)
    print(f"LAN discovery OK from {addr[0]}:", json.loads(data))
except socket.timeout:
    print("LAN discovery: NO REPLY on", subnet)

# TCP control as if we were the phone at 192.168.1.9
c = socket.create_connection(("192.168.1.20", 9100), timeout=4)
hello = {"hello": {"addr": "192.168.1.9", "port": 9600, "sample_rate": 48000,
                   "channels": 2, "bit_depth": 16}}
c.sendall(json.dumps(hello).encode())
print("LAN TCP control OK:", c.recv(4096).decode())

# stay connected a few seconds so we can see if UDP arrives at the phone port
import time
time.sleep(5)
c.sendall(json.dumps({"disconnect": {}}).encode())
c.close()
print("done")
