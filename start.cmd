@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required but was not found on PATH.
  echo Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)

echo Starting homelab dashboard...
node server.js
pause
