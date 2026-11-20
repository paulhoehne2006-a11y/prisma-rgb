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
.venv\Scripts\python.exe -m pytest tests/unit      # erwartet: 60 passed
cmd /c "npx playwright test"                       # E2E, ca. 4 min
```

## Was fertig ist

Alle sechs Meilensteine sind implementiert:

- 2D-Canvas und Mischmodi
- Ambilight
- Automatik und Sensoren
- LAN-Backends: WLED, Hue (REST), Yeelight und Govee
- Studio-UI
- Packaging-Skripte: `build.ps1`, `packaging/`

Commits: `11edf77` (Grundstock), `aaffecc` und `ec135bc` (E2E-Fixes, Stabilität).

## Teststand

- Unit-Tests: 60/60 grün.
- E2E, letzter vollständiger Lauf: 102/104 grün. Danach wurden die Ursachen der beiden letzten Fehlschläge behoben:
  - Szene anlegen: Das Studio zeigte kurz noch die alte Szene.
  - Lüftervorschau: Zeichenfehler mit `NaN`-Farben.

  Der Abschlusslauf mit diesem Stand steht noch aus (siehe unten).
- Bekannt: Unter fremder CPU-Last (andere Programme) können einzelne Tests in Timeouts laufen. Dann einzeln
  wiederholen mit `npx playwright test <datei>:<zeile>`.

## Nachträglich behobene Ursachen

Diese Fehler wurden erst nach dem Grundstock gefunden. Die Tests wurden dafür nicht abgeschwächt.

- PortAudio-Init in zwei Threads gleichzeitig führte zu einem nativen Absturz des ganzen Prozesses. Jetzt verhindert die Sperre `PA_LOCK` in `core/sensors.py` das.
- Das Studio setzte extern gewechselte Szenen zurück. Das betraf API, Hotkeys und Automatik.
- Die Automatik-UI überschrieb Änderungen von außen. Jetzt sendet sie nur geänderte Felder, sofort und in Reihenfolge.
- Die Audiogeräteliste in der UI wurde nie aktualisiert. Sie hat jetzt eine Versionsnummer `adv` im Frame.
- Schwere Sensor-Initialisierung blockierte den Start. Sie startet jetzt erst nach `startup_done`.
- Yeelight hat ein neues Kontingent: Token-Bucket mit Burst 5 und 1 Befehl/s. Ein Szenenwechsel geht sofort raus, Animationen laufen mit 1 Hz.
- Schreibende HTTP-API-Aufrufe kehren erst zurück, wenn der neue Frame gerendert und an die LAN-Geräte gesendet ist (read-your-writes, max. 250 ms). Die eigene UI schickt `X-Prisma-Sync: 0` und verzichtet darauf.

## Geänderte Specs (nur echte Spec-Fehler)

- `tier3_combinations.spec.js`: `require('path')` fehlte.
- `f5_backends.spec.js` (WLED UDP): Der Test nahm das *erste* passende Paket. Das konnte noch von der vorherigen Szene stammen. Jetzt nimmt er das neueste passende Paket.
- `f1_canvas_blend_matrix.spec.js` (T1-06): Der Test wartete nach dem Neuladen der Seite nicht auf „Live“, bevor er den Server beendete. Ein abgebrochener WebSocket-Handshake wird vom Browser selbst als Konsolenfehler gemeldet.

## Offen

1. Die komplette E2E-Suite mit dem aktuellen Stand laufen lassen und eventuelle Rest-Fehler nach Ursache beheben.
2. `build.ps1` ausführen (PyInstaller-Build plus Start-Smoke-Test, bisher **nie gelaufen**), danach
   `build.ps1 -Installer`. Inno Setup 6 lag auf dem alten PC unter `%LOCALAPPDATA%\Programs\Inno Setup 6`.
3. Abschlussbericht in drei Kategorien:
   - (a) selbst geprüft
   - (b) nur mit Mocks oder Testdaten geprüft: WLED, Hue, Yeelight und Govee über Mock-Server, GPU-Fallback
   - (c) ungeprüft: echte Hardware, echte Hue- oder WLED-Geräte, Hue Entertainment (DTLS, nicht implementiert)
4. Regeln aus dem Auftrag:
   - Kein Push und kein Release ohne Rückfrage.
   - Commits mit der Identität `paulhoehne2006-a11y`, ohne Co-Authored-By.
