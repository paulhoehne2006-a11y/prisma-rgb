import json
import math
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import devices as dev_mod
from core.devices import Backend, Device, Zone, demo_devices, guess_layout
from core.effects import EFFECTS, Ctx, defaults
from core.engine import AudioView, Engine, Runtime, blend_layers
from core.store import L, Store


class _StubSys:
    cpu = 0.42
    ram = 0.55


class _StubAudio:
    def __init__(self):
        self.bands = np.linspace(0.1, 0.8, 16, dtype=np.float32)
        self.level = 0.4
        self.bass = 0.5
        self.gain = 1.0
        self.available = True
        self.error = ""

    def want(self, on):
        pass

    def consume_beat(self):
        return False


def _make_engine(store, devices):
    eng = Engine.__new__(Engine)
    eng.store = store
    eng.backend = SimpleNamespace(version=1, devices=devices, apply_mode=lambda d, m: None, send=lambda d, u8: None)
    eng.system = _StubSys()
    eng.audio = _StubAudio()
    eng.lock = __import__("threading").RLock()
    eng.runtime = None
    eng.prev_runtime = None
    eng.fade_start = 0.0
    eng.dirty = True
    eng.rebuild_reason = "init"
    eng.last_dev_version = -1
    eng.preview = {}
    eng.power_level = 1.0
    eng.identify = None
    eng.probe = None
    eng._smooth = {}
    eng.fps_real = 60.0
    eng.frame_ms = 1.0
    eng._last_sched = None
    eng.rt0 = 0.0
    return eng


# ------------------------------------------------------------------ 1. blend_layers
@pytest.mark.parametrize(
    "mode,opacity,expected",
    [
        ("normal", 1.0, [[0.2, 0.8, 0.4], [1.0, 0.0, 0.5]]),
        ("normal", 0.5, [[0.3, 0.6, 0.4], [0.6, 0.1, 0.55]]),
        ("normal", 0.0, [[0.4, 0.4, 0.4], [0.2, 0.2, 0.6]]),
        ("add", 1.0, [[0.6, 1.0, 0.8], [1.0, 0.2, 1.0]]),
        ("add", 0.5, [[0.5, 0.8, 0.6], [0.7, 0.2, 0.85]]),
        ("screen", 1.0, [[0.52, 0.88, 0.64], [1.0, 0.2, 0.8]]),
        ("multiply", 1.0, [[0.08, 0.32, 0.16], [0.2, 0.0, 0.3]]),
        ("multiply", 0.5, [[0.24, 0.36, 0.28], [0.2, 0.1, 0.45]]),
    ],
)
def test_blend_layers_modes_and_opacity(mode, opacity, expected):
    dst = np.array([[0.4, 0.4, 0.4], [0.2, 0.2, 0.6]], dtype=np.float32)
    src = np.array([[0.2, 0.8, 0.4], [1.0, 0.0, 0.5]], dtype=np.float32)
    out = blend_layers(dst, src, mode=mode, opacity=opacity)
    assert out.dtype == np.float32
    assert np.allclose(out, np.array(expected, dtype=np.float32), atol=1e-6)


def test_blend_layers_alpha_mode_and_src_alpha():
    dst = np.array([[0.2, 0.4, 0.6], [0.5, 0.5, 0.5], [0.1, 0.2, 0.3]], dtype=np.float32)
    src = np.array([[0.0, 0.0, 0.0], [0.5, 0.0, 0.0], [1.0, 1.0, 1.0]], dtype=np.float32)
    # Without src_alpha, mode="alpha" derives per-pixel alpha from max channel
    out = blend_layers(dst, src, mode="alpha", opacity=1.0)
    assert np.allclose(out[0], dst[0], atol=1e-6)  # black stays transparent
    assert np.allclose(out[1], dst[1] * 0.5 + src[1] * 0.5, atol=1e-6)
    assert np.allclose(out[2], src[2], atol=1e-6)

    # With explicit src_alpha, normal mode respects per-LED transparency
    out2 = blend_layers(dst, src, mode="normal", opacity=0.5, src_alpha=np.array([1.0, 0.0, 0.5], np.float32))
    assert np.allclose(out2[0], dst[0] * 0.5 + src[0] * 0.5, atol=1e-6)
    assert np.allclose(out2[1], dst[1], atol=1e-6)
    assert np.allclose(out2[2], dst[2] * 0.75 + src[2] * 0.25, atol=1e-6)


