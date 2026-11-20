"""Persistent state: settings, device configuration, scenes and schedule (JSON in ~/.prisma)."""
import copy
import json
import os
import threading
import uuid
from pathlib import Path

from .effects import EFFECTS, defaults

_INIT_PRISMA_HOME = os.environ.get("PRISMA_HOME")
DATA_DIR = Path(_INIT_PRISMA_HOME) if _INIT_PRISMA_HOME else (Path.home() / ".prisma")

VALID_BLENDS = ("normal", "add", "screen", "multiply", "alpha")
TARGET_SPECIFICITY = {"zone": 5, "device": 4, "fans": 3, "devtype": 2, "all": 1}

DEFAULT_SETTINGS = {
    "power": True,
    "master": 100,
    "fps": 60,
    "smoothing": 25,
    "auto_update": False,
    "transition_ms": 700,
    "gamma": 1.0,
    "saturation": 100,
    "wb_r": 100, "wb_g": 100, "wb_b": 100,
    "active_scene": "neon",
    "openrgb_host": "127.0.0.1",
    "openrgb_port": 6742,
    "openrgb_path": "",
    "openrgb_autostart": True,
    "openrgb_admin": False,
    "tray": True,
    "start_minimized": False,
    "audio_gain": 100,
    "audio_device": None,
    "ambilight": {
        "enabled": False,
        "monitor": 0,
        "mode": "edge",
        "black_bars": False,
        "smoothing": 0.35,
        "fps": 60,
    },
    "automation": {
        "enabled": False,
        "idle_minutes": 10,
        "idle_action": "none",
        "idle_dim": 20,
        "idle_scene": None,
        "lock_action": "none",
        "lock_scene": None,
        "app_rules": [],
        "hotkeys": [],
    },
    "backends": {
        "wled": [],
        "hue": [],
        "yeelight": [],
        "govee": [],
    },
}


def new_id():
    return uuid.uuid4().hex[:10]


def _rects_overlap(a, b):
    try:
        ax, ay, aw, ah = float(a["x"]), float(a["y"]), float(a["w"]), float(a["h"])
        bx, by, bw, bh = float(b["x"]), float(b["y"]), float(b["w"]), float(b["h"])
    except (KeyError, TypeError, ValueError):
        return False
    eps = 1e-6
    return ax < bx + bw - eps and ax + aw > bx + eps and ay < by + bh - eps and ay + ah > by + eps


_TYPE_CANVAS = {
    "motherboard": (0.04, 0.06, 0.36, 0.44),
    "cooler": (0.04, 0.06, 0.36, 0.44),
    "case": (0.04, 0.06, 0.36, 0.44),
    "dram": (0.43, 0.06, 0.22, 0.44),
    "gpu": (0.68, 0.06, 0.28, 0.44),
    "ledstrip": (0.68, 0.06, 0.28, 0.44),
    "keyboard": (0.14, 0.56, 0.54, 0.34),
    "mouse": (0.72, 0.56, 0.13, 0.30),
    "accessory": (0.88, 0.58, 0.09, 0.22),
}


