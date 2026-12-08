# Prisma – RGB Studio

Windows-App für RGB-Geräte (OpenRGB, WLED, Hue, Yeelight, Govee). Python 3.12+, pywebview, UI in Vanilla HTML/CSS/JS. Fork von tn082k6/prisma-rgb; das Repo ist öffentlich.

## Befehle
- Unit-Tests: `.venv/Scripts/python.exe -m pytest tests/unit -q`
- E2E: `npm run test:e2e`
- Build: `powershell -ExecutionPolicy Bypass -File build.ps1`

## Anker
- Einstieg `app.py`; Render-Loop `core/engine.py`; Geräte-Backends `core/backends/`; HTTP/WS-API `core/api.py`.

## Fallen
- Echte Hardware, Hue-Bridge und Installer sind ohne Gerät ungeprüft. OpenRGB braucht Admin-Rechte.
- Vor jedem Commit prüfen, dass `CLAUDE_PROMPT.md` und `.impeccable/` nicht mit hineingeraten.