def test_blend_layers_clamping_fallback_errors_and_empty():
    dst = np.array([[0.2, 0.2, 0.2]], dtype=np.float32)
    src = np.array([[0.8, 0.8, 0.8]], dtype=np.float32)
    assert np.allclose(blend_layers(dst, src, mode="normal", opacity=-0.5), dst, atol=1e-6)
    assert np.allclose(blend_layers(dst, src, mode="normal", opacity=2.0), src, atol=1e-6)
    assert np.allclose(blend_layers(dst, src, mode="normal", opacity=float("nan")), src, atol=1e-6)
    assert np.allclose(blend_layers(dst, src, mode="bogus", opacity=1.0), src, atol=1e-6)
    assert np.allclose(blend_layers(dst, src, mode=None, opacity=1.0), src, atol=1e-6)

    with pytest.raises(ValueError):
        blend_layers(np.zeros((4, 3), np.float32), np.zeros((5, 3), np.float32))
    with pytest.raises(ValueError):
        blend_layers(dst, src, src_alpha=np.array([1.0, 0.5], np.float32))

    empty = np.zeros((0, 3), np.float32)
    for m in ("normal", "add", "screen", "multiply", "alpha"):
        res = blend_layers(empty, empty, mode=m, opacity=1.0)
        assert res.shape == (0, 3) and res.dtype == np.float32


# ------------------------------------------------------------------ 2. Matrix Zone & demo:kb
def test_zone_matrix_normalization_and_json_serialization():
    # Handles 0xFFFFFFFF sentinels, out-of-range indices, ragged rows, and numpy ints
    z = Zone(
        0,
        "KB",
        4,
        kind="matrix",
        rows=2,
        cols=3,
        matrix_map=[
            [np.int32(0), 0xFFFFFFFF, np.int64(1)],
            [2, 99, -1, 3],
        ],
    )
    assert z.kind == "matrix"
    assert z.rows == 2 and z.cols == 4
    assert z.matrix_map == [[0, None, 1, None], [2, None, None, 3]]
    d = z.to_dict()
    assert type(d["rows"]) is int and type(d["cols"]) is int
    for row in d["matrix_map"]:
        for cell in row:
            assert cell is None or type(cell) is int
    json.dumps(d)

    # Row-major synthesis when matrix_map is omitted
    z_synth = Zone(0, "Pad", 5, kind="matrix", rows=2, cols=3, matrix_map=None)
    assert z_synth.matrix_map == [[0, 1, 2], [3, 4, None]]

    # Missing dimensions degrade safely to linear
    z_bad = Zone(0, "Broken", 5, kind="matrix", rows=0, cols=0, matrix_map=None)
    assert z_bad.kind == "linear" and z_bad.rows == 0 and z_bad.cols == 0 and z_bad.matrix_map is None


def test_backend_load_devices_openrgb_matrix_and_demo_kb():
    # Mock OpenRGBClient device with ZoneType.MATRIX (value 2)
    ztype = SimpleNamespace(value=2)
    raw_zone = SimpleNamespace(
        name="Key Matrix",
        type=ztype,
        leds=[object()] * 6,
        leds_min=None,
        leds_max=None,
        mat_height=2,
        mat_width=4,
        matrix_map=[[0, 1, None, 2], [3, 4, 5, None]],
    )
    raw_dev = SimpleNamespace(
        name="Mock RGB KB",
        type=SimpleNamespace(value=5),
        metadata=SimpleNamespace(location="USB0", vendor="Test"),
        modes=[SimpleNamespace(name="Direct")],
        zones=[raw_zone],
    )
    b = Backend.__new__(Backend)
    b.client = SimpleNamespace(devices=[raw_dev])
    b.version = 0
    b._last_sent = {}
    b._load_devices()
    assert len(b.devices) == 1
    loaded_z = b.devices[0].zones[0]
    assert loaded_z.kind == "matrix"
    assert loaded_z.rows == 2 and loaded_z.cols == 4
    assert loaded_z.matrix_map == [[0, 1, None, 2], [3, 4, 5, None]]

    # demo_devices includes demo:kb (6x15, 80 LEDs 0..79, 10 None holes)
    devs = demo_devices()
    by_key = {d.key: d for d in devs}
    assert "demo:kb" in by_key
    kb = by_key["demo:kb"]
    assert kb.type == "keyboard"
    kz = kb.zones[0]
    assert kz.kind == "matrix" and kz.rows == 6 and kz.cols == 15 and kz.leds == 80
    flat_cells = [c for row in kz.matrix_map for c in row]
    assert flat_cells.count(None) == 10
    assert sorted(c for c in flat_cells if c is not None) == list(range(80))
    assert guess_layout(kb, kz) == {"layout": "matrix", "fans": 1}

    # resize_zone on demo matrix re-normalizes out-of-range indices
    b2 = Backend.__new__(Backend)
    b2.lock = __import__("threading").RLock()
    b2.devices = devs
    b2.version = 0
    assert b2.resize_zone("demo:kb", 0, 40) is True
    assert all(c is None or c < 40 for row in kz.matrix_map for c in row)


