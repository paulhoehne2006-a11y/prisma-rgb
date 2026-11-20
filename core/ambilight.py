"""Screen ambilight: captures the desktop (DXGI Desktop Duplication via dxcam, mss as fallback),
reduces it to a small colour grid and lets the ``ambilight`` effect sample it per LED.

LEDs are mapped by their position on the 2D canvas:
  * ``full`` – each LED shows the screen colour at its (x, y) canvas position.
  * ``edge`` – each LED shows the colour of the nearest screen border band (classic TV ambilight).

Capture never crashes the app: when no capture backend works, ``available`` is False; when capture
pauses (UAC prompt, lock screen, display mode change) the last image fades towards black and capture
is retried.
"""
import logging
import threading
import time

import numpy as np

log = logging.getLogger("prisma.ambilight")

GRID_W, GRID_H = 64, 36
EDGE_DEPTH = 0.14  # fraction of the screen used for the border bands
MODES = ("edge", "full")
DEFAULTS = {"enabled": False, "monitor": 0, "mode": "edge", "black_bars": False, "smoothing": 0.35, "fps": 60}


def sanitize(cfg):
    """Clamp an ambilight config dict into valid ranges (also used for state.json migration)."""
    src = cfg if isinstance(cfg, dict) else {}
    out = dict(DEFAULTS)
    out["enabled"] = bool(src.get("enabled", DEFAULTS["enabled"]))
    try:
        out["monitor"] = max(0, min(15, int(src.get("monitor", 0))))
    except (TypeError, ValueError):
        out["monitor"] = 0
    mode = src.get("mode", "edge")
    out["mode"] = mode if mode in MODES else "edge"
    out["black_bars"] = bool(src.get("black_bars", False))
    try:
        sm = float(src.get("smoothing", DEFAULTS["smoothing"]))
        out["smoothing"] = sm if np.isfinite(sm) and 0 <= sm <= 1 else max(0.0, min(1.0, sm)) if np.isfinite(sm) else 0.35
    except (TypeError, ValueError):
        out["smoothing"] = DEFAULTS["smoothing"]
    try:
        out["fps"] = max(1, min(240, int(float(src.get("fps", 60)))))
    except (TypeError, ValueError):
        out["fps"] = 60
    return out


