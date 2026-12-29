#!/usr/bin/env node
// Packages a zero-dependency portable native patch kit for official T3 Code
// into dist/t3-translate-bridge-native/ (works on Windows, WSL, macOS, Linux).

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, "dist", "t3-translate-bridge-native");
const outNativeDir = path.join(outDir, "native");

const INSTALL_CMD = `@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

echo [t3-translate-bridge] Preparing native patch for official T3 Code...
set "T3PROC=T3 Code (Beta).exe"
set "T3EXE=%LOCALAPPDATA%\\Programs\\t3code\\T3 Code (Beta).exe"
set "ASAR=%LOCALAPPDATA%\\Programs\\t3code\\resources\\app.asar"
set "STAGED=%ASAR%.t3tb-staged"

if not exist "!ASAR!" (
  echo [ERROR] T3 Code app.asar not found at: !ASAR!
  pause
  exit /b 1
)

tasklist /FI "IMAGENAME eq !T3PROC!" 2>nul | find /I "!T3PROC!" >nul
if !errorlevel!==0 (
  echo [INFO] T3 Code is currently running. Closing process tree to apply the patch...
  taskkill /IM "!T3PROC!" /T /F >nul 2>&1
  timeout /t 2 /nobreak >nul
)

set "DONE=0"
set "FRESH_STAGED=0"
set "NODE_BIN="
set "USE_ELECTRON_NODE=0"
where node >nul 2>&1
if !errorlevel!==0 (
  set "NODE_BIN=node"
) else (
  if exist "!T3EXE!" (
    echo [INFO] System Node.js not found; using T3 Code built-in Node runtime...
    set "NODE_BIN=!T3EXE!"
    set "USE_ELECTRON_NODE=1"
  )
)

if not defined NODE_BIN (
  echo [ERROR] Neither Node.js nor T3 Code executable was found.
  pause
  exit /b 1
)

rem Clear any pre-existing stale staged file so we NEVER accidentally overwrite a newer T3 release with an older staged archive
if exist "!STAGED!" del /F /Q "!STAGED!" >nul 2>&1

if "!USE_ELECTRON_NODE!"=="1" (
  set "ELECTRON_RUN_AS_NODE=1"
  "!NODE_BIN!" "%~dp0patch-t3code.mjs" install --asar "!ASAR!" --stage-only --backup
  set "RC=!errorlevel!"
  set "ELECTRON_RUN_AS_NODE="
  if "!RC!"=="0" if exist "!STAGED!" (
    set "FRESH_STAGED=1"
    for /L %%i in (1,1,5) do (
      if "!DONE!"=="0" (
        move /Y "!STAGED!" "!ASAR!" >nul 2>&1
        if !errorlevel!==0 (
          set "DONE=1"
        ) else (
          timeout /t 1 /nobreak >nul
        )
      )
    )
  )
) else (
  for /L %%i in (1,1,5) do (
    if "!DONE!"=="0" (
      "!NODE_BIN!" "%~dp0patch-t3code.mjs" install --asar "!ASAR!"
      set "RC=!errorlevel!"
      if "!RC!"=="0" (
        set "DONE=1"
      ) else if "!RC!"=="2" (
        set "FRESH_STAGED=1"
        timeout /t 1 /nobreak >nul
      ) else (
        rem Fatal patcher error: do not retry or apply any stale staged file
        goto :patch_failed
      )
    )
  )
  if "!DONE!"=="0" if "!FRESH_STAGED!"=="1" if exist "!STAGED!" (
    echo [INFO] Retrying atomic replacement with freshly staged app.asar...
    for /L %%i in (1,1,5) do (
      if "!DONE!"=="0" (
        move /Y "!STAGED!" "!ASAR!" >nul 2>&1
        if !errorlevel!==0 (
          set "DONE=1"
        ) else (
          timeout /t 1 /nobreak >nul
        )
      )
    )
  )
)

:patch_failed
if "!DONE!"=="0" (
  if exist "!STAGED!" del /F /Q "!STAGED!" >nul 2>&1
  echo [ERROR] Patch failed. Make sure T3 Code is completely closed and try again.
  pause
  exit /b 1
)

if exist "!STAGED!" del /F /Q "!STAGED!" >nul 2>&1

echo [OK] Native integration installed. Launching T3 Code...
if exist "!T3EXE!" start "" "!T3EXE!"
timeout /t 2 /nobreak >nul
endlocal
`;