# ------------------------------------------------------------------ 3. 2D Spatial Ctx & Rotation
def test_runtime_2d_coordinates_rotation_and_group_span(tmp_path):
    st = Store(data_dir=tmp_path)
    kb_map = [[0, 1, 2], [3, None, 4]]
    kb = Device("d:kb", "KB", "keyboard", "V", [Zone(0, "M", 5, "matrix", rows=2, cols=3, matrix_map=kb_map)])
    strip = Device("d:strip", "Strip", "ledstrip", "V", [Zone(0, "S", 4, "linear")])

    st.device_cfg(kb)["canvas"] = {"x": 0.1, "y": 0.2, "w": 0.4, "h": 0.4, "rotation": 0.0}
    st.device_cfg(strip)["canvas"] = {"x": 0.6, "y": 0.2, "w": 0.3, "h": 0.2, "rotation": 0.0}

    scene = {
        "id": "s2d",
        "layers": [L("wave", target="all", span="group", flow="x")],
    }
    rt = Runtime(scene, [kb, strip], st)
    assert len(rt.groups) == 1
    g = rt.groups[0]
    assert g.n == 9
    assert g.x.dtype == np.float32 and g.y.dtype == np.float32
    assert g.row.dtype == np.int32 and g.col.dtype == np.int32
    assert g.rows == 2 and g.cols == 3
    assert np.all(g.x >= 0.0) and np.all(g.x <= 1.0)
    assert np.all(g.y >= 0.0) and np.all(g.y <= 1.0)
    assert g.row[:5].tolist() == [0, 0, 0, 1, 1]
    assert g.col[:5].tolist() == [0, 1, 2, 0, 2]
    assert g.row[5:].tolist() == [-1, -1, -1, -1]
    assert g.col[5:].tolist() == [-1, -1, -1, -1]
    # LED 0 is top-left of kb canvas (0.1, 0.2); LED 4 is bottom-right (0.5, 0.6)
    assert np.isclose(g.x[0], 0.1, atol=1e-5) and np.isclose(g.y[0], 0.2, atol=1e-5)
    assert np.isclose(g.x[4], 0.5, atol=1e-5) and np.isclose(g.y[4], 0.6, atol=1e-5)

    # Rotate kb canvas 90 degrees clockwise around center (0.3, 0.4):
    # local top-left (lx=0, ly=0) -> dx=-0.2, dy=-0.2 -> rotated (+0.2, -0.2) -> (0.5, 0.2)
    st.device_cfg(kb)["canvas"]["rotation"] = 90.0
    rt_rot = Runtime(scene, [kb, strip], st)
    g_rot = rt_rot.groups[0]
    assert np.isclose(g_rot.x[0], 0.5, atol=1e-5) and np.isclose(g_rot.y[0], 0.2, atol=1e-5)

    # Rotate 180 degrees -> top-left moves to (0.5, 0.6)
    st.device_cfg(kb)["canvas"]["rotation"] = 180.0
    rt_180 = Runtime(scene, [kb, strip], st)
    assert np.isclose(rt_180.groups[0].x[0], 0.5, atol=1e-5) and np.isclose(rt_180.groups[0].y[0], 0.6, atol=1e-5)


