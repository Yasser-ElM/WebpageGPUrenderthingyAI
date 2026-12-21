@echo off
rem Starts your own private GPU cluster server. Double-click this file.
cd /d "%~dp0"
node -e "process.exit(parseInt(process.versions.node) >= 22 ? 0 : 1)" 2>nul
if errorlevel 1 (
  echo This needs Node.js 22 or newer. Get it from https://nodejs.org/ and run this again.
  pause
  exit /b 1
)
call npm install --omit=dev --no-audit --no-fund
if errorlevel 1 (
  pause
  exit /b 1
)
call npm start
pause
