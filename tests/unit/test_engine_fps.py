"""The FPS shown right after start must be plausible (the first frame interval is only microseconds)."""
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import engine as engine_mod
from core.devices import Backend
from core.engine import Engine
from core.sensors import AudioSensor, SystemSensor
from core.store import Store


class _Stop(Exception):
    pass


class _TimeWithoutSleep:
    """The real time module for the engine, except that sleep ends the render loop after one frame."""

    def __getattr__(self, name):
        return getattr(time, name)

    def sleep(self, _seconds):
        raise _Stop


@pytest.mark.parametrize("target", [30, 60])
def test_first_frame_fps_estimate_never_exceeds_target(tmp_path, monkeypatch, target):
    store = Store(data_dir=tmp_path)
    store.settings["fps"] = target
    eng = Engine(store, Backend(store, start_watch=False), SystemSensor(), AudioSensor(), start=False)
    monkeypatch.setattr(engine_mod, "time", _TimeWithoutSleep())
    with pytest.raises(_Stop):
        eng._loop()
    assert 0 < eng.fps_real <= target
