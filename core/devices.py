"""Hardware abstraction: OpenRGB SDK backend plus a virtual demo rig."""
import logging
import os
import subprocess
import threading
import time

import numpy as np

log = logging.getLogger("prisma.devices")

def _patch_openrgb():
    """openrgb-python drops leds_min/leds_max on Zone objects; keep them for resizable ARGB headers."""
    try:
        from openrgb import orgb
        if getattr(orgb.Zone, "_prisma_patched", False):
            return
        orig = orgb.Zone._update

        def _upd(self, data):
            orig(self, data)
            self.leds_min = getattr(data, "leds_min", None)
            self.leds_max = getattr(data, "leds_max", None)
        orgb.Zone._update = _upd
        orgb.Zone._prisma_patched = True
    except Exception as e:  # noqa
        log.warning("patch failed: %s", e)


TYPE_NAMES = {0: "motherboard", 1: "dram", 2: "gpu", 3: "cooler", 4: "ledstrip", 5: "keyboard", 6: "mouse",
              7: "mousemat", 8: "headset", 9: "headset_stand", 10: "gamepad", 11: "light", 12: "speaker",
              13: "virtual", 14: "storage", 15: "case", 16: "microphone", 17: "accessory", 18: "keypad"}


def _normalize_matrix(leds, kind, rows=0, cols=0, matrix_map=None):
    """Sanitize OpenRGB matrix zone metadata into pure Python ints/Nones."""
    if kind != "matrix":
        return kind, 0, 0, None
    leds = int(leds or 0)
    r_hint = int(rows or 0)
    c_hint = int(cols or 0)
    if matrix_map is not None:
        try:
            raw_rows = list(matrix_map)
        except TypeError:
            raw_rows = []
        r_cnt = len(raw_rows)
        c_cnt = max((len(r) for r in raw_rows if r is not None), default=0)
        if r_cnt > 0 and c_cnt > 0:
            clean = []
            valid_count = 0
            for mrow in raw_rows:
                row_vals = list(mrow) if mrow is not None else []
                row_clean = []
                for c_i in range(c_cnt):
                    v = row_vals[c_i] if c_i < len(row_vals) else None
                    if v is None or v == 0xFFFFFFFF:
                        row_clean.append(None)
                        continue
                    try:
                        idx = int(v)
                    except (TypeError, ValueError):
                        row_clean.append(None)
                        continue
                    if idx == 0xFFFFFFFF or not (0 <= idx < leds):
                        row_clean.append(None)
                    else:
                        row_clean.append(idx)
                        valid_count += 1
                clean.append(row_clean)
            if valid_count > 0:
                return "matrix", int(r_cnt), int(c_cnt), clean
    if leds > 0 and r_hint > 0 and c_hint > 0:
        clean = [
            [int(r * c_hint + c) if (r * c_hint + c) < leds else None for c in range(c_hint)]
            for r in range(r_hint)
        ]
        return "matrix", r_hint, c_hint, clean
    return "linear", 0, 0, None


class Zone:
    def __init__(self, index, name, leds, kind="linear", lo=None, hi=None, rows=0, cols=0, matrix_map=None):
        self.index, self.name, self.leds = int(index), name, int(leds)
        self.kind, self.rows, self.cols, self.matrix_map = _normalize_matrix(
            self.leds, kind, rows, cols, matrix_map
        )
        self.lo, self.hi = lo, hi  # resizable range (None = fixed)

    def to_dict(self):
        return {
            "index": int(self.index),
            "name": self.name,
            "leds": int(self.leds),
            "kind": self.kind,
            "resizable": self.lo is not None and self.lo != self.hi,
            "min": int(self.lo) if self.lo is not None else None,
            "max": int(self.hi) if self.hi is not None else None,
            "rows": int(self.rows),
            "cols": int(self.cols),
            "matrix_map": self.matrix_map,
        }


class Device:
    def __init__(self, key, name, dtype, vendor, zones, modes=(), handle=None, driver=None, backend="openrgb"):
        self.key, self.name, self.type, self.vendor = key, name, dtype, vendor
        self.zones, self.modes, self.handle = zones, list(modes), handle
        self.driver, self.backend = driver, backend
        self.mode_applied = None

    @property
    def led_count(self):
        return sum(z.leds for z in self.zones)

    def to_dict(self):
        return {"key": self.key, "name": self.name, "type": self.type, "vendor": self.vendor,
                "zones": [z.to_dict() for z in self.zones], "modes": self.modes, "leds": self.led_count,
                "backend": "demo" if self.key.startswith("demo:") else self.backend}


