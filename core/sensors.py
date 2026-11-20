"""System, audio, GPU and now-playing sensors feeding the reactive effects.

Every sensor degrades gracefully: when the hardware/API is missing it reports ``available = False``
and neutral values (zeros, empty strings, ``None`` temperatures) instead of raising.
"""
import io
import logging
import threading
import time

import numpy as np

from . import color as color_mod

log = logging.getLogger("prisma.sensors")

# Set by app.py once the UI server answers. PortAudio/WASAPI initialisation and the winrt/NVML
# imports hold the GIL for a long time (seconds when several audio clients start at once), so the
# sensors start them only after startup; the timeout covers use without app.py (tests, tools).
startup_done = threading.Event()


# PortAudio's global initialise/terminate is not thread safe: two threads creating PyAudio() at the
# same time (device list + capture) trip a native assertion that aborts the whole process.
PA_LOCK = threading.Lock()


def wait_startup(extra=0.0, timeout=15.0):
    startup_done.wait(timeout)
    if extra:
        time.sleep(extra)


class SystemSensor:
    def __init__(self):
        self.cpu = 0.0
        self.ram = 0.0
        threading.Thread(target=self._loop, daemon=True, name="sys-sensor").start()

    def _loop(self):
        try:
            import psutil
        except Exception:
            return
        while True:
            try:
                c = psutil.cpu_percent(interval=0.5) / 100
                self.cpu = self.cpu * 0.5 + c * 0.5
                self.ram = psutil.virtual_memory().percent / 100
            except Exception:
                time.sleep(1)


