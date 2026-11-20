"""Smart automation: per-app/game scene profiles, lock-screen and idle behaviour, global hotkeys.

Priorities (highest first): lock screen > idle > foreground-app rule. Overrides are temporary:
scene switches are undone when the trigger ends (unless the user picked another scene meanwhile),
'off' and 'dim' only affect the output and never touch the saved settings.
"""
import copy
import logging
import sys
import threading
import time
import uuid

log = logging.getLogger("prisma.automation")

ACTIONS_STATE = ("none", "off", "dim", "scene")
HOTKEY_ACTIONS = ("scene", "power_toggle", "power_on", "power_off", "bright_up", "bright_down", "next_scene")
DEFAULTS = {
    "enabled": False,
    "idle_minutes": 10,
    "idle_action": "none",
    "idle_dim": 20,
    "idle_scene": None,
    "lock_action": "none",
    "lock_scene": None,
    "app_rules": [],
    "hotkeys": [],
}

IS_WIN = sys.platform == "win32"


def _int(v, default, lo, hi):
    try:
        return max(lo, min(hi, int(float(v))))
    except (TypeError, ValueError):
        return default


def sanitize(cfg):
    src = cfg if isinstance(cfg, dict) else {}
    out = copy.deepcopy(DEFAULTS)
    out["enabled"] = bool(src.get("enabled", False))
    out["idle_minutes"] = _int(src.get("idle_minutes", 10), 10, 1, 1440)
    out["idle_dim"] = _int(src.get("idle_dim", 20), 20, 0, 100)
    for k in ("idle_action", "lock_action"):
        v = src.get(k, "none")
        out[k] = v if v in ACTIONS_STATE else "none"
    for k in ("idle_scene", "lock_scene"):
        v = src.get(k)
        out[k] = str(v) if v else None
    rules = []
    for r in src.get("app_rules") or []:
        if not isinstance(r, dict):
            continue
        rules.append({"id": str(r.get("id") or uuid.uuid4().hex[:8]),
                      "process": str(r.get("process") or "").strip(),
                      "scene": str(r.get("scene")) if r.get("scene") else None,
                      "enabled": bool(r.get("enabled", True))})
    out["app_rules"] = rules
    keys = []
    for h in src.get("hotkeys") or []:
        if not isinstance(h, dict):
            continue
        act = h.get("action", "scene")
        keys.append({"id": str(h.get("id") or uuid.uuid4().hex[:8]),
                     "combo": str(h.get("combo") or "").strip(),
                     "action": act if act in HOTKEY_ACTIONS else "scene",
                     "scene": str(h.get("scene")) if h.get("scene") else None,
                     "enabled": bool(h.get("enabled", True))})
    out["hotkeys"] = keys
    return out


# ---------------------------------------------------------------- Windows helpers
def foreground_process():
    if not IS_WIN:
        return None
    try:
        import ctypes
        import psutil
        user32 = ctypes.windll.user32
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return None
        pid = ctypes.c_ulong()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return psutil.Process(pid.value).name()
    except Exception:
        return None


def idle_seconds():
    if not IS_WIN:
        return 0.0
    try:
        import ctypes

        class LASTINPUTINFO(ctypes.Structure):
            _fields_ = [("cbSize", ctypes.c_uint), ("dwTime", ctypes.c_uint)]
        lii = LASTINPUTINFO()
        lii.cbSize = ctypes.sizeof(LASTINPUTINFO)
        if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(lii)):
            return 0.0
        ms = (ctypes.windll.kernel32.GetTickCount() - lii.dwTime) & 0xFFFFFFFF
        return max(0.0, ms / 1000.0)
    except Exception:
        return 0.0


def session_locked():
    if not IS_WIN:
        return False
    try:
        import ctypes
        user32 = ctypes.windll.user32
        h = user32.OpenInputDesktop(0, False, 0x0100)  # DESKTOP_SWITCHDESKTOP
        if not h:
            return True
        try:
            return not user32.SwitchDesktop(h)
        finally:
            user32.CloseDesktop(h)
    except Exception:
        return False