def test_2d_flow_modes_drive_ctx_u(tmp_path):
    st = Store(data_dir=tmp_path)
    dev = Device("d:kb", "KB", "keyboard", "V", [Zone(0, "M", 4, "matrix", rows=2, cols=2, matrix_map=[[0, 1], [2, 3]])])
    st.device_cfg(dev)["canvas"] = {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0, "rotation": 0.0}
    eng = _make_engine(st, [dev])
    av = AudioView()
    av.bands, av.level, av.bass, av.beat = np.zeros(16, np.float32), 0.0, 0.0, False

    for flow_mode, expected_u in [
        ("x", [0.0, 1.0, 0.0, 1.0]),
        ("y", [0.0, 0.0, 1.0, 1.0]),
        ("diag", [0.0, 0.5, 0.5, 1.0]),
        ("radial", [1.0, 1.0, 1.0, 1.0]),
    ]:
        scene = {
            "id": f"f_{flow_mode}",
            "layers": [
                L(
                    "gradient",
                    target="all",
                    span="zone",
                    flow=flow_mode,
                    scale=0.45,
                    palette=["#000000", "#ffffff"],
                    mirror=False,
                )
            ],
        }
        rt = Runtime(scene, [dev], st)
        bufs = {dev.key: np.zeros((4, 3), np.float32)}
        eng._render_runtime(rt, 0.0, 0.016, av, bufs)
        expected_rgb = np.array([[u * 0.9] * 3 for u in expected_u], dtype=np.float32)
        assert np.allclose(bufs[dev.key], expected_rgb, atol=1e-4)


def test_ctx_col_hybrid_matrix_and_color_lookup(tmp_path):
    st = Store(data_dir=tmp_path)
    dev = Device("d:kb", "KB", "keyboard", "V", [Zone(0, "M", 4, "matrix", rows=2, cols=2, matrix_map=[[0, 1], [2, 3]])])
    eng = _make_engine(st, [dev])
    av = AudioView()
    av.bands, av.level, av.bass, av.beat = np.zeros(16, np.float32), 0.0, 0.0, False

    observed = {}

    def _probe_fx(c):
        observed["col_arr"] = np.array(c.col)
        observed["col_dtype"] = c.col.dtype
        observed["row_arr"] = np.array(c.row)
        observed["color"] = c.col("color")
        return c.fill(c.col("color"))

    EFFECTS["_test_ctx_probe"] = {
        "id": "_test_ctx_probe", "name": "P", "category": "T", "icon": "x",
        "params": [], "moving": False, "audio": False, "fn": _probe_fx,
    }
    try:
        scene = {"id": "probe", "layers": [{"id": "l1", "target": {"type": "all"}, "effect": "_test_ctx_probe",
                                            "params": {"color": "#00ff00"}, "span": "zone", "enabled": True,
                                            "blend": "normal", "opacity": 1.0, "paint": {}}]}
        rt = Runtime(scene, [dev], st)
        bufs = {dev.key: np.zeros((4, 3), np.float32)}
        eng._render_runtime(rt, 0.0, 0.016, av, bufs)
        assert observed["col_dtype"] == np.int32
        assert observed["col_arr"].tolist() == [0, 1, 0, 1]
        assert observed["row_arr"].tolist() == [0, 0, 1, 1]
        assert np.allclose(observed["color"], [0.0, 1.0, 0.0], atol=1e-5)
    finally:
        EFFECTS.pop("_test_ctx_probe", None)


# ------------------------------------------------------------------ 4. Multi-Layer Compositing & State
def test_multilayer_outer_loop_ordering_and_blend_modes(tmp_path):
    st = Store(data_dir=tmp_path)
    dev0 = Device("d:0", "D0", "ledstrip", "V", [Zone(0, "Z0", 3, "linear")])
    dev1 = Device("d:1", "D1", "dram", "V", [Zone(0, "Z0", 3, "linear")])
    eng = _make_engine(st, [dev0, dev1])
    av = AudioView()
    av.bands, av.level, av.bass, av.beat = np.zeros(16, np.float32), 0.0, 0.0, False

    # First device matches ONLY layer1 (all), second device matches layer0 (dram) AND layer1 (all).
    # Outer loop MUST evaluate layer0 before layer1 so layer1 composites ON TOP of layer0 on dev1!
    ly0 = L("static", target="type:dram", span="zone", blend="normal", opacity=1.0, color="#ff0000")
    ly1 = L("static", target="all", span="zone", blend="add", opacity=1.0, color="#0000ff")
    ly_disabled = L("static", target="all", span="zone", blend="normal", opacity=1.0, color="#00ff00")
    ly_disabled["enabled"] = False
    scene = {"id": "stack", "layers": [ly0, ly1, ly_disabled]}

    rt = Runtime(scene, [dev0, dev1], st)
    assert [g.layer["id"] for g in rt.groups] == [ly0["id"], ly1["id"], ly1["id"]]
    bufs = {"d:0": np.zeros((3, 3), np.float32), "d:1": np.zeros((3, 3), np.float32)}
    eng._render_runtime(rt, 0.0, 0.016, av, bufs)
    assert np.allclose(bufs["d:0"], [0.0, 0.0, 1.0], atol=1e-5)
    assert np.allclose(bufs["d:1"], [1.0, 0.0, 1.0], atol=1e-5)


