import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core.backends import yeelight as yee_mod
from core.backends.yeelight import BURST, YeelightDriver
from core.devices import Backend, Device, Zone
from core.engine import Engine
from core.sensors import AudioSensor, SystemSensor
from core.store import Store


class DummyYeelightDriver(YeelightDriver):
    threaded = False

    def __init__(self):
        self.calls = []
        super().__init__({"kind": "yeelight", "id": "y1", "name": "Test Yee", "host": "127.0.0.1", "port": 55443})

    def _cmd(self, method, params):
        self.calls.append((method, params))


def _rgb(r, g, b):
    return np.array([[r, g, b]], dtype=np.uint8)


def test_yeelight_gradual_animation_does_not_drain_burst(monkeypatch):
    t_now = [100.0]
    monkeypatch.setattr(yee_mod.time, "monotonic", lambda: t_now[0])
    drv = DummyYeelightDriver()
    monkeypatch.setattr(drv._cv, "wait", lambda timeout=None: None)

    assert drv._push(_rgb(255, 6, 172)) is True
    assert [m for m, _ in drv.calls] == ["set_power", "set_rgb", "set_bright"]
    tokens_after_init = drv._tokens

    drv.calls.clear()
    # 20 smooth steps (+3 per frame = +60 cumulative > JUMP_RGB=48) at 60 FPS (< 1.0 s total)
    for step in range(1, 21):
        t_now[0] += 0.016
        drv._latest = None  # simulate LanDriver._worker popping _latest before calling _push
        assert drv._push(_rgb(255, 6 + step * 3, 172 + step * 3)) is False

    assert drv.calls == []
    assert drv._tokens == tokens_after_init


def test_yeelight_mark_jump_sends_small_delta_immediately_with_token_bucket():
    drv = DummyYeelightDriver()
    assert drv._push(_rgb(0, 140, 255)) is True
    tokens_before = drv._tokens
    assert tokens_before < BURST

    drv.calls.clear()
    drv.mark_jump()
    drv._latest = None
    assert drv._push(_rgb(16, 128, 255)) is True
    assert drv.calls == [("set_rgb", [(16 << 16) | (128 << 8) | 255, "smooth", 300])]
    assert drv._prev == ((16, 128, 255), 100)
    assert drv._scene_jump is False
    assert drv._tokens < tokens_before


def test_yeelight_deferred_jump_preserves_scene_jump_until_refill():
    drv = DummyYeelightDriver()
    assert drv._push(_rgb(0, 140, 255)) is True
    drv.calls.clear()

    drv.mark_jump()
    # Empty token bucket so even a jump must wait for refill
    drv._tokens = 0.0
    drv._tok_t = time.monotonic()
    drv._latest = None

    assert drv._push(_rgb(16, 128, 255)) is False
    assert drv.calls == []
    assert drv._scene_jump is True

    # Simulate 1.2s elapsed -> token refills (>= 1.0), jump still flagged and executes
    drv._latest = None
    drv._tok_t = time.monotonic() - 1.2
    assert drv._push(_rgb(16, 128, 255)) is True
    assert drv.calls == [("set_rgb", [(16 << 16) | (128 << 8) | 255, "smooth", 300])]
    assert drv._prev == ((16, 128, 255), 100)
    assert drv._scene_jump is False


def test_engine_set_scene_sends_jump_only_on_rendered_frame(tmp_path):
    store = Store(data_dir=tmp_path)
    store.settings.update({"transition_ms": 0, "smoothing": 0})
    backend = Backend(store, start_watch=False)
    drv = DummyYeelightDriver()
    backend.lan["y1"] = Device(
        "yeelight:y1", "Test Yee", "light", "Yeelight", [Zone(0, "Licht", 1, "single")], driver=drv, backend="yeelight"
    )

    eng = Engine(store, backend, SystemSensor(), AudioSensor(), start=False)
    # Render initial scene ('neon')
    eng._frame(time.perf_counter(), 0.016)
    drv.calls.clear()

    # Create a target static scene close to neon's pink (#ff08b0 -> #ff18b8, delta < JUMP_RGB)
    store.upsert_scene({
        "id": "yee_close",
        "name": "Close Pink",
        "category": "Eigene",
        "desc": "",
        "builtin": False,
        "layers": [{
            "id": "l0",
            "target": {"type": "all"},
            "effect": "static",
            "params": {"color": "#ff18b8", "brightness": 100},
            "span": "zone",
            "blend": "normal",
            "opacity": 1.0,
            "enabled": True,
        }],
    })

    # set_scene flags engine._scene_changed without prematurely consuming driver's jump flag
    eng.set_scene("yee_close")
    assert eng._scene_changed is True
    assert drv._scene_jump is False

    # Next rendered frame arms jump on backend.send -> drv.submit -> sends immediately
    eng._frame(time.perf_counter(), 0.016)
    assert eng._scene_changed is False
    assert drv._scene_jump is False
    assert any(m == "set_rgb" and p[0] == ((0xFF << 16) | (0x18 << 8) | 0xB8) for m, p in drv.calls)


def test_engine_crossfade_zero_transition_and_negative_k_clamp(tmp_path):
    store = Store(data_dir=tmp_path)
    store.settings.update({
        "power": True, "master": 100, "gamma": 1.0, "saturation": 100,
        "wb_r": 100, "wb_g": 100, "wb_b": 100, "smoothing": 0, "transition_ms": 0,
    })
    store.upsert_scene({
        "id": "sc_red", "name": "Red", "category": "Eigene", "desc": "", "builtin": False,
        "layers": [{"id": "l0", "target": {"type": "all"}, "effect": "static",
                    "params": {"color": "#ff0000", "brightness": 100},
                    "span": "zone", "blend": "normal", "opacity": 1.0, "enabled": True}],
    })
    store.upsert_scene({
        "id": "sc_blue", "name": "Blue", "category": "Eigene", "desc": "", "builtin": False,
        "layers": [{"id": "l0", "target": {"type": "all"}, "effect": "static",
                    "params": {"color": "#0000ff", "brightness": 100},
                    "span": "zone", "blend": "normal", "opacity": 1.0, "enabled": True}],
    })
    store.settings["active_scene"] = "sc_red"
    backend = Backend(store, start_watch=False)
    eng = Engine(store, backend, SystemSensor(), AudioSensor(), start=False)
    eng._frame(10.0, 0.016)
    assert eng.preview["demo:mouse"][0].tolist() == [255, 0, 0]

    # transition_ms=0 clears prev_runtime immediately and does not extrapolate when now < fade_start
    eng.set_scene("sc_blue")
    assert eng.prev_runtime is None
    eng._frame(9.0, 0.016)
    assert eng.preview["demo:mouse"][0].tolist() == [0, 0, 255]

    # transition_ms>0 with now < fade_start clamps k to 0.0 (stays at previous scene instead of extrapolating)
    store.settings["transition_ms"] = 500
    eng.set_scene("sc_red")
    assert eng.prev_runtime is not None
    eng.fade_start = 100.0
    eng._frame(99.9, 0.016)
    assert eng.preview["demo:mouse"][0].tolist() == [0, 0, 255]
