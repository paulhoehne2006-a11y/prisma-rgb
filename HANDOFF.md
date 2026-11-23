# Übergabe – Stand Prisma 2.0 (WIP)

Arbeitsstand zum Weitermachen auf einem anderen Rechner. Auftrag und Regeln stehen in `CLAUDE_PROMPT.md`
(liegt nicht im Repo – bei Bedarf separat mitnehmen).

## Einrichten auf dem neuen PC

```powershell
git clone https://github.com/paulhoehne2006-a11y/prisma-rgb.git
cd prisma-rgb
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
npm install
npx playwright install chromium
```

Prüfen:

```powershell
.venv\Scripts\python.exe -m pytest tests/unit      # erwartet: 65 passed
cmd /c "npx playwright test"                       # 104 Tests, ca. 6 min (workers: 2)
```

## Was fertig ist

Alle sechs Meilensteine sind implementiert:

- 2D-Canvas und Mischmodi
- Ambilight
- Automatik und Sensoren
- LAN-Backends: WLED, Hue (REST), Yeelight und Govee
- Studio-UI
- Packaging-Skripte: `build.ps1`, `packaging/` (PyInstaller + Inno Setup 6)

Commits (Stand lokal auf `main`, noch nicht gepusht nach `bc82a21`): `11edf77` (Grundstock), `aaffecc`, `ec135bc`, `271af6b`, `bc82a21` (upstream/origin Stand), `e0e5ce3` (E2E-Stabilität) und `c06cb1e` (Yeelight/OpenRGB/Startup/Audio-Save).

## Teststand & Verifikation

- **Unit-Tests:** `65/65` bestanden (`.venv\Scripts\python.exe -m pytest tests/unit`, inkl. 5 neuer Tests in `tests/unit/test_yeelight_jump.py`).
- **Playwright E2E (Volllauf auf Stand `c06cb1e`):** `104/104` bestanden in `6.2m` (`cmd /c "npx playwright test"`, `workers: 2`, `retries: 0`).
- **Wiederholung `F7-T2-04` (LED-Assistent):** `8/8` bestanden (`--repeat-each=8 --trace=retain-on-failure`), zusätzlich in den zwei vollständigen E2E-Läufen bestanden (`10/10` ohne Fehler).
- **Build & Packaging:**
  - `powershell -ExecutionPolicy Bypass -File build.ps1` erfolgreich -> `dist\Prisma\Prisma.exe` (9,1 MB), `dist\Prisma-2.0.0-win64.zip` (34,0 MB), integrierter Smoke-Test bestanden.
  - Eigenständiger Test der gebauten `Prisma.exe`:
    - `--web --port=0 --url-file=...`: `POST /api/state` (`version == "2.0.0"`, 5 Demo-Geräte, `ws_port > 0`, `update.frozen == True`), WebSocket-Stream (`>= 2` Frames mit `fps > 0` und gültigen Device-Hex-Strings), `prisma.log` ohne `Traceback`/`ERROR`.
    - `--minimized`: lief 4 s stabil ohne vorzeitigen Exit und ohne `Traceback`/`ERROR` in `prisma.log`.
  - `powershell -ExecutionPolicy Bypass -File build.ps1 -Installer -SkipTests` mit Inno Setup 6 erfolgreich -> `dist\Prisma-Setup-2.0.0.exe` (26,1 MB).

## Behobene Ursachen vs. Weiterhin nur vermutet

### Belegt und behoben (nicht abschwächend, Tests unverändert)

