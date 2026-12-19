@echo off
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion

REM == 复制自身到临时目录再执行，避免 git 同步时覆盖正在运行的脚本 ======
if /i not "%~1"=="--run" (
    set "SELF=%~f0"
    set "RUNBAT=%TEMP%\noldoj-init-%RANDOM%%RANDOM%.bat"
    copy /y "!SELF!" "!RUNBAT!" >nul 2>&1
    if exist "!RUNBAT!" (
        call "!RUNBAT!" --run "%~dp0" "%~1"
        set "RC=!errorlevel!"
        del "!RUNBAT!" >nul 2>&1
        exit /b !RC!
    )
    call "!SELF!" --run "%~dp0" "%~1"
    exit /b !errorlevel!
)

set "PROJECT=%~2"
set "ARG1=%~3"
set "NO_PAUSE=0"
if /i "!ARG1!"=="--no-pause" set "NO_PAUSE=1"
cd /d "!PROJECT!"
title NoldOJ Init

echo ==========================================
echo   NoldOJ v3.0.0 - Init
echo ==========================================
echo.

REM == 0. 优先使用安装包自带的运行时 ======
for %%I in ("!PROJECT!..") do set "APP_ROOT=%%~fI"
if exist "!APP_ROOT!\nodejs\node.exe" set "PATH=!APP_ROOT!\nodejs;!PATH!"
if exist "!APP_ROOT!\git\cmd\git.exe" set "PATH=!APP_ROOT!\git\cmd;!PATH!"
if exist "!APP_ROOT!\mingw64\bin\g++.exe" set "PATH=!APP_ROOT!\mingw64\bin;!PATH!"
if exist "!APP_ROOT!\python\python.exe" set "PATH=!APP_ROOT!\python;!PATH!"
if exist "!APP_ROOT!\jdk26\bin\java.exe" set "PATH=!APP_ROOT!\jdk26\bin;!PATH!"
if exist "!APP_ROOT!\cloudflared\cloudflared.exe" set "PATH=!APP_ROOT!\cloudflared;!PATH!"
REM 避免 git 在需要凭据时卡住
set "GIT_TERMINAL_PROMPT=0"

REM == 1. 拉取最新版 ======
echo [1/4] 拉取最新代码
if not exist ".git" (
    echo [..] 非 git 目录，跳过拉取
    goto :env_check
)
where git >nul 2>&1
if !errorlevel! neq 0 (
    echo [!!] 未找到 git，跳过拉取
    goto :env_check
)
git fetch origin --prune
if !errorlevel! neq 0 (
    echo [!!] 拉取失败，继续使用当前代码
    goto :env_check
)
for /f "tokens=*" %%b in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "BRANCH=%%b"
if "!BRANCH!"=="HEAD" set "BRANCH=main"
git rev-parse --verify origin/!BRANCH! >nul 2>&1
if !errorlevel! neq 0 set "BRANCH=main"
git update-index --refresh >nul 2>&1
git diff-index --quiet HEAD -- >nul 2>&1
if !errorlevel! neq 0 echo [..] 检测到本地改动，同步时会覆盖已跟踪文件
echo [..] 同步到 origin/!BRANCH!
git reset --hard origin/!BRANCH!
if !errorlevel! equ 0 (
    echo [OK] 代码已是最新
) else (
    echo [!!] 同步失败，继续使用当前代码
)

:env_check
echo.
echo [2/4] 检查运行环境
where node >nul 2>&1
if !errorlevel! neq 0 (
    echo [ERROR] 未找到 Node.js，请安装 Node.js 24 或更高版本
    echo         下载地址：https://nodejs.org/
    goto :fail
)
for /f "tokens=*" %%v in ('node -v') do set "NODE_VER=%%v"
for /f "tokens=1 delims=." %%m in ("!NODE_VER:~1!") do set "NODE_MAJOR=%%m"
echo [OK] Node.js !NODE_VER!
if !NODE_MAJOR! LSS 24 (
    echo [ERROR] Node.js 版本过低，需要 24 或更高版本
    goto :fail
)
where npm >nul 2>&1
if !errorlevel! neq 0 (
    echo [ERROR] 未找到 npm，请重新安装 Node.js
    goto :fail
)

call :check_optional git "Git"
call :check_optional g++ "MinGW g++"
call :check_optional python "Python 3"
call :check_optional java "Java"
call :check_optional cloudflared "Cloudflared"
echo.

REM == 3. 安装后端依赖 ======
echo [3/4] 安装后端依赖
if not exist "backend\package.json" (
    echo [ERROR] 目录不完整，缺少 backend\package.json
    goto :fail
)
pushd backend
if exist "node_modules" (
    echo [..] 同步依赖：npm install
    call npm install --no-audit --no-fund
) else (
    echo [..] 首次安装：npm ci
    call npm ci --no-audit --no-fund
    if !errorlevel! neq 0 (
        echo [!!] npm ci 失败，改用 npm install 重试
        call npm install --no-audit --no-fund
    )
)
set "NPM_RC=!errorlevel!"
popd
if not "!NPM_RC!"=="0" (
    echo [ERROR] 依赖安装失败，请检查网络后重试
    goto :fail
)
echo [OK] 后端依赖安装完成
echo.

REM == 4. 收尾检查 ======
echo [4/4] 检查沙箱内核与数据目录
if exist "backend\node_modules\dxx-judge-kernel\prebuilds\windows\dxx-judge-kernel.exe" (
    echo [OK] 沙箱内核：Windows x64
) else if exist "backend\node_modules\dxx-judge-kernel\prebuilds\windows-arm64\dxx-judge-kernel-windows-arm64.exe" (
    echo [OK] 沙箱内核：Windows ARM64
) else (
    echo [!!] 未找到 dxx-judge-kernel 预编译内核
    echo      判题会 FAIL CLOSED，可执行 npm rebuild dxx-judge-kernel 后重试
)

if not exist "backend\data" mkdir "backend\data"
if exist "problems" (
    if not exist "backend\data\problems" (
        echo [..] 迁移 problems/ 到 backend/data/problems
        move "problems" "backend\data\problems" >nul 2>&1
        if !errorlevel! equ 0 (
            echo [OK] 迁移完成
        ) else (
            echo [!!] 迁移失败，请检查权限
        )
    )
)
if not exist "backend\data\problems" mkdir "backend\data\problems"
if not exist "log" mkdir "log"
echo [OK] 数据目录就绪
echo.

echo ==========================================
echo   初始化完成
echo ==========================================
echo   启动：双击 start.bat
echo   首次启动后，admin 的初始密码见
echo   log\ 目录下最新时间戳文件夹里的 server.log
echo.
exit /b 0

:check_optional
where %~1 >nul 2>&1
if !errorlevel! neq 0 (
    echo [..] 未检测到 %~2，相关功能不可用
) else (
    echo [OK] %~2
)
goto :eof

:fail
echo.
echo [FAIL] 初始化未完成，请根据提示处理后重试。
if "!NO_PAUSE!"=="0" pause
exit /b 1
