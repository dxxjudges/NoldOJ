@echo off
cd /d "%~dp0"
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion
title NoldOJ

echo ==========================================
echo   NoldOJ v3.0.0 - Online Judge (Windows)
echo ==========================================
echo.
echo [..] Tip: Run update.bat when you want to pull updates.

cd /d "%~dp0"

REM == Auto-migrate problems/ to backend/data/problems/ ======
if exist "problems" (
    if not exist "backend\data\problems" (
        echo [..] Migrating problems/ to backend/data/problems
        if not exist "backend\data" mkdir "backend\data"
        move "problems" "backend\data\problems" >nul 2>&1
        if !errorlevel! equ 0 (
            echo [OK] problems/ migrated to backend/data/problems/
        ) else (
            echo [!!] Failed to migrate problems/ (permission issue?)
        )
    ) else (
        echo [..] backend/data/problems/ already exists, skipping migration
    )
)

where node >nul 2>&1
if !errorlevel! neq 0 (
    echo [ERROR] Node.js not found. Please install Node.js 24+ first.
    echo Download: https://nodejs.org/
    pause
    exit /b 1
)

for /f "tokens=*" %%i in ('node -v') do set NODE_VER=%%i
echo [OK] Node.js: %NODE_VER%

cd backend
if not exist "node_modules" (
    echo [..] Installing dependencies
    call npm install
    if !errorlevel! neq 0 (
        echo [FAIL] Failed to install dependencies
        pause
        exit /b 1
    )
    echo [OK] Dependencies installed
) else (
    call npm ls --silent >nul 2>&1
    if !errorlevel! neq 0 (
        echo [..] Syncing missing dependencies
        call npm install
        if !errorlevel! neq 0 (
            echo [FAIL] Failed to install dependencies
            pause
            exit /b 1
        )
        echo [OK] Dependencies synced
    )
)
cd ..

REM == Sandbox check (CliJudge dxx-judge-kernel primary, legacy sandbox_runner.exe fallback) ======
if exist "backend\node_modules\dxx-judge-kernel\prebuilds\windows\dxx-judge-kernel.exe" (
    echo [OK] Sandbox kernel: dxx-judge-kernel (Windows x64) ready
) else if exist "backend\node_modules\dxx-judge-kernel\prebuilds\windows-arm64\dxx-judge-kernel-windows-arm64.exe" (
    echo [OK] Sandbox kernel: dxx-judge-kernel (Windows ARM64) ready
) else if exist "backend\sandbox\sandbox_runner.cpp" (
    where g++ >nul 2>&1
    if !errorlevel! equ 0 (
        echo [..] Building legacy sandbox_runner.exe
        g++ -O2 -static -o "backend\sandbox\sandbox_runner.exe" "backend\sandbox\sandbox_runner.cpp" -lpsapi -luserenv 2>nul
        if exist "backend\sandbox\sandbox_runner.exe" (
            echo [OK] sandbox_runner.exe rebuilt
        ) else (
            echo [!!] sandbox_runner.exe build failed - judging will FAIL CLOSED (set NoldOJ_ALLOW_NO_SANDBOX=1 for unsafe legacy mode)
        )
    ) else (
        echo [!!] Sandbox kernel missing and g++ not found - judging will FAIL CLOSED (set NoldOJ_ALLOW_NO_SANDBOX=1 for unsafe legacy mode)
    )
) else if exist "backend\sandbox\sandbox_runner.exe" (
    echo [OK] Legacy sandbox_runner.exe kept
) else (
    echo [!!] Sandbox kernel missing - judging will FAIL CLOSED (set NoldOJ_ALLOW_NO_SANDBOX=1 for unsafe legacy mode)
)

REM == Generate timestamp for log folder ======
for /f %%a in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd_HHmmss"') do set "LOG_TS=%%a"
set "FALLBACK_LOG_DIR=log\!LOG_TS!"
if defined OJ_LOG_DIR (set "LOG_DIR=!OJ_LOG_DIR!") else (set "LOG_DIR=!FALLBACK_LOG_DIR!")
if not exist "!LOG_DIR!" mkdir "!LOG_DIR!"
echo [OK] Log folder: !LOG_DIR!

title NoldOJ
echo.
echo [..] Starting NoldOJ server...
echo [..] Logs: !LOG_DIR!\server.log
echo.

start "" http://localhost:3000

node backend\src\server.js > "!LOG_DIR!\server.log" 2>&1

pause