const UNINSTALL_CMD = `@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

set "T3PROC=T3 Code (Beta).exe"
set "T3EXE=%LOCALAPPDATA%\\Programs\\t3code\\T3 Code (Beta).exe"
set "ASAR=%LOCALAPPDATA%\\Programs\\t3code\\resources\\app.asar"
set "UNPATCH_STAGED=%ASAR%.t3tb-unpatch-staged"

if not exist "!ASAR!" (
  echo [ERROR] T3 Code app.asar not found at: !ASAR!
  pause
  exit /b 1
)

tasklist /FI "IMAGENAME eq !T3PROC!" 2>nul | find /I "!T3PROC!" >nul
if !errorlevel!==0 (
  echo [INFO] Closing T3 Code process tree to uninstall patch...
  taskkill /IM "!T3PROC!" /T /F >nul 2>&1
  timeout /t 2 /nobreak >nul
)

set "DONE=0"
set "NODE_BIN="
set "USE_ELECTRON_NODE=0"
where node >nul 2>&1
if !errorlevel!==0 (
  set "NODE_BIN=node"
) else (
  if exist "!T3EXE!" (
    echo [INFO] System Node.js not found; using T3 Code built-in Node runtime...
    set "NODE_BIN=!T3EXE!"
    set "USE_ELECTRON_NODE=1"
  )
)

if not defined NODE_BIN (
  echo [ERROR] Neither Node.js nor T3 Code executable was found.
  pause
  exit /b 1
)

if exist "!UNPATCH_STAGED!" del /F /Q "!UNPATCH_STAGED!" >nul 2>&1

if "!USE_ELECTRON_NODE!"=="1" (
  set "ELECTRON_RUN_AS_NODE=1"
  "!NODE_BIN!" "%~dp0patch-t3code.mjs" uninstall --asar "!ASAR!" --stage-only
  set "RC=!errorlevel!"
  set "ELECTRON_RUN_AS_NODE="
  if "!RC!"=="0" if exist "!UNPATCH_STAGED!" (
    for /L %%i in (1,1,5) do (
      if "!DONE!"=="0" (
        move /Y "!UNPATCH_STAGED!" "!ASAR!" >nul 2>&1
        if !errorlevel!==0 (
          set "DONE=1"
        ) else (
          timeout /t 1 /nobreak >nul
        )
      )
    )
  )
) else (
  for /L %%i in (1,1,5) do (
    if "!DONE!"=="0" (
      "!NODE_BIN!" "%~dp0patch-t3code.mjs" uninstall --asar "!ASAR!"
      set "RC=!errorlevel!"
      if "!RC!"=="0" (
        set "DONE=1"
      ) else if "!RC!"=="2" (
        timeout /t 1 /nobreak >nul
      ) else (
        goto :uninstall_failed
      )
    )
  )
)

:uninstall_failed
if exist "!UNPATCH_STAGED!" del /F /Q "!UNPATCH_STAGED!" >nul 2>&1
if "!DONE!"=="0" (
  echo [ERROR] Uninstall failed. Make sure T3 Code is completely closed and try again.
  pause
  exit /b 1
)
echo [OK] Patch cleanly removed from T3 Code. Existing patches preserved.
pause
endlocal
`;

const PORTABLE_README = `T3 Translate Bridge — Native Official T3 Code Patch Kit
=====================================================

Integrates bidirectional Chinese <-> English translation with built-in independent
provider/model management (plus optional one-click OMP import) directly into
official T3 Code (Beta). Zero t3code-extensions, zero external daemon.

Windows (1-click):
  Double-click install.cmd  (re-run after any T3 Code official update)
  Double-click uninstall.cmd to remove cleanly

CLI (Windows / WSL / macOS / Linux):
  node patch-t3code.mjs install [--asar <path/to/app.asar>]
  node patch-t3code.mjs status  [--asar <path/to/app.asar>]
  node patch-t3code.mjs uninstall [--asar <path/to/app.asar>]
`;

async function main() {
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outNativeDir, { recursive: true });

  await Promise.all([
    fs.copyFile(path.join(rootDir, "scripts", "patch-t3code.mjs"), path.join(outDir, "patch-t3code.mjs")),
    fs.copyFile(path.join(rootDir, "dist", "native", "main-hook.cjs"), path.join(outNativeDir, "main-hook.cjs")),
    fs.copyFile(path.join(rootDir, "dist", "native", "server.cjs"), path.join(outNativeDir, "server.cjs")),
    fs.copyFile(path.join(rootDir, "dist", "native", "renderer-bundle.js"), path.join(outNativeDir, "renderer-bundle.js")),
    fs.writeFile(path.join(outDir, "install.cmd"), INSTALL_CMD.replace(/\n/g, "\r\n"), "utf8"),
    fs.writeFile(path.join(outDir, "uninstall.cmd"), UNINSTALL_CMD.replace(/\n/g, "\r\n"), "utf8"),
    fs.writeFile(path.join(outDir, "README.txt"), PORTABLE_README, "utf8"),
  ]);

  console.log(`Packed portable native patch kit into ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