def _assign_canvas(dtype, existing):
    cands = []
    if dtype in _TYPE_CANVAS:
        cands.append(_TYPE_CANVAS[dtype])
    # 3x3 + 4x3 fallback grid cells in [0, 1]
    for row in range(4):
        for col in range(3):
            cands.append((round(0.04 + col * 0.32, 4), round(0.05 + row * 0.23, 4), 0.28, 0.20))
    for rx, ry, rw, rh in cands:
        rect = {"x": rx, "y": ry, "w": rw, "h": rh, "rotation": 0.0}
        if not any(_rects_overlap(rect, ex) for ex in existing):
            return rect
    idx = len(existing)
    return {
        "x": round(0.04 + (idx % 4) * 0.23, 4),
        "y": round(0.05 + ((idx // 4) % 4) * 0.23, 4),
        "w": 0.20,
        "h": 0.20,
        "rotation": 0.0,
    }


def _merge_settings(loaded):
    out = copy.deepcopy(DEFAULT_SETTINGS)
    if not isinstance(loaded, dict):
        return out
    for k, v in loaded.items():
        if k in ("ambilight", "automation", "backends") and isinstance(v, dict):
            base = out[k]
            for sk, sv in v.items():
                base[sk] = copy.deepcopy(sv)
        else:
            out[k] = copy.deepcopy(v)
    from . import ambilight as _amb, automation as _auto
    out["ambilight"] = _amb.sanitize(out.get("ambilight"))
    out["automation"] = _auto.sanitize(out.get("automation"))
    if not isinstance(out.get("backends"), dict):
        out["backends"] = copy.deepcopy(DEFAULT_SETTINGS["backends"])
    for k in ("wled", "hue", "yeelight", "govee"):
        if not isinstance(out["backends"].get(k), list):
            out["backends"][k] = []
        out["backends"][k] = [b for b in out["backends"][k] if isinstance(b, dict) and b.get("id")]
    if out.get("audio_device") is not None and not isinstance(out.get("audio_device"), str):
        out["audio_device"] = None
    try:
        out["audio_gain"] = max(0, min(300, int(float(out.get("audio_gain", 100)))))
    except (TypeError, ValueError):
        out["audio_gain"] = 100
    try:
        out["master"] = max(0, min(100, int(float(out.get("master", 100)))))
    except (TypeError, ValueError):
        out["master"] = 100
    return out


# ------------------------------------------------------------------ preset scenes
def L(effect, target="all", span="zone", blend="normal", opacity=1.0, **params):
    p = defaults(effect)
    p.update(params)
    tgt = {"type": target} if isinstance(target, str) and ":" not in target else None
    if isinstance(target, str) and target.startswith("type:"):
        tgt = {"type": "devtype", "dtype": target[5:]}
    bl = blend if blend in VALID_BLENDS else "normal"
    try:
        op = max(0.0, min(1.0, float(opacity)))
    except (TypeError, ValueError):
        op = 1.0
    return {
        "id": new_id(),
        "target": tgt,
        "effect": effect,
        "params": p,
        "span": span,
        "enabled": True,
        "blend": bl,
        "opacity": op,
        "paint": {},
    }


def S(sid, name, category, desc, layers):
    return {"id": sid, "name": name, "category": category, "desc": desc, "layers": layers, "builtin": True}


CATEGORY_OF = {}
for _cat, _ids in {
    "Gaming": "neon neonstadt gaming_red toxic matrix helix scanner",
    "Bunt": "rainbow rainbow_rotor cascade confetti police ripple heartbeat vaporwave",
    "Natur": "aurora ocean lava campfire forest stars galaxy",
    "Entspannt": "sakura sunset mint ice royal candles blood",
    "Musik": "party club bassdrop",
    "Praktisch": "daylight focus night cpu off",
}.items():
    for _i in _ids.split():
        CATEGORY_OF[_i] = _cat


def preset_scenes():
    scenes = _preset_scenes()
    for s in scenes:
        s["category"] = CATEGORY_OF.get(s["id"], s["category"])
    return scenes


def _preset_scenes():
    return [
        S("neon", "Neon Synthwave", "Gaming", "Pink-violette Wellen mit rotierenden Lüftern.", [
            L("wave", "all", "group", palette="synthwave", scale=1, speed=35),
            L("rotor", "fans", palette=["#ff00a0", "#00d0ff"], blades=2, duty=45, soft=40, speed=40),
        ]),
        S("neonstadt", "Neonstadt", "Gaming", "Grelles Gelb, Cyan und Rot mit digitalen Störungen.", [
            L("glitch", "all", palette="cyberpunk", chaos=45, bg="#1a1400"),
            L("chase", "type:dram", "group", palette=["#fcee0a", "#00f0ff"], gap=2, speed=55),
            L("spiral", "fans", color_a="#fcee0a", color_b="#ff003c", tail=45),
        ]),
        S("gaming_red", "Rote Arena", "Gaming", "Aggressives Rot mit Kometen auf den Lüftern.", [
            L("static", "all", color="#ff0018"),
            L("comet", "fans", palette=["#ffffff", "#ff2000"], count=2, tail=50, bg="#300000", speed=70, flow="fan"),
        ]),
        S("rainbow", "Regenbogen", "Klassisch", "Ein durchgehender Regenbogen über alle Geräte.", [
            L("rainbow", "all", "group", scale=1, speed=30),
        ]),
        S("rainbow_rotor", "Regenbogen-Rotor", "Klassisch", "Vierflügelige Regenbogen-Propeller.", [
            L("rainbow", "all", "group", speed=25),
            L("rotor", "fans", palette="rainbow", blades=4, duty=60, soft=50, speed=45),
        ]),
        S("cascade", "Lüfter-Kaskade", "Klassisch", "Jeder Lüfter in eigener Farbe, die weiterwandert.", [
            L("wave", "all", "group", palette="rainbow", speed=25),
            L("fanwheel", "fans", palette="rainbow", speed=30),
        ]),
        S("aurora", "Nordlicht", "Natur", "Grüne und violette Lichtvorhänge.", [
            L("aurora", "all", "group", palette="aurora", curtain=60, speed=30),
        ]),
        S("ocean", "Tiefsee", "Natur", "Ruhige Wellen in Blau und Türkis.", [
            L("flow", "all", "group", palette="ocean", scale=2.5, contrast=40, speed=25),
            L("wave", "fans", palette="ocean", flow="fan", speed=20),
        ]),
        S("lava", "Vulkan", "Natur", "Zähflüssige Lava und glühender Arbeitsspeicher.", [
            L("flow", "all", "group", palette="lava", scale=3, contrast=60, speed=30),
            L("fire", "type:dram", intensity=80),
        ]),
        S("campfire", "Lagerfeuer", "Natur", "Lodernde Flammen auf allen Geräten.", [
            L("fire", "all", palette="fire", intensity=75, speed=55),
        ]),
        S("forest", "Waldlichtung", "Natur", "Sattes Grün mit Sonnenflecken.", [
            L("flow", "all", "group", palette="forest", scale=2, contrast=30, speed=20),
            L("twinkle", "type:dram", bg="#002a08", palette=["#e0ff80", "#ffffff"], density=20),
        ]),
        S("stars", "Sternennacht", "Natur", "Funkelnde Sterne auf dunkelblauem Himmel.", [
            L("twinkle", "all", bg="#01030f", palette=["#ffffff", "#a0c8ff", "#ffe0a0"], density=30, speed=35),
        ]),
        S("galaxy", "Galaxie", "Natur", "Ziehende Nebel mit Sternen.", [
            L("galaxy", "all", "group", palette="galaxy", stars=50, speed=25),
        ]),
        S("sakura", "Kirschblüte", "Chill", "Zartes Rosa wie im japanischen Frühling.", [
            L("flow", "all", "group", palette="sakura", scale=2, contrast=20, speed=20),
            L("twinkle", "type:dram", bg="#3a0a1a", palette=["#ffffff", "#ffc0d0"], density=25),
        ]),
        S("sunset", "Sonnenuntergang", "Chill", "Warmer Verlauf von Orange zu Violett.", [
            L("gradient", "all", "group", palette="sunset", scale=1, mirror=True),
            L("breathing", "fans", palette=["#ff5e00", "#ff2a68", "#a020a0"], floor=40, speed=20),
        ]),
        S("vaporwave", "Vaporwave", "Chill", "Pastellige Plasma-Wellen.", [
            L("plasma", "all", "group", palette="vaporwave", scale=2, speed=25),
        ]),
        S("mint", "Minzfrisch", "Chill", "Kühle Minze mit sanften Kometen.", [
            L("static", "all", color="#00ffa0", brightness=60),
            L("comet", "fans", palette=["#ffffff", "#00e0ff"], count=1, tail=60, bg="#003020", flow="fan", speed=30),
        ]),
        S("ice", "Eispalast", "Chill", "Klirrend kaltes Blau und Weiß.", [
            L("wave", "all", "group", palette="ice", scale=1.5, speed=20),
        ]),
        S("royal", "Royal", "Chill", "Violett und Gold mit pulsierenden Lüftern.", [
            L("gradient", "all", "group", palette="royal"),
            L("wave", "type:dram", "group", palette="gold", speed=25),
            L("halo", "fans", palette="royal", speed=30),
        ]),
        S("candles", "Kerzenabend", "Gemütlich", "Warmes, flackerndes Kerzenlicht.", [
            L("candle", "all", color="#ff8a1c", flicker=45),
        ]),
        S("night", "Nachtmodus", "Gemütlich", "Sehr gedimmtes warmes Licht für die Nacht.", [
            L("static", "all", color="#ff5a10", brightness=18),
        ]),
        S("daylight", "Tageslicht", "Fokus", "Passt Farbtemperatur und Helligkeit an die Uhrzeit an.", [
            L("daylight", "all"),
        ]),
        S("focus", "Fokus", "Fokus", "Neutrales, ruhiges Arbeitslicht.", [
            L("white", "all", kelvin=5200, brightness=55),
        ]),
        S("blood", "Blutmond", "Stimmung", "Tiefrotes, langsames Atmen.", [
            L("breathing", "all", palette=["#ff0010", "#600000"], floor=10, speed=25),
        ]),
        S("toxic", "Toxisch", "Stimmung", "Giftgrünes Plasma.", [
            L("plasma", "all", "group", palette="toxic", scale=3, speed=40),
            L("meteor", "fans", color="#a0ff00", size=12, decay=70, flow="fan", speed=60),
        ]),
        S("matrix", "Matrix", "Stimmung", "Grüner Code-Regen.", [
            L("matrix", "all", "group", color="#20ff50", density=45),
        ]),
        S("helix", "Doppel-Helix", "Stimmung", "Zwei Lichtschweife kreisen umeinander.", [
            L("wave", "all", "group", palette=["#ff2bd6", "#2bd9ff"], speed=30),
            L("spiral", "fans", color_a="#ff2bd6", color_b="#2bd9ff", tail=45, flow="fan", speed=45),
        ]),
        S("party", "Party", "Musik", "Blitzt im Takt der Musik in allen Farben.", [
            L("music_pulse", "all", palette="rainbow", gain=60),
            L("music_spectrum", "fans", palette="synthwave", gain=60),
        ]),
        S("club", "Club", "Musik", "Frequenzbalken und Klangwellen.", [
            L("music_wave", "all", "group", palette="synthwave", gain=60),
            L("music_spectrum", "fans", palette="vaporwave", gain=65),
        ]),
        S("bassdrop", "Bass-Gewitter", "Musik", "Eisblaue Bass-Blitze.", [
            L("music_pulse", "all", palette=["#ffffff", "#40a0ff", "#0040ff"], gain=70),
        ]),
        S("confetti", "Konfetti", "Party", "Bunte Farbtupfer überall.", [
            L("confetti", "all", palette="pastel", density=55),
        ]),
        S("police", "Blaulicht", "Party", "Rot-blaues Wechselblinken.", [
            L("police", "all", speed=60),
        ]),
        S("ripple", "Regentropfen", "Party", "Tropfen, die Wellenringe ziehen.", [
            L("ripple", "all", "group", palette="mint", rate=50),
        ]),
        S("heartbeat", "Herzschlag", "Party", "Pulsierendes Rot im Herzrhythmus.", [
            L("heartbeat", "all", color="#ff0033", bpm=72),
        ]),
        S("scanner", "Scanner", "Party", "Ein roter Lichtpunkt gleitet hin und her.", [
            L("scanner", "all", "group", color="#ff0030", width=18, bg="#120000", speed=45),
        ]),
        S("cpu", "CPU-Monitor", "System", "Lüfter zeigen die CPU-Last, RAM die Speicherauslastung.", [
            L("cpu", "all", palette="heat", style="color", metric="cpu"),
            L("cpu", "type:dram", palette="heat", style="fill", metric="ram"),
            L("cpu", "fans", palette="heat", style="fill", metric="cpu"),
        ]),
        S("off", "Alles aus", "System", "Alle LEDs dunkel.", [
            L("static", "all", color="#000000"),
        ]),
    ]


class Store:
    def __init__(self, data_dir=None):
        if data_dir is not None:
            base = Path(data_dir)
        else:
            env_home = os.environ.get("PRISMA_HOME")
            if env_home and env_home != _INIT_PRISMA_HOME:
                base = Path(env_home)
            else:
                base = DATA_DIR
        base.mkdir(parents=True, exist_ok=True)
        self.path = base / "state.json"
        self.lock = threading.RLock()
        self._timer = None
        data = {}
        if self.path.exists():
            try:
                loaded = json.loads(self.path.read_text("utf-8"))
                if isinstance(loaded, dict):
                    data = loaded
            except Exception:
                data = {}
        try:
            loaded_schema = int(data.get("schema_version", 1)) if data else 2
        except (TypeError, ValueError):
            loaded_schema = 1
        self.settings = _merge_settings(data.get("settings"))
        self.devices = copy.deepcopy(data.get("devices")) if isinstance(data.get("devices"), dict) else {}
        self.scenes = copy.deepcopy(data.get("scenes")) if isinstance(data.get("scenes"), list) and data.get("scenes") else preset_scenes()
        self.schedule = copy.deepcopy(data.get("schedule")) if isinstance(data.get("schedule"), list) else []
        self.favorites = copy.deepcopy(data.get("favorites")) if isinstance(data.get("favorites"), list) else [
            "neon", "aurora", "campfire", "party", "focus", "night"
        ]
        if loaded_schema < 2:
            self._migrate_v1_to_v2()
        self._sanitize()
        self.save(now=True)

    def _migrate_v1_to_v2(self):
        for sc in self.scenes:
            layers = sc.get("layers")
            if isinstance(layers, list):
                layers.sort(
                    key=lambda ly: TARGET_SPECIFICITY.get(
                        (ly.get("target") or {}).get("type", "all") if isinstance(ly.get("target"), dict) else "all",
                        1,
                    )
                )

    def _sanitize(self):
        self.settings = _merge_settings(self.settings)
        for sc in self.scenes:
            if sc.get("builtin") and sc.get("id") in CATEGORY_OF:
                sc["category"] = CATEGORY_OF[sc["id"]]
            seen_ids = set()
            layers = sc.get("layers")
            if not isinstance(layers, list):
                sc["layers"] = []
                continue
            for ly in layers:
                if ly.get("effect") not in EFFECTS:
                    ly["effect"] = "static"
                raw_params = ly.get("params") if isinstance(ly.get("params"), dict) else {}
                ly["params"] = {**defaults(ly["effect"]), **raw_params}
                ly.setdefault("span", "zone")
                ly.setdefault("enabled", True)
                lid = ly.get("id")
                if not lid or lid in seen_ids:
                    lid = new_id()
                    ly["id"] = lid
                seen_ids.add(lid)
                if not isinstance(ly.get("target"), dict):
                    ly["target"] = {"type": "all"}
                if ly.get("blend") not in VALID_BLENDS:
                    ly["blend"] = "normal"
                try:
                    op = float(ly.get("opacity", 1.0))
                    if op != op:  # NaN
                        op = 1.0
                except (TypeError, ValueError):
                    op = 1.0
                ly["opacity"] = max(0.0, min(1.0, op))
                if not isinstance(ly.get("paint"), dict):
                    ly["paint"] = {}
        if not isinstance(self.devices, dict):
            self.devices = {}
        existing_canvases = [
            c["canvas"] for c in self.devices.values()
            if isinstance(c, dict) and isinstance(c.get("canvas"), dict)
            and all(k in c["canvas"] for k in ("x", "y", "w", "h"))
        ]
        for dev_key, cfg in list(self.devices.items()):
            if not isinstance(cfg, dict):
                cfg = {}
                self.devices[dev_key] = cfg
            cfg.setdefault("enabled", True)
            cfg.setdefault("brightness", 100)
            cfg.setdefault("control", "prisma")
            cfg.setdefault("alias", "")
            cfg.setdefault("backend", "openrgb")
            if not isinstance(cfg.get("zones"), dict):
                cfg["zones"] = {}
            c = cfg.get("canvas")
            if not isinstance(c, dict) or not all(k in c for k in ("x", "y", "w", "h")):
                base = _assign_canvas(None, existing_canvases)
                if isinstance(c, dict):
                    for k in ("x", "y", "w", "h", "rotation"):
                        if k in c:
                            try:
                                base[k] = float(c[k])
                            except (TypeError, ValueError):
                                pass
                cfg["canvas"] = base
                existing_canvases.append(base)
            else:
                c.setdefault("rotation", 0.0)
        if not isinstance(self.schedule, list):
            self.schedule = []
        for e in self.schedule:
            if isinstance(e, dict):
                e.setdefault("trigger_type", "time")
                e.setdefault("enabled", True)

    def save(self, now=False):
        with self.lock:
            if self._timer:
                self._timer.cancel()
            if now:
                self._write()
            else:
                self._timer = threading.Timer(0.6, self._write)
                self._timer.daemon = True
                self._timer.start()

    def _write(self):
        with self.lock:
            data = {
                "schema_version": 2,
                "settings": self.settings,
                "devices": self.devices,
                "scenes": self.scenes,
                "schedule": self.schedule,
                "favorites": self.favorites,
            }
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), "utf-8")
            os.replace(tmp, self.path)

    # --- scenes
    def scene(self, sid):
        for s in self.scenes:
            if s["id"] == sid:
                return s
        return None

    def upsert_scene(self, scene):
        with self.lock:
            scene = copy.deepcopy(scene)
            scene.setdefault("id", new_id())
            scene["builtin"] = False if not scene.get("builtin") else scene["builtin"]
            for i, s in enumerate(self.scenes):
                if s["id"] == scene["id"]:
                    self.scenes[i] = scene
                    break
            else:
                self.scenes.append(scene)
            self._sanitize()
            self.save()
            return scene

    def delete_scene(self, sid):
        with self.lock:
            self.scenes = [s for s in self.scenes if s["id"] != sid]
            self.favorites = [f for f in self.favorites if f != sid]
            self.save()

    def reset_scenes(self):
        with self.lock:
            presets = preset_scenes()
            ids = {p["id"] for p in presets}
            custom = [s for s in self.scenes if s["id"] not in ids and not s.get("builtin")]
            self.scenes = presets + custom
            self.save()

    # --- devices
    def device_cfg(self, dev):
        from .devices import guess_layout
        with self.lock:
            cfg = self.devices.setdefault(dev.key, {
                "enabled": True,
                "brightness": 100,
                "control": "prisma",
                "alias": "",
                "backend": getattr(dev, "backend", "openrgb"),
                "zones": {},
            })
            cfg.setdefault("enabled", True)
            cfg.setdefault("brightness", 100)
            cfg.setdefault("control", "prisma")
            cfg.setdefault("alias", "")
            cfg.setdefault("backend", getattr(dev, "backend", "openrgb"))
            cfg.setdefault("zones", {})
            existing = [
                c["canvas"] for k, c in self.devices.items()
                if k != dev.key and isinstance(c, dict) and isinstance(c.get("canvas"), dict)
                and all(m in c["canvas"] for m in ("x", "y", "w", "h"))
            ]
            c = cfg.get("canvas")
            if not isinstance(c, dict) or not all(k in c for k in ("x", "y", "w", "h")):
                base = _assign_canvas(getattr(dev, "type", None), existing)
                if isinstance(c, dict):
                    for k in ("x", "y", "w", "h", "rotation"):
                        if k in c:
                            try:
                                base[k] = float(c[k])
                            except (TypeError, ValueError):
                                pass
                cfg["canvas"] = base
            else:
                c.setdefault("rotation", 0.0)
            for z in dev.zones:
                zc = cfg["zones"].setdefault(str(z.index), {**guess_layout(dev, z), "reverse": False, "offset": 0,
                                                            "enabled": True})
                zc.setdefault("offset", 0)
                zc.setdefault("enabled", True)
            return cfg
