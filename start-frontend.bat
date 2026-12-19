@echo off
cd /d "%~dp0"
if "%PORT%"=="" set PORT=8080
if "%BACKEND_URL%"=="" set BACKEND_URL=http://127.0.0.1:3000
node server.js
