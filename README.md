# NoldOJ 纯前端部署分支（deploy/frontend）

本分支仅包含前端静态资源与零依赖反向代理服务，配合 `deploy/backend` 和 `deploy/judge` 实现多机部署。

## 快速启动（Node 静态 + 反向代理）

```bash
export PORT=8080
export BACKEND_URL=http://后端IP:3000
bash start-frontend.sh
```

Windows：修改环境变量或直接运行 `start-frontend.bat`。

## 生产环境（Nginx）

参考 `nginx.conf.example` 配置静态目录并将 `/api/`、`/socket.io/`、`/uploads/`、`/mods/` 反向代理至后端节点。

## 跨域直连模式

前端 `frontend/js/api.js` 支持读取 `window.NOLDOJ_API_BASE`，如需直连跨源 API 域名，请在后端 `config/cors.txt` 中加入前端站点 Origin。
