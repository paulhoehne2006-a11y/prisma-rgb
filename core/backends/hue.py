"""Philips Hue bridge via the local REST API (v1 light state endpoint), rate-capped to ~10 Hz."""
import http.client
import json

from .base import LanDriver, mean_color


def rgb_to_xy(r, g, b):
    """sRGB (0..255) -> CIE 1931 xy using the D65 wide-gamut conversion recommended by Philips."""
    def lin(c):
        c = c / 255.0
        return ((c + 0.055) / 1.055) ** 2.4 if c > 0.04045 else c / 12.92
    R, G, B = lin(r), lin(g), lin(b)
    X = R * 0.664511 + G * 0.154324 + B * 0.162028
    Y = R * 0.283881 + G * 0.668433 + B * 0.047685
    Z = R * 0.000088 + G * 0.072310 + B * 0.986039
    s = X + Y + Z
    if s <= 0:
        return [0.3127, 0.3290], 0.0  # D65 white point
    return [round(X / s, 4), round(Y / s, 4)], Y


class HueDriver(LanDriver):
    keepalive_s = 0.0

    def __init__(self, cfg):
        self._last_state = None
        super().__init__(cfg)

    def _put(self, body):
        conn = http.client.HTTPConnection(self.cfg["host"], int(self.cfg["port"]), timeout=1.5)
        try:
            path = f"/api/{self.cfg.get('user') or 'prisma'}/lights/{self.cfg.get('light_id') or '1'}/state"
            conn.request("PUT", path, json.dumps(body), {"Content-Type": "application/json"})
            conn.getresponse().read()
        finally:
            conn.close()

    def _push(self, rgb_u8):
        r, g, b = mean_color(rgb_u8)
        if max(r, g, b) <= 2:
            body = {"on": False}
        else:
            xy, _ = rgb_to_xy(r, g, b)
            bri = max(1, min(254, int(round(max(r, g, b) / 255 * 254))))
            body = {"on": True, "xy": xy, "bri": bri, "transitiontime": 0}
        if body == self._last_state:
            return False
        self._put(body)
        self._last_state = body
        return True
