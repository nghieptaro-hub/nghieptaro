@echo off
chcp 65001 >nul
title Reel Studio - Server
cd /d "%~dp0"
set "PATH=%~dp0tools\bin;C:\Program Files\nodejs;%LocalAppData%\Microsoft\WinGet\Links;%PATH%"

set "NODE_BIN=node"
if exist "%~dp0tools\bin\node.exe" set "NODE_BIN=%~dp0tools\bin\node.exe"

start "" /b "%NODE_BIN%" server.mjs
timeout /t 2 /nobreak >nul

set "CHROME="
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" set "CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" set "CHROME=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if defined CHROME (
  start "" "%CHROME%" --app=http://127.0.0.1:3457
) else (
  start "" http://127.0.0.1:3457
)

echo.
echo ==================================================
echo   Reel Studio da mo tai http://127.0.0.1:3457
echo   KHONG DONG cua so nay khi dang su dung tool.
echo ==================================================
echo.
pause >nul
