# Übergabe – Stand Prisma 2.0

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
.venv\Scripts\python.exe -m pytest tests/unit                    # erwartet: 74 passed
cmd /c "npx playwright test"                                     # 105 Tests, ca. 5 min (workers: 2)
powershell -ExecutionPolicy Bypass -File build.ps1 -Installer    # EXE, ZIP, Installer (Inno Setup 6)
node docs/screenshots.js                                         # README-Screenshots aus dem Demo-Modus
```

## Was fertig ist

Alle sechs Meilensteine aus `CLAUDE_PROMPT.md`: 2D-Canvas und Mischmodi, Ambilight, Automatik und Sensoren,
LAN-Backends (WLED, Hue über REST, Yeelight, Govee), Studio-UI, Packaging (`build.ps1`, `packaging/`).

Dazu kam im Dezember 2026 der Auftrag „richtig geil“ mit den Commits `7f3de40`, `d084a0d`, `47a474e` und `9cba050`:

- **UI-Feinschliff** (`ui/theme.css`, `ui/app.js`, `ui/icons.js`)
  - Hinweistexte: Ein Stil für alle. Vorher war `.hint` nur innerhalb von `.field` gestaltet, alle anderen
    Hinweise erschienen groß und weiß.
  - Panel-Titel: Icon und Titel stehen links, Aktionen rechts. Vorher schob `space-between` den Titel nach
    rechts. Das Ambilight-Icon in den Einstellungen hatte keine Größe und füllte die ganze Karte.
  - Sekundärtext erreicht ≥ 4,5:1 Kontrast (`--dim` #6b6b74 → #8b8b94).
  - Bedienung: Der Tastatur-Fokus ist sichtbar, Szenen-Kacheln lassen sich mit Tab, Enter und Leertaste
    bedienen. Bei `prefers-reduced-motion` laufen keine Animationen.
  - Gezeichnete Icons statt Textzeichen und Emoji: Griff, Chevrons, Lupe.
  - Szenen-Kopf: Er zeigt jetzt die Ebenenliste und eine Schnellwahl „Mehr aus …“ statt einer leeren Fläche.
    Der Favoriten-Stern sieht in Kopf und Kacheln gleich aus.
  - Formulare und Raster:
    - Das LAN-Formular ist beschriftet.
    - Die Automatik steht im Zwei-Spalten-Raster.
    - Der Deckkraft-Wert ragt nicht mehr aus der Studio-Karte.
  - Funktionale Beschriftungen sind mindestens 11 px groß; vorher waren sieben Stellen 10–10,5 px groß.
  - Design-Check (Impeccable-Hook): Die Meldungen `dark-glow` und `radial-halo` (der gewählte LED-Glow) sowie
    `pulsing-dot` (der Live-Punkt der Echtzeit-Vorschau) sind mit Begründung in `.impeccable/config.json`
    unterdrückt. Die Datei liegt lokal und ist nicht committet.
- **LED-Glow:** Hintergrund und Vorschau-Bühnen (von unten beleuchtet) nehmen die live gemessenen LED-Farben
  an, weich überblendet. Die aktive Szene wirft ihr Licht nach unten. Ist das Licht aus, ist auch der Glow aus.
- **Hue-Kopplung per Link-Taste**
  - `Api.hue_pair` und `Api.hue_lights` (in `core/backends/hue.py`); die UI zeigt einen 30-s-Countdown und
    danach die Lampenliste, schon angelegte Lampen sind als „bereits hinzugefügt“ markiert.
  - Gefundene Bridges werden ins Formular übernommen statt ungekoppelt angelegt.
  - Lehnt die Bridge Befehle ab („unauthorized user“), meldet der Treiber das jetzt als Fehler. Vorher zeigte er
    trotzdem „verbunden“.
- **FPS direkt nach dem Start:** Die Anzeige zeigte kurz etwa 280 000 FPS, weil das erste Bildintervall nur
  Mikrosekunden dauert. Jetzt ist der Wert auf die Ziel-Bildrate begrenzt (`tests/unit/test_engine_fps.py`).
- **README** mit Screenshots: `docs/img/`, erzeugt von `docs/screenshots.js`. Live-Sensortexte
  (Vordergrund-App, Now Playing) werden dabei durch neutrale Beispiele ersetzt.

## Teststand und Verifikation (1.12.2026)

- **Unit-Tests:** 74/74. Neu sind `test_hue_pairing.py` (7 Tests) und `test_engine_fps.py` (2 Tests).
- **E2E:** 105/105. Neu ist `E2E-F5-T2-07`: Hue-Kopplung in der UI gegen eine Mock-Bridge mit Link-Taste,
  Lampenauswahl und Datenfluss zur gewählten Lampe.
- **Build:** `build.ps1 -Installer` läuft durch: Unit-Tests, PyInstaller, Start-Smoke-Test, ZIP und Installer.
  - Ergebnisse: `dist\Prisma\Prisma.exe` (9,1 MB), `dist\Prisma-2.0.0-win64.zip` (34,0 MB),
    `dist\Prisma-Setup-2.0.0.exe` (26,1 MB).
  - Stichprobe mit der gebauten EXE (`--web`):
    - liefert die neue UI aus;
    - `hue_pair` antwortet bei unerreichbarer Bridge mit HTTP 400 und einer verständlichen Meldung;
    - Version 2.0.0, 5 Demo-Geräte, ca. 59 FPS;
    - `prisma.log` ohne Traceback.

## Weiterhin nur vermutet / nicht reproduziert

- `F7-T2-04` (LED-Assistent) ist einmal ohne Fehlertext fehlgeschlagen. Seitdem lief er in allen Volläufen und in
  8/8 Wiederholungen durch. **Ursache ungeklärt.**
- Frühere `/api/conflicts`-500 und Starthänger: Es wurde kein Traceback gesichert. Nach dem Top-Level-Import von
  `psutil` und `startup_done` traten sie nicht mehr auf.

## Offen

1. **Hue Entertainment (DTLS)** fehlt bewusst. Es bräuchte eine neue Abhängigkeit (z. B. `python-mbedtls`) und
   wäre nur gegen einen Mock testbar. Hue läuft über die REST-API mit max. 10 Updates/s.
2. **Ungeprüft:** echte Hardware (OpenRGB, WLED, Hue, Yeelight, Govee) und eine echte Hue-Bridge für die
   Kopplung. Der Installer wurde gebaut, aber nicht interaktiv installiert.
3. **Regeln:** Kein Push und kein Release ohne Rückfrage. Commits als `paulhoehne2006-a11y`, ohne Co-Authored-By.