class AudioSensor:
    """WASAPI loopback capture of whatever is playing; started only when an audio effect or the visualizer needs it."""
    BANDS = 16

    def __init__(self):
        self.bands = np.zeros(self.BANDS, np.float32)
        self.level = 0.0
        self.bass = 0.0
        self.beat = False
        self.available = True
        self.error = ""
        self.gain = 1.0
        self.device_id = None  # loopback device name; None = Windows default output
        self.active_device = None
        self._devices = []
        self.devices_version = 0  # bumped whenever the device list changes (UI reloads it)
        self._enum_t = 0.0
        self._enum_busy = False
        self._want = False
        self._viz_until = 0.0
        self._running = False
        self._restart = False
        self._beat_flag = False
        self._peak = 1e-3
        self._bass_avg = 0.0
        self._last_beat = 0.0
        self._lock = threading.Lock()
        threading.Thread(target=self._enumerate, daemon=True, name="audio-enum").start()

    # ------------------------------------------------------------ devices
    def _enumerate(self, startup=True):
        if startup:
            wait_startup(0.2)
        self._enum_busy = True
        self._enum_t = time.monotonic()
        try:
            self._enumerate_now()
        finally:
            self._enum_busy = False

    def rescan(self, min_age=5.0):
        """Re-read the device list in the background (headphones plugged in etc.), rate limited."""
        if self._enum_busy or time.monotonic() - self._enum_t < min_age:
            return False
        threading.Thread(target=self._enumerate, args=(False,), daemon=True, name="audio-enum").start()
        return True

    def _enumerate_now(self):
        try:
            import pyaudiowpatch as pa
        except Exception as e:
            self.available, self.error = False, f"Audio nicht verfügbar: {e}"
            return
        with PA_LOCK:
            self._enum_locked(pa)

    def _enum_locked(self, pa):
        try:
            p = pa.PyAudio()
            try:
                wasapi = p.get_host_api_info_by_type(pa.paWASAPI)
                default = p.get_device_info_by_index(wasapi["defaultOutputDevice"])["name"]
                out = []
                for lb in p.get_loopback_device_info_generator():
                    name = lb["name"].replace(" [Loopback]", "")
                    out.append({"id": name, "name": name, "is_default": default in lb["name"]})
                if out != self._devices:
                    self._devices = out
                    self.devices_version += 1
            finally:
                p.terminate()
        except Exception as e:
            self.error = f"Audiogeräte nicht lesbar: {e}"
            log.info(self.error)

    def devices(self):
        return [dict(d) for d in self._devices]

    def set_device(self, dev_id):
        dev_id = None if dev_id in (None, "", "default") else str(dev_id)
        if dev_id != self.device_id:
            self.device_id = dev_id
            if self._running:
                self._restart = True
        return dev_id

    # ------------------------------------------------------------ lifecycle
    def want(self, on):
        on = bool(on) or time.monotonic() < self._viz_until
        if on and not self._running and self.available:
            self._running = True
            self._restart = False
            threading.Thread(target=self._run, daemon=True, name="audio").start()
        self._want = on

    def keep_alive(self, seconds=3.0):
        """The UI visualizer is open: keep capturing for a few seconds even without audio effects."""
        self._viz_until = time.monotonic() + seconds

    def consume_beat(self):
        with self._lock:
            b, self._beat_flag = self._beat_flag, False
        return b

    def _pick(self, p, pa):
        wasapi = p.get_host_api_info_by_type(pa.paWASAPI)
        loopbacks = list(p.get_loopback_device_info_generator())
        if self.device_id:
            for lb in loopbacks:
                if self.device_id in lb["name"]:
                    return lb
        spk = p.get_device_info_by_index(wasapi["defaultOutputDevice"])
        if spk.get("isLoopbackDevice"):
            return spk
        for lb in loopbacks:
            if spk["name"] in lb["name"]:
                return lb
        return loopbacks[0] if loopbacks else spk

    def _run(self):
        wait_startup()
        try:
            import pyaudiowpatch as pa
        except Exception as e:
            self.available, self.error = False, f"Audio nicht verfügbar: {e}"
            self._running = False
            return
        stream = None
        try:
            with PA_LOCK:
                p = pa.PyAudio()
        except Exception as e:
            self.error = f"Audio-Fehler: {e}"
            self._running = False
            return
        try:
            with PA_LOCK:
                spk = self._pick(p, pa)
            self.active_device = spk["name"].replace(" [Loopback]", "")
            rate = int(spk["defaultSampleRate"])
            ch = max(1, int(spk["maxInputChannels"]))
            n = 1024
            win = np.hanning(2048).astype(np.float32)
            freqs = np.fft.rfftfreq(2048, 1 / rate)
            edges = np.geomspace(30, 16000, self.BANDS + 1)
            idx = [np.where((freqs >= edges[i]) & (freqs < edges[i + 1]))[0] for i in range(self.BANDS)]
            buf = np.zeros(2048, np.float32)
            with PA_LOCK:
                stream = p.open(format=pa.paFloat32, channels=ch, rate=rate, input=True,
                                input_device_index=spk["index"], frames_per_buffer=n)
            self.error = ""
            while self._want and not self._restart:
                data = np.frombuffer(stream.read(n, exception_on_overflow=False), dtype=np.float32)
                mono = data.reshape(-1, ch).mean(axis=1)
                buf = np.concatenate([buf[len(mono):], mono])
                spec = np.abs(np.fft.rfft(buf * win))
                bands = np.array([spec[i].mean() if len(i) else 0 for i in idx], np.float32)
                bands = np.log1p(bands * 4)
                self._peak = max(self._peak * 0.995, float(bands.max()), 1e-3)
                gain = max(0.0, float(self.gain))
                norm = np.clip(np.clip(bands / self._peak, 0, 1) * gain, 0, 1)
                self.bands = np.nan_to_num(np.maximum(norm, self.bands * 0.82)).astype(np.float32)
                rms = float(np.sqrt(np.mean(mono ** 2))) if len(mono) else 0.0
                lvl = min(1.0, rms * 6 * gain)
                self.level = float(max(lvl, self.level * 0.85)) if np.isfinite(lvl) else 0.0
                bass = float(norm[:3].mean())
                self.bass = bass
                now = time.time()
                if bass > self._bass_avg * 1.35 + 0.08 and now - self._last_beat > 0.18:
                    self._last_beat = now
                    with self._lock:
                        self._beat_flag = True
                self._bass_avg = self._bass_avg * 0.92 + bass * 0.08
        except Exception as e:
            self.error = f"Audio-Fehler: {e}"
            log.warning(self.error)
            time.sleep(2)
        finally:
            try:
                with PA_LOCK:
                    if stream:
                        stream.close()
                    p.terminate()
            except Exception:
                pass
            self._running = False
            self.bands = np.zeros(self.BANDS, np.float32)
            self.level = self.bass = 0.0
            if self._restart and self._want:
                self.want(True)


