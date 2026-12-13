# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the bundled `openworker-server` (desktop sidecar).

One-DIR bundle (exe + `_internal/` support folder) shipped via Tauri's `resources` slot.
It used to be a onefile binary in the externalBin slot, but onefile self-extracts its whole
archive to a temp dir on EVERY launch — 6-7s of "Starting coworker…" splash (measured; the
actual Python import is ~0.5s). The wrinkles handled here:
  - aisuite is a regular pip dependency (git-pinned in pyproject.toml); collect coworker +
    aisuite submodules from the venv.
  - uvicorn loads its protocol/lifespan impls dynamically → collect_all.
  - certifi's CA bundle must ship for TLS (OpenAI, web search, Telegram/Slack).
  - messaging extras (slack_bolt, telegram) are optional; collected if importable.

Cross-platform: paths are derived from this spec's own location (SPECPATH), never hardcoded,
so the same spec builds native binaries on macOS, Windows, and Linux. On Windows PyInstaller
appends `.exe` to `name`. The binary is built as a normal console app on every OS — a windowed
(console=False) build leaves sys.stdout/stderr as None, which breaks uvicorn's startup logging
and hangs the server. To avoid a console window flashing in the desktop app, the Tauri shell
spawns this sidecar with the Windows CREATE_NO_WINDOW flag (see src-tauri/src/lib.rs), which
hides the window while keeping stdio intact.
"""

import json
import os
import sys

from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

# SPECPATH is injected by PyInstaller and points at this file's directory
# (<repo>/packaging). Derive everything else from it — no hardcoded paths.
PACKAGING = SPECPATH
ROOT = os.path.dirname(PACKAGING)

IS_WINDOWS = sys.platform == "win32"

# Experimental (use-at-your-own-risk) connectors are excluded from official builds: the code
# is stripped, not just disabled. Self-builders opt in with COWORKER_EXPERIMENTAL=1; the
# loader in coworker/connectors/descriptors.py treats the missing package as a no-op.
INCLUDE_EXPERIMENTAL = os.environ.get("COWORKER_EXPERIMENTAL") == "1"

hiddenimports = []
datas = []
binaries = []

# Public native client registrations only. Google names a Desktop app field
# "client_secret", but installed clients cannot keep it confidential. Never
# bundle a web client secret, Slack signing secret or a user's credentials.
desktop_clients = {
    name: os.environ[name].strip()
    for name in (
        "MIMIWORK_SLACK_CLIENT_ID",
        "MIMIWORK_GOOGLE_CLIENT_ID",
        "MIMIWORK_GOOGLE_CLIENT_SECRET",
    )
    if os.environ.get(name, "").strip()
}
if desktop_clients:
    config_path = os.path.join(workpath, "desktop_oauth.json")
    with open(config_path, "w", encoding="utf-8") as config:
        json.dump(desktop_clients, config)
    datas.append((config_path, "coworker/connectors"))

# Playwright's own async_api hook collects the JavaScript package. Classify
# node as an executable too, so the one-directory bundle retains execute bits.
from importlib.util import find_spec

driver = os.path.join(os.path.dirname(find_spec("playwright").origin), "driver")
binaries += [(os.path.join(driver, "node.exe" if IS_WINDOWS else "node"), "playwright/driver")]
hiddenimports += ["playwright.async_api", "PIL.ImageGrab"]
if sys.platform == "darwin":
    # PyInstaller only warns about missing hidden imports. An older local
    # build environment would otherwise ship unusable Google connections.
    if find_spec("Security") is None:
        raise RuntimeError("Install pyobjc-framework-Security in the build environment.")
    hiddenimports += ["AppKit", "Quartz", "Security"]

for pkg in ("coworker", "aisuite", "mcp", "ddgs", "croniter", "docstring_parser"):
    hiddenimports += collect_submodules(pkg)

# coworker's package DATA — `personas/builtin/*.md` (declared in pyproject's package-data).
# collect_submodules only walks importable modules, so without this the markdown-backed
# personas are absent from the bundle and the desktop app silently ships with only the three
# builder-backed surfaces: PersonaRegistry finds no manifests and every `id` in that folder
# resolves as "unknown persona". Verified against a frozen build, 2026-08-19.
datas += collect_data_files("coworker", includes=["**/*.md"])
# kb/knowledge_base.jsonl — Mimi's offline research-methods knowledge base (kb_search).
datas += collect_data_files("coworker", includes=["**/*.jsonl"])
# skills/builtin/** — bundled skills (theory building, consumer paper writing, academic
# writing, business communication, slide design) seeded into the user's skills dir on
# first run. Includes non-.md resources (css/js/json in the slide template pack).
# skills/store_index.json.gz — the community skill store's search index (~7,200 entries).
datas += collect_data_files(
    "coworker", includes=["skills/builtin/**/*", "skills/*.json.gz", "skills/*.json"]
)
# blueprints/*.mimiflow.json — bundled starter automations (Automations ▸ starter blueprints).
datas += collect_data_files("coworker", includes=["blueprints/*.json"])
# apps/starters/*.mimiapp.html — the Apps template gallery and the pre-installed Radio app.
# Never listed before, so every shipped build had an empty gallery (caught 2026-09-17 when
# the Radio app did not appear in v0.6.17).
datas += collect_data_files("coworker", includes=["apps/starters/*.mimiapp.html"])

if not INCLUDE_EXPERIMENTAL:
    hiddenimports = [
        m for m in hiddenimports if not m.startswith("coworker.connectors.experimental")
    ]

# `pypdf`/`pypdfium2` are lazy-imported (pdf_support.py) — and pypdfium2
# carries the libpdfium binary, which collect_all is what actually stages.
for pkg in ("uvicorn", "certifi", "anyio", "pypdf", "pypdfium2"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

# Windows has no system tz database; tzdata ships the zoneinfo files the scheduler needs.
if IS_WINDOWS:
    try:
        d, b, h = collect_all("tzdata")
        datas += d
        binaries += b
        hiddenimports += h
    except Exception:
        pass

# [bedrock] extra — boto3 is lazy-imported (bedrock_provider.py) so static analysis
# misses it, and botocore's service-model JSON data dir only ships via collect_all.
for pkg in ("boto3", "botocore"):
    try:
        d, b, h = collect_all(pkg)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception:
        pass

for pkg in ("slack_bolt", "telegram"):  # [messaging] extra — optional
    try:
        hiddenimports += collect_submodules(pkg)
    except Exception:
        pass

# [knowledge] extras — Office deliverables, image editing, and the analysis kernel.
# All of these are lazy-imported behind `_common.require()` so PyInstaller's static analysis
# never sees them; without collect_all they are absent from the bundle and every Office /
# analysis tool fails at runtime with "not installed" on an app the user cannot pip into.
#
# They are also DATA-heavy, which is why collect_all rather than collect_submodules:
#   docx/pptx  ship the default .docx/.pptx templates they build new documents from
#   matplotlib ships its font cache and mpl-data (styles, and the DejaVu fonts)
#   pyreadstat carries the compiled ReadStat library that parses .sav/.dta
#   scipy      loads its extension modules dynamically
#   statsmodels lazy-loads its formula API (patsy) and compiled smoothers
# `six` is required by python-pptx at runtime and is easy to miss.
for pkg in (
    "docx",
    "openpyxl",
    "pptx",
    "PIL",
    "pandas",
    "numpy",
    "matplotlib",
    "pyreadstat",
    "scipy",
    "statsmodels",
    "pdfplumber",
    "six",
):
    try:
        d, b, h = collect_all(pkg)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception:
        pass

a = Analysis(
    [os.path.join(PACKAGING, "server_entry.py")],
    pathex=[ROOT],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    runtime_hooks=[],
    # matplotlib and PIL used to be excluded (nothing needed them, and they are large). The
    # knowledge-work toolset needs both — matplotlib renders analysis charts, PIL backs every
    # image tool — so they are bundled now. Only GUI toolkits stay excluded: they would pull
    # Qt/Tk into a headless sidecar for nothing. matplotlib is forced to the Agg backend at
    # kernel start (see tools/analysis/kernel.py), so it never looks for one.
    excludes=["tkinter", "PyQt5", "PyQt6", "PySide2", "PySide6"]
    + ([] if INCLUDE_EXPERIMENTAL else ["coworker.connectors.experimental"]),
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="openworker-server",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    # Console on every OS: a windowed build nulls stdout/stderr and hangs uvicorn. The Tauri
    # shell hides the window on Windows via CREATE_NO_WINDOW when spawning the sidecar.
    console=True,
    # target_arch left unset → PyInstaller builds for the host architecture.
)
# Onedir: dist/openworker-server/{openworker-server[.exe], _internal/}. The build scripts stage
# this whole folder into src-tauri/binaries/sidecar/ for Tauri's `resources` bundling.
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="openworker-server",
)
