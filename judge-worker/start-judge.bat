@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install --production
)
if not exist config.txt (
  copy config.example.txt config.txt >nul
  echo Please edit config.txt and set OJ_BACKEND_URL and JUDGE_WORKER_TOKEN, then re-run this script.
  pause
  exit /b 1
)
node worker.js
