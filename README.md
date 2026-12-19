# NoldOJ 纯后端部署分支（deploy/backend）

本分支仅包含后端 API 服务、SQLite 数据库层、WebSocket 推送与远端评测机协议（`/api/v1/judge-worker/*`），配合 `deploy/frontend` 和 `deploy/judge` 实现多机部署。

## 配置说明

1. 将 `example-config/` 下的模板按需复制到 `config/`：
   - `config/judge-worker.txt`：设置 `REMOTE_JUDGE_ENABLED=true` 与高强度随机 `JUDGE_WORKER_TOKEN=...`
   - `config/cors.txt`：如使用跨源前端，将前端站点 Origin 加入白名单
   - `config/email.txt`：双邮箱换绑 / 注册找回密码验证码所需
   - `config/ai.txt`：如需 AI 赛后总结，配置 `SUMMARY_ENABLED=true` 等
2. 启动后端：
   - Linux/macOS：`bash start-backend.sh`
   - Windows：运行 `start-backend.bat`

启动后后端不会在本机执行代码，提交会保持在 `pending` 状态，等待 `deploy/judge` 节点领取并回传结果。