def guess_layout(dev, zone):
    """Default visual/geometric layout for a zone."""
    if zone.kind == "matrix" and zone.rows > 0 and zone.cols > 0:
        return {"layout": "matrix", "fans": 1}
    n = zone.name.lower()
    if zone.leds <= 1:
        return {"layout": "single", "fans": 1}
    if dev.type == "dram":
        return {"layout": "strip", "fans": 1}
    if any(k in n for k in ("d_led", "argb", "fan", "lüfter", "addressable", "rgb header")) and zone.leds >= 8:
        return {"layout": "fans", "fans": max(1, round(zone.leds / 12))}
    if dev.type in ("cooler",) and zone.leds >= 8:
        return {"layout": "fans", "fans": 1}
    return {"layout": "strip", "fans": 1}


def _demo_kb_map():
    """6x15 TKL-like keyboard matrix (80 LEDs 0..79, 10 physical None holes)."""
    holes = {
        0: {1, 10},
        1: set(),
        2: set(),
        3: {13},
        4: {1, 12},
        5: {3, 4, 6, 7, 8},
    }
    grid = []
    idx = 0
    for r in range(6):
        row_holes = holes[r]
        row = []
        for c in range(15):
            if c in row_holes:
                row.append(None)
            else:
                row.append(idx)
                idx += 1
        grid.append(row)
    return grid, idx


# ------------------------------------------------------------------ virtual rig
def demo_devices():
    """Mirror of the user's actual hardware so the app is usable before OpenRGB runs."""
    kb_map, kb_leds = _demo_kb_map()
    devs = [
        Device("demo:mb", "B660 GAMING X DDR4", "motherboard", "Gigabyte",
               [Zone(0, "D_LED1 · Front-Lüfter", 36, lo=0, hi=1024), Zone(1, "D_LED2 · Heck-Lüfter", 12, lo=0, hi=1024),
                Zone(2, "Mainboard-Beleuchtung", 8)], ["Direct", "Static", "Breathing", "Color Cycle"]),
        Device("demo:ram", "Corsair Dominator Platinum RGB", "dram", "Corsair",
               [Zone(i, f"DIMM {i + 1}", 12) for i in range(4)], ["Direct", "Static", "Rainbow Wave"]),
        Device("demo:mouse", "Razer DeathAdder V2 Pro", "mouse", "Razer",
               [Zone(0, "Logo", 1, "single"), Zone(1, "Scrollrad", 1, "single")], ["Direct", "Static", "Spectrum Cycle"]),
        Device("demo:dock", "Razer Mouse Dock", "accessory", "Razer",
               [Zone(0, "Unterleuchte", 1, "single")], ["Direct", "Static", "Spectrum Cycle"]),
        Device("demo:kb", "Prisma TKL RGB", "keyboard", "Prisma",
               [Zone(0, "Tasten-Matrix", kb_leds, "matrix", rows=6, cols=15, matrix_map=kb_map)],
               ["Direct", "Static", "Rainbow Wave"]),
    ]
    return devs


