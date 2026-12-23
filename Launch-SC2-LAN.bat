@echo off
title SC2 LAN Client
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [ERROR] Node.js 22+ is required to run SC2 LAN Client.
  echo Download it from https://nodejs.org/
  pause
  exit /b 1
)

echo Starting SC2 LAN Client daemon on http://127.0.0.1:7777 ...
start "" /b node src\server.js
timeout /t 1 /nobreak >nul

:: Open as a standalone desktop app window (Edge or Chrome), or fallback to default browser
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if exist "%EDGE%" (
  start "" "%EDGE%" --app=http://127.0.0.1:7777 --window-size=1240,800
) else (
  start "" http://127.0.0.1:7777
)

echo.
echo SC2 LAN Client is running. Close this window to stop the background daemon.
pause >nul
