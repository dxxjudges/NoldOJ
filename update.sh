#!/usr/bin/env sh
# update.sh —— NoldOJ 独立更新脚本（Linux / Android Termux，支持 GitHub 与 GitCode 镜像源）
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$SCRIPT_DIR"

GITHUB_URL="https://github.com/dxxjudges/NoldOJ.git"
GITCODE_URL="${NOLDOJ_GITCODE_URL:-https://gitcode.com/dxxjudges/NoldOJ.git}"
UPDATE_SOURCE="${NOLDOJ_UPDATE_SOURCE:-}"
SET_REMOTE=""

show_help() {
  cat <<EOF
Usage: ./update.sh [options]

Options:
  (none)        Pull from current origin (auto-fallback to GitCode if GitHub fails)
  --gitcode     Pull directly from GitCode mirror ($GITCODE_URL)
  --github      Pull directly from GitHub ($GITHUB_URL)
  --set-gitcode Switch origin remote to GitCode mirror and pull
  --set-github  Switch origin remote to GitHub and pull
  --gitee       Deprecated alias of --gitcode
  --set-gitee   Deprecated alias of --set-gitcode
  -h, --help    Show this help message

Environment variables:
  NOLDOJ_UPDATE_SOURCE=gitcode|github
  NOLDOJ_GITCODE_URL=https://gitcode.com/owner/NoldOJ.git
EOF
}

for arg in "$@"; do
  case "$arg" in
    --gitcode)
      UPDATE_SOURCE="gitcode"
      ;;
    --github)
      UPDATE_SOURCE="github"
      ;;
    --set-gitcode)
      UPDATE_SOURCE="gitcode"
      SET_REMOTE="gitcode"
      ;;
    --set-github)
      UPDATE_SOURCE="github"
      SET_REMOTE="github"
      ;;
    --gitee)
      echo "[..] --gitee is deprecated, using the GitCode mirror instead."
      UPDATE_SOURCE="gitcode"
      ;;
    --set-gitee)
      echo "[..] --set-gitee is deprecated, using the GitCode mirror instead."
      UPDATE_SOURCE="gitcode"
      SET_REMOTE="gitcode"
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
if [ "$UPDATE_SOURCE" = "gitee" ]; then
  UPDATE_SOURCE="gitcode"
fi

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
  echo "        GitCode: https://gitcode.com/dxxjudges/NoldOJ"
  exit 1
fi

CUR_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
CUR_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
echo "[..] Current branch: $CUR_BRANCH ($CUR_COMMIT)"
if [ -n "$ORIGIN_URL" ]; then
  echo "[..] Current origin: $ORIGIN_URL"
fi

# 旧 Gitee 镜像源自动迁移到 GitCode（只匹配旧镜像地址，GitHub/自定义源不受影响）
case "$ORIGIN_URL" in
  *gitee.com/dxx114514/NoldOJ*|*gitee.com:dxx114514/NoldOJ*)
    echo "[..] Old Gitee mirror detected, switching origin to GitCode: $GITCODE_URL"
    git remote set-url origin "$GITCODE_URL"
    ORIGIN_URL="$GITCODE_URL"
    ;;
esac

IS_DIRTY=0
if [ -n "$(git status --porcelain 2>/dev/null || true)" ]; then
  IS_DIRTY=1
  echo "[!!] Local uncommitted changes detected. Fast-forward pull may fail if files conflict."
fi

if [ "$SET_REMOTE" = "gitcode" ]; then
  echo "[..] Switching origin remote to GitCode mirror: $GITCODE_URL"
  git remote set-url origin "$GITCODE_URL"
  ORIGIN_URL="$GITCODE_URL"
elif [ "$SET_REMOTE" = "github" ]; then
  echo "[..] Switching origin remote to GitHub: $GITHUB_URL"
  git remote set-url origin "$GITHUB_URL"
  ORIGIN_URL="$GITHUB_URL"
fi

if [ "$UPDATE_SOURCE" = "gitcode" ]; then
  echo "[..] Pulling latest changes from GitCode mirror ($GITCODE_URL $CUR_BRANCH)..."
  git pull --ff-only "$GITCODE_URL" "$CUR_BRANCH"
elif [ "$UPDATE_SOURCE" = "github" ]; then
  echo "[..] Pulling latest changes from GitHub ($GITHUB_URL $CUR_BRANCH)..."
  git pull --ff-only "$GITHUB_URL" "$CUR_BRANCH"
else
  echo "[..] Pulling latest changes (git pull --ff-only)..."
  if ! git pull --ff-only; then
    case "$ORIGIN_URL" in
      *github.com/dxxjudges/NoldOJ*|*github.com:dxxjudges/NoldOJ*)
        if [ "$IS_DIRTY" -eq 0 ]; then
          echo "[!!] GitHub pull failed. Retrying via GitCode mirror ($GITCODE_URL)..."
          git pull --ff-only "$GITCODE_URL" "$CUR_BRANCH"
        else
          echo "[FAIL] git pull failed. Please resolve local changes or run: ./update.sh --gitcode"
          exit 1
        fi
        ;;
      *)
        echo "[FAIL] git pull failed. Tip: run './update.sh --gitcode' to pull via the GitCode mirror."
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
