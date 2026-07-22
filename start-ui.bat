@echo off
setlocal
chcp 65001 >nul

cd /d "%~dp0"

set "PORT=37373"
set "CODEX_HOME_PATH=%USERPROFILE%\.codex"
set "URL=http://127.0.0.1:%PORT%/"

echo Codex Session Manager
echo Project: %CD%
echo Codex home: %CODEX_HOME_PATH%
echo URL: %URL%
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found in PATH.
  echo Please install Node.js 24+ or open this from an environment where node is available.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

echo Building...
call npm run build
if errorlevel 1 (
  echo Build failed.
  pause
  exit /b 1
)

echo Starting browser...
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process '%URL%'"

echo Starting UI server. Keep this window open while using the app.
echo.
node dist/src/cli.js ui --codex-home "%CODEX_HOME_PATH%" --port %PORT%

echo.
echo UI server stopped.
pause
