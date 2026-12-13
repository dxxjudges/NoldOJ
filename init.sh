#!/usr/bin/env sh
# init.sh —— NoldOJ v3.0.0 一键初始化（Linux x64/ARM64 与 Android Termux）
# 功能：拉取最新代码 -> 检查/安装系统环境 -> 安装后端依赖 -> 校验判题内核与数据目录
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$SCRIPT_DIR"

ASSUME_YES=0
DO_PULL=1
DO_DEPS=1
ALLOW_INSTALL=1

usage() {
  cat <<EOF
用法: ./init.sh [选项]

选项:
  -y, --yes        自动安装所有缺失的环境，无需交互
  --no-pull        跳过 git 拉取最新代码
  --no-deps        跳过 npm 依赖安装
  --no-install     只检查环境，不安装任何系统软件包
  -h, --help       显示本帮助

交互模式会列出缺失的环境，可自行选择要安装的项目。
EOF
}

for arg in "$@"; do
  case "$arg" in
    -y|--yes) ASSUME_YES=1 ;;
    --no-pull) DO_PULL=0 ;;
    --no-deps) DO_DEPS=0 ;;
    --no-install) ALLOW_INSTALL=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[ERROR] 未知参数：$arg"; usage; exit 1 ;;
  esac
done

# == 平台识别 ======
IS_ANDROID=0
if [ -n "${TERMUX_VERSION:-}" ] || [ -f /system/bin/linker64 ] || [ -f /system/bin/linker ]; then
  IS_ANDROID=1
fi

DISTRO_ID=""
DISTRO_NAME=""
if [ "$IS_ANDROID" -eq 1 ]; then
  DISTRO_ID="termux"
  DISTRO_NAME="Android Termux"
elif [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  DISTRO_ID="${ID:-unknown}"
  DISTRO_NAME="${PRETTY_NAME:-${NAME:-$DISTRO_ID}}"
fi

IDLIKE="${ID_LIKE:-}"
FAMILY="unknown"
case "$DISTRO_ID" in
  debian|ubuntu|linuxmint|pop|elementary|zorin|kali|deepin|raspbian|devuan) FAMILY="apt" ;;
  fedora|rhel|centos|rocky|almalinux|ol|oracle|amzn) FAMILY="dnf" ;;
  arch|archarm|manjaro|endeavouros|garuda) FAMILY="pacman" ;;
  opensuse*|sles|suse) FAMILY="zypper" ;;
  alpine) FAMILY="apk" ;;
  termux) FAMILY="termux" ;;
esac
if [ "$FAMILY" = "unknown" ] && [ -n "$IDLIKE" ]; then
  case " $IDLIKE " in
    *debian*|*ubuntu*) FAMILY="apt" ;;
    *rhel*|*fedora*|*centos*) FAMILY="dnf" ;;
    *arch*) FAMILY="pacman" ;;
    *suse*) FAMILY="zypper" ;;
    *alpine*) FAMILY="apk" ;;
  esac
fi

SUDO=""
if [ "$FAMILY" != "termux" ] && [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "[!!] 当前不是 root 且未找到 sudo，安装系统软件包可能失败"
  fi
fi

# == 环境检测 ======
is_node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  v="$(node -v 2>/dev/null | sed 's/^v//')" || return 1
  major="${v%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -ge 24 ]
}

is_cc_ok() {
  command -v g++ >/dev/null 2>&1 || command -v clang++ >/dev/null 2>&1
}

is_py_ok() {
  if command -v python3 >/dev/null 2>&1; then
    return 0
  fi
  command -v python >/dev/null 2>&1 && python -c 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)' >/dev/null 2>&1
}

is_java_ok() {
  command -v java >/dev/null 2>&1 && command -v javac >/dev/null 2>&1
}

is_git_ok() {
  command -v git >/dev/null 2>&1
}

