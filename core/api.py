"""JSON API used by the UI, served over a local token-protected HTTP endpoint."""
import copy
import json
import logging
import math
import mimetypes
import os
import secrets
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import psutil  # imported once here: a first import from two request threads at once can fail

from .color import PALETTES, palette_colors
from .effects import effect_catalog, defaults, EFFECTS
from .store import new_id
from .version import VERSION

log = logging.getLogger("prisma.api")

CONFLICTS = {
    "RGBFusion": "Gigabyte RGB Fusion",
    "GBT_DL_LIB": "Gigabyte RGB-Hilfsdienst",
    "iCUE": "Corsair iCUE",
    "RazerAppEngine": "Razer Synapse",
    "SignalRgb": "SignalRGB",
    "LightingService": "ASUS Aura",
}

STARTUP_LNK = Path(os.environ.get("APPDATA", "")) / "Microsoft/Windows/Start Menu/Programs/Startup/Prisma.lnk"


class ApiError(ValueError):
    """Invalid input from the UI/client; answered with HTTP 400 instead of 500."""


def _rect(r):
    """Clamp a canvas rect {x, y, w, h, rotation} into the unit square."""
    def f(k, d):
        try:
            v = float(r.get(k, d))
            return v if math.isfinite(v) else d
        except (TypeError, ValueError, AttributeError):
            return d
    w = max(0.02, min(1.0, f("w", 0.2)))
    h = max(0.02, min(1.0, f("h", 0.2)))
    x = max(0.0, min(1.0, f("x", 0.0)))
    y = max(0.0, min(1.0, f("y", 0.0)))
    rot = f("rotation", 0.0) % 360.0
    return {"x": round(x, 4), "y": round(y, 4), "w": round(w, 4), "h": round(h, 4), "rotation": round(rot, 2)}


