@echo off
setlocal
title SC2 LAN Client
cd /d "%~dp0"

:: Double-click: the server runs hidden and logs to data\server.log. Stop it with Quit App in the UI.
:: Launch-SC2-LAN.bat --console: the server runs in this window. Stop it with Ctrl+C.
set "MODE="
if /i "%~1"=="--console" set "MODE=--console"

where node >nul 2>nul
if not %errorlevel%==0 (
  echo [ERROR] Node.js 22.2 or newer is required to run SC2 LAN Client.
  echo Download it from https://nodejs.org/
  pause
  exit /b 1
)

:: Offers to update a Node.js that is too old.
node src\nodeGuard.js
if not %errorlevel%==0 (
  pause
  exit /b 1
)

echo Starting SC2 LAN Client...
node scripts\launch.js prepare %MODE%
if %errorlevel%==10 exit /b 0
if not %errorlevel%==0 (
  pause
  exit /b 1
)

if defined MODE (
  start "" /b node scripts\launch.js open --console
  node src\server.js
  if errorlevel 1 pause
  exit /b
)

:: cmd.exe is the hidden process so that stdout and stderr can share one log; Start-Process needs two files.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Start-Process -FilePath $env:ComSpec -ArgumentList '/d /c node src\server.js >data\server.log 2>&1' -WindowStyle Hidden -ErrorAction Stop"
if not %errorlevel%==0 (
  echo [ERROR] Windows did not start the hidden server. Try: Launch-SC2-LAN.bat --console
  pause
  exit /b 1
)

node scripts\launch.js open
if not %errorlevel%==0 (
  pause
  exit /b 1
)
exit /b 0
