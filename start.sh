#!/usr/bin/env sh
# start.sh —— NoldOJ v3.0.0 跨平台启动脚本（Linux x64 / ARM64、Android Termux ARM64 与 macOS Apple Silicon）
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$SCRIPT_DIR"

IS_ANDROID=0
if [ -n "${TERMUX_VERSION:-}" ] || [ -f "/system/bin/linker64" ] || [ -f "/system/bin/linker" ]; then
  IS_ANDROID=1
fi
IS_MAC=0
if [ "$(uname -s 2>/dev/null)" = "Darwin" ]; then
  IS_MAC=1
fi

echo "=========================================="
if [ "$IS_ANDROID" -eq 1 ]; then
  echo "  NoldOJ v3.0.0 - Online Judge (Android Termux)"
elif [ "$IS_MAC" -eq 1 ]; then
  echo "  NoldOJ v3.0.0 - Online Judge (macOS Apple Silicon)"
else
  echo "  NoldOJ v3.0.0 - Online Judge (Linux)"
fi
echo "=========================================="
echo ""
echo "[..] Tip: Run ./update.sh when you want to pull updates."

# 首次启动迁移旧目录 problems/ -> backend/data/problems/
if [ -d "problems" ]; then
  if [ ! -d "backend/data/problems" ]; then
    echo "[..] Migrating problems/ to backend/data/problems/"
    mkdir -p backend/data
    mv problems backend/data/problems
    echo "[OK] problems/ migrated."
  else
    echo "[..] backend/data/problems/ already exists, skipping migration."
  fi
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js not found. Please install Node.js 24+ first."
  if [ "$IS_ANDROID" -eq 1 ]; then
    echo "        Termux: pkg install nodejs clang python git"
  else
    echo "        Download: https://nodejs.org/"
  fi
  exit 1
fi

NODE_VER="$(node -v)"
NODE_MAJOR="$(printf '%s' "$NODE_VER" | sed 's/^v//' | cut -d. -f1)"
echo "[OK] Node.js: $NODE_VER"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "[ERROR] Node.js >= 24 is required (built-in node:sqlite). Current: $NODE_VER"
  exit 1
fi

cd backend
if [ ! -d "node_modules" ] || ! npm ls --silent >/dev/null 2>&1; then
  echo "[..] Installing backend dependencies..."
  npm install
  echo "[OK] Dependencies installed."
fi

# 检查 dxx-judge-kernel 沙箱内核二进制并补齐可执行权限
KERNEL_BIN="$(node -e "try{console.log(require('dxx-judge-kernel').binaryPath())}catch(e){}" 2>/dev/null || true)"
if [ -n "$KERNEL_BIN" ] && [ -f "$KERNEL_BIN" ]; then
  chmod +x "$KERNEL_BIN" 2>/dev/null || true
  echo "[OK] Sandbox kernel: dxx-judge-kernel ready ($KERNEL_BIN)"
else
  echo "[!!] dxx-judge-kernel binary not found for this platform/arch - judging will FAIL CLOSED."
  if [ "$IS_MAC" -eq 1 ] && [ "$(uname -m)" != "arm64" ]; then
    echo "     macOS prebuilt kernel is Apple Silicon(arm64) only; Intel Mac needs a self-built kernel."
  fi
  echo "     Set NoldOJ_ALLOW_NO_SANDBOX=1 ONLY for unsafe local development."
fi
cd ..

if [ "$IS_ANDROID" -eq 1 ]; then
  if [ "${CLIJUDGE_SANDBOX_ALLOW_DEGRADED:-}" != "0" ]; then
    export CLIJUDGE_SANDBOX_ALLOW_DEGRADED=1
  fi
  echo "[..] Android Termux detected: seccomp + RLIMIT sandbox active (degraded userns mode)."
fi

LOG_TS="$(date +%Y%m%d_%H%M%S)"
LOG_DIR="${OJ_LOG_DIR:-log/$LOG_TS}"
mkdir -p "$LOG_DIR"
export OJ_LOG_DIR="$LOG_DIR"

PORT_VAL="${PORT:-3000}"
echo "[OK] Log folder: $LOG_DIR"
echo ""
echo "[..] Starting NoldOJ server at http://localhost:$PORT_VAL ..."
echo "[..] Logs: $LOG_DIR/server.log"
echo ""

exec node backend/src/server.js >> "$LOG_DIR/server.log" 2>&1