class Api:
    def __init__(self, store, backend, engine, audio, app_dir, ambilight=None, automation=None, gpu=None, media=None):
        self.store, self.backend, self.engine, self.audio = store, backend, engine, audio
        self.ambilight, self.automation, self.gpu, self.media = ambilight, automation, gpu, media
        self.app_dir = Path(app_dir)
        self.window = None
        self.ws_port = None
        self._ws_cache = (-1, "")

    # ---------------------------------------------------------------- read
    def state(self):
        st = self.store
        devs = []
        for d in self.backend.devices:
            dd = d.to_dict()
            dd["cfg"] = st.device_cfg(d)
            dd["xy"] = self._led_xy(d, dd["cfg"])
            devs.append(dd)
        return {
            "settings": st.settings,
            "scenes": st.scenes,
            "favorites": st.favorites,
            "schedule": st.schedule,
            "devices": devs,
            "effects": effect_catalog(),
            "palettes": {k: {"name": v[0], "colors": palette_colors(k)} for k, v in PALETTES.items()},
            "backend": {"demo": self.backend.demo, "status": self.backend.status, "version": self.backend.version},
            "audio": {"available": self.audio.available, "error": self.audio.error},
            "autostart": STARTUP_LNK.exists(),
            "version": VERSION,
            "update": self.updater.state if getattr(self, "updater", None) else None,
            "ws_port": self.ws_port,
            "ambilight": self.ambilight_status(),
            "audio_devices": self.audio_devices(),
            "gpu": self.gpu_status(),
            "media": self.media_status(),
            "backends": self.backend_list(),
            "automation": self.automation_status(),
        }

    def _led_xy(self, dev, cfg):
        """Canvas positions (0..1) of every LED of a device, as used by the render engine."""
        from .engine import Runtime, Group
        try:
            g = Group()
            g.members = [(dev, z, 0, cfg["zones"][str(z.index)]) for z in dev.zones]
            Runtime._geometry(g, [cfg.get("canvas")] * len(dev.zones))
            return [[round(float(a), 4), round(float(b), 4)] for a, b in zip(g.x, g.y)]
        except Exception as e:
            log.debug("led_xy %s: %s", dev.key, e)
            return []

    # ---------------------------------------------------------------- updates
    def update_check(self):
        return self.updater.check() if getattr(self, "updater", None) else None

    def update_install(self):
        return self.updater.install() if getattr(self, "updater", None) else None

    def frame(self):
        prev = self.engine.preview
        bands = np.nan_to_num(np.asarray(self.audio.bands, dtype=np.float32)).clip(0, None)
        if bands.shape[0] != 16:
            bands = np.resize(bands, 16)
        gpu = self.gpu.status() if self.gpu else {"util": 0.0, "temp_c": None}
        level = float(self.audio.level)
        auto = self.automation
        return {
            "fps": round(self.engine.fps_real, 1),
            "ms": round(self.engine.frame_ms, 2),
            "power": bool(self.store.settings.get("power", True)),
            "demo": self.backend.demo,
            "status": self.backend.status,
            "dv": self.backend.version,
            "scene": self.store.settings.get("active_scene"),
            "master": self.store.settings.get("master", 100),
            "cpu": round(self.engine.system.cpu, 3),
            "gpu": round(float(gpu["util"]), 1),
            "gpu_temp": gpu["temp_c"],
            "media": self.media_status(),
            "level": round(level if math.isfinite(level) else 0.0, 3),
            "bands": [round(float(b), 3) for b in bands],
            "beat": bool(getattr(self.engine, "last_beat", False)),
            "adv": int(getattr(self.audio, "devices_version", 0)),
            "ambilight": self.ambilight.frame_info() if self.ambilight else {"enabled": False},
            "active_app": auto.active_app if auto else None,
            "locked": bool(auto.locked) if auto else False,
            "auto": auto.reason if auto else None,
            "devices": {k: (v.tobytes().hex() if v is not None else None) for k, v in prev.items()},
        }

    def ws_payload(self):
        seq = self.engine.frame_seq
        cached = self._ws_cache
        if cached[0] != seq:
            cached = (seq, json.dumps(self.frame(), ensure_ascii=False))
            self._ws_cache = cached
        return cached[1]

    # ---------------------------------------------------------------- 2D canvas
    # Calls that change what is rendered. Over HTTP they return only after the engine has rendered
    # (and sent to all devices) a frame that reflects the change, so a client that reads /api/frame,
    # the WebSocket or a LAN device right after the call sees the new state (read-your-writes).
    RENDER_MUTATIONS = frozenset({
        "set_device_layout", "set_ambilight", "set_audio_device", "set_automation", "trigger_hotkey",
        "backend_add", "backend_remove", "set_scene", "save_scene", "new_scene", "duplicate_scene",
        "import_scene", "delete_scene", "reset_scenes", "set_settings", "set_power", "set_device",
        "set_zone", "resize_zone", "set_schedule",
    })

    def _await_frame(self, frames=2, timeout=0.25):
        """Block until the render loop finished ``frames`` more frames (one may already be in flight)."""
        eng = self.engine
        cv = getattr(eng, "frame_cv", None)
        if cv is None:
            return
        import time as _t
        deadline = _t.monotonic() + timeout
        with cv:
            target = eng.frame_seq + frames
            cv.wait_for(lambda: eng.frame_seq >= target, timeout)
        # ...and until the network drivers have sent it (bounded: rate limits may hold a frame back)
        lan_idle = getattr(self.backend, "lan_idle", None)
        while lan_idle is not None and not lan_idle() and _t.monotonic() < deadline:
            _t.sleep(0.005)

    def set_device_layout(self, key, rect):
        d = self.backend.get(key)
        if not d or not isinstance(rect, dict):
            return False
        cfg = self.store.device_cfg(d)
        cfg["canvas"] = _rect(rect)
        self.store.save()
        self.engine.invalidate()
        return {"canvas": cfg["canvas"], "xy": self._led_xy(d, cfg)}

    # ---------------------------------------------------------------- ambilight
    def ambilight_status(self):
        if not self.ambilight:
            return {**self.store.settings.get("ambilight", {}), "available": False, "active": False}
        return self.ambilight.status()

    def set_ambilight(self, patch):
        if not self.ambilight:
            return self.ambilight_status()
        st = self.ambilight.configure(patch if isinstance(patch, dict) else {})
        self.engine.invalidate()
        return st

    # ---------------------------------------------------------------- sensors
    def audio_devices(self, rescan=False):
        """Current loopback devices; ``rescan`` re-reads them in the background (result via frame 'adv')."""
        if rescan and hasattr(self.audio, "rescan"):
            self.audio.rescan()
        return self.audio.devices() if hasattr(self.audio, "devices") else []

    def set_audio_device(self, dev_id=None):
        known = {d["id"] for d in self.audio_devices()}
        val = None if dev_id in (None, "", "default") else str(dev_id)
        self.store.settings["audio_device"] = val
        self.store.save(now=True)
        if hasattr(self.audio, "set_device"):
            # unknown/unplugged ids are remembered but capture falls back to the default output
            self.audio.set_device(val if (val in known or not known) else None)
        return val

    def audio_viz(self):
        if hasattr(self.audio, "keep_alive"):
            self.audio.keep_alive(3.0)
            self.audio.want(True)
        return True

    def gpu_status(self):
        if not self.gpu:
            return {"available": False, "util": 0.0, "temp_c": None, "name": None, "source": "nicht verfügbar"}
        return self.gpu.status()

    def media_status(self):
        if not self.media:
            return {"available": False, "title": "", "artist": "", "status": "none", "colors": []}
        return self.media.state()

    # ---------------------------------------------------------------- automation
    def automation_status(self):
        if not self.automation:
            return {"enabled": False, "active_app": None, "locked": False, "idle_s": 0.0, "reason": None, "hotkeys": []}
        return self.automation.status()

    def set_automation(self, patch):
        if not self.automation:
            return None
        return self.automation.configure(patch if isinstance(patch, dict) else {})

    def trigger_hotkey(self, hid):
        return bool(self.automation and self.automation.trigger_hotkey(str(hid)))

    # ---------------------------------------------------------------- LAN backends
    def backend_list(self):
        return self.backend.lan_list() if hasattr(self.backend, "lan_list") else []

    def backend_add(self, kind, cfg=None):
        try:
            res = self.backend.lan_add(str(kind), cfg if isinstance(cfg, dict) else {})
        except ValueError as e:
            raise ApiError(str(e))
        self.engine.invalidate()
        return res

    def backend_remove(self, bid):
        ok = self.backend.lan_remove(str(bid))
        self.engine.invalidate()
        return ok

    def backend_discover(self, kind=None):
        from .backends import discover
        known = {(b["kind"], b["host"]) for b in self.backend_list()}
        return [d for d in discover(kind or None) if (d["kind"], d["host"]) not in known]

    # Philips Hue link-button pairing: the UI calls hue_pair about once a second while the user
    # presses the button on the bridge, then lists the bridge's lights with the new user
    def hue_pair(self, host, port=80):
        from .backends import hue
        try:
            return hue.pair(host, int(port or 80))
        except (TypeError, ValueError) as e:
            raise ApiError(str(e))

    def hue_lights(self, host, port=80, user=""):
        from .backends import hue
        try:
            return hue.lights(host, int(port or 80), user)
        except (TypeError, ValueError) as e:
            raise ApiError(str(e))

    # ---------------------------------------------------------------- scenes
    def set_scene(self, sid):
        self.engine.set_scene(sid)
        self.store.settings["power"] = True
        return True

    def save_scene(self, scene):
        s = self.store.upsert_scene(scene)
        self.engine.invalidate()
        return s

    def new_scene(self, name="Neue Szene", activate=False):
        layer = {"id": new_id(), "target": {"type": "all"}, "effect": "wave", "params": defaults("wave"),
                 "span": "group", "enabled": True}
        s = self.store.upsert_scene({"id": new_id(), "name": name, "category": "Eigene", "desc": "",
                                     "layers": [layer], "builtin": False})
        if activate:
            self.set_scene(s["id"])
        return s

    def duplicate_scene(self, sid, activate=False):
        src = self.store.scene(sid)
        if not src:
            return None
        s = copy.deepcopy(src)
        s["id"], s["name"], s["builtin"], s["category"] = new_id(), src["name"] + " (Kopie)", False, "Eigene"
        for ly in s["layers"]:
            ly["id"] = new_id()
        s = self.store.upsert_scene(s)
        if activate:  # one request: the UI creates and switches atomically
            self.set_scene(s["id"])
        return s

    def import_scene(self, scene):
        scene = copy.deepcopy(scene)
        scene["id"], scene["builtin"] = new_id(), False
        scene.setdefault("category", "Eigene")
        for ly in scene.get("layers", []):
            ly["id"] = new_id()
        return self.store.upsert_scene(scene)

    def delete_scene(self, sid):
        self.store.delete_scene(sid)
        if self.store.settings.get("active_scene") == sid and self.store.scenes:
            self.engine.set_scene(self.store.scenes[0]["id"])
        self.engine.invalidate()
        return True

    def reset_scenes(self):
        self.store.reset_scenes()
        self.engine.invalidate()
        return True

    def set_favorite(self, sid, on):
        favs = [f for f in self.store.favorites if f != sid]
        if on:
            favs.append(sid)
        self.store.favorites = favs
        self.store.save()
        return favs

    def effect_defaults(self, eid):
        return defaults(eid) if eid in EFFECTS else {}

    # ---------------------------------------------------------------- settings
    def set_settings(self, patch):
        if not isinstance(patch, dict):
            raise ApiError("Ungültige Einstellungen")
        patch = {k: v for k, v in patch.items() if k not in ("ambilight", "automation", "backends")}
        self.store.settings.update(patch)
        from .store import _merge_settings
        merged = _merge_settings(self.store.settings)
        for k in ("audio_gain", "master", "audio_device"):
            self.store.settings[k] = merged[k]
        if "audio_device" in patch:
            self.set_audio_device(patch["audio_device"])
        self.store.save()
        if any(k in patch for k in ("openrgb_host", "openrgb_port")):
            threading.Thread(target=self.backend.reconnect, daemon=True).start()
        return self.store.settings

    def set_power(self, on):
        self.store.settings["power"] = bool(on)
        self.store.save()
        return on

    # ---------------------------------------------------------------- devices
    def set_device(self, key, patch):
        d = self.backend.get(key)
        if not d or not isinstance(patch, dict):
            return False
        cfg = self.store.device_cfg(d)
        patch = dict(patch)
        if "canvas" in patch:
            patch["canvas"] = _rect(patch["canvas"])
        if "max_fps" in patch:
            try:
                patch["max_fps"] = max(0, min(240, int(float(patch["max_fps"] or 0))))
            except (TypeError, ValueError):
                patch["max_fps"] = 0
        cfg.update({k: v for k, v in patch.items() if k != "zones"})
        self.store.save()
        self.engine.invalidate()
        return cfg

    def set_zone(self, key, zone, patch):
        d = self.backend.get(key)
        if not d:
            return False
        cfg = self.store.device_cfg(d)
        cfg["zones"][str(zone)].update(patch)
        self.store.save()
        self.engine.invalidate()
        return cfg

    def resize_zone(self, key, zone, count):
        ok = self.backend.resize_zone(key, int(zone), int(count))
        d = self.backend.get(key)
        if d and ok:
            self.store.device_cfg(d)["zones"][str(int(zone))]["leds"] = int(count)
            self.store.save()
        self.engine.invalidate()
        return ok

    # ---------------------------------------------------------------- LED wizard
    PROBE_LEDS = 240  # enough for 6 fans x 40 LEDs; extra LEDs are simply ignored by the hardware

    def probe_start(self, key, zone):
        d = self.backend.get(key)
        if not d:
            return False
        z = d.zones[int(zone)]
        self._probe_prev = (key, int(zone), z.leds)
        if z.hi and z.leds < self.PROBE_LEDS:
            self.backend.resize_zone(key, int(zone), min(z.hi, self.PROBE_LEDS))
        self.engine.probe = {"key": key, "zone": int(zone), "mode": "all", "k": 1}
        return {"leds": self.backend.get(key).zones[int(zone)].leds}

    def probe_set(self, mode, k=1):
        if self.engine.probe:
            self.engine.probe = {**self.engine.probe, "mode": mode, "k": int(k)}
        return True

    def probe_finish(self, key, zone, total, fans):
        self.engine.probe = None
        zone, total, fans = int(zone), int(total), int(fans)
        self.backend.resize_zone(key, zone, total)
        d = self.backend.get(key)
        cfg = self.store.device_cfg(d)
        zc = cfg["zones"][str(zone)]
        zc["leds"] = total  # remembered so it can be restored after a reboot
        if fans > 0 and total > 1:
            zc.update({"layout": "fans", "fans": fans, "enabled": True})
        else:
            zc.update({"layout": "strip", "fans": 1})
        self.store.save()
        self.engine.invalidate()
        return cfg

    def probe_cancel(self):
        self.engine.probe = None
        prev = getattr(self, "_probe_prev", None)
        if prev:
            self.backend.resize_zone(*prev)
        self.engine.invalidate()
        return True

    def identify(self, key, zone=None):
        self.engine.do_identify(key, zone)
        return True

    # ---------------------------------------------------------------- schedule
    def set_schedule(self, entries):
        if not isinstance(entries, list):
            raise ApiError("Zeitplan muss eine Liste sein")
        clean = []
        for e in entries:
            if isinstance(e, dict):
                e = dict(e)
                e.setdefault("trigger_type", "time")
                e.setdefault("enabled", True)
                clean.append(e)
        self.store.schedule = clean
        self.store.save()
        self.engine.reset_schedule()
        return clean

    # ---------------------------------------------------------------- OpenRGB
    def openrgb_reconnect(self):
        threading.Thread(target=self.backend.reconnect, daemon=True).start()
        return True

    def openrgb_rescan(self):
        self.backend.rescan()
        return True

    def openrgb_launch(self):
        ok, msg = self.backend.launch_openrgb()
        if ok:
            threading.Timer(4, self.backend.reconnect).start()
        return {"ok": ok, "msg": msg}

    def openrgb_find(self):
        cands = [Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "OpenRGB/OpenRGB.exe",
                 Path.home() / "OpenRGB/OpenRGB.exe", Path("C:/OpenRGB/OpenRGB.exe"),
                 Path.home() / "Downloads/OpenRGB/OpenRGB.exe", Path.home() / ".prisma/OpenRGB/OpenRGB.exe"]
        dl = Path.home() / "Downloads"
        if dl.exists():
            cands += list(dl.glob("OpenRGB*/OpenRGB.exe")) + list(dl.glob("OpenRGB*/*/OpenRGB.exe"))
        for c in cands:
            if c.exists():
                self.set_settings({"openrgb_path": str(c)})
                return str(c)
        return ""

    def pick_openrgb(self):
        if not self.window:
            return ""
        import webview
        res = self.window.create_file_dialog(webview.OPEN_DIALOG, file_types=("OpenRGB (OpenRGB.exe)",))
        if res:
            self.set_settings({"openrgb_path": res[0]})
            return res[0]
        return ""

    # ---------------------------------------------------------------- conflicts / system
    def conflicts(self):
        found = {}
        try:
            # processes may vanish or deny access while the list is walked; that must not fail the call
            for p in psutil.process_iter(["name"]):
                try:
                    n = (p.info.get("name") or "").rsplit(".", 1)[0]
                except Exception:
                    continue
                if n in CONFLICTS:
                    found[n] = CONFLICTS[n]
        except Exception as e:
            log.debug("conflicts: %s", e)
        return [{"name": k, "label": v} for k, v in found.items()]

    def kill_conflicts(self, names):
        killed = []
        for p in psutil.process_iter(["name"]):
            n = (p.info.get("name") or "").rsplit(".", 1)[0]
            if n in names and n in CONFLICTS:
                try:
                    p.kill()
                    killed.append(n)
                except Exception:
                    pass
        return killed

    def set_autostart(self, on):
        if on:
            import sys
            if getattr(sys, "frozen", False):  # installed build: start Prisma.exe directly
                exe = Path(sys.executable)
                ps = (f"$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{STARTUP_LNK}');"
                      f"$s.TargetPath='{exe}';$s.Arguments='--minimized';"
                      f"$s.WorkingDirectory='{exe.parent}';$s.IconLocation='{exe}';$s.Save()")
            else:
                target = self.app_dir / "Prisma.vbs"
                ps = (f"$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{STARTUP_LNK}');"
                      f"$s.TargetPath='wscript.exe';$s.Arguments='\"{target}\" --minimized';"
                      f"$s.WorkingDirectory='{self.app_dir}';$s.IconLocation='{self.app_dir / 'ui' / 'prisma.ico'}';$s.Save()")
            subprocess.run(["powershell", "-NoProfile", "-Command", ps], creationflags=0x08000000)
        elif STARTUP_LNK.exists():
            STARTUP_LNK.unlink()
        return STARTUP_LNK.exists()

    # ---------------------------------------------------------------- window
    def win(self, action):
        w = self.window
        if not w:
            return False
        if action == "min":
            w.minimize()
        elif action == "max":
            if getattr(w, "_prisma_max", False):
                w.restore()
                w._prisma_max = False
            else:
                w.maximize()
                w._prisma_max = True
        elif action == "close":
            if self.store.settings.get("tray", True) and getattr(self, "hide_cb", None):
                self.hide_cb()
            else:
                os._exit(0)
        elif action == "quit":
            os._exit(0)
        return True