VK = {**{f"F{i}": 0x6F + i for i in range(1, 25)},
      **{chr(c): c for c in range(ord("A"), ord("Z") + 1)},
      **{str(d): 0x30 + d for d in range(10)},
      "SPACE": 0x20, "ENTER": 0x0D, "TAB": 0x09, "ESC": 0x1B, "PAUSE": 0x13, "INSERT": 0x2D, "DELETE": 0x2E,
      "HOME": 0x24, "END": 0x23, "PAGEUP": 0x21, "PAGEDOWN": 0x22, "LEFT": 0x25, "UP": 0x26, "RIGHT": 0x27,
      "DOWN": 0x28, "PLUS": 0xBB, "MINUS": 0xBD, "NUMPAD0": 0x60}
MODS = {"ALT": 0x1, "CTRL": 0x2, "STRG": 0x2, "CONTROL": 0x2, "SHIFT": 0x4, "UMSCHALT": 0x4, "WIN": 0x8}


def parse_combo(combo):
    """'Ctrl+Alt+F9' -> (modifiers, virtual key) or None when invalid."""
    mods, vk = 0, None
    for part in str(combo or "").upper().replace(" ", "").split("+"):
        if not part:
            continue
        if part in MODS:
            mods |= MODS[part]
        elif part in VK and vk is None:
            vk = VK[part]
        else:
            return None
    if vk is None or mods == 0:
        return None  # require at least one modifier so normal typing is never hijacked
    return mods, vk


class HotkeyThread:
    """Owns the RegisterHotKey registrations; Windows delivers WM_HOTKEY to the registering thread."""
    WM_HOTKEY, WM_APP_RELOAD, WM_QUIT = 0x0312, 0x8001, 0x0012

    def __init__(self, on_hotkey):
        self.on_hotkey = on_hotkey
        self.tid = None
        self.wanted = []      # [(hotkey_id, combo)]
        self.registered = {}  # hotkey_id -> bool
        self._ready = threading.Event()
        if IS_WIN:
            threading.Thread(target=self._run, daemon=True, name="hotkeys").start()
            self._ready.wait(2.0)

    def set(self, hotkeys):
        self.wanted = [(h["id"], h["combo"]) for h in hotkeys]
        if IS_WIN and self.tid:
            import ctypes
            ctypes.windll.user32.PostThreadMessageW(self.tid, self.WM_APP_RELOAD, 0, 0)

    def _apply(self, user32, ids):
        for num in list(ids):
            user32.UnregisterHotKey(None, num)
        ids.clear()
        reg = {}
        seen = set()
        for i, (hid, combo) in enumerate(self.wanted):
            parsed = parse_combo(combo)
            if not parsed or parsed in seen:  # invalid or duplicate combination: first one wins
                reg[hid] = False
                continue
            num = 0xB000 + i
            ok = bool(user32.RegisterHotKey(None, num, parsed[0] | 0x4000, parsed[1]))  # MOD_NOREPEAT
            reg[hid] = ok
            if ok:
                ids[num] = hid
                seen.add(parsed)
        self.registered = reg

    def _run(self):
        import ctypes
        from ctypes import wintypes
        user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
        self.tid = kernel32.GetCurrentThreadId()
        msg = wintypes.MSG()
        user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)  # create the message queue
        self._ready.set()
        ids = {}
        self._apply(user32, ids)
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            if msg.message == self.WM_HOTKEY and msg.wParam in ids:
                try:
                    self.on_hotkey(ids[msg.wParam])
                except Exception as e:
                    log.warning("hotkey action failed: %s", e)
            elif msg.message == self.WM_APP_RELOAD:
                self._apply(user32, ids)