def test_runtime_state_persistence_and_broken_layer_transparency(tmp_path):
    st = Store(data_dir=tmp_path)
    dev = Device("d:0", "D0", "ledstrip", "V", [Zone(0, "Z0", 6, "linear")])
    ly_a = L("twinkle", target="all", span="group")
    ly_b = L("static", target="all", span="zone", blend="add", opacity=0.5, color="#00ff00")
    scene = {"id": "persist", "layers": [ly_a, ly_b]}

    rt1 = Runtime(scene, [dev], st)
    rt1.groups[0].phase = 12.5
    rt1.groups[0].state["marker"] = 99
    rt1.groups[1].phase = 3.25

    # Reordered layers in same scene preserve state/phase/rng by layer id
    scene_reordered = {"id": "persist", "layers": [ly_b, ly_a]}
    rt2 = Runtime(scene_reordered, [dev], st, old=rt1)
    assert rt2.groups[0].phase == 3.25
    assert rt2.groups[1].phase == 12.5
    assert rt2.groups[1].state["marker"] == 99

    # Different scene_id resets state
    rt3 = Runtime({"id": "other", "layers": [ly_a]}, [dev], st, old=rt1)
    assert rt3.groups[0].phase == 0.0 and rt3.groups[0].state == {}

    # Broken effect must NOT black out underlying layer
    def _boom(c):
        raise RuntimeError("boom")

    EFFECTS["_test_boom"] = {"id": "_test_boom", "name": "B", "category": "T", "icon": "x", "params": [], "moving": False, "audio": False, "fn": _boom}
    try:
        eng = _make_engine(st, [dev])
        av = AudioView()
        av.bands, av.level, av.bass, av.beat = np.zeros(16, np.float32), 0.0, 0.0, False
        base = L("static", target="all", color="#ff0000")
        bad = {"id": "bad1", "target": {"type": "all"}, "effect": "_test_boom", "params": {}, "span": "zone", "enabled": True, "blend": "normal", "opacity": 1.0, "paint": {}}
        rt_bad = Runtime({"id": "err", "layers": [base, bad]}, [dev], st)
        bufs = {"d:0": np.zeros((6, 3), np.float32)}
        eng._render_runtime(rt_bad, 0.0, 0.016, av, bufs)
        assert np.allclose(bufs["d:0"], [1.0, 0.0, 0.0], atol=1e-5)
    finally:
        EFFECTS.pop("_test_boom", None)


def test_engine_frame_integration_crossfade_identify_hw_probe(tmp_path):
    st = Store(data_dir=tmp_path)
    devs = demo_devices()
    applied = []
    sent = []
    eng = _make_engine(st, devs)
    eng.backend.apply_mode = lambda d, m: applied.append((d.key, m))
    eng.backend.send = lambda d, u8: sent.append((d.key, u8.shape))

    st.device_cfg(devs[2])["control"] = "hw:Static"
    eng._frame(0.1, 0.016)
    assert eng.preview["demo:mouse"] is None
    assert eng.preview["demo:kb"].shape == (80, 3) and eng.preview["demo:kb"].dtype == np.uint8

    # Crossfade
    eng.set_scene("rainbow")
    eng._frame(0.2, 0.016)
    assert eng.prev_runtime is not None

    # Identify
    eng.do_identify("demo:kb", 0, seconds=1.0)
    eng._frame(0.25, 0.016)
    assert ("demo:kb", (80, 3)) in sent

    # Probe
    eng.identify = None
    eng.probe = {"key": "demo:kb", "zone": 0, "mode": "count", "k": 5}
    eng._frame(0.3, 0.016)
    assert eng.preview["demo:kb"][0].tolist() == [0, 140, 255]
    assert eng.preview["demo:kb"][5].tolist() == [255, 0, 0]


