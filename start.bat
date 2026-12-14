@echo off
cd /d "%~dp0"
title comm-gantt
rem すでに起動中ならブラウザーを開くだけ（二重起動防止）
netstat -an | findstr /c:"127.0.0.1:7010" | findstr /c:"LISTENING" >nul
if not errorlevel 1 (
  start "" http://127.0.0.1:7010/
  exit /b 0
)
node server.mjs --open
if errorlevel 1 pause