class GpuSensor:
    """GPU load/temperature via NVIDIA NVML; reports a neutral, unavailable state everywhere else."""

    def __init__(self):
        self.available = False
        self.util = 0.0
        self.temp_c = None
        self.name = None
        self.source = "nicht verfügbar"
        threading.Thread(target=self._loop, daemon=True, name="gpu-sensor").start()

    def status(self):
        return {"available": self.available, "util": float(self.util), "temp_c": self.temp_c,
                "name": self.name, "source": self.source}

    def _loop(self):
        wait_startup(0.4)
        try:
            import pynvml
            pynvml.nvmlInit()
            h = pynvml.nvmlDeviceGetHandleByIndex(0)
            name = pynvml.nvmlDeviceGetName(h)
            self.name = name.decode() if isinstance(name, bytes) else str(name)
            self.source = "nvml"
        except Exception as e:
            self.source = "nicht verfügbar (keine NVIDIA-GPU/NVML)"
            log.info("GPU sensor unavailable: %s", e)
            return
        while True:
            try:
                u = float(pynvml.nvmlDeviceGetUtilizationRates(h).gpu)
                self.util = max(0.0, min(100.0, u))
                try:
                    t = float(pynvml.nvmlDeviceGetTemperature(h, pynvml.NVML_TEMPERATURE_GPU))
                    self.temp_c = t if t > 0 else None
                except Exception:
                    self.temp_c = None
                self.available = True
            except Exception as e:
                self.available, self.util, self.temp_c = False, 0.0, None
                log.debug("nvml read failed: %s", e)
            time.sleep(1.0)


def cover_colors(img_bytes, k=5):
    """Dominant, reasonably saturated colours of an album cover as #rrggbb strings."""
    from PIL import Image
    im = Image.open(io.BytesIO(img_bytes)).convert("RGB").resize((64, 64))
    q = im.quantize(colors=8, method=Image.Quantize.MEDIANCUT)
    pal = q.getpalette()[:24]
    counts = sorted(q.getcolors(), reverse=True)
    out = []
    for cnt, i in counts:
        r, g, b = pal[i * 3:i * 3 + 3]
        mx, mn = max(r, g, b), min(r, g, b)
        if mx < 40 or (mx - mn) < 25:  # skip near-black and grey tones
            continue
        out.append("#%02x%02x%02x" % (r, g, b))
        if len(out) >= k:
            break
    if not out and counts:  # monochrome cover: keep the dominant tone
        r, g, b = pal[counts[0][1] * 3:counts[0][1] * 3 + 3]
        out.append("#%02x%02x%02x" % (r, g, b))
    return out


class MediaSensor:
    """Now playing info (Windows System Media Transport Controls) including album-cover colours."""

    def __init__(self):
        self.available = False
        self.title = ""
        self.artist = ""
        self.status = "none"
        self.colors = []
        self._cover_key = None
        threading.Thread(target=self._loop, daemon=True, name="media-sensor").start()

    def state(self):
        return {"available": self.available, "title": self.title, "artist": self.artist,
                "status": self.status, "colors": list(self.colors)}

    def _loop(self):
        wait_startup(0.6)
        try:
            import asyncio
            from winrt.windows.media.control import \
                GlobalSystemMediaTransportControlsSessionManager as Manager
        except Exception as e:
            log.info("media sensor unavailable: %s", e)
            return
        loop = asyncio.new_event_loop()
        try:
            mgr = loop.run_until_complete(Manager.request_async())
            self.available = True
        except Exception as e:
            log.info("SMTC unavailable: %s", e)
            return
        while True:
            try:
                loop.run_until_complete(self._poll(mgr))
            except Exception as e:
                log.debug("media poll failed: %s", e)
                self.title, self.artist, self.status = "", "", "none"
            time.sleep(1.5)

    async def _poll(self, mgr):
        sess = mgr.get_current_session()
        if sess is None:
            self.title, self.artist, self.status, self.colors = "", "", "none", []
            color_mod.MEDIA_COLORS[:] = []
            self._cover_key = None
            return
        props = await sess.try_get_media_properties_async()
        info = sess.get_playback_info()
        st = {0: "closed", 1: "opened", 2: "changing", 3: "stopped", 4: "playing", 5: "paused"}
        self.status = st.get(int(info.playback_status), "unknown")
        self.title, self.artist = props.title or "", props.artist or ""
        key = (self.title, self.artist)
        if key != self._cover_key:
            self._cover_key = key
            cols = []
            try:
                if props.thumbnail is not None:
                    from winrt.windows.storage.streams import Buffer, InputStreamOptions
                    stream = await props.thumbnail.open_read_async()
                    size = int(stream.size)
                    buf = Buffer(size)
                    await stream.read_async(buf, size, InputStreamOptions.READ_AHEAD)
                    cols = cover_colors(bytes(buf))
            except Exception as e:
                log.debug("cover read failed: %s", e)
            self.colors = cols
            color_mod.MEDIA_COLORS[:] = cols
