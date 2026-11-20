import io
import json
import sys
import urllib.error
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import updater as updater_mod
from core import version as version_mod
from core.api import Api
from core.devices import demo_devices
from core.effects import EFFECTS
from core.engine import SPECIFICITY, AudioView, Engine, Runtime, layer_matches
from core.store import DEFAULT_SETTINGS, L, Store, preset_scenes


def _rects_overlap(a, b):
    eps = 1e-6
    return (
        a["x"] < b["x"] + b["w"] - eps
        and a["x"] + a["w"] > b["x"] + eps
        and a["y"] < b["y"] + b["h"] - eps
        and a["y"] + a["h"] > b["y"] + eps
    )


def test_v111_state_migration_and_prisma_home_isolation(tmp_path, monkeypatch):
    monkeypatch.setenv("PRISMA_HOME", str(tmp_path))
    state_file = tmp_path / "state.json"
    v1_payload = {
        "settings": {
            "power": False,
            "master": 77,
            "fps": 45,
            "active_scene": "custom_v1",
            "audio_gain": 135,
        },
        "devices": {
            "demo:mb": {
                "enabled": True,
                "brightness": 85,
                "control": "prisma",
                "alias": "Mainboard",
                "zones": {"0": {"layout": "fans", "fans": 3, "reverse": True, "offset": 10, "enabled": True}},
            }
        },
        "scenes": [
            {
                "id": "cascade",
                "name": "Lüfter-Kaskade",
                "category": "Bunt",
                "desc": "v1",
                "builtin": True,
                "layers": [
                    {"id": "l_fans", "target": {"type": "fans"}, "effect": "fanwheel", "params": {}, "span": "zone", "enabled": True},
                    {"id": "l_all", "target": {"type": "all"}, "effect": "wave", "params": {}, "span": "group", "enabled": True},
                ],
            },
            {
                "id": "custom_v1",
                "name": "Custom V1",
                "category": "Eigene",
                "desc": "",
                "builtin": False,
                "layers": [
                    {"id": "c_zone", "target": {"type": "zone", "key": "demo:mb", "zone": 0}, "effect": "static", "params": {"color": "#ff0000"}, "span": "zone", "enabled": True},
                    {"id": "c_all", "target": {"type": "all"}, "effect": "static", "params": {"color": "#0000ff"}, "span": "zone", "enabled": True},
                ],
            },
        ],
        "schedule": [
            {"enabled": True, "time": "22:00", "days": [0, 1, 2, 3, 4], "action": "scene", "scene": "custom_v1"}
        ],
        "favorites": ["cascade", "custom_v1"],
    }
    state_file.write_text(json.dumps(v1_payload), "utf-8")

    st = Store()
    assert DEFAULT_SETTINGS["auto_update"] is False
    assert st.settings["power"] is False
    assert st.settings["master"] == 77
    assert st.settings["audio_gain"] == 135
    assert st.settings["audio_device"] is None
    assert st.settings["ambilight"]["mode"] == "edge"
    assert st.settings["automation"]["idle_action"] == "none"
    assert st.settings["backends"] == {"wled": [], "hue": [], "yeelight": [], "govee": []}

    # v1.1.1 layer order migrated once to ascending specificity (all before fans/zone)
    casc = st.scene("cascade")
    assert [ly["target"]["type"] for ly in casc["layers"]] == ["all", "fans"]
    assert all(ly["blend"] == "normal" and ly["opacity"] == 1.0 and ly["paint"] == {} for ly in casc["layers"])

    cust = st.scene("custom_v1")
    assert [ly["target"]["type"] for ly in cust["layers"]] == ["all", "zone"]

    # Legacy device & schedule preserved + backfilled
    assert st.devices["demo:mb"]["alias"] == "Mainboard"
    assert st.devices["demo:mb"]["brightness"] == 85
    assert st.devices["demo:mb"]["backend"] == "openrgb"
    assert set(st.devices["demo:mb"]["canvas"]) >= {"x", "y", "w", "h", "rotation"}
    assert st.schedule[0]["trigger_type"] == "time"
    assert st.schedule[0]["time"] == "22:00"

    saved = json.loads(state_file.read_text("utf-8"))
    assert saved["schema_version"] == 2

    # v2 drag-and-drop layer order MUST NOT be re-sorted on reload
    st.upsert_scene({
        "id": "v2_dnd",
        "name": "DnD",
        "layers": [
            L("rotor", target="fans"),
            L("static", target="all", blend="add", opacity=0.5, color="#112233"),
        ],
    })
    st.save(now=True)
    st2 = Store()
    v2_sc = st2.scene("v2_dnd")
    assert [ly["target"]["type"] for ly in v2_sc["layers"]] == ["fans", "all"]
    assert v2_sc["layers"][1]["blend"] == "add"
    assert v2_sc["layers"][1]["opacity"] == 0.5


def test_default_canvas_non_overlapping_across_demo_devices(tmp_path):
    st = Store(data_dir=tmp_path)
    devs = demo_devices()
    canvases = [st.device_cfg(d)["canvas"] for d in devs]
    for i in range(len(canvases)):
        for j in range(i + 1, len(canvases)):
            assert not _rects_overlap(canvases[i], canvases[j])


