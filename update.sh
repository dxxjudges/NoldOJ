#!/usr/bin/env sh
# update.sh —— NoldOJ 独立更新脚本（Linux / Android Termux，支持 GitHub 与 Gitee 镜像源）
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$SCRIPT_DIR"

GITHUB_URL="https://github.com/dxxjudges/NoldOJ.git"
GITEE_URL="${NOLDOJ_GITEE_URL:-https://gitee.com/dxx114514/NoldOJ.git}"
UPDATE_SOURCE="${NOLDOJ_UPDATE_SOURCE:-}"
SET_REMOTE=""

show_help() {
  cat <<EOF
Usage: ./update.sh [options]

Options:
  (none)        Pull from current origin (auto-fallback to Gitee if GitHub fails)
  --gitee       Pull directly from Gitee mirror ($GITEE_URL)
  --github      Pull directly from GitHub ($GITHUB_URL)
  --set-gitee   Switch origin remote to Gitee mirror and pull
  --set-github  Switch origin remote to GitHub and pull
  -h, --help    Show this help message

Environment variables:
  NOLDOJ_UPDATE_SOURCE=gitee|github
  NOLDOJ_GITEE_URL=https://gitee.com/owner/NoldOJ.git
EOF
}

for arg in "$@"; do
  case "$arg" in
    --gitee)
      UPDATE_SOURCE="gitee"
      ;;
    --github)
      UPDATE_SOURCE="github"
      ;;
    --set-gitee)
      UPDATE_SOURCE="gitee"
      SET_REMOTE="gitee"
      ;;
    --set-github)
      UPDATE_SOURCE="github"
      SET_REMOTE="github"
      ;;
    -h|--help)
      show_help
      exit 0
      ;;
    *)
      echo "[ERROR] Unknown option: $arg"
      show_help
      exit 1
      ;;
  esac
done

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
  echo "        Download releases at:"
  echo "        GitHub: https://github.com/dxxjudges/NoldOJ/releases"
  echo "        Gitee : https://gitee.com/dxx114514/NoldOJ"
  exit 1
fi

CUR_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
CUR_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
echo "[..] Current branch: $CUR_BRANCH ($CUR_COMMIT)"
if [ -n "$ORIGIN_URL" ]; then
  echo "[..] Current origin: $ORIGIN_URL"
fi

IS_DIRTY=0
if [ -n "$(git status --porcelain 2>/dev/null || true)" ]; then
  IS_DIRTY=1
  echo "[!!] Local uncommitted changes detected. Fast-forward pull may fail if files conflict."
fi

if [ "$SET_REMOTE" = "gitee" ]; then
  echo "[..] Switching origin remote to Gitee mirror: $GITEE_URL"
  git remote set-url origin "$GITEE_URL"
  ORIGIN_URL="$GITEE_URL"
elif [ "$SET_REMOTE" = "github" ]; then
  echo "[..] Switching origin remote to GitHub: $GITHUB_URL"
  git remote set-url origin "$GITHUB_URL"
  ORIGIN_URL="$GITHUB_URL"
fi

if [ "$UPDATE_SOURCE" = "gitee" ]; then
  echo "[..] Pulling latest changes from Gitee mirror ($GITEE_URL $CUR_BRANCH)..."
  git pull --ff-only "$GITEE_URL" "$CUR_BRANCH"
elif [ "$UPDATE_SOURCE" = "github" ]; then
  echo "[..] Pulling latest changes from GitHub ($GITHUB_URL $CUR_BRANCH)..."
  git pull --ff-only "$GITHUB_URL" "$CUR_BRANCH"
else
  echo "[..] Pulling latest changes (git pull --ff-only)..."
  if ! git pull --ff-only; then
    case "$ORIGIN_URL" in
      *github.com/dxxjudges/NoldOJ*|*github.com:dxxjudges/NoldOJ*)
        if [ "$IS_DIRTY" -eq 0 ]; then
          echo "[!!] GitHub pull failed. Retrying via Gitee mirror ($GITEE_URL)..."
          git pull --ff-only "$GITEE_URL" "$CUR_BRANCH"
        else
          echo "[FAIL] git pull failed. Please resolve local changes or run: ./update.sh --gitee"
          exit 1
        fi
        ;;
      *)
        echo "[FAIL] git pull failed. Tip: run './update.sh --gitee' to pull via Gitee mirror."
        exit 1
        ;;
    esac
  fi
fi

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