# ------------------------------------------------------------------ backend
class Backend:
    """Manages the connection to OpenRGB, falling back to the virtual rig."""

    def __init__(self, store, start_watch=True):
        self.store = store
        self.client = None
        self._hw = []
        self.lan = {}  # backend id -> Device (with .driver)
        self.devices = demo_devices()
        self.demo = True
        self.status = "OpenRGB wird gesucht …"
        self.lock = threading.RLock()
        self.version = 0  # bumps whenever the device list changes
        self._stop = False
        self._last_sent = {}
        self._last_time = {}
        self._launched = None
        self._send_jump = False
        self._load_lan()
        if start_watch:
            threading.Thread(target=self._watch, daemon=True, name="openrgb-watch").start()

    # --- device list = OpenRGB (or demo rig) + LAN backends
    @property
    def devices(self):
        return list(getattr(self, "_hw", [])) + list(getattr(self, "lan", {}).values())

    @devices.setter
    def devices(self, devs):
        self._hw = list(devs)

    # --- LAN backends (WLED / Hue / Yeelight / Govee)
    def _lan_device(self, cfg):
        from .backends import make_driver
        drv = make_driver(cfg)
        n = int(cfg.get("leds", 1)) if cfg["kind"] == "wled" else 1
        dtype = "ledstrip" if cfg["kind"] == "wled" else "light"
        vendor = {"wled": "WLED", "hue": "Philips Hue", "yeelight": "Yeelight", "govee": "Govee"}[cfg["kind"]]
        zone = Zone(0, "LED-Streifen" if n > 1 else "Licht", n, "linear" if n > 1 else "single")
        return Device(f'{cfg["kind"]}:{cfg["id"]}', cfg["name"], dtype, vendor, [zone], ["Direct"],
                      driver=drv, backend=cfg["kind"])

    def _load_lan(self):
        from .backends import sanitize_cfg, KINDS
        conf = self.store.settings.get("backends") or {}
        for kind in KINDS:
            for raw in conf.get(kind, []) or []:
                try:
                    cfg = sanitize_cfg(kind, raw)
                    if not cfg["id"] or not cfg["enabled"]:
                        continue
                    self.lan[cfg["id"]] = self._lan_device(cfg)
                except Exception as e:
                    log.warning("LAN backend %s skipped: %s", raw, e)
        if self.lan:
            self.version += 1

    def lan_idle(self):
        """True when every network driver has sent its latest frame."""
        for dev in list(self.lan.values()):
            drv = getattr(dev, "driver", None)
            if drv is not None and not getattr(drv, "idle", True):
                return False
        return True

    def lan_list(self):
        from .backends import KINDS
        out = []
        conf = self.store.settings.get("backends") or {}
        for kind in KINDS:
            for cfg in conf.get(kind, []) or []:
                dev = self.lan.get(cfg.get("id"))
                drv = dev.driver if dev else None
                out.append({**cfg, "kind": kind, "device_key": dev.key if dev else None,
                            "status": drv.status if drv else "deaktiviert", "error": drv.error if drv else ""})
        return out

    def lan_add(self, kind, cfg):
        from .backends import sanitize_cfg
        import uuid
        cfg = sanitize_cfg(kind, cfg)
        cfg["id"] = cfg["id"] or uuid.uuid4().hex[:8]
        with self.lock:
            conf = self.store.settings.setdefault("backends", {})
            lst = [c for c in conf.get(kind, []) if c.get("id") != cfg["id"]]
            lst.append(cfg)
            conf[kind] = lst
            old = self.lan.pop(cfg["id"], None)
            if old:
                old.driver.close()
            if cfg["enabled"]:
                self.lan[cfg["id"]] = self._lan_device(cfg)
            self.version += 1
        self.store.save()
        return {**cfg, "device_key": f'{kind}:{cfg["id"]}'}

    def lan_remove(self, bid):
        with self.lock:
            conf = self.store.settings.setdefault("backends", {})
            found = False
            for kind in list(conf.keys()):
                lst = conf.get(kind) or []
                keep = [c for c in lst if c.get("id") != bid]
                if len(keep) != len(lst):
                    conf[kind] = keep
                    found = True
            dev = self.lan.pop(bid, None)
            if dev:
                dev.driver.close()
                self._last_sent.pop(dev.key, None)
                self.store.devices.pop(dev.key, None)
                found = True
            if found:
                self.version += 1
        self.store.save()
        return found

    # --- connection management
    def _watch(self):
        self._autostart_openrgb()
        while not self._stop:
            if self.client is None:
                self._try_connect()
            else:
                try:
                    if not self.client.comms.connected:
                        raise ConnectionError
                except Exception:
                    self._drop("Verbindung zu OpenRGB verloren")
            time.sleep(3)

    def _autostart_openrgb(self):
        s = self.store.settings
        if s.get("openrgb_autostart") and s.get("openrgb_path") and not self.port_open():
            self._last_launch = time.time()
            self.launch_openrgb()
            time.sleep(4)

    def port_open(self):
        import socket
        try:
            with socket.create_connection((self.store.settings.get("openrgb_host", "127.0.0.1"),
                                           int(self.store.settings.get("openrgb_port", 6742))), timeout=0.4):
                return True
        except OSError:
            return False

    def _try_connect(self):
        s = self.store.settings
        if not self.port_open():
            self.status = "OpenRGB nicht gefunden – Demo-Modus"
            # keep the service alive: relaunch it if it was closed or crashed (at most every 30 s)
            if s.get("openrgb_autostart") and s.get("openrgb_path") and time.time() - getattr(self, "_last_launch", 0) > 30:
                self._last_launch = time.time()
                ok, _ = self.launch_openrgb()
                if ok:
                    self.status = "OpenRGB wird gestartet …"
            return
        try:
            _patch_openrgb()
            from openrgb import OpenRGBClient
            client = OpenRGBClient(s.get("openrgb_host", "127.0.0.1"), int(s.get("openrgb_port", 6742)), "Prisma")
            with self.lock:
                self.client = client
                self._load_devices()
                self._restore_sizes()
            self.status = f"Verbunden mit OpenRGB · {len(self.devices)} Geräte"
            log.info(self.status)
        except Exception as e:  # noqa
            log.warning("connect failed: %s", e)
            self.status = f"Verbindung fehlgeschlagen: {e}"
            self.client = None

    def _drop(self, why):
        with self.lock:
            try:
                self.client.disconnect()
            except Exception:
                pass
            self.client = None
            self.devices = demo_devices()
            self.demo = True
            self.version += 1
            self._last_sent.clear()
        self.status = why + " – Demo-Modus"

    def reconnect(self):
        if self.client:
            self._drop("Neu verbinden")
        self._try_connect()

    def rescan(self):
        with self.lock:
            if self.client:
                try:
                    self.client.update()
                    self._load_devices()
                except Exception as e:
                    self._drop(f"Fehler: {e}")

    def _restore_sizes(self):
        """Re-apply LED counts of addressable headers saved by Prisma (OpenRGB may forget them on restart)."""
        changed = False
        for d in self.devices:
            saved = self.store.devices.get(d.key, {}).get("zones", {})
            for z in d.zones:
                want = saved.get(str(z.index), {}).get("leds")
                if want is not None and z.hi and z.leds != want and (z.lo or 0) <= want <= z.hi:
                    try:
                        d.handle.zones[z.index].resize(int(want))
                        changed = True
                    except Exception as e:
                        log.warning("restore size %s/%s failed: %s", d.name, z.name, e)
        if changed:
            self.client.update()
            self._load_devices()

    def _load_devices(self):
        devs = []
        seen = {}
        for d in self.client.devices:
            loc = getattr(getattr(d, "metadata", None), "location", "") or ""
            base = f"{d.name}|{loc}"
            seen[base] = seen.get(base, 0) + 1
            key = base if seen[base] == 1 else f"{base}#{seen[base]}"
            zones = []
            for i, z in enumerate(d.zones):
                ztype = getattr(z, "type", 1)
                kind = {0: "single", 1: "linear", 2: "matrix"}.get(int(getattr(ztype, "value", ztype)), "linear")
                n_leds = len(getattr(z, "leds", ()) or ())
                rows = int(getattr(z, "mat_height", 0) or 0) if kind == "matrix" else 0
                cols = int(getattr(z, "mat_width", 0) or 0) if kind == "matrix" else 0
                mmap = getattr(z, "matrix_map", None) if kind == "matrix" else None
                zones.append(Zone(i, z.name, n_leds, kind,
                                  getattr(z, "leds_min", None), getattr(z, "leds_max", None),
                                  rows=rows, cols=cols, matrix_map=mmap))
            dtype = TYPE_NAMES.get(int(getattr(d.type, "value", d.type)), "accessory")
            vendor = getattr(getattr(d, "metadata", None), "vendor", "") or ""
            devs.append(Device(key, d.name, dtype, vendor, zones, [m.name for m in d.modes], handle=d))
        self.devices = devs
        self.demo = False
        self.version += 1
        self._last_sent.clear()

    # --- control
    def resize_zone(self, key, zone_index, count):
        with self.lock:
            dev = self.get(key)
            if not dev:
                return False
            z = dev.zones[zone_index]
            if dev.handle is not None:
                dev.handle.zones[zone_index].resize(int(count))
                self.client.update()
                self._load_devices()
            else:
                z.leds = int(count)
                if z.kind == "matrix":
                    z.kind, z.rows, z.cols, z.matrix_map = _normalize_matrix(
                        z.leds, z.kind, z.rows, z.cols, z.matrix_map
                    )
                self.version += 1
            return True

    def get(self, key):
        for d in self.devices:
            if d.key == key:
                return d
        return None

    def apply_mode(self, dev, mode):
        """mode: 'direct' for app control, or a hardware mode name."""
        if dev.handle is not None and mode == "direct" and self.is_wireless(dev):
            # wireless devices can fall back to onboard lighting after sleep – re-assert direct mode now and then
            if time.monotonic() - getattr(dev, "_mode_t", 0.0) > 20:
                dev.mode_applied = None
        if dev.handle is None or dev.mode_applied == mode:
            dev.mode_applied = mode
            return
        dev._mode_t = time.monotonic()
        with self.lock:
            self._apply_mode(dev, mode)

    def _apply_mode(self, dev, mode):
        try:
            if mode == "direct":
                try:
                    dev.handle.set_custom_mode()
                except Exception:
                    dev.handle.set_mode("direct")
            else:
                dev.handle.set_mode(mode)
            dev.mode_applied = mode
            self._last_sent.pop(dev.key, None)
        except Exception as e:
            log.warning("mode %s on %s failed: %s", mode, dev.name, e)
            dev.mode_applied = mode

    def arm_scene_jump(self, on):
        self._send_jump = bool(on)

    def send(self, dev, rgb_u8):
        """rgb_u8: (n,3) uint8 array. Only pushes when changed."""
        if dev.driver is not None:
            self._send_lan(dev, rgb_u8)
            return
        if dev.handle is None:
            return
        with self.lock:  # never interleave with resize/rescan on the same socket
            self._send(dev, rgb_u8)

    KEEPALIVE_S = 1.0  # resend unchanged frames so devices waking from sleep get their colours back

    @staticmethod
    def is_wireless(dev):
        n = dev.name.lower()
        return any(k in n for k in ("wireless", "lightspeed", "hyperspeed", "slipstream"))

    def max_fps(self, dev):
        cfg = self.store.devices.get(dev.key, {})
        try:
            mf = float(cfg.get("max_fps") or 0)
        except (TypeError, ValueError):
            mf = 0.0
        if mf > 0:
            return max(1.0, min(240.0, mf))
        if self.is_wireless(dev):
            return 25.0  # measured: radio keyboard keeps up with ~30, keep headroom
        if dev.type == "dram":
            return 40.0  # SMBus: latency starts to build above ~40 fps
        return 0.0

    def _send_lan(self, dev, rgb_u8):
        drv = dev.driver
        if drv.closed:
            return
        now = time.monotonic()
        prev = self._last_sent.get(dev.key)
        last_t = self._last_time.get(dev.key, 0.0)
        jump = getattr(self, "_send_jump", False)
        same = prev is not None and prev.shape == rgb_u8.shape and np.array_equal(prev, rgb_u8)
        if same and not jump and now - last_t < self.KEEPALIVE_S:
            return
        mf = self.max_fps(dev)
        if mf and now - last_t < 1.0 / mf:
            return
        self._last_sent[dev.key] = rgb_u8.copy()
        self._last_time[dev.key] = now
        try:
            drv.submit(rgb_u8, jump=jump)
        except Exception as e:  # a broken LAN device must never stop the render loop
            log.warning("LAN send %s failed: %s", dev.key, e)

    def _send(self, dev, rgb_u8):
        now = time.monotonic()
        prev = self._last_sent.get(dev.key)
        last_t = self._last_time.get(dev.key, 0.0)
        same = prev is not None and prev.shape == rgb_u8.shape and np.array_equal(prev, rgb_u8)
        if same and now - last_t < self.KEEPALIVE_S:
            return
        mf = self.max_fps(dev)
        if mf and now - last_t < 1.0 / mf:
            return
        self._last_sent[dev.key] = rgb_u8.copy()
        self._last_time[dev.key] = now
        try:
            from openrgb.utils import RGBColor
            cols = [RGBColor(int(r), int(g), int(b)) for r, g, b in rgb_u8]
            h = dev.handle
            if len(cols) != len(h.leds):
                return
            if hasattr(h, "_set_device_colors"):
                h._set_device_colors(cols, True)  # per-LED update regardless of cached mode
            else:
                h.set_colors(cols, fast=True)
        except Exception as e:
            log.warning("send failed: %s", e)
            self._drop(f"Senden fehlgeschlagen: {e}")

    # --- OpenRGB process
    def launch_openrgb(self):
        s = self.store.settings
        path = s.get("openrgb_path", "")
        if not path or not os.path.exists(path):
            return False, "Pfad zu OpenRGB.exe ist nicht gesetzt oder existiert nicht."
        args = f'--server --server-port {int(s.get("openrgb_port", 6742))}'
        try:
            if s.get("openrgb_admin"):
                # preferred: elevated scheduled task -> no UAC prompt
                r = subprocess.run(["schtasks", "/Run", "/TN", r"\Prisma\OpenRGB"], capture_output=True,
                                   creationflags=0x08000000)
                if r.returncode == 0:
                    return True, "OpenRGB wird gestartet …"
                import ctypes
                r = ctypes.windll.shell32.ShellExecuteW(None, "runas", path, args, os.path.dirname(path), 0)
                if r <= 32:
                    return False, "Start als Administrator abgebrochen."
            else:
                self._launched = subprocess.Popen([path] + args.split(), cwd=os.path.dirname(path),
                                                  creationflags=0x08000000)
            return True, "OpenRGB wird gestartet …"
        except Exception as e:
            return False, str(e)

    def close(self):
        self._stop = True
        for dev in list(self.lan.values()):
            try:
                dev.driver.close()
            except Exception:
                pass
        try:
            if self.client:
                self.client.disconnect()
        except Exception:
            pass
