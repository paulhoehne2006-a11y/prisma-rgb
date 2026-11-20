"""Yeelight LAN control (TCP JSON-RPC on port 55443).

Yeelight bulbs accept roughly one command per second outside music mode, so colour updates are
capped at 1 Hz; power changes are sent immediately.
"""
import json
import socket
import time

from .base import LanDriver, mean_color


class YeelightDriver(LanDriver):
    def __init__(self, cfg):
        self.sock = None
        self.msg_id = 0
        self.power = None
        self.rgb = None
        self.bright = None
        self._next_connect = 0.0
        super().__init__(cfg)
        self.rate_cap = 0.0  # handled per command below (power is urgent, colour is throttled)
        self._last_color_t = 0.0

    def _connect(self):
        if self.sock is not None:
            return
        now = time.monotonic()
        if now < self._next_connect:
            raise ConnectionError("Wartet auf erneuten Verbindungsversuch")
        try:
            s = socket.create_connection((self.cfg["host"], int(self.cfg["port"])), timeout=0.8)
            s.settimeout(0.8)
            self.sock = s
        except OSError:
            self._next_connect = now + 3.0
            raise

    def _cmd(self, method, params):
        self._connect()
        self.msg_id += 1
        line = json.dumps({"id": self.msg_id, "method": method, "params": params}) + "\r\n"
        try:
            self.sock.sendall(line.encode("utf-8"))
            try:
                self.sock.recv(1024)  # bulbs reply {"id":..,"result":["ok"]}; drain it
            except socket.timeout:
                pass
        except OSError:
            self._close()
            raise

    def _push(self, rgb_u8):
        r, g, b = mean_color(rgb_u8)
        m = max(r, g, b)
        want_on = m > 2
        if want_on != self.power:
            self._cmd("set_power", ["on" if want_on else "off", "sudden", 0])
            self.power = want_on
        if not want_on:
            return True
        # colour and brightness separately: the bulb renders hue at full value and dims via set_bright
        rgb = (int(r * 255 / m), int(g * 255 / m), int(b * 255 / m))
        bright = max(1, min(100, int(round(m / 255 * 100))))
        now = time.monotonic()
        if now - self._last_color_t < 1.0:
            with self._cv:  # retry later with the newest frame
                if self._latest is None:
                    self._latest = rgb_u8
            time.sleep(min(0.25, 1.0 - (now - self._last_color_t)))
            return False
        if rgb != self.rgb:
            self._cmd("set_rgb", [(rgb[0] << 16) | (rgb[1] << 8) | rgb[2], "smooth", 300])
            self.rgb = rgb
            self._last_color_t = now
        elif bright != self.bright:
            self._cmd("set_bright", [bright, "smooth", 300])
            self.bright = bright
            self._last_color_t = now
        return True

    def _close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None
