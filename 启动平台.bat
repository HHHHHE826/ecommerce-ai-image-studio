@echo off
chcp 65001 >nul
title Image Studio - Multi-Platform AI
cd /d "%~dp0"
echo.
echo   Starting Image Studio (12 e-commerce platforms)...
echo   Browser will open at http://127.0.0.1:4321
echo.
start "" http://127.0.0.1:4321
node server.js
pause
