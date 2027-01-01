# NoldOJ 独立评测机（Judge Worker）

用于多机部署中的**评测节点**，零数据库依赖。通过 HTTPS/HTTP + Bearer Token 向后端领取任务、在本地 `dxx-judge-kernel` 沙箱中编译运行代码并回传评测结果。

## 平台支持

| 平台 | 沙箱隔离机制 | 预编译内核 |
| --- | --- | --- |
| Windows x64 / ARM64 | Job Object + 受限令牌 + Low IL | ✅ |
| Linux x64 / ARM64 | namespaces + seccomp + `RLIMIT_*` | ✅ |
| Android Termux ARM64 | 降级 userns + seccomp + `RLIMIT_*` | ✅ |
| macOS Apple Silicon (arm64) | Seatbelt（`sandbox_init` + SBPL）+ `RLIMIT_*` | ✅（`dxx-judge-kernel` ≥ 1.5.0） |
| macOS Intel (x64) | — | ❌ 未发布预编译内核，判题 fail-closed |

## 快速开始

1. 安装依赖：
   ```bash
   npm install --production
   ```
2. 复制配置文件：
   ```bash
   cp config.example.txt config.txt
   ```
3. 修改 `config.txt`：
   - `OJ_BACKEND_URL`：后端节点地址（如 `https://api.example.com`）
   - `JUDGE_WORKER_TOKEN`：与后端 `config/judge-worker.txt` 中完全一致的随机密钥
   - `JUDGE_MAX_THREADS`：并发评测线程数
4. 启动：
   - Linux / macOS：`bash start-judge.sh`
   - Windows：运行 `start-judge.bat`

## macOS 说明

- 仅支持 **Apple Silicon（arm64）**：`dxx-judge-kernel` 自 1.5.0 起提供 `prebuilds/macos-arm64` 预编译内核，Intel Mac 上没有对应二进制，未自行编译内核时判题会 fail-closed 并在启动日志中给出提示。
- 需要 Node.js 24+（与后端一致）。
- C/C++ 判题需 Xcode Command Line Tools：`xcode-select --install`（提供 `gcc` / `g++`，在 macOS 上即 clang 的别名）。
- Java 判题需 JDK：`brew install openjdk`；Python 3 使用系统自带 `python3`。
- 沙箱由 macOS Seatbelt（SBPL 规则：写磁盘、网络、exec 受限）与 `RLIMIT_*` 共同兜底；首次运行会自动为内核二进制补齐 `0755` 执行权限。
- ⚠️ 首次从终端或某些备份恢复的副本可能带 `com.apple.quarantine` 扩展属性，如遇「无法验证开发者」，执行 `xattr -dr com.apple.quarantine node_modules/dxx-judge-kernel/prebuilds` 后再启动。