def serve(api, ui_dir, port=0):
    token = secrets.token_urlsafe(16)
    ui_dir = Path(ui_dir)

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"  # keep-alive: the UI polls ~30x/s

        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype="application/json"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path == "/":
                path = "/index.html"
            f = (ui_dir / path.lstrip("/")).resolve()
            if not str(f).startswith(str(ui_dir.resolve())) or not f.is_file():
                return self._send(404, b"not found", "text/plain")
            ctype = mimetypes.guess_type(str(f))[0] or "application/octet-stream"
            if f.suffix == ".js":
                ctype = "text/javascript"
            self._send(200, f.read_bytes(), ctype)

        def do_HEAD(self):
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_POST(self):
            if self.headers.get("X-Prisma-Token") != token:
                return self._send(403, b'{"error":"forbidden"}')
            name = self.path.split("/api/", 1)[-1]
            if name.startswith("_") or not callable(getattr(Api, name, None)):
                return self._send(404, b'{"error":"unknown"}')
            ln = int(self.headers.get("Content-Length", 0))
            try:
                args = json.loads(self.rfile.read(ln) or b"[]")
                if not isinstance(args, list):
                    args = [args]
                res = getattr(api, name)(*args)
                # the own UI receives changes live and opts out with X-Prisma-Sync: 0
                if name in Api.RENDER_MUTATIONS and self.headers.get("X-Prisma-Sync") != "0":
                    api._await_frame()
                self._send(200, json.dumps({"ok": True, "result": res}, ensure_ascii=False).encode("utf-8"))
            except (ApiError, TypeError, json.JSONDecodeError) as e:
                self._send(400, json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False).encode("utf-8"))
            except Exception as e:
                log.exception("api %s", name)
                self._send(500, json.dumps({"ok": False, "error": str(e)}).encode("utf-8"))

    srv = ThreadingHTTPServer(("127.0.0.1", port), H)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True, name="http").start()
    return srv.server_address[1], token


