@echo off
cd /d "%~dp0backend"
if not exist node_modules (
  call npm ci --production
)
if "%API_ONLY%"=="" set API_ONLY=true
if "%REMOTE_JUDGE_ENABLED%"=="" set REMOTE_JUDGE_ENABLED=true
node src/server.js