def test_all_37_preset_scenes_parity_and_render(tmp_path):
    presets = preset_scenes()
    assert len(presets) == 37

    by_id = {s["id"]: s for s in presets}
    assert [ly["target"]["type"] for ly in by_id["cascade"]["layers"]] == ["all", "fans"]
    assert [ly["target"]["type"] for ly in by_id["helix"]["layers"]] == ["all", "fans"]
    assert [ly["target"]["type"] for ly in by_id["royal"]["layers"]] == ["all", "devtype", "fans"]
    assert [ly["target"]["type"] for ly in by_id["cpu"]["layers"]] == ["all", "devtype", "fans"]

    st = Store(data_dir=tmp_path)
    devs = demo_devices()

    eng = Engine.__new__(Engine)
    eng.store = st
    eng.backend = SimpleNamespace(version=1, devices=devs)
    eng.system = SimpleNamespace(cpu=0.35, ram=0.60)
    eng.audio = SimpleNamespace(bands=np.full(16, 0.4, np.float32), level=0.4, bass=0.5, gain=1.0)
    eng.dirty = False
    av = AudioView()
    av.bands, av.level, av.bass, av.beat = eng.audio.bands, 0.4, 0.5, False

    for sc in presets:
        rt = Runtime(sc, devs, st)
        for g in rt.groups:
            g.rng = np.random.default_rng(12345)
        bufs = {d.key: np.zeros((d.led_count, 3), np.float32) for d in devs}
        eng._render_runtime(rt, 0.0, 0.016, av, bufs)
        for d in devs:
            arr = bufs[d.key]
            assert arr.shape == (d.led_count, 3)
            assert np.all(np.isfinite(arr))
            assert np.all((arr >= 0.0) & (arr <= 1.0))

        # Verify v1.1.1 single-winner parity on every zone for each preset!
        layers = [l for l in sc["layers"] if l.get("enabled", True) and l.get("effect") in EFFECTS]
        for d in devs:
            cfg = st.device_cfg(d)
            start = 0
            for z in d.zones:
                zc = cfg["zones"][str(z.index)]
                best, score = None, 0
                for ly in layers:
                    sc_val = SPECIFICITY.get((ly.get("target") or {}).get("type", "all"), 0)
                    if sc_val >= score and layer_matches(ly, d, z, zc):
                        best, score = ly, sc_val
                # Confirm the top-most group touching (d.key, z.index) in rt.groups IS `best`
                matching_groups = [
                    g for g in rt.groups
                    if any(md.key == d.key and mz.index == z.index for md, mz, _, _ in g.members)
                ]
                assert matching_groups[-1].layer["id"] == best["id"]
                start += z.leds


def test_fork_version_and_updater_guards(tmp_path, monkeypatch):
    assert version_mod.VERSION == "2.0.0"
    assert version_mod.REPO == "paulhoehne2006-a11y/prisma-rgb"
    assert version_mod.UPSTREAM_REPO == "tn082k6/prisma-rgb"

    st = Store(data_dir=tmp_path)
    monkeypatch.setattr(updater_mod.threading, "Thread", lambda *a, **kw: SimpleNamespace(start=lambda: None))
    up = updater_mod.Updater(st, tmp_path)

    # 404 clears _release and available
    up._release = {"tag_name": "v9.9.9"}
    up.state["available"] = True
    called_urls = []

    def fake_404(req, timeout=15):
        called_urls.append(req.full_url)
        raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, io.BytesIO(b""))

    monkeypatch.setattr(updater_mod.urllib.request, "urlopen", fake_404)
    res404 = up.check()
    assert "paulhoehne2006-a11y/prisma-rgb" in called_urls[0]
    assert res404["available"] is False
    assert up._release is None
    assert "Noch kein Release" in res404["error"]

    # Network error
    def fake_err(req, timeout=15):
        raise urllib.error.URLError("offline")

    monkeypatch.setattr(updater_mod.urllib.request, "urlopen", fake_err)
    res_net = up.check()
    assert res_net["available"] is False
    assert "Update-Prüfung fehlgeschlagen" in res_net["error"]

    # Upstream repo blocked without network call
    monkeypatch.setattr(updater_mod, "REPO", "tn082k6/prisma-rgb")
    monkeypatch.setattr(updater_mod.urllib.request, "urlopen", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("should not call")))
    res_up = up.check()
    assert res_up["available"] is False
    assert "Upstream" in res_up["error"]
    assert up.install()["installing"] is False

    # Frozen mode blocked without network call
    monkeypatch.setattr(updater_mod, "REPO", "paulhoehne2006-a11y/prisma-rgb")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    res_frz = up.install()
    assert res_frz["installing"] is False
    assert "Standalone" in res_frz["error"]


def test_api_state_json_serializable_with_demo_kb(tmp_path):
    st = Store(data_dir=tmp_path)
    devs = demo_devices()
    backend = SimpleNamespace(devices=devs, demo=False, status="OK", version=1)
    eng = SimpleNamespace(
        preview={d.key: np.zeros((d.led_count, 3), np.uint8) for d in devs},
        fps_real=60.0,
        frame_ms=2.0,
        system=SimpleNamespace(cpu=0.2, ram=0.5),
    )
    audio = SimpleNamespace(available=True, error="", level=0.1, bands=np.zeros(16, np.float32))
    api = Api(st, backend, eng, audio, ROOT)
    payload = api.state()
    encoded = json.dumps(payload, ensure_ascii=False)
    assert "demo:kb" in encoded
    assert "matrix_map" in encoded
