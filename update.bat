@echo off
cd /d "%~dp0"
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion
title NoldOJ Updater

echo ==========================================
echo       NoldOJ - Standalone Updater
echo ==========================================
echo.
echo [!!] Please stop any running NoldOJ server before updating.
echo.

where git >nul 2>&1
if !errorlevel! neq 0 (
    echo [ERROR] Git not found. Please install Git first: https://git-scm.com/
    pause
    exit /b 1
)

if not exist ".git" (
    echo [ERROR] Current directory is not a Git repository.
    echo         Please download the latest release manually from:
    echo         https://github.com/dxxjudges/NoldOJ/releases
    pause
    exit /b 1
)

for /f "tokens=*" %%b in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set CUR_BRANCH=%%b
for /f "tokens=*" %%c in ('git rev-parse --short HEAD 2^>nul') do set CUR_COMMIT=%%c
echo [..] Current branch: !CUR_BRANCH! (!CUR_COMMIT!)

git status --porcelain | findstr /r "." >nul 2>&1
if !errorlevel! equ 0 (
    echo [!!] Local uncommitted changes detected. Fast-forward pull may fail if files conflict.
)

echo [..] Pulling latest changes (git pull --ff-only)...
git pull --ff-only
if !errorlevel! neq 0 (
    echo [FAIL] git pull failed. Please resolve local changes or conflicts manually.
    pause
    exit /b 1
)

for /f "tokens=*" %%c in ('git rev-parse --short HEAD 2^>nul') do set NEW_COMMIT=%%c
echo [OK] Repository updated to !NEW_COMMIT!

where node >nul 2>&1
if !errorlevel! neq 0 (
    echo [!!] Node.js not found, skipping npm install.
    pause
    exit /b 0
)

echo [..] Syncing backend dependencies (including dxx-judge-kernel)...
cd backend
call npm install
if !errorlevel! neq 0 (
    echo [FAIL] npm install failed.
    cd ..
    pause
    exit /b 1
)
for /f "tokens=*" %%v in ('node -p "require('./package.json').version" 2^>nul') do set OJ_VER=%%v
cd ..

echo.
echo [OK] NoldOJ updated successfully! Current version: v!OJ_VER!
echo [..] Run start.bat to launch NoldOJ.
echo.
pause
