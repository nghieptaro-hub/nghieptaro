@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "APP_DIR=%cd%"
set "PATH=%APP_DIR%\tools\bin;C:\Program Files\nodejs;%LocalAppData%\Microsoft\WinGet\Links;%PATH%"

set "NODE_BIN=node"
if exist "C:\Program Files\nodejs\node.exe" set "NODE_BIN=C:\Program Files\nodejs\node.exe"
if exist "%APP_DIR%\tools\bin\node.exe" set "NODE_BIN=%APP_DIR%\tools\bin\node.exe"

rem Kiem tra neu server da chay -> bo qua (khong bao loi EADDRINUSE).
rem Neu chua chay -> khoi dong node server.mjs CHAY AN + ghi log loi + cho den 15s cho port 3457 san sang.
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "$ErrorActionPreference='SilentlyContinue'; $url='http://127.0.0.1:3457/api/version'; $ok=$false; try { Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 1 | Out-Null; $ok=$true } catch {}; if (-not $ok) { $errLog=Join-Path $env:APP_DIR 'server_error.log'; Start-Process -FilePath $env:NODE_BIN -ArgumentList 'server.mjs' -WorkingDirectory $env:APP_DIR -WindowStyle Hidden -RedirectStandardError $errLog | Out-Null; for ($i=0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 500; try { Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 1 | Out-Null; break } catch {} } }" >nul 2>&1

set "CHROME="
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" set "CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" set "CHROME=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if defined CHROME (
  rem Dung profile rieng + tat GPU compositing de het nhap nhay man hinh 4K (AMD/MPO/DirectComposition)
  start "" "%CHROME%" --user-data-dir="%APP_DIR%\ui-profile" --disable-gpu --disable-direct-composition --no-first-run --no-default-browser-check --app=http://127.0.0.1:3457
) else (
  start "" http://127.0.0.1:3457
)
exit /b 0
