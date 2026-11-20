"""WLED realtime UDP (DRGB/DNRGB, port 21324) and DDP (port 4048)."""
import socket

import numpy as np

from .base import LanDriver

DRGB_MAX = 490       # WLED: DRGB carries at most 490 LEDs per packet
DNRGB_CHUNK = 489    # DNRGB: 489 LEDs per packet (1472-byte UDP payload)
DDP_CHUNK = 480      # DDP: 480 LEDs = 1440 data bytes per packet
TIMEOUT_S = 2        # WLED returns to its own effect after this many seconds without data


def drgb_packets(rgb_u8, timeout=TIMEOUT_S):
    """Serialize a frame for WLED's UDP realtime protocol. Returns a list of byte packets."""
    data = np.ascontiguousarray(rgb_u8, dtype=np.uint8).reshape(-1, 3)
    n = len(data)
    if n <= DRGB_MAX:
        return [bytes([2, timeout]) + data.tobytes()]
    pkts = []
    for start in range(0, n, DNRGB_CHUNK):
        chunk = data[start:start + DNRGB_CHUNK]
        pkts.append(bytes([4, timeout, (start >> 8) & 0xFF, start & 0xFF]) + chunk.tobytes())
    return pkts


def ddp_packets(rgb_u8, seq=1):
    """Serialize a frame as DDP (10-byte header, push flag on the last chunk)."""
    data = np.ascontiguousarray(rgb_u8, dtype=np.uint8).reshape(-1).tobytes()
    pkts = []
    step = DDP_CHUNK * 3
    total = len(data)
    for off in range(0, max(total, 1), step):
        payload = data[off:off + step]
        last = off + step >= total
        flags = 0x40 | (0x01 if last else 0x00)  # version 1, push on last packet
        hdr = bytes([flags, seq & 0x0F, 0x01, 0x01]) + off.to_bytes(4, "big") + len(payload).to_bytes(2, "big")
        pkts.append(hdr + payload)
    return pkts


class WledDriver(LanDriver):
    threaded = False  # UDP sendto is non-blocking

    def __init__(self, cfg):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        self.seq = 0
        super().__init__(cfg)
        self.status = "sendet"

    def _push(self, rgb_u8):
        if self.closed:
            return False
        addr = (self.cfg["host"], int(self.cfg["port"]))
        if self.cfg.get("protocol") == "ddp":
            self.seq = (self.seq % 15) + 1
            pkts = ddp_packets(rgb_u8, self.seq)
        else:
            pkts = drgb_packets(rgb_u8)
        try:
            for p in pkts:
                if self.closed:
                    return False
                self.sock.sendto(p, addr)
            self.sent += 1
            self.status, self.error = "sendet", ""
        except OSError as e:  # unreachable host, buffer full …
            self.status, self.error = "offline", str(e)
        return True

    def _close(self):
        self.sock.close()
