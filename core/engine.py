"""Render loop: maps scene layers onto device zones, renders effects and pushes frames."""
import logging
import math
import threading
import time

import numpy as np

from .effects import EFFECTS, Ctx

log = logging.getLogger("prisma.engine")

SPECIFICITY = {"zone": 5, "device": 4, "fans": 3, "devtype": 2, "all": 1}
BLEND_MODES = ("normal", "add", "screen", "multiply", "alpha")


def speed_factor(s):
    return (max(1.0, float(s)) / 50.0) ** 1.6


def blend_layers(dst, src, mode="normal", opacity=1.0, src_alpha=None):
    """Pure float32 [0, 1] compositor supporting normal, add, screen, multiply, alpha."""
    dst_f = np.clip(np.asarray(dst, dtype=np.float32), 0.0, 1.0)
    src_f = np.clip(np.asarray(src, dtype=np.float32), 0.0, 1.0)
    if dst_f.shape != src_f.shape:
        raise ValueError(f"Shape mismatch: dst {dst_f.shape} vs src {src_f.shape}")
    n = dst_f.shape[0]
    if src_alpha is not None:
        sa = np.asarray(src_alpha, dtype=np.float32)
        if sa.ndim == 1:
            if sa.shape[0] != n:
                raise ValueError(f"src_alpha length {sa.shape[0]} != {n}")
            sa = sa.reshape(n, 1)
        elif sa.ndim == 2:
            if sa.shape not in ((n, 1), dst_f.shape):
                raise ValueError(f"src_alpha shape {sa.shape} incompatible with {dst_f.shape}")
        else:
            raise ValueError(f"src_alpha ndim {sa.ndim} must be 1 or 2")
        sa = np.clip(np.nan_to_num(sa, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    else:
        sa = None
    if n == 0:
        return dst_f.copy()

    if opacity is None:
        op = 1.0
    else:
        try:
            op = float(opacity)
        except (TypeError, ValueError):
            op = 1.0
    if not math.isfinite(op):
        op = 1.0
    op = float(max(0.0, min(1.0, op)))
    if op == 0.0:
        return dst_f.copy()

    mode_n = mode.lower() if isinstance(mode, str) else "normal"
    if mode_n == "alpha":
        # luminance key (black = transparent), combined with the layer's own coverage mask if any
        a = np.clip(np.max(src_f, axis=1, keepdims=True), 0.0, 1.0) * np.float32(op)
        if sa is not None:
            a = a * sa
    elif sa is not None:
        a = sa * np.float32(op)
    else:
        a = np.float32(op)

    if mode_n == "add":
        out = dst_f + src_f * a
    elif mode_n == "screen":
        out = dst_f * (1.0 - a) + (1.0 - (1.0 - dst_f) * (1.0 - src_f)) * a
    elif mode_n == "multiply":
        out = dst_f * (1.0 - a) + (dst_f * src_f) * a
    else:
        out = dst_f * (1.0 - a) + src_f * a
    return np.clip(out, 0.0, 1.0).astype(np.float32, copy=False)


def layer_matches(layer, dev, zone, zcfg):
    t = layer.get("target") or {"type": "all"}
    ty = t.get("type", "all")
    if ty == "all":
        return True
    if ty == "fans":
        return zcfg.get("layout") == "fans"
    if ty == "devtype":
        return dev.type == t.get("dtype")
    if ty == "device":
        return dev.key == t.get("key")
    if ty == "zone":
        zval = t.get("zone")
        try:
            return dev.key == t.get("key") and zval is not None and int(zval) == zone.index
        except (TypeError, ValueError):
            return False
    return False


class Group:
    __slots__ = (
        "key", "layer", "members", "n",
        "pos", "angle", "fan", "fans", "idx",
        "x", "y", "row", "col", "rows", "cols",
        "state", "phase", "rng",
    )


class Runtime:
    def __init__(self, scene, devices, store, old=None):
        self.scene_id = scene["id"] if scene else None
        self.groups = []
        layers = [l for l in (scene or {}).get("layers", []) if l.get("enabled", True) and l.get("effect") in EFFECTS]
        dev_cfgs = {}
        for dev in devices:
            cfg = store.device_cfg(dev)
            if cfg.get("enabled", True) and cfg.get("control", "prisma") == "prisma":
                dev_cfgs[dev.key] = cfg
        buckets = {}
        order = []
        # Outer loop preserves exact layer-stack order 0..k-1 across all groups
        for ly in layers:
            span_group = ly.get("span") == "group"
            for dev in devices:
                cfg = dev_cfgs.get(dev.key)
                if cfg is None:
                    continue
                start = 0
                for z in dev.zones:
                    zc = cfg["zones"][str(z.index)]
                    zs = start
                    start += z.leds
                    if z.leds <= 0 or not zc.get("enabled", True):
                        continue
                    if not layer_matches(ly, dev, z, zc):
                        continue
                    gk = ly["id"] if span_group else f'{ly["id"]}/{dev.key}/{z.index}'
                    if gk not in buckets:
                        buckets[gk] = (ly, [], [])
                        order.append(gk)
                    buckets[gk][1].append((dev, z, zs, zc))
                    buckets[gk][2].append(cfg.get("canvas"))
        old_groups = {g.key: g for g in old.groups} if (old and old.scene_id == self.scene_id) else {}
        for gk in order:
            layer, members, canvases = buckets[gk]
            if layer.get("span") == "group" and len(members) > 1:
                # a continuous chain follows the 2D canvas: left to right, then top to bottom
                def _ckey(i):
                    cv = canvases[i] if isinstance(canvases[i], dict) else {}
                    try:
                        return (round(float(cv.get("x", 0)) + float(cv.get("w", 0)) / 2, 4),
                                round(float(cv.get("y", 0)) + float(cv.get("h", 0)) / 2, 4))
                    except (TypeError, ValueError):
                        return (0.0, 0.0)
                order_idx = sorted(range(len(members)), key=_ckey)
                members = [members[i] for i in order_idx]
                canvases = [canvases[i] for i in order_idx]
            g = Group()
            g.key, g.layer, g.members = gk, layer, members
            self._geometry(g, canvases)
            prev = old_groups.get(gk)
            if prev is not None and prev.layer.get("effect") == layer.get("effect") and prev.n == g.n:
                g.state, g.phase, g.rng = prev.state, prev.phase, prev.rng
            else:
                g.state, g.phase, g.rng = {}, 0.0, np.random.default_rng()
            self.groups.append(g)

    @staticmethod
    def _geometry(g, canvases=None):
        pos, ang, fan = [], [], []
        xs, ys, rows_arr, cols_arr = [], [], [], []
        max_rows, max_cols = 0, 0
        total = sum(z.leds for _, z, _, _ in g.members)
        cum, fan_base = 0, 0
        for m_idx, (dev, z, _, zc) in enumerate(g.members):
            n = z.leds
            i = np.arange(n, dtype=np.float32)
            order = i[::-1] if zc.get("reverse") else i
            is_fans = zc.get("layout") == "fans" and n > 1
            if is_fans:
                f = max(1, min(int(zc.get("fans", 1)), n))
                per = n / f
                local_fan = np.floor(i / per).astype(int)
                a = ((i - local_fan * per) + 0.5) / per
                if zc.get("reverse"):
                    a = 1 - a
                a = (a + zc.get("offset", 0) / 100.0) % 1.0
                ang.append(a)
                fan.append(local_fan + fan_base)
                fan_base += f
            else:
                a = (order + 0.5) / max(1, n)
                a = (a + zc.get("offset", 0) / 100.0) % 1.0
                ang.append(a)
                fan.append(np.full(n, fan_base, dtype=int))
                fan_base += 1
            pos.append((cum + order + 0.5) / max(1, total))
            cum += n

            # 2D local coordinates & matrix row/col
            zrow = np.full(n, -1, dtype=np.int32)
            zcol = np.full(n, -1, dtype=np.int32)
            if z.kind == "matrix" and z.rows > 0 and z.cols > 0 and z.matrix_map:
                lx = (i + 0.5) / max(1, n)
                ly = np.full(n, 0.5, dtype=np.float32)
                for r, mrow in enumerate(z.matrix_map):
                    for c_i, led_idx in enumerate(mrow):
                        if led_idx is not None and 0 <= led_idx < n:
                            zrow[led_idx] = r
                            zcol[led_idx] = c_i
                            lx[led_idx] = (c_i / (z.cols - 1)) if z.cols > 1 else 0.5
                            ly[led_idx] = (r / (z.rows - 1)) if z.rows > 1 else 0.5
                max_rows = max(max_rows, int(z.rows))
                max_cols = max(max_cols, int(z.cols))
            elif is_fans:
                theta = a * (2.0 * np.pi) - (np.pi / 2.0)
                lx = (local_fan + 0.5) / f + (0.42 / f) * np.cos(theta)
                ly = 0.5 + 0.42 * np.sin(theta)
            elif z.kind == "single" or zc.get("layout") == "single" or n == 1:
                lx = np.full(n, 0.5, dtype=np.float32)
                ly = np.full(n, 0.5, dtype=np.float32)
            else:
                t_lin = (order / (n - 1)) if n > 1 else np.full(n, 0.5, dtype=np.float32)
                if dev.type == "dram":
                    lx = np.full(n, 0.5, dtype=np.float32)
                    ly = t_lin.astype(np.float32, copy=False)
                else:
                    lx = t_lin.astype(np.float32, copy=False)
                    ly = np.full(n, 0.5, dtype=np.float32)

            # Zone rect on 2D canvas
            z_canvas = zc.get("canvas")
            if isinstance(z_canvas, dict) and all(k in z_canvas for k in ("x", "y", "w", "h")):
                rect = z_canvas
            else:
                d_canvas = (
                    canvases[m_idx]
                    if (canvases is not None and m_idx < len(canvases) and isinstance(canvases[m_idx], dict))
                    else None
                )
                if d_canvas is not None and all(k in d_canvas for k in ("x", "y", "w", "h")):
                    dx = float(d_canvas["x"])
                    dy = float(d_canvas["y"])
                    dw = float(d_canvas["w"])
                    dh = float(d_canvas["h"])
                    drot = float(d_canvas.get("rotation", 0.0) or 0.0)
                else:
                    dx, dy, dw, dh, drot = 0.0, 0.0, 1.0, 1.0, 0.0
                m_zones = max(1, len(dev.zones))
                if m_zones > 1:
                    rect = {
                        "x": dx + (z.index / m_zones) * dw,
                        "y": dy,
                        "w": dw / m_zones,
                        "h": dh,
                        "rotation": drot,
                    }
                else:
                    rect = {"x": dx, "y": dy, "w": dw, "h": dh, "rotation": drot}

            rx = float(rect["x"])
            ry = float(rect["y"])
            rw = float(rect["w"])
            rh = float(rect["h"])
            theta_rot = math.radians(float(rect.get("rotation", 0.0) or 0.0))
            if abs(theta_rot) > 1e-6:
                cx_r, cy_r = rx + 0.5 * rw, ry + 0.5 * rh
                dx_l, dy_l = (lx - 0.5) * rw, (ly - 0.5) * rh
                ct, st = math.cos(theta_rot), math.sin(theta_rot)
                gx = cx_r + dx_l * ct - dy_l * st
                gy = cy_r + dx_l * st + dy_l * ct
            else:
                gx = rx + lx * rw
                gy = ry + ly * rh

            xs.append(np.clip(gx, 0.0, 1.0).astype(np.float32))
            ys.append(np.clip(gy, 0.0, 1.0).astype(np.float32))
            rows_arr.append(zrow)
            cols_arr.append(zcol)

        g.n = total
        g.pos = np.concatenate(pos).astype(np.float32) if pos else np.zeros(0, np.float32)
        g.angle = np.concatenate(ang).astype(np.float32) if ang else np.zeros(0, np.float32)
        g.fan = np.concatenate(fan) if fan else np.zeros(0, int)
        g.fans = fan_base
        g.idx = np.arange(total)
        g.x = np.concatenate(xs).astype(np.float32) if xs else np.zeros(0, np.float32)
        g.y = np.concatenate(ys).astype(np.float32) if ys else np.zeros(0, np.float32)
        g.row = np.concatenate(rows_arr).astype(np.int32) if rows_arr else np.zeros(0, np.int32)
        g.col = np.concatenate(cols_arr).astype(np.int32) if cols_arr else np.zeros(0, np.int32)
        g.rows = max_rows
        g.cols = max_cols

    @property
    def wants_audio(self):
        return any(EFFECTS[g.layer["effect"]]["audio"] for g in self.groups)

    @property
    def wants_ambilight(self):
        return any(g.layer["effect"] == "ambilight" for g in self.groups)


class AudioView:
    __slots__ = ("bands", "level", "bass", "beat")


class Engine:
    def __init__(self, store, backend, system, audio, start=True):
        self.store, self.backend, self.system, self.audio = store, backend, system, audio
        self.lock = threading.RLock()
        self.runtime = None
        self.prev_runtime = None
        self.fade_start = 0.0
        self.dirty = True
        self.rebuild_reason = "init"
        self.last_dev_version = -1
        self.preview = {}
        self.power_level = 1.0 if store.settings.get("power", True) else 0.0
        self.identify = None
        self.probe = None  # LED wizard: {"key", "zone", "mode": "all"|"count", "k"}
        self._smooth = {}
        self.fps_real = 0.0
        self.frame_ms = 0.0
        self._last_sched = None
        self.rt0 = time.perf_counter()
        self.auto_off = False   # automation: lock/idle "off" (output only, settings untouched)
        self.auto_dim = 1.0     # automation: idle/lock dim factor
        self.ambilight = None   # set by app wiring (core.ambilight.Ambilight)
        self.media = None       # core.sensors.MediaSensor
        self.gpu = None         # core.sensors.GpuSensor
        self.last_beat = False
        self.frame_seq = 0
        self.frame_cv = threading.Condition()
        self._want_t = 0.0
        self._scene_changed = False
        if start:
            self.start()

    def start(self):
        threading.Thread(target=self._loop, daemon=True, name="engine").start()

    # --- control
    def set_scene(self, sid):
        with self.lock:
            if self.store.settings.get("active_scene") != sid:
                self.store.settings["active_scene"] = sid
                self.store.save()
                if (self.store.settings.get("transition_ms", 700) or 0) > 0:
                    self.prev_runtime = self.runtime
                    self.fade_start = time.perf_counter()
                else:
                    self.prev_runtime = None
                self._scene_changed = True
            self.dirty = True

    def invalidate(self):
        with self.lock:
            self.dirty = True

    def reset_schedule(self):
        """Re-evaluate the time schedule in the current minute (after the schedule was edited)."""
        self._last_sched = None

    def do_identify(self, key, zone=None, seconds=2.5):
        self.identify = (key, zone, time.perf_counter() + seconds)

    # --- loop
    def _rebuild(self):
        version = self.backend.version  # read before the device list so a concurrent swap forces another rebuild
        devices = self.backend.devices
        scene = self.store.scene(self.store.settings.get("active_scene")) or (self.store.scenes[0] if self.store.scenes else None)
        old = self.runtime if (self.runtime and scene and self.runtime.scene_id == scene["id"]) else None
        self.runtime = Runtime(scene, devices, self.store, old=old)
        self._update_wants()
        self.last_dev_version = version
        self.dirty = False

    def _update_wants(self):
        rt = self.runtime
        self.audio.want(bool(rt and rt.wants_audio))
        amb = getattr(self, "ambilight", None)
        if amb is not None:
            amb.want(bool(rt and rt.wants_ambilight))

    def _render_runtime(self, rt, now, dt, audio_view, bufs):
        sysv = self.system
        amb = getattr(self, "ambilight", None)
        med = getattr(self, "media", None)
        gpu = getattr(self, "gpu", None)
        for g in rt.groups:
            if g.n == 0:
                continue
            ef = EFFECTS[g.layer["effect"]]
            p = g.layer["params"]
            g.phase += dt * speed_factor(p.get("speed", 50))
            c = Ctx()
            c.t, c.rt, c.dt, c.n = g.phase, now, dt, g.n
            c.idx, c.pos, c.angle, c.fan, c.fans = g.idx, g.pos, g.angle, g.fan, g.fans
            c.x, c.y, c.row, c.col, c.rows, c.cols = g.x, g.y, g.row, g.col, g.rows, g.cols
            c.ambilight, c.media, c.gpu = amb, med, gpu
            flow = p.get("flow", "chain")
            if flow == "fan":
                u = g.angle
            elif flow == "x":
                u = g.x
            elif flow == "y":
                u = g.y
            elif flow == "diag":
                u = np.clip((g.x + g.y) * 0.5, 0.0, 1.0)
            elif flow == "radial":
                u = np.clip(np.hypot(g.x - 0.5, g.y - 0.5) / 0.70710677, 0.0, 1.0)
            else:
                u = g.pos
            c.u = (1.0 - u) if p.get("reverse") else u
            c.p, c.state, c.audio, c.sys, c.rng = p, g.state, audio_view, sysv, g.rng
            paint_map = g.layer.get("paint") or {}
            if g.layer.get("effect") == "paint" or paint_map:
                flat = []
                for dev, z, _, _ in g.members:
                    arr = paint_map.get(f"{dev.key}:{z.index}") or []
                    if len(arr) >= z.leds:
                        flat.extend(arr[:z.leds])
                    else:
                        flat.extend(arr)
                        flat.extend([""] * (z.leds - len(arr)))
                c.paint = flat
            try:
                out = ef["fn"](c)
                out = np.asarray(out, dtype=np.float32).reshape(g.n, 3)
            except Exception as e:  # never let one effect kill the loop
                log.exception("effect %s failed: %s", g.layer["effect"], e)
                out = np.zeros((g.n, 3), np.float32)
                c.alpha = np.zeros(g.n, np.float32)
            out *= p.get("brightness", 100) / 100.0
            src_alpha = np.asarray(c.alpha, dtype=np.float32).reshape(g.n) if c.alpha is not None else None
            mode = g.layer.get("blend", "normal")
            opacity = g.layer.get("opacity", 1.0)
            o = 0
            for dev, z, zs, _ in g.members:
                buf = bufs.get(dev.key)
                if buf is None or zs + z.leds > len(buf):
                    self.dirty = True  # device list changed under us – rebuild next frame
                else:
                    member_alpha = src_alpha[o:o + z.leds] if src_alpha is not None else None
                    buf[zs:zs + z.leds] = blend_layers(
                        buf[zs:zs + z.leds],
                        out[o:o + z.leds],
                        mode=mode,
                        opacity=opacity,
                        src_alpha=member_alpha,
                    )
                o += z.leds

    def _postprocess(self, arr, dev_bri):
        s = self.store.settings
        sat = s.get("saturation", 100) / 100.0
        if sat != 1.0:
            gray = arr.mean(axis=1, keepdims=True)
            arr = gray + (arr - gray) * sat
        arr = arr * np.array([s.get("wb_r", 100), s.get("wb_g", 100), s.get("wb_b", 100)], np.float32) / 100.0
        arr = np.clip(arr, 0, 1)
        g = float(s.get("gamma", 1.0))
        if abs(g - 1.0) > 1e-3:
            arr = arr ** g
        arr = arr * (s.get("master", 100) / 100.0) * dev_bri * self.power_level * float(getattr(self, "auto_dim", 1.0))
        if dev_bri > 1.0:
            # boost: brighter without washing out – scale overshooting LEDs back so their hue is kept
            m = arr.max(axis=1, keepdims=True)
            arr = np.where(m > 1.0, arr / np.maximum(m, 1e-6), arr)
        return (np.clip(arr, 0, 1) * 255 + 0.5).astype(np.uint8)

    def _schedule_tick(self):
        lt = time.localtime()
        stamp = (lt.tm_yday, lt.tm_hour, lt.tm_min)
        if stamp == self._last_sched:
            return
        self._last_sched = stamp
        hm = "%02d:%02d" % (lt.tm_hour, lt.tm_min)
        for e in self.store.schedule:
            if e.get("trigger_type", "time") != "time":
                continue
            if not e.get("enabled", True) or e.get("time") != hm or lt.tm_wday not in e.get("days", list(range(7))):
                continue
            act = e.get("action", "scene")
            if act == "scene" and self.store.scene(e.get("scene")):
                self.set_scene(e["scene"])
                self.store.settings["power"] = True
            elif act == "off":
                self.store.settings["power"] = False
            elif act == "on":
                self.store.settings["power"] = True
            elif act == "brightness":
                self.store.settings["master"] = int(e.get("value", 50))
            self.store.save()

    def _loop(self):
        last = time.perf_counter()
        acc_t, acc_n = 0.0, 0
        while True:
            fps = max(5, min(90, int(self.store.settings.get("fps", 30))))
            t0 = time.perf_counter()
            dt = min(0.1, t0 - last)
            last = t0
            try:
                self._frame(t0, dt)
            except Exception as e:
                log.exception("frame failed: %s", e)
            spent = time.perf_counter() - t0
            self.frame_ms = self.frame_ms * 0.9 + spent * 1000 * 0.1
            acc_t += dt
            acc_n += 1
            if self.fps_real <= 0 and dt > 0:
                # first frames: instant estimate instead of 0. The very first dt is only the few
                # microseconds since the loop started, so cap it at the target rate (was ~280000 FPS)
                self.fps_real = min(float(fps), 1.0 / dt)
            if acc_t >= 0.5:
                self.fps_real, acc_t, acc_n = acc_n / acc_t, 0.0, 0
            time.sleep(max(0.0, 1.0 / fps - spent))

    def _frame(self, now, dt):
        with self.lock:
            self._schedule_tick()
            if self.dirty or self.backend.version != self.last_dev_version:
                self._rebuild()
            scene_changed = getattr(self, "_scene_changed", False)
            self._scene_changed = False
            rt, prev = self.runtime, self.prev_runtime
            target = 1.0 if self.store.settings.get("power", True) and not getattr(self, "auto_off", False) else 0.0
            step = dt / 0.45
            self.power_level = min(target, self.power_level + step) if target > self.power_level else max(target, self.power_level - step)
            av = AudioView()
            av.bands, av.level, av.bass = self.audio.bands, self.audio.level, self.audio.bass
            av.beat = self.audio.consume_beat()
            self.last_beat = bool(av.beat)
            if now - getattr(self, "_want_t", 0.0) > 0.5:
                self._want_t = now
                self._update_wants()
            self.audio.gain = self.store.settings.get("audio_gain", 100) / 100.0
            devices = list(self.backend.devices)
            bufs = {d.key: np.zeros((d.led_count, 3), np.float32) for d in devices}
            self._render_runtime(rt, now - self.rt0, dt, av, bufs)
            raw_fade_ms = float(self.store.settings.get("transition_ms", 700) or 0)
            if prev is not None:
                if raw_fade_ms <= 0:
                    self.prev_runtime = None
                else:
                    k = max(0.0, (now - self.fade_start) / (raw_fade_ms / 1000.0))
                    if k >= 1.0:
                        self.prev_runtime = None
                    else:
                        pb = {d.key: np.zeros((d.led_count, 3), np.float32) for d in devices}
                        self._render_runtime(prev, now - self.rt0, dt, av, pb)
                        k = k * k * (3 - 2 * k)
                        for key in bufs:
                            if pb[key].shape == bufs[key].shape:
                                bufs[key] = pb[key] * (1 - k) + bufs[key] * k
            # motion smoothing: exponential blend with the previous frame, time-based so it is fps-independent
            sm = self.store.settings.get("smoothing", 0) / 100.0
            if sm > 0:
                keep = sm ** (dt * 60.0) * 0.9
                for key, arr in bufs.items():
                    prevf = self._smooth.get(key)
                    if prevf is not None and prevf.shape == arr.shape:
                        bufs[key] = arr = prevf * keep + arr * (1 - keep)
                    self._smooth[key] = arr
            else:
                self._smooth.clear()
            ident = self.identify
            if ident and now > ident[2]:
                self.identify = ident = None
            preview = {}
            armed_jump = scene_changed and hasattr(self.backend, "arm_scene_jump")
            if armed_jump:
                self.backend.arm_scene_jump(True)
            try:
                for d in devices:
                    cfg = self.store.device_cfg(d)
                    ctl = cfg.get("control", "prisma")
                    disabled = not cfg.get("enabled", True)
                    if disabled:
                        ctl = "off"
                    arr = bufs[d.key]
                    if ctl == "off":
                        arr[:] = 0
                    if ident and ident[0] == d.key:
                        on = float(int((now - self.rt0) * 6) % 2)
                        if ident[1] is None:
                            arr[:] = on
                        else:
                            zs = sum(z.leds for z in d.zones[:ident[1]])
                            arr[zs:zs + d.zones[ident[1]].leds] = on
                    if ctl.startswith("hw:"):
                        self.backend.apply_mode(d, ctl[3:])
                        preview[d.key] = None
                        continue
                    self.backend.apply_mode(d, "direct")
                    pr = self.probe
                    if pr and pr["key"] == d.key and pr["zone"] < len(d.zones):
                        # LED wizard: only the probed header lights up, at full brightness
                        arr[:] = 0
                        zs = sum(z.leds for z in d.zones[:pr["zone"]])
                        n = d.zones[pr["zone"]].leds
                        if pr["mode"] == "all":
                            arr[zs:zs + n] = float(int((now - self.rt0) * 2.5) % 2)
                        else:
                            k = max(0, min(int(pr["k"]), n))
                            arr[zs:zs + k] = (0.0, 0.55, 1.0)
                            if k < n:
                                arr[zs + k] = (1.0, 0.0, 0.0)
                        u8 = (np.clip(arr, 0, 1) * 255).astype(np.uint8)
                        self.backend.send(d, u8)
                        preview[d.key] = u8
                        continue
                    u8 = self._postprocess(arr, cfg.get("brightness", 100) / 100.0)
                    self.backend.send(d, u8)
                    preview[d.key] = None if disabled else u8
            finally:
                if armed_jump:
                    self.backend.arm_scene_jump(False)
            self.preview = preview
        cv = getattr(self, "frame_cv", None)
        if cv is not None:
            with cv:
                self.frame_seq += 1
                cv.notify_all()
