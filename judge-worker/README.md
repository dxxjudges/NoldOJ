# NoldOJ 独立评测机（Judge Worker）

用于多机部署中的**评测节点**，零数据库依赖。通过 HTTPS/HTTP + Bearer Token 向后端领取任务、在本地 `dxx-judge-kernel` 沙箱中编译运行代码并回传评测结果。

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
   - Linux/macOS：`bash start-judge.sh`
   - Windows：运行 `start-judge.bat`
