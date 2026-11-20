# Reproducible Windows build of Prisma.
#
#   powershell -ExecutionPolicy Bypass -File build.ps1              # tests + PyInstaller + smoke test + zip
#   powershell -ExecutionPolicy Bypass -File build.ps1 -Installer   # additionally Inno Setup installer (needs ISCC.exe)
#   powershell -ExecutionPolicy Bypass -File build.ps1 -SkipTests
#
# Output: dist\Prisma\Prisma.exe, dist\Prisma-<version>-win64.zip, optional dist\Prisma-Setup-<version>.exe
param([switch]$Installer, [switch]$SkipTests)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

$py = Join-Path $root '.venv\Scripts\python.exe'
if (-not (Test-Path $py)) {
    Write-Host '==> Python-Umgebung (.venv) wird angelegt'
    python -m venv (Join-Path $root '.venv')
}
Write-Host '==> Abhaengigkeiten installieren'
& $py -m pip install -q --disable-pip-version-check -r requirements.txt
if ($LASTEXITCODE -ne 0) { throw 'pip install fehlgeschlagen' }

$version = (& $py -c "import sys; sys.path.insert(0, '.'); from core.version import VERSION; print(VERSION)").Trim()
Write-Host "==> Prisma $version"

if (-not $SkipTests) {
    Write-Host '==> Unit-Tests'
    & $py -m pytest tests/unit -q
    if ($LASTEXITCODE -ne 0) { throw 'Unit-Tests fehlgeschlagen' }
}

Write-Host '==> PyInstaller'
& $py -m PyInstaller --noconfirm --clean --distpath (Join-Path $root 'dist') --workpath (Join-Path $root 'build') packaging\prisma.spec
if ($LASTEXITCODE -ne 0) { throw 'PyInstaller fehlgeschlagen' }
$exe = Join-Path $root 'dist\Prisma\Prisma.exe'
if (-not (Test-Path $exe)) { throw "Build-Ergebnis fehlt: $exe" }

# ------------------------------------------------------------------ startup smoke test
Write-Host '==> Startup-Smoke-Test'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('prisma-smoke-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $tmp | Out-Null
$urlFile = Join-Path $tmp 'url.txt'
$env:PRISMA_HOME = $tmp
$proc = Start-Process -FilePath $exe -ArgumentList @('--web', '--port=0', "--url-file=$urlFile") -PassThru
try {
    $deadline = (Get-Date).AddSeconds(45)
    while (-not ((Test-Path $urlFile) -and (Get-Item $urlFile).Length -gt 0) -and (Get-Date) -lt $deadline -and -not $proc.HasExited) { Start-Sleep -Milliseconds 250 }
    if (-not (Test-Path $urlFile)) { throw 'Smoke-Test: Prisma.exe hat innerhalb von 45 s keine UI-URL geliefert' }
    Add-Type -AssemblyName System.Web
    $url = (Get-Content $urlFile -Raw).Trim()
    $uri = [Uri]$url
    $token = [Web.HttpUtility]::ParseQueryString($uri.Query)['token']
    $base = "http://127.0.0.1:$($uri.Port)"
    $state = Invoke-RestMethod -Method Post -Uri "$base/api/state" -Headers @{ 'X-Prisma-Token' = $token } -Body '[]' -ContentType 'application/json'
    if (-not $state.ok) { throw 'Smoke-Test: /api/state lieferte ok=false' }
    $devs = @($state.result.devices).Count
    if ($devs -lt 5) { throw "Smoke-Test: nur $devs Geraete (Demo-Rig erwartet)" }
    if (-not $state.result.ws_port) { throw 'Smoke-Test: kein WebSocket-Port' }
    $page = Invoke-WebRequest -UseBasicParsing -Uri "$base/"
    if ($page.StatusCode -ne 200 -or $page.Content -notmatch 'app\.js') { throw 'Smoke-Test: UI-Seite nicht ausgeliefert' }
    $frame = Invoke-RestMethod -Method Post -Uri "$base/api/frame" -Headers @{ 'X-Prisma-Token' = $token } -Body '[]' -ContentType 'application/json'
    Write-Host ("    OK: Version {0}, {1} Geraete, {2} FPS, WS-Port {3}" -f $state.result.version, $devs, $frame.result.fps, $state.result.ws_port)
}
finally {
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force }
    Remove-Item Env:\PRISMA_HOME -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

# ------------------------------------------------------------------ archives / installer
$zip = Join-Path $root "dist\Prisma-$version-win64.zip"
if (Test-Path $zip) { Remove-Item $zip }
Compress-Archive -Path (Join-Path $root 'dist\Prisma\*') -DestinationPath $zip
Write-Host "==> ZIP: $zip"

if ($Installer) {
    $iscc = @(
        (Get-Command iscc.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source),
        "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if (-not $iscc) { throw 'Inno Setup 6 (ISCC.exe) nicht gefunden – https://jrsoftware.org/isinfo.php' }
    & $iscc "/DAppVersion=$version" "/DSourceDir=$(Join-Path $root 'dist\Prisma')" "/O$(Join-Path $root 'dist')" packaging\prisma.iss
    if ($LASTEXITCODE -ne 0) { throw 'Inno Setup fehlgeschlagen' }
    Write-Host "==> Installer: dist\Prisma-Setup-$version.exe"
}
Write-Host 'Fertig.'
