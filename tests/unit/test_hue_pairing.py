"""Philips Hue link-button pairing, light listing and bridge error handling against a local mock bridge."""
import json
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core.api import Api, ApiError
from core.backends import hue
from core.backends.hue import HueDriver

USER = "pairedUser42"


class MockBridge:
    """Minimal v1 bridge: POST /api pairs once the link button is pressed; lights need the paired user."""

    def __init__(self):
        self.pressed = False
        self.requests = []
        bridge = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _answer(self, obj):
                raw = json.dumps(obj).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _body(self):
                n = int(self.headers.get("Content-Length", 0))
                return json.loads(self.rfile.read(n) or b"null")

            def do_POST(self):
                body = self._body()
                bridge.requests.append(("POST", self.path, body))
                if self.path.rstrip("/") == "/api":
                    if bridge.pressed:
                        return self._answer([{"success": {"username": USER}}])
                    return self._answer([{"error": {"type": 101, "address": "", "description": "link button not pressed"}}])
                self._answer([{"error": {"type": 3, "description": "resource not available"}}])

            def do_GET(self):
                bridge.requests.append(("GET", self.path, None))
                if not self.path.startswith(f"/api/{USER}/"):
                    return self._answer([{"error": {"type": 1, "address": "/lights", "description": "unauthorized user"}}])
                self._answer({"10": {"name": "Stehlampe", "type": "Extended color light"},
                              "2": {"name": "Lightstrip", "type": "Color light"},
                              "1": {"name": "Decke", "type": "Extended color light"}})

            def do_PUT(self):
                body = self._body()
                bridge.requests.append(("PUT", self.path, body))
                if not self.path.startswith(f"/api/{USER}/"):
                    return self._answer([{"error": {"type": 1, "address": "/lights", "description": "unauthorized user"}}])
                self._answer([{"success": {self.path: body}}])

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


@pytest.fixture
def bridge():
    b = MockBridge()
    yield b
    b.close()


def _closed_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def test_pair_is_pending_until_link_button_then_returns_user(bridge):
    assert hue.pair("127.0.0.1", bridge.port) == {"pending": True}
    bridge.pressed = True
    assert hue.pair("127.0.0.1", bridge.port) == {"user": USER}
    method, path, body = bridge.requests[0]
    assert (method, path) == ("POST", "/api")
    app, _, device = body["devicetype"].partition("#")
    assert app == "prisma" and 1 <= len(device) <= 19


def test_lights_sorted_by_numeric_id(bridge):
    assert hue.lights("127.0.0.1", bridge.port, USER) == [
        {"id": "1", "name": "Decke", "type": "Extended color light"},
        {"id": "2", "name": "Lightstrip", "type": "Color light"},
        {"id": "10", "name": "Stehlampe", "type": "Extended color light"},
    ]


def test_lights_with_unknown_user_asks_to_pair_again(bridge):
    with pytest.raises(ValueError, match="neu koppeln"):
        hue.lights("127.0.0.1", bridge.port, "someoneelse")
    with pytest.raises(ValueError, match="koppeln"):
        hue.lights("127.0.0.1", bridge.port, "")


def test_unreachable_bridge_and_bad_host_raise_readable_errors():
    with pytest.raises(ValueError, match="nicht erreichbar"):
        hue.pair("127.0.0.1", _closed_port())
    with pytest.raises(ValueError, match="IP-Adresse"):
        hue.pair("  ", 80)
    with pytest.raises(ValueError, match="IP-Adresse"):
        hue.pair("192.168 .1.2", 80)


def test_api_wraps_errors_as_api_error(bridge):
    api = Api.__new__(Api)  # the pairing endpoints use no other state
    assert api.hue_pair("127.0.0.1", bridge.port) == {"pending": True}
    bridge.pressed = True
    assert api.hue_pair("127.0.0.1", str(bridge.port)) == {"user": USER}
    assert [l["id"] for l in api.hue_lights("127.0.0.1", bridge.port, USER)] == ["1", "2", "10"]
    with pytest.raises(ApiError):
        api.hue_lights("127.0.0.1", bridge.port, "wrong")
    with pytest.raises(ApiError):
        api.hue_pair("127.0.0.1", "kein-port")


class SyncHue(HueDriver):
    threaded = False


def _driver(port, user):
    return SyncHue({"kind": "hue", "id": "h1", "name": "Hue", "host": "127.0.0.1", "port": port,
                    "user": user, "light_id": "2"})


def test_driver_reports_unpaired_user_instead_of_connected(bridge):
    drv = _driver(bridge.port, "notpaired")
    with pytest.raises(ConnectionError, match="Nicht gekoppelt"):
        drv._push(np.full((1, 3), 200, np.uint8))
    assert drv._last_state is None  # retried with the next frame


def test_driver_sends_state_to_the_chosen_light(bridge):
    drv = _driver(bridge.port, USER)
    assert drv._push(np.array([[255, 0, 0]], np.uint8)) is True
    method, path, body = bridge.requests[-1]
    assert (method, path) == ("PUT", f"/api/{USER}/lights/2/state")
    assert body["on"] is True and body["bri"] == 254 and body["transitiontime"] == 0
    # unchanged colour: nothing is sent again
    n = len(bridge.requests)
    assert drv._push(np.array([[255, 0, 0]], np.uint8)) is False
    assert len(bridge.requests) == n