def serve_ws(api, token, port=0):
    """WebSocket push of live frames (replaces /api/frame polling). Token via ?token=... query."""
    import time as _t
    from http import HTTPStatus
    from urllib.parse import urlparse, parse_qs
    from websockets.sync.server import serve as ws_serve
    from websockets.exceptions import ConnectionClosed

    def check(connection, request):
        q = parse_qs(urlparse(request.path).query)
        if (q.get("token") or [""])[0] != token:
            return connection.respond(HTTPStatus.FORBIDDEN, "forbidden\n")
        return None

    def handler(ws):
        eng = api.engine
        last_seq, last_t = -1, 0.0
        try:
            while True:
                with eng.frame_cv:
                    if eng.frame_seq == last_seq:
                        eng.frame_cv.wait(timeout=0.5)
                seq = eng.frame_seq
                now = _t.monotonic()
                if seq != last_seq and now - last_t >= 1 / 65:
                    ws.send(api.ws_payload())
                    last_seq, last_t = seq, now
                try:  # client messages: "viz" keeps audio capture alive for the visualizer
                    msg = ws.recv(timeout=0)
                    if msg and "viz" in msg:
                        api.audio_viz()
                except TimeoutError:
                    pass
        except ConnectionClosed:
            return
        except Exception as e:
            log.debug("ws client dropped: %s", e)

    srv = ws_serve(handler, "127.0.0.1", port, process_request=check, compression=None, max_size=2 ** 16)
    threading.Thread(target=srv.serve_forever, daemon=True, name="ws").start()
    return srv.socket.getsockname()[1]