- PortAudio-Init in zwei Threads gleichzeitig führte zu einem nativen Absturz des ganzen Prozesses (`PA_LOCK` in `core/sensors.py`).
- Das Studio setzte extern gewechselte Szenen zurück (API, Hotkeys, Automatik) und UI-Einstellungen überschrieben Änderungen von außen (`saveAuto` / geänderte Felder).
- Die Audiogeräteliste in der UI hatte keine Aktualisierungs-Erkennung (`adv`-Versionierung im Frame).
- Schreibende HTTP-API-Aufrufe warten auf den nächsten gerenderten LAN-Frame (`RENDER_MUTATIONS` / `_await_frame`, max. 250 ms; UI nutzt `X-Prisma-Sync: 0`).
- **Yeelight Token-Bucket & Crossfade (`c06cb1e`):** `Engine.set_scene` markiert erst den tatsächlich neu gerenderten Frame mit `Backend.arm_scene_jump(True)` und unterdrückt bei `transition_ms <= 0` Restüberblendungen sowie bei `now < fade_start` negative Hermite-Extrapolation (`k = max(0.0, ...)`). `YeelightDriver` aktualisiert `self._prev` pro Frame weiter, damit langsame Animationen nicht als Drift den Burst (5.0) aufbrauchen, und behält `_scene_jump` bei Defer bis zum Senden.
- **OpenRGB-Monkey-Patch (`c06cb1e`):** `_patch_openrgb()` läuft nicht mehr beim Import von `core/devices.py` (~520 ms Verzögerung), sondern idempotent in `Backend._try_connect()`.
- **Audio-Geräteauswahl vor Neustart (`c06cb1e`):** `Api.set_audio_device` speichert sofort mit `self.store.save(now=True)`, damit der 0,6-s-Debounce-Timer unter Last beim Beenden (`SIGTERM`) nicht verloren geht (`E2E-F3-T1-02`).
- **Startup-Reihenfolge (`c06cb1e`):** `app.py` startet `engine.start()` erst nach `serve()`, `serve_ws()` und UI-URL-Log und unmittelbar vor `sensors.startup_done.set()`.
- **E2E-Ausführung (`e0e5ce3`):** `playwright.config.js` nutzt `workers: 2` gegen CPU-Sättigung auf 4-Kern-Laptops beim Parallelstart; `resolvePython()` in `tests/e2e/helpers/prisma.js` prüft `.venv\Lib\site-packages\{numpy,psutil}` direkt, cached das Ergebnis und weicht bei langsamen Timeouts nicht auf ein System-Python ohne `psutil` aus.

### Weiterhin nur vermutet / nicht reproduziert

- **Einmaliger Vorlauf-Fehler `F7-T2-04` (ohne Fehlertext in alter Notiz):** In 8/8 Wiederholungen und zwei Vollläufen nicht reproduziert; **Ursache weiter ungeklärt**.
- **Frühere `/api/conflicts`-500 & 15-s-Starthänger (Vorstand vor `bc82a21`):** Kein alter Traceback gesichert; nach Top-Level-Import von `psutil` und `startup_done` nicht mehr aufgetreten.
- **Einmaliges 30-s-Timeout bei `BL-03`/`BL-04` im vorletzten Voll-Lauf (`task-495`):** Beim Kaltstart der ersten beiden Chromium-Tests dauerten Tab-Klicks 5–10 s (vermutlich CPU-/Chromium-Anlaufspitze), während die übrigen 100 Tests im selben Lauf bestanden und `BL-03`/`BL-04` isoliert (2× `4/4`) sowie im darauffolgenden Voll-Lauf (`104/104`) sauber durchliefen.

## Geänderte Specs (nur echte Spec-Fehler)

- `tier3_combinations.spec.js`: `require('path')` fehlte.
- `f5_backends.spec.js` (WLED UDP): Test liest jetzt das neueste statt des ersten passenden Pakets.
- `f1_canvas_blend_matrix.spec.js` (T1-06): Warten auf „Live“-Status nach Reload vor Server-Stopp.

## Offen

1. **Hue Entertainment (DTLS)** fehlt weiterhin (Hue läuft nur über REST/CLIP).
2. **Echte Hardware & Setup-Ausführung ungetestet:** Keine Tests mit physischen OpenRGB-/WLED-/Hue-/Yeelight-/Govee-Geräten; `Prisma-Setup-2.0.0.exe` wurde gebaut, aber nicht interaktiv installiert.
3. **Abschlussbericht & Regeln:**
   - (a) selbst geprüft: Unit-Tests (65/65), E2E (104/104, `F7-T2-04` 8/8), `build.ps1` + `Prisma.exe` (`--web` HTTP/WebSocket + `--minimized` Log/Laufzeit), `build.ps1 -Installer -SkipTests`.
   - (b) nur mit Mocks/Testdaten: WLED, Hue REST, Yeelight und Govee über lokale Mock-Server; Audio-/GPU-/Media-/Ambilight-Fallbacks und Demo-Rig.
   - (c) nicht geprüft: echte RGB-/LAN-Hardware, echte Hue-/WLED-Geräte, Hue Entertainment (DTLS), reale Installer-Installation.
   - Lokale Commits (`e0e5ce3`, `c06cb1e` und dieser Commit) sind noch nicht gepusht — vor `git push` oder Release rückfragen.
