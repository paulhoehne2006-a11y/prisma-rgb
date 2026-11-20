# -*- mode: python ; coding: utf-8 -*-
# PyInstaller spec for Prisma (one-folder build, no console window).
# Build with:  powershell -ExecutionPolicy Bypass -File build.ps1
import os
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

ROOT = os.path.abspath(os.path.join(SPECPATH, '..'))


def optional_submodules(pkg):
    try:
        return collect_submodules(pkg)
    except Exception:
        return []


hidden = [
    'pystray._win32',
    'webview.platforms.edgechromium',
    'webview.platforms.winforms',
    'websockets.sync.server',
    'pynvml',
    'pyaudiowpatch',
    'mss',
    'winrt.windows.media.control',
    'winrt.windows.storage.streams',
    'winrt.windows.foundation',
    'winrt.windows.foundation.collections',
]
hidden += collect_submodules('core')
hidden += optional_submodules('dxcam')
hidden += optional_submodules('openrgb')

datas = [(os.path.join(ROOT, 'ui'), 'ui')]
datas += collect_data_files('webview')

a = Analysis(
    [os.path.join(ROOT, 'app.py')],
    pathex=[ROOT],
    datas=datas,
    hiddenimports=hidden,
    excludes=['tkinter', 'pytest', 'matplotlib', 'IPython'],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='Prisma',
    console=False,
    icon=os.path.join(ROOT, 'ui', 'prisma.ico'),
)
coll = COLLECT(exe, a.binaries, a.datas, name='Prisma')