# ------------------------------------------------------------------ 5. Paint & 35 Effects Regression
def test_paint_effect_transparency_and_group_span(tmp_path):
    st = Store(data_dir=tmp_path)
    dev0 = Device("d:0", "D0", "ledstrip", "V", [Zone(0, "Z0", 4, "linear")])
    dev1 = Device("d:1", "D1", "ledstrip", "V", [Zone(0, "Z0", 3, "linear")])
    eng = _make_engine(st, [dev0, dev1])
    av = AudioView()
    av.bands, av.level, av.bass, av.beat = np.zeros(16, np.float32), 0.0, 0.0, False

    base = L("static", target="all", span="group", color="#0000ff")
    paint_ly = L("paint", target="all", span="group", transparent=True)
    paint_ly["paint"] = {
        "d:0:0": ["#ff0000", "", "#000000"],
        "d:1:0": ["", "#00ff00", ""],
    }
    rt = Runtime({"id": "paint_test", "layers": [base, paint_ly]}, [dev0, dev1], st)
    bufs = {"d:0": np.zeros((4, 3), np.float32), "d:1": np.zeros((3, 3), np.float32)}
    eng._render_runtime(rt, 0.0, 0.016, av, bufs)

    # d:0 -> [red, blue (transparent), black (explicitly painted #000000), blue (unpainted)]
    assert np.allclose(bufs["d:0"][0], [1.0, 0.0, 0.0], atol=1e-5)
    assert np.allclose(bufs["d:0"][1], [0.0, 0.0, 1.0], atol=1e-5)
    assert np.allclose(bufs["d:0"][2], [0.0, 0.0, 0.0], atol=1e-5)
    assert np.allclose(bufs["d:0"][3], [0.0, 0.0, 1.0], atol=1e-5)
    # d:1 -> [blue, green, blue]
    assert np.allclose(bufs["d:1"][1], [0.0, 1.0, 0.0], atol=1e-5)
    assert np.allclose(bufs["d:1"][0], [0.0, 0.0, 1.0], atol=1e-5)


ORIGINAL_35 = [
    "static", "white", "gradient", "breathing", "cycle", "rainbow", "wave", "plasma",
    "flow", "aurora", "ripple", "comet", "rotor", "spiral", "halo", "fanwheel",
    "chase", "scanner", "wipe", "meteor", "fire", "candle", "twinkle", "galaxy",
    "matrix", "daylight", "heartbeat", "police", "strobe", "glitch", "confetti",
    "music_spectrum", "music_pulse", "music_wave", "cpu",
]


@pytest.mark.parametrize("eid", ORIGINAL_35 + ["paint"])
def test_all_effects_across_zone_types(eid, tmp_path):
    st = Store(data_dir=tmp_path)
    kb = [d for d in demo_devices() if d.key == "demo:kb"][0]
    linear = Device("t:lin", "Lin", "ledstrip", "V", [Zone(0, "Z", 12, "linear")])
    fans_dev = Device("t:fan", "Fans", "motherboard", "V", [Zone(0, "D_LED1 fan", 24, "linear")])
    single = Device("t:one", "One", "mouse", "V", [Zone(0, "Z", 1, "single")])
    eng = _make_engine(st, [kb, linear, fans_dev, single])
    av = AudioView()
    av.bands, av.level, av.bass, av.beat = np.linspace(0.1, 0.9, 16, np.float32), 0.5, 0.6, True

    scene = {"id": f"fx_{eid}", "layers": [L(eid, target="all", span="zone")]}
    rt = Runtime(scene, [kb, linear, fans_dev, single], st)
    bufs = {d.key: np.zeros((d.led_count, 3), np.float32) for d in [kb, linear, fans_dev, single]}
    eng._render_runtime(rt, 1.25, 0.033, av, bufs)
    for d in [kb, linear, fans_dev, single]:
        arr = bufs[d.key]
        assert arr.shape == (d.led_count, 3)
        assert arr.dtype == np.float32
        assert np.all(np.isfinite(arr))
        assert np.all((arr >= 0.0) & (arr <= 1.0))
