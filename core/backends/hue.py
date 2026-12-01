"""Philips Hue bridge via the local REST API (v1 light state endpoint), rate-capped to ~10 Hz.

Pairing follows the bridge's link-button flow: ``pair()`` is called repeatedly while the user presses
the button on the bridge; the bridge answers error 101 until then and returns a username afterwards.
"""
import http.client
import json
import re
import socket

from .base import LanDriver, mean_color

LINK_BUTTON_NOT_PRESSED = 101
UNAUTHORIZED_USER = 1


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


def _request(host, port, method, path, body=None, timeout=3.0):
    """One JSON request to the bridge. Raises ValueError with a German message on any failure."""
    host = str(host or "").strip()
    if not host or any(c.isspace() for c in host):
        raise ValueError("Bitte die IP-Adresse der Bridge eingeben")
    try:
        conn = http.client.HTTPConnection(host, int(port), timeout=timeout)
        try:
            conn.request(method, path, None if body is None else json.dumps(body),
                         {"Content-Type": "application/json"})
            raw = conn.getresponse().read()
        finally:
            conn.close()
    except (OSError, http.client.HTTPException) as e:
        raise ValueError(f"Bridge unter {host}:{port} nicht erreichbar ({e.__class__.__name__})") from None
    try:
        return json.loads(raw or b"null")
    except ValueError:
        raise ValueError("Die Antwort kam nicht von einer Hue-Bridge") from None


def bridge_error(res):
    """The first ``{"error": {...}}`` entry of a v1 API answer, or None."""
    if isinstance(res, list):
        for item in res:
            if isinstance(item, dict) and isinstance(item.get("error"), dict):
                return item["error"]
    return None


def _device_name():
    # devicetype is "<app>#<device>" with at most 19 characters for the device part
    return re.sub(r"[^A-Za-z0-9_-]", "", socket.gethostname())[:19] or "pc"


def pair(host, port=80):
    """One pairing attempt. Returns {"user": name} once the link button was pressed, else {"pending": True}."""
    res = _request(host, port, "POST", "/api", {"devicetype": f"prisma#{_device_name()}"})
    err = bridge_error(res)
    if err:
        if err.get("type") == LINK_BUTTON_NOT_PRESSED:
            return {"pending": True}
        raise ValueError(f"Bridge: {err.get('description') or 'Kopplung abgelehnt'}")
    for item in res if isinstance(res, list) else []:
        user = (item.get("success") or {}).get("username") if isinstance(item, dict) else None
        if user:
            return {"user": str(user)}
    raise ValueError("Die Antwort kam nicht von einer Hue-Bridge")


def lights(host, port=80, user=""):
    """Lights known to the bridge as [{"id", "name", "type"}], sorted by id."""
    user = str(user or "").strip()
    if not user:
        raise ValueError("Erst mit der Bridge koppeln")
    res = _request(host, port, "GET", f"/api/{user}/lights")
    err = bridge_error(res)
    if err:
        if err.get("type") == UNAUTHORIZED_USER:
            raise ValueError("Die Bridge kennt diesen Benutzer nicht – bitte neu koppeln")
        raise ValueError(f"Bridge: {err.get('description') or 'Fehler'}")
    if not isinstance(res, dict):
        raise ValueError("Die Antwort kam nicht von einer Hue-Bridge")
    out = [{"id": str(k), "name": str((v or {}).get("name") or f"Lampe {k}"), "type": str((v or {}).get("type") or "")}
           for k, v in res.items()]
    out.sort(key=lambda x: (0, int(x["id"])) if x["id"].isdigit() else (1, x["id"]))
    return out


class HueDriver(LanDriver):
    keepalive_s = 0.0

    def __init__(self, cfg):
        self._last_state = None
        super().__init__(cfg)

    def _put(self, body):
        path = f"/api/{self.cfg.get('user') or 'prisma'}/lights/{self.cfg.get('light_id') or '1'}/state"
        res = _request(self.cfg["host"], int(self.cfg["port"]), "PUT", path, body, timeout=1.5)
        err = bridge_error(res)
        if err:
            # e.g. an unpaired user: surface it as the device status instead of reporting "verbunden"
            if err.get("type") == UNAUTHORIZED_USER:
                raise ConnectionError("Nicht gekoppelt – unter Geräte mit der Bridge koppeln")
            raise ConnectionError(f"Bridge: {err.get('description') or 'Fehler'}")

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
