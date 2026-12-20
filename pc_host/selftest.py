#!/usr/bin/env python3
"""Probe the PC host end-to-end: discovery reply, TCP handshake, latency ping."""
import json
import socket
import time

QUERY = b'{"msg": "discover"}'

# 1) discovery
d = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
d.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
d.settimeout(3.0)
d.sendto(QUERY, ("255.255.255.255", 5200))
try:
    data, addr = d.recvfrom(4096)
    print("discovery reply from", addr[0], "->", json.loads(data))
except socket.timeout:
    print("discovery: NO REPLY")

# 2) control handshake + ping
c = socket.create_connection(("127.0.0.1", 9100), timeout=4)
hello = {"hello": {"addr": "192.168.1.50", "port": 9600, "sample_rate": 48000,
                   "channels": 2, "bit_depth": 16}}
c.sendall(json.dumps(hello).encode())
print("ack:", c.recv(4096).decode())

sent_us = time.time_ns() // 1000
c.sendall(json.dumps({"ping": {"sent_us": sent_us}}).encode())
pong = json.loads(c.recv(4096).decode())
rtt = (time.time_ns() / 1000 - sent_us) / 1000.0
print("pong:", pong, f"loopback rtt={rtt:.2f}ms")

c.sendall(json.dumps({"get": {}}).encode())
print("settings via control channel:", c.recv(4096).decode())

c.sendall(json.dumps({"disconnect": {}}).encode())
c.close()
d.close()
