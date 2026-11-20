"""LAN lighting backends (WLED, Philips Hue, Yeelight, Govee).

Every backend instance becomes one or more ``Device`` objects in ``core.devices.Backend`` and receives
frames through ``submit(rgb_u8)``. Network I/O never runs on the render thread: drivers either use
non-blocking UDP sends or hand the latest frame to their own worker thread.
"""
from .base import LanDriver, KINDS, DEFAULT_PORTS, sanitize_cfg, make_driver  # noqa: F401
from .discovery import discover  # noqa: F401
