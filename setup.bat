@echo off
chcp 65001 >nul
title Stream Proxy Setup

echo ====================================
echo    Stream Proxy - Setup & Launcher
echo ====================================
echo.

:: Check FFmpeg
where ffmpeg >nul 2>&1
if %errorlevel% neq 0 (
    echo [✗] FFmpeg not found in PATH!
    echo.
    echo Please install FFmpeg and add it to your system PATH:
    echo   1. Download from: https://ffmpeg.org/download.html
    echo   2. Extract to C:\ffmpeg
    echo   3. Add C:\ffmpeg\bin to your PATH
    echo   4. Restart this script
    echo.
    pause
    exit /b 1
)
echo [✓] FFmpeg detected: 
where ffmpeg

:: Check Node.js
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [✗] Node.js not found! Please install Node.js 16+ from https://nodejs.org
    pause
    exit /b 1
)
echo [✓] Node.js detected: 
node -v

echo.

:: Check & install dependencies
if not exist "node_modules" (
    echo [⋯] node_modules not found. Installing dependencies...
    npm install
    if %errorlevel% neq 0 (
        echo [✗] npm install failed!
        pause
        exit /b 1
    )
    echo [✓] Dependencies installed.
) else (
    echo [✓] node_modules exists.
)

echo.

:: Start server
echo [⋯] Starting Stream Proxy...
echo.
node server.js

pause
