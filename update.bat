@echo off
cd /d "%~dp0"
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion
title NoldOJ Updater

set "GITHUB_URL=https://github.com/dxxjudges/NoldOJ.git"
set "GITCODE_URL=https://gitcode.com/dxxjudges/NoldOJ.git"
if defined NOLDOJ_GITCODE_URL set "GITCODE_URL=%NOLDOJ_GITCODE_URL%"

set "UPDATE_SOURCE="
if defined NOLDOJ_UPDATE_SOURCE set "UPDATE_SOURCE=%NOLDOJ_UPDATE_SOURCE%"
set "SET_REMOTE="

for %%a in (%*) do (
    if /i "%%~a"=="--gitcode" set "UPDATE_SOURCE=gitcode"
    if /i "%%~a"=="--github" set "UPDATE_SOURCE=github"
    if /i "%%~a"=="--set-gitcode" (
        set "UPDATE_SOURCE=gitcode"
        set "SET_REMOTE=gitcode"
    )
    if /i "%%~a"=="--set-github" (
        set "UPDATE_SOURCE=github"
        set "SET_REMOTE=github"
    )
    if /i "%%~a"=="--gitee" (
        echo [..] --gitee is deprecated, using the GitCode mirror instead.
        set "UPDATE_SOURCE=gitcode"
    )
    if /i "%%~a"=="--set-gitee" (
        echo [..] --set-gitee is deprecated, using the GitCode mirror instead.
        set "UPDATE_SOURCE=gitcode"
        set "SET_REMOTE=gitcode"
    )
    if /i "%%~a"=="--help" goto :show_help
    if /i "%%~a"=="-h" goto :show_help
)
if /i "!UPDATE_SOURCE!"=="gitee" set "UPDATE_SOURCE=gitcode"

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
    echo         GitHub: https://github.com/dxxjudges/NoldOJ/releases
    echo         GitCode: https://gitcode.com/dxxjudges/NoldOJ
    pause
    exit /b 1
)

for /f "tokens=*" %%b in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "CUR_BRANCH=%%b"
for /f "tokens=*" %%c in ('git rev-parse --short HEAD 2^>nul') do set "CUR_COMMIT=%%c"
for /f "tokens=*" %%r in ('git remote get-url origin 2^>nul') do set "ORIGIN_URL=%%r"
if "!CUR_BRANCH!"=="" set "CUR_BRANCH=main"
echo [..] Current branch: !CUR_BRANCH! (!CUR_COMMIT!)
if not "!ORIGIN_URL!"=="" echo [..] Current origin: !ORIGIN_URL!

REM == 旧 Gitee 镜像源自动迁移到 GitCode（只匹配旧镜像地址，GitHub/自定义源不受影响）==
if not "!ORIGIN_URL!"=="" (
    echo !ORIGIN_URL! | findstr /i "gitee.com" >nul 2>&1
    if !errorlevel! equ 0 (
        echo !ORIGIN_URL! | findstr /i "dxx114514/NoldOJ" >nul 2>&1
        if !errorlevel! equ 0 (
            echo [..] Old Gitee mirror detected, switching origin to GitCode: !GITCODE_URL!
            git remote set-url origin "!GITCODE_URL!"
            set "ORIGIN_URL=!GITCODE_URL!"
        )
    )
)

set "IS_DIRTY=0"
git status --porcelain | findstr /r "." >nul 2>&1
if !errorlevel! equ 0 (
    set "IS_DIRTY=1"
    echo [!!] Local uncommitted changes detected. Fast-forward pull may fail if files conflict.
)

if /i "!SET_REMOTE!"=="gitcode" (
    echo [..] Switching origin remote to GitCode mirror: !GITCODE_URL!
    git remote set-url origin "!GITCODE_URL!"
    set "ORIGIN_URL=!GITCODE_URL!"
)
if /i "!SET_REMOTE!"=="github" (
    echo [..] Switching origin remote to GitHub: !GITHUB_URL!
    git remote set-url origin "!GITHUB_URL!"
    set "ORIGIN_URL=!GITHUB_URL!"
)

if /i "!UPDATE_SOURCE!"=="gitcode" (
    echo [..] Pulling latest changes from GitCode mirror ^(!GITCODE_URL! !CUR_BRANCH!^)...
    git pull --ff-only "!GITCODE_URL!" "!CUR_BRANCH!"
    if !errorlevel! neq 0 goto :pull_failed
    goto :pull_ok
)

if /i "!UPDATE_SOURCE!"=="github" (
    echo [..] Pulling latest changes from GitHub ^(!GITHUB_URL! !CUR_BRANCH!^)...
    git pull --ff-only "!GITHUB_URL!" "!CUR_BRANCH!"
    if !errorlevel! neq 0 goto :pull_failed
    goto :pull_ok
)

echo [..] Pulling latest changes ^(git pull --ff-only^)...
git pull --ff-only
if !errorlevel! equ 0 goto :pull_ok

if "!IS_DIRTY!"=="0" (
    echo !ORIGIN_URL! | findstr /i "github.com/dxxjudges/NoldOJ" >nul 2>&1
    if !errorlevel! equ 0 (
        echo [!!] GitHub pull failed. Retrying via GitCode mirror ^(!GITCODE_URL!^)...
        git pull --ff-only "!GITCODE_URL!" "!CUR_BRANCH!"
        if !errorlevel! equ 0 goto :pull_ok
    )
)

:pull_failed
echo [FAIL] git pull failed. Please check network connectivity or resolve local changes manually.
echo        Tip: try "update.bat --gitcode" to pull via the GitCode mirror.
pause
exit /b 1

:pull_ok
for /f "tokens=*" %%c in ('git rev-parse --short HEAD 2^>nul') do set "NEW_COMMIT=%%c"
echo [OK] Repository updated to !NEW_COMMIT!

where node >nul 2>&1
if !errorlevel! neq 0 (
    echo [!!] Node.js not found, skipping npm install.
    pause
    exit /b 0
)

echo [..] Syncing backend dependencies ^(including dxx-judge-kernel^)...
cd backend
call npm install
if !errorlevel! neq 0 (
    echo [FAIL] npm install failed.
    cd ..
    pause
    exit /b 1
)
for /f "tokens=*" %%v in ('node -p "require('./package.json').version" 2^>nul') do set "OJ_VER=%%v"
cd ..

echo.
echo [OK] NoldOJ updated successfully! Current version: v!OJ_VER!
echo [..] Run start.bat to launch NoldOJ.
echo.
pause
exit /b 0

:show_help
echo Usage: update.bat [options]
echo.
echo Options:
echo   ^(none^)        Pull from current origin ^(auto-fallback to GitCode if GitHub fails^)
echo   --gitcode     Pull directly from GitCode mirror ^(!GITCODE_URL!^)
echo   --github      Pull directly from GitHub ^(!GITHUB_URL!^)
echo   --set-gitcode Switch origin remote to GitCode mirror and pull
echo   --set-github  Switch origin remote to GitHub and pull
echo   --gitee       Deprecated alias of --gitcode
echo   --set-gitee   Deprecated alias of --set-gitcode
echo   -h, --help    Show this help message
echo.
echo Environment variables:
echo   NOLDOJ_UPDATE_SOURCE=gitcode^|github
echo   NOLDOJ_GITCODE_URL=https://gitcode.com/owner/NoldOJ.git
exit /b 0
