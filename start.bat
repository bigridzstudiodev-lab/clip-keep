@echo off
title ClipKeep
cd /d "%~dp0"

:: Check Node.js is installed
where node >nul 2>&1
if errorlevel 1 (
    echo ERROR: Node.js is not installed or not on PATH.
    echo Download it from https://nodejs.org
    pause
    exit /b 1
)

:: Check dependencies are installed
if not exist "node_modules" (
    echo Installing dependencies...
    call npm install
    if errorlevel 1 (
        echo ERROR: npm install failed.
        pause
        exit /b 1
    )
)

:: Check yt-dlp is present
if not exist "yt-dlp.exe" (
    echo WARNING: yt-dlp.exe not found. Downloads will not work.
    echo Download yt-dlp.exe from https://github.com/yt-dlp/yt-dlp/releases/latest
    echo and place it in this folder.
    pause
)

echo.
echo Starting ClipKeep server...
echo Open your browser and go to: http://127.0.0.1:5000
echo Press Ctrl+C to stop the server.
echo.

:: Open the browser after a short delay (runs in background)
start "" cmd /c "timeout /t 2 >nul && start http://127.0.0.1:5000"

:: Start the server (foreground — Ctrl+C stops it)
node server.js