# 通用兜底：从 nodejs.org 解压官方二进制到 /usr/local（适用于 glibc 发行版）
install_node_tarball() {
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) node_arch="x64" ;;
    aarch64|arm64) node_arch="arm64" ;;
    armv7l|armv7) node_arch="armv7l" ;;
    *) echo "[!!] 不支持的 CPU 架构：$arch"; return 1 ;;
  esac
  ver="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v24\.[0-9.]*"' | head -n 1 | cut -d'"' -f4)"
  if [ -z "$ver" ]; then
    echo "[!!] 无法获取 Node.js 24 版本号"
    return 1
  fi
  file="node-$ver-linux-$node_arch.tar.xz"
  url="https://nodejs.org/dist/$ver/$file"
  tmp="$(mktemp -d)"
  echo "[..] 下载 $url"
  if ! curl -fsSL "$url" -o "$tmp/$file"; then
    rm -rf "$tmp"
    return 1
  fi
  if ! tar -xJf "$tmp/$file" -C "$tmp"; then
    rm -rf "$tmp"
    return 1
  fi
  $SUDO rm -rf /usr/local/lib/nodejs
  $SUDO mkdir -p /usr/local/lib/nodejs
  $SUDO mv "$tmp/node-$ver-linux-$node_arch"/* /usr/local/lib/nodejs/
  $SUDO ln -sf /usr/local/lib/nodejs/bin/node /usr/local/bin/node
  $SUDO ln -sf /usr/local/lib/nodejs/bin/npm /usr/local/bin/npm
  $SUDO ln -sf /usr/local/lib/nodejs/bin/npx /usr/local/bin/npx
  rm -rf "$tmp"
}

print_status() {
  if is_node_ok; then echo "  Node.js      [OK] $(node -v)"; else echo "  Node.js      [!!] 未安装或低于 24"; fi
  if is_cc_ok; then echo "  C/C++ 编译器 [OK]"; else echo "  C/C++ 编译器 [!!] 未安装 g++/clang++"; fi
  if is_py_ok; then echo "  Python 3     [OK]"; else echo "  Python 3     [!!] 未安装"; fi
  if is_java_ok; then echo "  Java JDK     [OK]"; else echo "  Java JDK     [!!] 未安装"; fi
  if is_git_ok; then echo "  Git          [OK]"; else echo "  Git          [!!] 未安装"; fi
}

want() {
  case " $INSTALL_LIST " in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}

echo "=========================================="
if [ "$IS_ANDROID" -eq 1 ]; then
  echo "  NoldOJ v3.0.0 - Init (Android Termux)"
else
  echo "  NoldOJ v3.0.0 - Init (Linux)"
fi
echo "=========================================="
echo "[..] 系统：$DISTRO_NAME"
echo ""

# == 1. 拉取最新版 ======
echo "[1/4] 拉取最新代码"
if [ "$DO_PULL" -eq 0 ]; then
  echo "[..] 已指定 --no-pull，跳过"
elif [ ! -d ".git" ]; then
  echo "[..] 非 git 目录，跳过拉取"
elif ! is_git_ok; then
  echo "[!!] 未找到 git，跳过拉取"
else
  if git fetch origin --prune; then
    BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
    [ "$BRANCH" = "HEAD" ] && BRANCH="main"
    if ! git rev-parse --verify "origin/$BRANCH" >/dev/null 2>&1; then
      BRANCH="main"
    fi
    git update-index --refresh >/dev/null 2>&1 || true
    if ! git diff-index --quiet HEAD -- 2>/dev/null; then
      echo "[..] 检测到本地改动，同步时会覆盖已跟踪文件"
    fi
    echo "[..] 同步到 origin/$BRANCH"
    if git reset --hard "origin/$BRANCH"; then
      echo "[OK] 代码已是最新"
    else
      echo "[!!] 同步失败，继续使用当前代码"
    fi
  else
    echo "[!!] 拉取失败，继续使用当前代码"
  fi
fi

# == 2. 检查环境 ======
echo ""
echo "[2/4] 检查运行环境"
print_status
echo ""

NEED_NODE=0; is_node_ok || NEED_NODE=1
NEED_CC=0; is_cc_ok || NEED_CC=1
NEED_PY=0; is_py_ok || NEED_PY=1
NEED_JAVA=0; is_java_ok || NEED_JAVA=1
NEED_GIT=0; is_git_ok || NEED_GIT=1

INSTALL_LIST=""
if [ "$NEED_NODE" -eq 0 ] && [ "$NEED_CC" -eq 0 ] && [ "$NEED_PY" -eq 0 ] && [ "$NEED_JAVA" -eq 0 ] && [ "$NEED_GIT" -eq 0 ]; then
  echo "[OK] 环境已齐备"
elif [ "$ALLOW_INSTALL" -eq 0 ]; then
  echo "[..] 已指定 --no-install，仅检查不安装"
elif [ "$ASSUME_YES" -eq 1 ]; then
  [ "$NEED_NODE" -eq 1 ] && INSTALL_LIST="$INSTALL_LIST 1"
  [ "$NEED_CC" -eq 1 ] && INSTALL_LIST="$INSTALL_LIST 2"
  [ "$NEED_PY" -eq 1 ] && INSTALL_LIST="$INSTALL_LIST 3"
  [ "$NEED_JAVA" -eq 1 ] && INSTALL_LIST="$INSTALL_LIST 4"
  [ "$NEED_GIT" -eq 1 ] && INSTALL_LIST="$INSTALL_LIST 5"
  echo "[..] --yes：将安装缺失的环境"
elif [ -t 0 ]; then
  echo "可安装的环境（按需选择）："
  if is_node_ok; then echo "  1) Node.js 24+       [已安装 $(node -v)]"; else echo "  1) Node.js 24+       [缺失，必需]"; fi
  if is_cc_ok; then echo "  2) C/C++ 编译器      [已安装]"; else echo "  2) C/C++ 编译器 g++  [缺失，C/C++ 判题需要]"; fi
  if is_py_ok; then echo "  3) Python 3          [已安装]"; else echo "  3) Python 3          [缺失，可选]"; fi
  if is_java_ok; then echo "  4) Java JDK          [已安装]"; else echo "  4) Java JDK          [缺失，可选]"; fi
  if is_git_ok; then echo "  5) Git               [已安装]"; else echo "  5) Git               [缺失，更新需要]"; fi
  echo ""
  printf '请输入要安装的编号（空格分隔，all=全部，回车=跳过）: '
  ANSWER=""
  read -r ANSWER || ANSWER=""
  case "$ANSWER" in
    all|ALL|All) ANSWER="1 2 3 4 5" ;;
  esac
  for n in $ANSWER; do
    case "$n" in
      1|2|3|4|5) INSTALL_LIST="$INSTALL_LIST $n" ;;
      *) echo "[!!] 忽略无效编号：$n" ;;
    esac
  done
else
  echo "[..] 非交互环境，跳过安装（可加 --yes 自动安装）"
fi

install_apt() {
  PKGS=""
  if want 1; then PKGS="$PKGS curl ca-certificates xz-utils"; fi
  if want 2; then PKGS="$PKGS build-essential"; fi
  if want 3; then PKGS="$PKGS python3"; fi
  if want 4; then PKGS="$PKGS default-jdk-headless"; fi
  if want 5; then PKGS="$PKGS git"; fi
  if [ -n "$PKGS" ]; then
    echo "[..] apt-get install:$PKGS"
    if ! $SUDO apt-get update; then
      echo "[!!] apt-get update 失败，继续尝试安装"
    fi
    if ! $SUDO apt-get install -y $PKGS; then
      echo "[!!] 软件包安装失败：$PKGS（可手动安装后重试）"
    fi
  fi
  if want 1 && ! is_node_ok; then
    echo "[..] 安装 Node.js 24（发行版仓库优先，版本不足时用 NodeSource）"
    $SUDO apt-get install -y nodejs npm >/dev/null 2>&1 || true
    if ! is_node_ok; then
      curl -fsSL https://deb.nodesource.com/setup_24.x | $SUDO bash - || true
      $SUDO apt-get install -y nodejs || true
    fi
    if ! is_node_ok; then
      echo "[..] NodeSource 不可用，改用官方二进制包"
      install_node_tarball || true
    fi
  fi
}

install_dnf() {
  DNF="dnf"
  command -v dnf >/dev/null 2>&1 || DNF="yum"
  PKGS=""
  if want 1; then PKGS="$PKGS curl ca-certificates xz"; fi
  if want 2; then PKGS="$PKGS gcc-c++ make"; fi
  if want 3; then PKGS="$PKGS python3"; fi
  if want 4; then PKGS="$PKGS java-17-openjdk-devel"; fi
  if want 5; then PKGS="$PKGS git"; fi
  if [ -n "$PKGS" ]; then
    echo "[..] $DNF install:$PKGS"
    if ! $SUDO $DNF install -y $PKGS; then
      echo "[!!] 软件包安装失败：$PKGS（可手动安装后重试）"
    fi
  fi
  if want 1 && ! is_node_ok; then
    echo "[..] 安装 Node.js 24（发行版仓库优先，版本不足时用 NodeSource）"
    $SUDO $DNF install -y nodejs npm >/dev/null 2>&1 || true
    if ! is_node_ok; then
      curl -fsSL https://rpm.nodesource.com/setup_24.x | $SUDO bash - || true
      $SUDO $DNF install -y nodejs || true
    fi
    if ! is_node_ok; then
      echo "[..] NodeSource 不可用，改用官方二进制包"
      install_node_tarball || true
    fi
  fi
}

install_pacman() {
  PKGS=""
  if want 1; then PKGS="$PKGS nodejs npm"; fi
  if want 2; then PKGS="$PKGS gcc make"; fi
  if want 3; then PKGS="$PKGS python"; fi
  if want 4; then PKGS="$PKGS jdk-openjdk"; fi
  if want 5; then PKGS="$PKGS git curl"; fi
  if [ -n "$PKGS" ]; then
    echo "[..] pacman -S:$PKGS"
    $SUDO pacman -Sy --noconfirm --needed $PKGS
  fi
}

install_zypper() {
  PKGS=""
  if want 1; then PKGS="$PKGS curl ca-certificates xz"; fi
  if want 2; then PKGS="$PKGS gcc-c++ make"; fi
  if want 3; then PKGS="$PKGS python3"; fi
  if want 4; then PKGS="$PKGS java-17-openjdk-devel"; fi
  if want 5; then PKGS="$PKGS git"; fi
  if [ -n "$PKGS" ]; then
    echo "[..] zypper install:$PKGS"
    $SUDO zypper --non-interactive install $PKGS
  fi
  if want 1 && ! is_node_ok; then
    echo "[..] 安装 Node.js 24"
    $SUDO zypper --non-interactive install nodejs24 npm24 || \
      $SUDO zypper --non-interactive install nodejs npm || true
    if ! is_node_ok; then
      echo "[..] 发行版仓库版本不足，改用官方二进制包"
      install_node_tarball || true
    fi
  fi
}

install_apk() {
  PKGS=""
  if want 1; then PKGS="$PKGS nodejs npm"; fi
  if want 2; then PKGS="$PKGS build-base"; fi
  if want 3; then PKGS="$PKGS python3"; fi
  if want 4; then PKGS="$PKGS openjdk17"; fi
  if want 5; then PKGS="$PKGS git curl"; fi
  if [ -n "$PKGS" ]; then
    echo "[..] apk add:$PKGS"
    $SUDO apk add --no-cache $PKGS
  fi
}

install_termux() {
  echo "[..] pkg update"
  pkg update -y || true
  PKGS=""
  if want 1; then PKGS="$PKGS nodejs"; fi
  if want 2; then PKGS="$PKGS clang"; fi
  if want 3; then PKGS="$PKGS python"; fi
  if want 4; then PKGS="$PKGS openjdk-17"; fi
  if want 5; then PKGS="$PKGS git curl"; fi
  if [ -n "$PKGS" ]; then
    echo "[..] pkg install:$PKGS"
    pkg install -y $PKGS
  fi
}

if [ -n "$INSTALL_LIST" ] && [ "$ALLOW_INSTALL" -eq 1 ]; then
  case "$FAMILY" in
    apt) install_apt ;;
    dnf) install_dnf ;;
    pacman) install_pacman ;;
    zypper) install_zypper ;;
    apk) install_apk ;;
    termux) install_termux ;;
    *)
      echo "[!!] 未识别的发行版，请手动安装以下环境："
      echo "     Node.js 24+ : https://nodejs.org/"
      echo "     C/C++       : g++ / clang++"
      echo "     Python 3    : python3"
      echo "     Java JDK    : OpenJDK 17+"
      ;;
  esac
  echo ""
  echo "安装后状态："
  print_status
  echo ""
fi

if ! is_node_ok; then
  echo "[ERROR] 未找到 Node.js 24+，无法继续。"
  echo "        下载地址：https://nodejs.org/"
  if [ "$IS_ANDROID" -eq 1 ]; then
    echo "        Termux：pkg install nodejs"
  fi
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "[ERROR] 未找到 npm，请重新安装 Node.js（通常随 Node.js 一起提供）。"
  exit 1
fi

# == 3. 安装后端依赖 ======
echo ""
echo "[3/4] 安装后端依赖"
if [ "$DO_DEPS" -eq 0 ]; then
  echo "[..] 已指定 --no-deps，跳过"
else
  if [ ! -f "backend/package.json" ]; then
    echo "[ERROR] 目录不完整，缺少 backend/package.json"
    exit 1
  fi
  cd backend
  if [ -d "node_modules" ]; then
    echo "[..] 同步依赖：npm install"
    npm install --no-audit --no-fund
  else
    echo "[..] 首次安装：npm ci"
    npm ci --no-audit --no-fund || {
      echo "[!!] npm ci 失败，改用 npm install 重试"
      npm install --no-audit --no-fund
    }
  fi
  cd "$SCRIPT_DIR"
  echo "[OK] 后端依赖安装完成"
fi

# == 4. 收尾检查 ======
echo ""
echo "[4/4] 检查沙箱内核与数据目录"
KERNEL_BIN="$(cd backend && node -e "try{console.log(require('dxx-judge-kernel').binaryPath())}catch(e){}" 2>/dev/null)" || KERNEL_BIN=""
if [ -n "$KERNEL_BIN" ] && [ -f "$KERNEL_BIN" ]; then
  chmod +x "$KERNEL_BIN" 2>/dev/null || true
  echo "[OK] 沙箱内核：$KERNEL_BIN"
else
  echo "[!!] 未找到 dxx-judge-kernel 预编译内核"
  echo "     判题会 FAIL CLOSED，可在 backend 目录执行 npm rebuild dxx-judge-kernel 后重试"
fi

mkdir -p backend/data log
if [ -d "problems" ] && [ ! -d "backend/data/problems" ]; then
  echo "[..] 迁移 problems/ 到 backend/data/problems"
  if mv problems backend/data/problems; then
    echo "[OK] 迁移完成"
  else
    echo "[!!] 迁移失败，请检查权限"
  fi
fi
mkdir -p backend/data/problems
echo "[OK] 数据目录就绪"
echo ""

echo "=========================================="
echo "  初始化完成"
echo "=========================================="
echo "  启动：./start.sh"
echo "  首次启动后，admin 的初始密码见"
echo "  log/<时间戳>/server.log"
echo ""
