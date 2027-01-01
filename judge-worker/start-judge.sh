#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install --production
fi
if [ ! -f config.txt ]; then
  cp config.example.txt config.txt
  echo "Please edit config.txt and set OJ_BACKEND_URL and JUDGE_WORKER_TOKEN, then re-run this script."
  exit 1
fi

# 平台与沙箱内核预检：macOS 仅 Apple Silicon(arm64) 有预编译内核，缺失时判题会 fail-closed
PLATFORM="$(uname -s 2>/dev/null || echo unknown)"
MACHINE="$(uname -m 2>/dev/null || echo unknown)"
echo "[..] Platform: ${PLATFORM} ${MACHINE}"
KERNEL_BIN="$(node -e "try{console.log(require('dxx-judge-kernel').binaryPath())}catch(e){}" 2>/dev/null || true)"
if [ -n "$KERNEL_BIN" ] && [ -f "$KERNEL_BIN" ]; then
  chmod +x "$KERNEL_BIN" 2>/dev/null || true
  echo "[OK] dxx-judge-kernel: ${KERNEL_BIN}"
else
  echo "[!!] dxx-judge-kernel 预编译内核缺失，判题将 fail-closed。"
  if [ "$PLATFORM" = "Darwin" ] && [ "$MACHINE" != "arm64" ]; then
    echo "     macOS 仅提供 Apple Silicon(arm64) 预编译内核，Intel Mac 需自行编译内核。"
  else
    echo "     可执行 npm rebuild dxx-judge-kernel 后重试。"
  fi
fi

exec node worker.js