def _downscale(frame):
    """(H, W, 3) uint8 screen image -> (GRID_H, GRID_W, 3) float32 0..1 via strided block average."""
    h, w = frame.shape[:2]
    sy, sx = max(1, h // (GRID_H * 2)), max(1, w // (GRID_W * 2))
    small = frame[::sy, ::sx, :3].astype(np.float32)
    hh, ww = (small.shape[0] // GRID_H) * GRID_H, (small.shape[1] // GRID_W) * GRID_W
    if hh == 0 or ww == 0:
        return np.zeros((GRID_H, GRID_W, 3), np.float32)
    small = small[:hh, :ww]
    return small.reshape(GRID_H, hh // GRID_H, GRID_W, ww // GRID_W, 3).mean(axis=(1, 3)) / 255.0


def _crop_black_bars(img, thresh=0.05, max_frac=0.3):
    """Remove letterbox / pillarbox bars (dark rows/columns at the borders)."""
    lum = img.mean(axis=2)
    h, w = lum.shape
    rows, cols = lum.mean(axis=1), lum.mean(axis=0)
    top = 0
    while top < int(h * max_frac) and rows[top] < thresh:
        top += 1
    bot = h
    while h - bot < int(h * max_frac) and rows[bot - 1] < thresh:
        bot -= 1
    left = 0
    while left < int(w * max_frac) and cols[left] < thresh:
        left += 1
    right = w
    while w - right < int(w * max_frac) and cols[right - 1] < thresh:
        right -= 1
    if bot - top < 4 or right - left < 4:  # completely dark picture: keep it as is
        return img
    return img[top:bot, left:right]


class _Grabber:
    """Wraps dxcam (preferred) or mss. ``grab()`` returns an (H, W, 3) uint8 array or None."""

    def __init__(self, monitor):
        self.kind = None
        self.cam = None
        self.sct = None
        self.monitor = monitor
        self.note = ""
        try:
            import dxcam
            try:
                self.cam = dxcam.create(output_idx=monitor, output_color="RGB")
            except Exception:
                self.cam = dxcam.create(output_idx=0, output_color="RGB")
                self.note = f"Monitor {monitor} nicht gefunden – Hauptmonitor wird verwendet"
            if self.cam is None:
                raise RuntimeError("dxcam lieferte keine Kamera")
            self.kind = "dxgi"
            return
        except Exception as e:
            log.info("dxcam unavailable: %s", e)
        try:
            import mss
            self.sct = mss.mss()
            mons = self.sct.monitors
            idx = monitor + 1
            if idx >= len(mons):
                idx = 1 if len(mons) > 1 else 0
                self.note = f"Monitor {monitor} nicht gefunden – Hauptmonitor wird verwendet"
            self.mon = mons[idx]
            self.kind = "mss"
        except Exception as e:
            log.info("mss unavailable: %s", e)
            raise RuntimeError("Keine Bildschirmaufnahme möglich")

    def grab(self):
        if self.kind == "dxgi":
            return self.cam.grab()
        shot = self.sct.grab(self.mon)
        arr = np.frombuffer(shot.bgra, dtype=np.uint8).reshape(shot.height, shot.width, 4)
        return arr[:, :, 2::-1]

    def close(self):
        try:
            if self.cam is not None:
                self.cam.release()
                del self.cam
        except Exception:
            pass
        try:
            if self.sct is not None:
                self.sct.close()
        except Exception:
            pass


class Ambilight:
    def __init__(self, store):
        self.store = store
        self.grid = None          # smoothed (GRID_H, GRID_W, 3) float image, black bars removed
        self.available = None     # None = not probed yet
        self.active = False
        self.paused = False
        self.error = ""
        self.backend = ""
        self.capture_fps = 0.0
        self._want = False
        self._running = False
        self._restart = False
        self._lock = threading.Lock()
        self._edges = None
        store.settings["ambilight"] = sanitize(store.settings.get("ambilight"))
        threading.Thread(target=self._probe, daemon=True, name="ambilight-probe").start()

    # ------------------------------------------------------------ config / status
    @property
    def cfg(self):
        return self.store.settings["ambilight"]

    @property
    def enabled(self):
        return bool(self.cfg.get("enabled"))

    def configure(self, patch):
        merged = {**self.cfg, **(patch if isinstance(patch, dict) else {})}
        new = sanitize(merged)
        old = self.cfg
        restart = new["monitor"] != old.get("monitor")
        self.store.settings["ambilight"] = new
        self.store.save()
        if restart:
            self._restart = True  # running capture thread re-creates the grabber on the new monitor
        if not new["enabled"]:
            self.grid = None
            self._edges = None
        self._update_thread()
        return self.status()

    def status(self):
        c = self.cfg
        return {**c, "available": bool(self.available) if self.available is not None else self._can_import(),
                "active": self.active, "paused": self.paused, "error": self.error, "backend": self.backend,
                "capture_fps": round(self.capture_fps, 1)}

    def frame_info(self):
        c = self.cfg
        return {"enabled": c["enabled"], "mode": c["mode"], "black_bars": c["black_bars"], "fps": c["fps"],
                "active": self.active, "paused": self.paused,
                "available": bool(self.available) if self.available is not None else self._can_import()}

    @staticmethod
    def _can_import():
        import importlib.util
        return any(importlib.util.find_spec(m) is not None for m in ("dxcam", "mss"))

    def _probe(self):
        if self.available is None:
            self.available = self._can_import()

    # ------------------------------------------------------------ lifecycle
    def want(self, on):
        """The render engine tells us whether any active layer uses the ambilight effect."""
        if bool(on) != self._want:
            self._want = bool(on)
            self._update_thread()

    def _update_thread(self):
        with self._lock:
            if self.enabled and self._want and not self._running:
                self._running = True
                threading.Thread(target=self._run, daemon=True, name="ambilight").start()

    def _run(self):
        grabber = None
        frames, t_acc = 0, time.perf_counter()
        try:
            while self.enabled and self._want:
                if self._restart:
                    self._restart = False
                    if grabber:
                        grabber.close()
                        grabber = None
                if grabber is None:
                    try:
                        grabber = _Grabber(self.cfg["monitor"])
                        self.available, self.backend, self.error = True, grabber.kind, grabber.note
                    except Exception as e:
                        self.available, self.error, self.active = False, str(e), False
                        time.sleep(2.0)
                        continue
                period = 1.0 / max(1, self.cfg["fps"])
                t0 = time.perf_counter()
                try:
                    img = grabber.grab()
                    self.paused = False
                except Exception as e:  # secure desktop, mode switch ... -> pause and recreate
                    self.paused, self.error = True, f"Aufnahme pausiert: {e}"
                    self._fade()
                    grabber.close()
                    grabber = None
                    time.sleep(1.0)
                    continue
                if img is not None:
                    self._ingest(img)
                    frames += 1
                self.active = True
                now = time.perf_counter()
                if now - t_acc >= 1.0:
                    self.capture_fps, frames, t_acc = frames / (now - t_acc), 0, now
                spare = period - (time.perf_counter() - t0)
                if spare > 0:
                    time.sleep(spare)
        except Exception as e:  # never take the app down
            log.exception("ambilight capture crashed: %s", e)
            self.error = str(e)
        finally:
            self.active = False
            if grabber:
                grabber.close()
            with self._lock:
                self._running = False
            if self.enabled and self._want:
                time.sleep(0.2)
                self._update_thread()

    def _fade(self):
        g = self.grid
        if g is not None:
            self.grid = g * 0.8
            self._edges = None

    def _ingest(self, img):
        small = _downscale(np.asarray(img))
        if self.cfg["black_bars"]:
            small = _crop_black_bars(small)
            if small.shape[:2] != (GRID_H, GRID_W):
                small = _resize(small, GRID_H, GRID_W)
        sm = float(self.cfg["smoothing"])
        prev = self.grid
        if prev is not None and prev.shape == small.shape and sm > 0:
            keep = min(0.95, sm)
            small = prev * keep + small * (1 - keep)
        self.grid = small.astype(np.float32)
        self._edges = None

    # ------------------------------------------------------------ sampling
    def _edge_bands(self):
        e = self._edges
        if e is None and self.grid is not None:
            g = self.grid
            dy, dx = max(1, int(GRID_H * EDGE_DEPTH)), max(1, int(GRID_W * EDGE_DEPTH))
            e = {
                "top": g[:dy].mean(axis=0),        # (W, 3)
                "bottom": g[-dy:].mean(axis=0),
                "left": g[:, :dx].mean(axis=1),    # (H, 3)
                "right": g[:, -dx:].mean(axis=1),
            }
            self._edges = e
        return e

    def sample(self, x, y, mode=None):
        """Colours (n, 3) for LEDs at canvas positions x, y in 0..1."""
        x = np.clip(np.asarray(x, dtype=np.float32), 0, 1)
        y = np.clip(np.asarray(y, dtype=np.float32), 0, 1)
        n = x.shape[0]
        g = self.grid
        if g is None or not self.enabled:
            return np.zeros((n, 3), np.float32)
        mode = mode if mode in MODES else self.cfg["mode"]
        if mode == "full":
            xi = np.clip((x * (GRID_W - 1)).round().astype(int), 0, GRID_W - 1)
            yi = np.clip((y * (GRID_H - 1)).round().astype(int), 0, GRID_H - 1)
            return g[yi, xi].astype(np.float32)
        e = self._edge_bands()
        d = np.stack([y, 1 - y, x, 1 - x])  # distance to top, bottom, left, right
        side = d.argmin(axis=0)
        out = np.empty((n, 3), np.float32)
        xi = np.clip((x * (GRID_W - 1)).round().astype(int), 0, GRID_W - 1)
        yi = np.clip((y * (GRID_H - 1)).round().astype(int), 0, GRID_H - 1)
        for s, name, idx in ((0, "top", xi), (1, "bottom", xi), (2, "left", yi), (3, "right", yi)):
            m = side == s
            if m.any():
                out[m] = e[name][idx[m]]
        return out


def _resize(img, h, w):
    """Nearest-neighbour resize (only used after black-bar cropping)."""
    ys = np.clip((np.arange(h) * img.shape[0] / h).astype(int), 0, img.shape[0] - 1)
    xs = np.clip((np.arange(w) * img.shape[1] / w).astype(int), 0, img.shape[1] - 1)
    return img[ys][:, xs]
