"""Common driver infrastructure for LAN backends."""
import logging
import threading
import time

import numpy as np

log = logging.getLogger("prisma.lan")

KINDS = ("wled", "hue", "yeelight", "govee")
DEFAULT_PORTS = {"wled": 21324, "hue": 80, "yeelight": 55443, "govee": 4003}
DDP_PORT = 4048
MAX_LEDS = 4096
# protocol-level rate caps (frames per second) so bulbs/bridges are never flooded
RATE_CAPS = {"wled": 0.0, "hue": 9.5, "yeelight": 1.0, "govee": 24.0}


def _int(v, default, lo, hi):
    try:
        v = int(float(v))
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, v))


def sanitize_cfg(kind, cfg):
    """Validate a backend config. Raises ValueError with a German message for invalid input."""
    if kind not in KINDS:
        raise ValueError(f"Unbekannter Backend-Typ: {kind}")
    cfg = dict(cfg or {})
    host = str(cfg.get("host") or "").strip()
    if not host:
        raise ValueError("Host/IP-Adresse fehlt")
    try:
        port = int(cfg.get("port") or (DDP_PORT if kind == "wled" and cfg.get("protocol") == "ddp" else DEFAULT_PORTS[kind]))
    except (TypeError, ValueError):
        raise ValueError("Ungültiger Port")
    if not 1 <= port <= 65535:
        raise ValueError("Port muss zwischen 1 und 65535 liegen")
    out = {
        "id": str(cfg.get("id") or ""),
        "kind": kind,
        "name": str(cfg.get("name") or f"{kind.upper()} {host}").strip()[:60],
        "host": host,
        "port": port,
        "enabled": bool(cfg.get("enabled", True)),
    }
    if kind == "wled":
        out["leds"] = _int(cfg.get("leds"), 30, 1, MAX_LEDS)
        proto = str(cfg.get("protocol") or "udp").lower()
        out["protocol"] = proto if proto in ("udp", "ddp") else "udp"
    elif kind == "hue":
        out["user"] = str(cfg.get("user") or "").strip()
        out["light_id"] = str(cfg.get("light_id") or "1").strip()
    return out


class LanDriver:
    """Base driver. Subclasses implement ``_push(rgb_u8)`` (called on the worker thread) or override submit."""

    threaded = True
    keepalive_s = 0.0

    def __init__(self, cfg):
        self.cfg = cfg
        self.kind = cfg["kind"]
        self.closed = False
        self.status = "bereit"
        self.error = ""
        self.sent = 0
        self._latest = None
        self._last_pushed = None
        self._last_push_t = 0.0
        self._pushing = False
        self._cv = threading.Condition()
        self.rate_cap = RATE_CAPS.get(self.kind, 0.0)
        if self.threaded:
            threading.Thread(target=self._worker, daemon=True, name=f"lan-{self.kind}").start()

    @property
    def leds(self):
        return int(self.cfg.get("leds", 1))

    # called from the render thread – must never block
    def submit(self, rgb_u8, jump=False):
        if self.closed:
            return
        if not self.threaded:
            self._push(rgb_u8)
            return
        with self._cv:
            self._latest = rgb_u8.copy()
            self._cv.notify()

    @property
    def idle(self):
        """No frame waiting and none being sent (a rate-limited driver may stay busy for a while)."""
        return self.closed or (self._latest is None and not self._pushing)

    def close(self):
        self.closed = True
        with self._cv:
            self._cv.notify_all()
        try:
            self._close()
        except Exception:
            pass

    def _close(self):
        pass

    def _worker(self):
        while not self.closed:
            with self._cv:
                while not self.closed and self._latest is None:
                    self._cv.wait(timeout=0.5)
                    if self.keepalive_s and self._last_pushed is not None and \
                            time.monotonic() - self._last_push_t > self.keepalive_s:
                        self._latest = self._last_pushed
                if self.closed:
                    return
                frame, self._latest = self._latest, None
                self._pushing = True
            if self.rate_cap:
                wait = 1.0 / self.rate_cap - (time.monotonic() - self._last_push_t)
                if wait > 0:
                    time.sleep(wait)
                    with self._cv:  # take the newest frame that arrived while waiting
                        if self._latest is not None:
                            frame, self._latest = self._latest, None
            if self.closed:
                return
            try:
                if self._push(frame):
                    self._last_push_t = time.monotonic()
                    self.sent += 1
                self._last_pushed = frame
                self.status, self.error = "verbunden", ""
            except Exception as e:  # offline device: keep trying, never crash
                self.status, self.error = "offline", str(e)
                log.debug("%s push failed: %s", self.kind, e)
                self._pushing = False
                time.sleep(1.0)
            finally:
                self._pushing = False

    def _push(self, rgb_u8):  # pragma: no cover - abstract
        raise NotImplementedError

    def to_dict(self):
        return {**self.cfg, "status": self.status, "error": self.error}


def mean_color(rgb_u8):
    a = np.asarray(rgb_u8, dtype=np.float32).reshape(-1, 3)
    if not len(a):
        return (0, 0, 0)
    m = a.mean(axis=0)
    return tuple(int(round(float(v))) for v in m)


def make_driver(cfg):
    kind = cfg["kind"]
    if kind == "wled":
        from .wled import WledDriver
        return WledDriver(cfg)
    if kind == "hue":
        from .hue import HueDriver
        return HueDriver(cfg)
    if kind == "yeelight":
        from .yeelight import YeelightDriver
        return YeelightDriver(cfg)
    if kind == "govee":
        from .govee import GoveeDriver
        return GoveeDriver(cfg)
    raise ValueError(kind)