class Automation:
    def __init__(self, store, engine, actions):
        """actions: object with set_scene(sid) and set_power(on) (the Api)."""
        self.store, self.engine, self.actions = store, engine, actions
        store.settings["automation"] = sanitize(store.settings.get("automation"))
        self.active_app = None
        self.locked = False
        self.idle_s = 0.0
        self.reason = None          # what currently overrides the lighting: lock / idle / app:<exe>
        self._applied_scene = None
        self._restore_scene = None
        self.hotkeys = HotkeyThread(lambda hid: self.trigger_hotkey(hid))
        self._sync_hotkeys()
        threading.Thread(target=self._loop, daemon=True, name="automation").start()

    @property
    def cfg(self):
        return self.store.settings["automation"]

    def configure(self, patch):
        merged = {**self.cfg, **(patch if isinstance(patch, dict) else {})}
        self.store.settings["automation"] = sanitize(merged)
        self.store.save()
        self._sync_hotkeys()
        self.tick()
        return self.store.settings["automation"]

    def _sync_hotkeys(self):
        c = self.cfg
        self.hotkeys.set([h for h in c["hotkeys"] if h["enabled"] and c["enabled"]])

    def status(self):
        return {"enabled": self.cfg["enabled"], "active_app": self.active_app, "locked": bool(self.locked),
                "idle_s": round(float(self.idle_s), 1), "reason": self.reason,
                "hotkeys": [{"id": h["id"], "combo": h["combo"], "registered": self.hotkeys.registered.get(h["id"], False)}
                            for h in self.cfg["hotkeys"]]}

    # ------------------------------------------------------------ hotkeys
    def trigger_hotkey(self, hid):
        c = self.cfg
        hk = next((h for h in c["hotkeys"] if h["id"] == hid), None)
        if not hk or not hk["enabled"] or not c["enabled"]:
            return False
        s = self.store.settings
        act = hk["action"]
        if act == "scene":
            if not hk["scene"] or not self.store.scene(hk["scene"]):
                return False
            self.actions.set_scene(hk["scene"])
        elif act == "power_toggle":
            self.actions.set_power(not s.get("power", True))
        elif act == "power_on":
            self.actions.set_power(True)
        elif act == "power_off":
            self.actions.set_power(False)
        elif act in ("bright_up", "bright_down"):
            s["master"] = max(0, min(100, int(s.get("master", 100)) + (10 if act == "bright_up" else -10)))
            self.store.save()
        elif act == "next_scene":
            ids = [x["id"] for x in self.store.scenes]
            if ids:
                cur = s.get("active_scene")
                nxt = ids[(ids.index(cur) + 1) % len(ids)] if cur in ids else ids[0]
                self.actions.set_scene(nxt)
        return True

    # ------------------------------------------------------------ state machine
    def _loop(self):
        while True:
            try:
                self.tick()
            except Exception as e:
                log.warning("automation tick failed: %s", e)
            time.sleep(1.0)

    def _match_app(self, proc):
        if not proc:
            return None
        name = proc.lower()
        for r in self.cfg["app_rules"]:
            p = r["process"].lower()
            if not r["enabled"] or not p:
                continue
            if name == p or name == p + ".exe" or name.rsplit(".", 1)[0] == p:
                return r
        return None

    def tick(self):
        c = self.cfg
        self.active_app = foreground_process()
        self.locked = session_locked()
        self.idle_s = idle_seconds()
        desired, reason = None, None
        if c["enabled"]:
            if self.locked and c["lock_action"] != "none":
                desired, reason = (c["lock_action"], c["lock_scene"], c["idle_dim"]), "lock"
            elif self.idle_s >= c["idle_minutes"] * 60 and c["idle_action"] != "none":
                desired, reason = (c["idle_action"], c["idle_scene"], c["idle_dim"]), "idle"
            else:
                rule = self._match_app(self.active_app)
                if rule and rule["scene"] and self.store.scene(rule["scene"]):
                    desired, reason = ("scene", rule["scene"], 100), "app:" + rule["process"]
        self.reason = reason
        act = desired[0] if desired else None
        self.engine.auto_off = act == "off"
        self.engine.auto_dim = (desired[2] / 100.0) if act == "dim" else 1.0
        want_scene = desired[1] if act == "scene" and desired[1] and self.store.scene(desired[1]) else None
        cur = self.store.settings.get("active_scene")
        if want_scene:
            if want_scene != cur and want_scene != self._applied_scene:
                if self._applied_scene is None:
                    self._restore_scene = cur
                self._applied_scene = want_scene
                self.engine.set_scene(want_scene)
        elif self._applied_scene is not None:
            if cur == self._applied_scene and self._restore_scene and self.store.scene(self._restore_scene):
                self.engine.set_scene(self._restore_scene)
            self._applied_scene = self._restore_scene = None
