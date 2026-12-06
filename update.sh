#!/usr/bin/env sh
# update.sh —— NoldOJ 独立更新脚本（Linux / Android Termux）
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$SCRIPT_DIR"

echo "=========================================="
echo "      NoldOJ - Standalone Updater"
echo "=========================================="
echo ""
echo "[!!] Please stop any running NoldOJ server before updating."
echo ""

if ! command -v git >/dev/null 2>&1; then
  echo "[ERROR] Git not found. Please install git first."
  exit 1
fi

if [ ! -d ".git" ]; then
  echo "[ERROR] Current directory is not a Git repository."
  echo "        Download releases at: https://github.com/dxxjudges/NoldOJ/releases"
  exit 1
fi

CUR_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
CUR_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
echo "[..] Current branch: $CUR_BRANCH ($CUR_COMMIT)"

if [ -n "$(git status --porcelain 2>/dev/null || true)" ]; then
  echo "[!!] Local uncommitted changes detected. Fast-forward pull may fail if files conflict."
fi

echo "[..] Pulling latest changes (git pull --ff-only)..."
git pull --ff-only

NEW_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
echo "[OK] Repository updated to $NEW_COMMIT"

if ! command -v node >/dev/null 2>&1; then
  echo "[!!] Node.js not found, skipping npm install."
  exit 0
fi

echo "[..] Syncing backend dependencies (including dxx-judge-kernel)..."
cd backend
npm install
KERNEL_BIN="$(node -e "try{console.log(require('dxx-judge-kernel').binaryPath())}catch(e){}" 2>/dev/null || true)"
if [ -n "$KERNEL_BIN" ] && [ -f "$KERNEL_BIN" ]; then
  chmod +x "$KERNEL_BIN" 2>/dev/null || true
  echo "[OK] Sandbox kernel ready: $KERNEL_BIN"
fi
OJ_VER="$(node -p "require('./package.json').version" 2>/dev/null || echo 3.0.0)"
cd ..

echo ""
echo "[OK] NoldOJ updated successfully! Current version: v$OJ_VER"
echo "[..] Run ./start.sh to launch NoldOJ."
