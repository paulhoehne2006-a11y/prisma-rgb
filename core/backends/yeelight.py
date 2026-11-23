"""Yeelight LAN control (TCP JSON-RPC on port 55443).

Yeelight bulbs allow about 60 commands per minute outside music mode. A token bucket (burst of
BURST commands, refilled at 1 per second) keeps the average at <= 1 Hz. Gradual changes (animated
effects) are paced at one command per second so the burst stays available; a clear jump such as a
scene change may use the burst and reaches the bulb immediately. Power changes are always sent.
"""
import json
import socket
import time

from .base import LanDriver, mean_color

BURST = 5.0      # commands that may be sent back to back (bulb quota: ~60 per minute)
REFILL = 1.0     # tokens per second (= long-term command rate)
JUMP_RGB = 48    # max channel difference that counts as a jump (uses the burst)
JUMP_BRIGHT = 20


class YeelightDriver(LanDriver):
    def __init__(self, cfg):
        self.sock = None
        self.msg_id = 0
        self.power = None
        self.rgb = None
        self.bright = None
        self._next_connect = 0.0
        self._scene_jump = False
        super().__init__(cfg)
        self.rate_cap = 0.0  # handled per command below (power is urgent, colour is throttled)
        self._tokens = BURST
        self._tok_t = time.monotonic()
        self._last_cmd_t = 0.0
        self._prev = None  # (rgb, bright) of the previous frame, to tell a jump from an animation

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

    def _take_token(self, force=False):
        now = time.monotonic()
        self._tokens = min(BURST, self._tokens + (now - self._tok_t) * REFILL)
        self._tok_t = now
        if self._tokens >= 1.0 or force:
            self._tokens -= 1.0
            self._last_cmd_t = now
            return True
        return False

    def submit(self, rgb_u8, jump=False):
        if self.closed:
            return
        if not self.threaded:
            if jump:
                self._scene_jump = True
            self._latest = None
            self._push(rgb_u8)
            return
        with self._cv:
            self._latest = rgb_u8.copy()
            if jump:
                self._scene_jump = True
            self._cv.notify()

    def mark_jump(self):
        with self._cv:
            self._scene_jump = True

    def _push(self, rgb_u8):
        if self._latest is not None:
            return False
        r, g, b = mean_color(rgb_u8)
        m = max(r, g, b)
        want_on = m > 2
        if want_on != self.power:
            self._take_token(force=True)
            self._cmd("set_power", ["on" if want_on else "off", "sudden", 0])
            self.power = want_on
        if not want_on:
            self._scene_jump = False
            return True
        # colour and brightness separately: the bulb renders hue at full value and dims via set_bright
        rgb = (int(r * 255 / m), int(g * 255 / m), int(b * 255 / m))
        bright = max(1, min(100, int(round(m / 255 * 100))))
        pending = []
        if rgb != self.rgb:
            pending.append("rgb")
        if bright != self.bright:
            pending.append("bright")
        # a jump is a sudden change from one frame to the next (scene switch, power, hotkey);
        # animations change gradually and are paced at 1 Hz so they never drain the burst
        prev, self._prev = self._prev, (rgb, bright)
        jump = (self._scene_jump
                or self.rgb is None or prev is None
                or max(abs(a - b) for a, b in zip(rgb, prev[0])) >= JUMP_RGB
                or abs(bright - prev[1]) >= JUMP_BRIGHT)
        for what in pending:
            paced = jump or time.monotonic() - self._last_cmd_t >= 1.0 / REFILL
            if not paced or not self._take_token():
                with self._cv:  # deferred: wake up on the next frame (or retry this one shortly)
                    if self._latest is None and not self.closed:
                        self._cv.wait(timeout=0.1)
                    if self._latest is None:
                        self._latest = rgb_u8
                return False
            if what == "rgb":
                self._cmd("set_rgb", [(rgb[0] << 16) | (rgb[1] << 8) | rgb[2], "smooth", 300])
                self.rgb = rgb
            else:
                self._cmd("set_bright", [bright, "smooth", 300])
                self.bright = bright
        self._scene_jump = False
        return bool(pending)

    def _close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None
