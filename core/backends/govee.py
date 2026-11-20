"""Govee LAN API (UDP JSON on port 4003), capped at 24 Hz."""
import json
import socket

from .base import LanDriver, mean_color


class GoveeDriver(LanDriver):
    keepalive_s = 5.0

    def __init__(self, cfg):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.on = None
        self.color = None
        super().__init__(cfg)
        self._send({"cmd": "turn", "data": {"value": 1}})  # wake the device right away
        self.on = True

    def _send(self, msg):
        self.sock.sendto(json.dumps({"msg": msg}).encode("utf-8"), (self.cfg["host"], int(self.cfg["port"])))

    def _push(self, rgb_u8):
        r, g, b = mean_color(rgb_u8)
        want_on = max(r, g, b) > 2
        if want_on != self.on:
            self._send({"cmd": "turn", "data": {"value": 1 if want_on else 0}})
            self.on = want_on
        if want_on:
            self._send({"cmd": "colorwc", "data": {"color": {"r": r, "g": g, "b": b}, "colorTemInKelvin": 0}})
            self.color = (r, g, b)
        return True

    def _close(self):
        self.sock.close()
