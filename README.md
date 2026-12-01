# Prisma – RGB Studio

Eine Windows-App, die **alle RGB-Geräte in einer Oberfläche** steuert: Gehäuse- und AIO-Lüfter am Mainboard,
Arbeitsspeicher, Tastatur, Maus und Zubehör über [OpenRGB](https://openrgb.org) – und zusätzlich
**Netzwerk-Lichter** (WLED, Philips Hue, Yeelight, Govee). Prisma bringt eine eigene Effekt-Engine,
Szenen, ein Studio mit 2D-Canvas und Automatik mit.

> Dieser Fork (2.x) basiert auf [tn082k6/prisma-rgb](https://github.com/tn082k6/prisma-rgb) 1.1.1.
> `state.json` aus 1.1.1 wird unverändert weiterverwendet.

![Prisma: Szenen mit Live-Vorschau aller Geräte](docs/img/szenen.png)

## Funktionen

- **37 Szenen** in sechs Kategorien – ein Klick, weiche Überblendung
- **38 Effekte**: die 35 Effekte aus 1.1.1 plus *Per-LED Malen*, *Ambilight* und *Now Playing*
- **Studio**
  - Ebenen mit **Mischmodus** (Normal, Addieren, Negativ multiplizieren, Multiplizieren, Alpha) und **Deckkraft**
  - Ebenen per **Drag & Drop** umsortieren, **Rückgängig/Wiederholen** pro Szene (Strg+Z / Strg+Y)
  - **2D-Canvas**: Geräte frei anordnen, skalieren und drehen; Effekte können horizontal, vertikal,
    diagonal oder radial über den Raum laufen, durchgehende Ketten folgen der Anordnung
  - **Matrix-Geräte** (Tastaturen) mit echtem Zeilen×Spalten-Raster inkl. Lücken
  - **Per-LED Malen** mit Pinsel, Radierer und Füllen
  - **Live-Audio-Visualizer** mit Auswahl des Audiogeräts (WASAPI-Loopback, 16 Bänder, Beat-Erkennung)
- **Ambilight**: Bildschirmaufnahme per DXGI Desktop Duplication (`dxcam`, Fallback `mss`) mit bis zu
  240 FPS, Modi *Bildrand* und *Ganzes Bild*, Schwarze-Balken-Erkennung, Glättung. Fällt die Aufnahme aus
  (z. B. UAC-Dialog, Sperrbildschirm), wird pausiert statt abgestürzt.
- **Sensoren**: CPU/RAM, GPU-Last und -Temperatur (NVIDIA NVML, sonst neutral „nicht verfügbar“),
  Now Playing aus den Windows-Mediensteuerungen inkl. Cover-Farben als Palette `media`
- **Automatik**: Zeitplan, Szenen pro Spiel/App (Vordergrund-Prozess), Verhalten bei Sperrbildschirm
  und Leerlauf (aus, dimmen, Szene), **globale Tastenkürzel** (z. B. Strg+Alt+F9)
- **Netzwerk-Geräte**: WLED (UDP DRGB/DNRGB oder DDP), Philips Hue (lokale REST-API, Kopplung per
  Link-Taste und Lampenauswahl in der App, max. 10 Hz), Yeelight (LAN, 1 Hz Farb-Updates), Govee LAN
  (max. 25 Hz); Suche im Netzwerk, Max-FPS pro Gerät
- **Live-Vorschau per WebSocket**: Hintergrund und Vorschau der Oberfläche leuchten dezent in den aktuellen
  LED-Farben; Infobereich-Symbol, Autostart, automatische Updates (nur Quellinstallation)

## Screenshots

| Studio | Geräte | Automatik |
|---|---|---|
| ![Studio: Ebenen, 2D-Canvas und Effekte](docs/img/studio.png) | ![Geräte: Demo-Hardware und Netzwerk-Geräte](docs/img/geraete.png) | ![Automatik: Sperrbildschirm, Leerlauf, Spiele und Tastenkürzel](docs/img/automatik.png) |

Aufgenommen im Demo-Modus (ohne echte Hardware); `node docs/screenshots.js` erzeugt die Bilder neu.

## Installation

### Fertiger Build (empfohlen)

`Prisma-Setup-<version>.exe` (Inno Setup) oder `Prisma-<version>-win64.zip` entpacken und `Prisma.exe` starten.
Zusätzlich wird [OpenRGB](https://openrgb.org/releases.html) für PC-Hardware benötigt; Netzwerk-Lichter
funktionieren auch ohne OpenRGB. In Prisma unter **Einstellungen** den Pfad zu `OpenRGB.exe` setzen.
Für RAM- und Mainboard-RGB muss OpenRGB mit Adminrechten laufen.

### Aus dem Quellcode

Voraussetzungen: Windows 10/11, Python 3.12+ (getestet mit 3.14)

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

Das Skript kopiert Prisma nach `%USERPROFILE%\.prisma\app`, richtet eine Python-Umgebung ein und legt
Verknüpfungen im Startmenü und auf dem Desktop an.

## Selbst bauen

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1              # Unit-Tests, PyInstaller, Smoke-Test, ZIP
powershell -ExecutionPolicy Bypass -File build.ps1 -Installer   # zusätzlich Installer (Inno Setup 6 nötig)
```

Der Smoke-Test startet `dist\Prisma\Prisma.exe --web` in einem leeren Datenordner und prüft API,
Demo-Geräte, WebSocket-Port und die ausgelieferte Oberfläche.

## Tests

```powershell
.venv\Scripts\python.exe -m pytest tests/unit
npm install; npx playwright install chromium
npx playwright test
```

Die Playwright-Tests starten Prisma headless (`app.py --web --port=0`) mit eigenem `PRISMA_HOME` und
simulieren WLED, Hue, Yeelight und Govee mit lokalen Mock-Servern (`tests/e2e/helpers/mock-lan.js`).

## Aufbau

| Pfad | Inhalt |
|---|---|
| `app.py` | Start, Fenster (pywebview), Infobereich; `--web` für Browser/Tests |
| `core/effects.py` | Effekt-Bibliothek |
| `core/engine.py` | Render-Schleife, Ebenen → Zonen, 2D-Geometrie, Mischmodi, Nachbearbeitung |
| `core/devices.py` | OpenRGB-Anbindung, Demo-Geräte, Einbindung der Netzwerk-Backends |
| `core/backends/` | WLED, Hue, Yeelight, Govee, Netzwerksuche |
| `core/ambilight.py` | Bildschirmaufnahme und LED-Zuordnung |
| `core/automation.py` | App-Regeln, Sperre/Leerlauf, globale Tastenkürzel |
| `core/sensors.py` | System, Audio, GPU, Now Playing |
| `core/store.py` | Einstellungen, Szenen, Zeitplan (`~/.prisma/state.json`, abwärtskompatibel) |
| `core/api.py` | HTTP-API (Token-geschützt) und WebSocket-Livestream |
| `core/updater.py` | Selbst-Update über GitHub-Releases (nicht im PyInstaller-Build) |
| `ui/` | Oberfläche (HTML/CSS/JS) |
| `packaging/` | PyInstaller-Spec und Inno-Setup-Skript |
| `docs/` | Screenshots für dieses README und das Skript, das sie erzeugt |

Datenordner: `%USERPROFILE%\.prisma` (überschreibbar mit der Umgebungsvariable `PRISMA_HOME`).

## Neue Version veröffentlichen

1. `VERSION` in `core/version.py` erhöhen
2. `build.ps1 -Installer` ausführen
3. Committen, pushen und ein Release mit Tag `vX.Y.Z` anlegen (Quellinstallationen aktualisieren sich selbst)
