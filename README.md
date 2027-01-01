# NoldOJ v3.0.0 - 跨平台开源在线评测系统（Windows / Linux / macOS / Android）

> ⚠️ **安全警告与免责声明**
>
> NoldOJ v3.0.0 默认基于 **CliJudge 独立沙箱内核（`dxx-judge-kernel`）** 实现跨平台进程隔离（支持 Windows x64/ARM64、Linux x64/ARM64、macOS Apple Silicon 与 Android Termux ARM64），旨在提供轻量级本地/自建判题环境。但桌面/移动系统并非为绝对隔离设计，请勿在存有核心机密或敏感数据的个人主力设备上以公网暴露的形式运行本项目。建议部署在虚拟机或专用测试机中。
>
> 沙箱安全特性（`dxx-judge-kernel`）：
> - **Windows 隔离**：`CREATE_SUSPENDED` + Job Object 绑定（`KILL_ON_JOB_CLOSE` + 禁用 `BREAKAWAY`）+ 受限令牌（`LUA_TOKEN` + `WRITE_RESTRICTED`）+ Low IL + 最小环境变量白名单
> - **Linux 隔离**：namespaces（`user/mount/pid/net/ipc/uts`）+ 只读根文件系统 + seccomp 拦截危险系统调用 + `RLIMIT_*` 资源限制（在禁用非特权 userns 的加固环境可设 `CLIJUDGE_SANDBOX_ALLOW_DEGRADED=1` 安全降级）
> - **macOS 隔离**：Seatbelt（`sandbox_init` + SBPL 规则，限定写盘、网络与 exec）+ `RLIMIT_*` 限额 + 5ms 轮询统计内存（当前仅有 Apple Silicon arm64 预编译内核）
> - **Android Termux 隔离**：内置 `android-arm64` 预编译内核，自动启用降级模式并保留 seccomp、RLIMIT 与进程组整组击杀
> - **异步非阻塞与 Fail-Closed**：后端通过异步 `spawn` 调用内核不阻塞主事件循环；沙箱不可用时默认 fail-closed 拒绝判题（本地开发确需无沙箱裸跑须显式设 `NoldOJ_ALLOW_NO_SANDBOX=1`）
> - **零手动编译**：`cd backend && npm install` 自动安装各平台预编译二进制，无需再手工编译 `sandbox_runner.exe`（Windows 下旧 `sandbox_runner.exe` 仅作回退保留）。

跨平台开源在线评测系统（支持 Windows / Linux / macOS Apple Silicon / Android Termux），内置 CliJudge 沙箱核心、题目界面可拖拽分栏侧边 IDE、细粒度权限管理（4 套内置预设 + 自定义角色 + 单人覆写）、NeoForge 风格内置 Mod 系统与独立命名空间隔离、权限隔离的 GitHub / Gitee / GitCode 内置模组商店，以及多语言代码评测、自定义计分脚本、比赛/试卷/作业、文章系统、Rating 与成就、AI 代码安全审查/提示/测试数据生成、私人令牌（PAT）、黑夜模式、SVG 图形验证码、代码查重、通知中心、错题本、每日一题、比赛组队等功能。

官网：https://nold.dxxj.de5.net/ ｜ 组织总站：https://dxxj.de5.net/ ｜ 全量功能列表：https://nold.dxxj.de5.net/functions/ ｜ API 文档：https://nold.dxxj.de5.net/api/ ｜ GitCode 镜像：https://gitcode.com/dxxjudges/NoldOJ ｜ CLI 客户端：https://nojc.dxxj.de5.net ｜ Mod 工具：https://github.com/dxxjudges/noldoj-mod ｜ 模组商店源：https://github.com/dxxjudges/noldoj-mod-store

> **镜像源迁移通知**：原 Gitee 镜像（`https://gitee.com/dxx114514/NoldOJ`）已迁移至 GitCode（`https://gitcode.com/dxxjudges/NoldOJ`），旧 Gitee 地址不再更新。运行 `update.bat` / `update.sh` 时会自动把旧 Gitee `origin` 切换为 GitCode，GitHub 与自定义源不受影响。

## 功能特性

### 评测核心
- **多语言支持**：C、C++、Python 3、Java、JavaScript，可通过管理面板动态添加/禁用
- **安全沙箱**：基于 Windows 原生 Job Object 的进程隔离（CREATE_SUSPENDED + KILL_ON_JOB_CLOSE + 禁用 Breakaway），CPU/内存/进程数受限，每次判题使用独立临时目录；低完整性级别（Low IL）强制 workDir 降级，禁止向高完整性对象写入；受限令牌（禁用 Administrators 等特权组 + 剥离 SeDebug/SeImpersonate 等高危特权）在普通用户下即可生效；以管理员/服务运行时额外尝试 AppContainer 文件系统+网络隔离（容器令牌在独立子进程构建，API 崩溃时自动安全回退到受限令牌，不影响输出捕获）；未编译 sandbox_runner.exe 时默认 fail-closed 拒绝判题（`NoldOJ_ALLOW_NO_SANDBOX=1` 才回退传统模式）；所有沙箱诊断消息追加写入 `log/sandbox.log`（亦可设 `NoldOJ_ROOT` 指定项目根）
- **内存检测**：每个测试点和 IDE 运行均记录峰值内存使用量
- **多种比较模式**：严格文本比较、宽松文本比较、浮点数容差比较、Special Judge
- **自定义计分脚本**：支持变量、算术运算、位运算、逻辑运算、条件分支（支持括号）、min/max/abs 函数
- **子任务系统**：测试点分组、组间依赖、自定义聚合策略（求和/取最小/取最大等）
- **编译错误检测**：编译失败时提前终止评测，返回详细编译输出
- **代码长度限制**：源代码上限 128KB (131072 字符)

### AI 代码安全审查
- **Ollama 集成**：自动调用本地 Ollama（默认 qwen3:1.7b）审查提交代码
- **可配置开关**：通过 `config/ai.txt` 启用/禁用 AI 审查、自定义 AI 服务地址、模型和 API Key
- **异步审查**：审查在后台运行，不阻塞提交响应，审查通过后才编译运行
- **恶意代码检测**：检测文件攻击、网络攻击、权限提升、挖矿程序、敏感信息窃取等
- **自动封禁**：发现恶意代码立即封禁用户并踢出登录，Access Token 立即失效
- **提示词注入防护**：14 种注入模式检测、代码截断脱敏、AI 响应操纵检测

### AI 提示（AI Hint）
- **失败后思路引导**：学生对某题失败 2 次后可获取方向性算法提示（不给完整代码，300 字以内中文）
- **冷却机制**：每用户每题 60 秒，防止滥用
- **智能提示词**：AI 扮演"温柔算法教练"，根据用户提交历史给出针对性方向建议

### AI 测试数据生成
- **一键生成**：教师可在管理面板为指定题目自动生成测试用例（正常用例 + 边界用例）
- **参数可控**：可指定正常用例数（1-10）和边界用例数（0-10）
- **磁盘写入**：生成的测试用例自动写入 testdata 目录并入库

### 黑夜模式
- **一键切换**：导航栏太阳/月亮图标切换，localStorage 记忆主题
- **全局适配**：全部页面（卡片、表格、输入框、按钮、下拉菜单）全面暗色适配
- **自动初始化**：页面加载时立即读取主题，防止闪烁

### 题目管理
- **题目 CRUD**：教师及以上角色可创建、编辑、删除题目
- **Markdown 支持**：题目描述、输入格式、输出格式、提示均支持 Markdown + KaTeX/LaTeX 公式
- **输入输出样例**：题目级输入输出样例展示，代码框包裹，一键复制
- **提示/说明**：题目级提示信息，建议填写数据范围帮助选手选择算法
- **提供者标注**：可标注题目/文章提供者
- **测试点管理**：支持内联添加、批量添加、文件上传(.in/.out)、编辑、删除
- **测试分组**：创建 Subtask，设置满分、聚合方式、依赖关系、计分脚本
- **题目级计分脚本**：覆盖默认聚合策略，自定义整题评分逻辑
- **题目编号回收**：删除题目后编号可被新题目复用

### 在线编程 (IDE)
- **需要登录**：未登录用户自动跳转登录页
- **三阶段状态**：审查中 → 编译中 → 运行中，实时显示
- **内存检测**：显示退出码、耗时、峰值内存
- **队列模式**：与提交评测相同的队列处理机制

### Markdown 增强
- **数学公式**：行内 `$E=mc^2$`，块级 `$$\sum_{i=1}^{n} i$$`（KaTeX 渲染）
- **内嵌视频**：`@[bilibili](BV号)` 嵌入 Bilibili 视频播放器
- **内嵌网站**：`@[url](URL)` 嵌入任意网站 iframe
- **内嵌音频**：`@[audio](URL)` 嵌入音频播放器
- **内嵌视频**：`@[video](URL)` 嵌入视频播放器
- **Office 文档预览**：`@[office](URL)` 嵌入 docx/xlsx/pptx 在线预览（微软 Office Online 渲染，文档 URL 须公网可访问）
- **ECharts 图表**：`@[echarts]({JSON配置})` 嵌入图表（饼图/折线图/柱状图等），JSON 无效时降级显示原文
- **Mermaid 图表**：`@[mermaid]` 与 `@[/mermaid]` 包裹多行文本，渲染流程图/时序图/类图等 SVG

### 用户与权限
- **四级角色体系**：用户 → 教师 → 管理员 → 超级管理员
- **用户资料**：个性签名、个人简介（Markdown + KaTeX 公式）
- **偏好语言**：用户可设置默认编程语言，提交和 IDE 自动选中
- **Rating 等级分**：编译错误 -2 Rating，新 AC +10 Rating，导航栏每 30 秒自动刷新
- **Rating 排行榜**：按 Rating 降序排列，金银铜牌前三名，等级称号（新手→大师）
- **用户 ID 可复用**：删除用户后编号自动回收，新用户可复用空闲 ID
- **封禁系统**：封禁时踢出登录，Access Token 和 Refresh Token 立即失效（force_logout_at 机制）
- **强制登出**：Access Token 立即失效，无需等待 15 分钟过期
- **免密登录**：超级管理员可一键切换到任意用户身份
- **资料预览**：排行榜、比赛、文章、提交等所有页面用户名均可点击查看他人资料
- **成就系统**：自动解锁初见杀、连击、收藏达人等成就，个人资料页展示，支持查看他人成就
- **个人数据看板**：提交日历（近 365 天）、语言分布、AC 难度分布，个人资料页入口
- **题目收藏**：题目详情页一键收藏，个人收藏页管理，支持查看他人收藏
- **隐私开关**：`hide_achievements` / `hide_dashboard` / `hide_favorites` 三个独立开关，开启后对其它普通用户隐藏对应数据（admin/su 始终可见），资料页入口自动置灰
- **用户组与可见性**：注册自动加入「所有用户」系统组与自己的个人组，两个系统组均**不可退出**；组决定题目/比赛/试卷/题单对谁可见
- **可见性拦截**：`visibility=groups` 的实体仅绑定组成员与 teacher/admin/su 可见，列表自动过滤不报错，直连 URL 一律 403（`ERR_FORBIDDEN`）
- **管理台「用户组」**：建组、改名/描述、删组、增减成员与设置实体可见性均仅限 admin/su
- **用户组 Excel 批量导入**：管理面板「用户组」tab 可上传 xlsx 批量导入成员，文件中尚不存在的账号**自动注册**（角色固定 `user`），**默认密码由操作者在导入时输入并确认**（不回显、不写入文件）；仅超级管理员可用，且仅限自定义组（个人组与「所有用户」系统组不可导入）

### 比赛系统
- **比赛 CRUD**：教师及以上角色创建、编辑、删除比赛
- **题目关联**：将题目添加到比赛（含非公开题目），支持自定义别名和排序
- **邀请制参赛**：教师可邀请任意用户加入比赛，支持手动加入
- **比赛排行榜**：按总分降序、耗时升序排列，前三名金银铜牌标识
- **数据统计**：参与人数、提交/AC 分布、逐题尝试人数与通过率；教师始终可看，打开「统计公开」后学生也可看
- **状态自动判断**：未开始 / 进行中 / 已结束
- **题解自动发布**：比赛结束后可自动发布关联题解

### 文章系统
- **文章 CRUD**：教师及以上角色可创建、编辑、删除文章
- **Markdown 支持**：文章内容支持完整 Markdown + KaTeX/LaTeX 公式 + 嵌入媒体
- **题解链接**：可将文章链接到题目作为题解
- **权限控制**：教师及以上可见所有文章（含未发布），普通用户仅见已发布

### 文件与图床（仅教师及以上）
- **文件上传**：支持图片、文档等文件上传（最大 10MB）
- **用户限额**：单用户最大 2GB 上传空间（超管可调整）
- **图床功能**：上传文件可通过 URL 访问，方便在 Markdown 中插入资源
- **文件管理**：记录上传者、文件名、大小等信息，管理员可删除

### 提交管理
- **提交锁**：有未完成提交时禁止再次提交，超管及特权用户豁免
- **提交列表**：支持按用户、题目、状态筛选
- **提交详情**：显示详细错误说明（编译错误、运行错误、超时原因等）+ 每个测试点内存
- **重测功能**：教师及以上可一键重测任意提交
- **删除提交**：管理员可删除任意提交记录，编号自动回收
- **Rating 自动计算**：评测完成自动更新用户 Rating

### 语言管理（仅超级管理员）
- **动态配置**：超管可在管理面板添加、编辑、禁用、删除编程语言
- **编译/运行命令**：支持 `{src}`、`{exe}`、`{workdir}` 占位符

### 验证码系统
- **SVG 图形验证码**：自绘 SVG（opentype.js 将字形转 path，答案不写入 DOM），生成 4 位随机字符（排除易混淆字符 O/0/I/1），叠加干扰线与湍流扭曲防 OCR
- **点击刷新**：点击验证码图片即可生成新的验证码
- **一次性使用**：验证成功/失败后立即销毁，防止重放
- **5 分钟有效期**：超时自动过期，需重新获取
- **大小写不敏感**：用户输入自动转大写匹配
- **配置开关**：通过 `config/captcha.txt` 中 `CAPTCHA_ENABLED` 控制

### 公告系统
- **全局/比赛公告**：管理员可发布全局公告或绑定到特定比赛
- **置顶显示**：重要公告可置顶，首页和比赛页优先展示
- **Markdown 支持**：公告内容支持 Markdown + KaTeX 公式
- **独立页面**：公告列表页 + 公告详情页

### 题目标签与难度
- **标签系统**：预置 10 个常用算法标签（模拟、贪心、DP、图论等），支持自定义
- **难度分级**：☆入门 → ★★★★★困难，共 6 级
- **多维筛选**：题目列表支持按标签、难度、分类组合筛选
- **彩色标签**：每个标签可自定义颜色，视觉区分明显

### 代码 Diff 对比
- **提交对比**：查看同一用户对同一题的两次提交差异
- **逐行高亮**：新增行绿色、删除行红色、修改行黄色
- **并排展示**：左右双栏对比，快速定位改动

### 多文件提交
- **多文件上传**：支持多源文件提交（如 C++ 多文件项目）
- **文件管理**：提交时可添加、删除、编辑多个文件
- **自动打包**：服务端自动组织文件结构供编译

### WebSocket 实时推送
- **Socket.io 集成**：评测状态变化实时推送到前端
- **无需刷新**：提交状态、比赛排行榜变化自动更新
- **连接管理**：自动重连、心跳保活

### 排行榜冻结
- **比赛封榜**：比赛结束前 N 分钟冻结排行榜，隐藏实时排名
- **手动解冻**：比赛结束后管理员一键解冻，展示最终排名
- **冻结标识**：冻结期间显示"已封榜"提示

### 题单训练计划
- **题单 CRUD**：教师及以上可创建题单，添加题目并排序
- **进度追踪**：自动记录用户在每个题单的完成进度
- **公开/私有**：题单可设为公开或私有
- **题目管理**：支持添加、删除、排序题目

### 讨论 / 题解区
- **题目讨论 Tab**：题目详情页新增讨论区，支持发帖和回复
- **楼中楼回复**：支持两层嵌套回复
- **官方题解**：教师可标记官方题解，金色边框置顶
- **置顶/加锁**：教师可置顶讨论、锁定讨论（比赛中只读）
- **Markdown 渲染**：marked.js 渲染 + DOMPurify XSS 防护
- **权限管理**：用户发/改/删自己的，教师置顶/加精/官方标记，管理员删任意/锁定

### 虚拟比赛
- **虚拟参加**：对已结束比赛发起虚拟参赛，私有独立实例
- **独立计时**：从点击"开始"起算，时长=原比赛时长，不可暂停
- **独立排行榜**：只有自己的提交和排名，不影响原比赛数据
- **唯一性**：同一用户同一比赛只能虚拟参加一次
- **服务端计时**：中途关闭浏览器计时不停，以服务端时间为准

### 代码查重
- **Token + Jaccard 算法**：提取代码 token 序列（去注释去空白，变量名保留），计算 Jaccard 相似度
- **三级判定**：≥85% 高度相似（红）、≥70% 疑似相似（橙）、低于阈值不记录
- **异步执行**：查重任务后台异步运行，不阻塞响应，支持进度查询
- **对比范围**：只比较同一题、不同用户的最新提交，跳过短代码（<50 token）
- **并排对比**：详情页并排显示两份代码，高亮相同 token
- **比赛一键查重**：比赛结束后可对全部题目一键发起查重

### 搜索功能
- **模糊搜索**：题目、比赛、文章均支持标题/描述模糊搜索
- **忽略空格**：搜索 `a+b` 可匹配 `A + B Problem`
- **实时过滤**：输入即搜，无需等待提交

### 安全机制
- **双 Token 认证**：15 分钟 Access Token + 7 天 Refresh Token（HttpOnly Cookie）
- **强制登出即失效**：通过 force_logout_at 时间戳 + JWT iat 比对，Access Token 立即失效
- **封禁全拦截**：封禁用户的 Access Token 和 Refresh Token 均被拒绝
- **图形验证码**：登录和注册需通过 SVG 图形验证码验证，防止自动化攻击
- **注册限流**：单个 IP 每小时仅可注册 1 次
- **速率限制**：提交和 IDE 运行接口均有固定窗口限流（`windowMs` 内计数超过 `max` 即返回 429）
- **私人令牌（PAT）**：`noldoj_pat_` 前缀 + 32 位随机串，可设权限范围（`read` / `submit` / `write` / `account`）与有效期（含永久）；明文只在创建时返回一次，数据库仅存 SHA-256 摘要与前缀索引；改密、重置密码、封禁、强制登出、删号时自动吊销
- **输入校验**：SQL 注入防护、源码大小限制（128KB）、语言可用性检查
- **沙箱隔离**：用户代码在独立临时目录执行，结束后自动清理

### 私人令牌（PAT）

- **创建入口**：登录后进入「令牌」设置页（`/pages/settings.html`）新建，最多 20 个
- **权限范围**：`read`（GET/HEAD）、`submit`（提交代码、IDE 运行、交卷）、`write`（其余写操作）、`account`（个人资料等 `/users/me*` 写操作）
- **有效期**：预设 7 / 30 / 90 / 180 / 365 天或自定义天数，`0` 表示永久（上限 3650 天）
- **使用方式**：作为 Access Token 使用，`Authorization: Bearer noldoj_pat_...`
- **限制**：不能用于令牌管理、修改密码、免密登录、重置他人密码等凭证类接口；创建接口限流 10 次/小时/用户
- **自检**：`GET /api/v1/auth/tokeninfo` 返回当前凭据类型、对应用户、令牌 scope 与到期时间（免 scope 限制）

### 命令行客户端（NoldOJ CLI）

- **独立客户端**：跨平台命令行客户端 [`noldoj-cli`](https://github.com/dxxjudges/noldoj-cli)，支持 `npm install -g noldoj-cli` 或直接下载 Linux / macOS / Windows 预编译二进制
- **多站点与私人令牌**：`noldoj site add` 配置站点地址与私人令牌，支持多站点切换与 `noldoj auth tokeninfo` 凭据自检
- **终端工作流**：浏览题目、提交代码、查看评测结果、参加比赛，并支持类 `gh api` 的任意接口请求与 `--json` 机器可读输出，便于脚本化
- **文档**：https://nojc.dxxj.de5.net

## 环境要求

### 部署规格（最低 / 推荐）

| 项目 | 最低 | 推荐 | 说明 |
|------|------|------|------|
| **CPU** | 1 核 | 2 核及以上 | 判题并发默认 `(CPU 核数 + 1) / 2`，可用 `NoldOJ_JUDGE_THREADS` 覆盖；核数越多可同时评测的提交越多 |
| **内存** | 2 GB | 4 GB 及以上 | Node 服务、SQLite 与判题子进程共享内存，并发判题与大数据测试点会显著抬高占用 |
| **磁盘** | 2 GB 可用 | 10 GB 及以上 | Windows 一键安装包约 445 MB，另需 `node_modules`、数据库、测试数据与提交记录空间 |
| **端口** | — | 3000/TCP | 默认监听 3000（环境变量 `PORT` 可覆盖）；使用反向代理 / Cloudflare Tunnel 时只需本机可达 |
| **网络** | — | 可访问 GitHub 或 GitCode | 首次初始化需拉取代码并 `npm install`；国内可用 GitCode 镜像，npm 可配 `NPM_REGISTRY` 加速 |
| **浏览器** | — | 近两年的 Chrome / Edge / Firefox / Safari | 前端依赖 WebSocket、ES2020 与现代 CSS，过旧浏览器可能出现页面异常 |

### 依赖版本

| 依赖 | 版本要求 | 用途 |
|------|---------|------|
| **操作系统** | Windows 10+（x64/ARM64）/ Linux（x64/ARM64 glibc）/ Android 7+（Termux ARM64） | 跨平台运行环境（内置 `dxx-judge-kernel` 预编译二进制） |
| **Node.js** | >= 24.x（需内置 `node:sqlite`） | 运行后端服务，内置 SQLite 引擎 |
| **C/C++ 编译器** | Windows：MinGW-w64 / Linux：`g++` / Android Termux：`pkg install clang` | C/C++ 提交代码编译（沙箱无需手动编译） |
| **Python 3** | 任意版本 | Python 代码执行（可选；Linux / Android 自动调用 `python3`） |
| **JDK** | 任意版本 | Java 编译和执行（可选；Windows 一键安装包内为 Java 26） |
| **Git** | 任意版本 | 源码安装及运行 `update.bat` / `update.sh` 升级 |
| **Cloudflared** | 最新版 | Cloudflare Tunnel 公网穿透（可选；仅局域网使用无需安装） |
| **Ollama** | 任意版本 | AI 代码安全审查 / 提示 / 测试数据生成（可选，默认 `qwen3:1.7b`） |

### 部署说明

- **无需外部数据库**：Node.js 24 内置 `node:sqlite`，数据默认位于 `backend/data/NoldOJ.db`，迁移/备份只需复制 `backend/data/`。
- **系统时间需准确**：JWT 过期、比赛/试卷计时、验证码与两步验证均以服务端时间为准，建议开启系统时间同步。
- **权限要求**：Windows 一键安装包需要管理员权限（写入系统 `PATH` 与安装目录）；Linux / Android Termux 以普通用户运行即可，如需 80/443 等特权端口请用反向代理转发，不建议长期以 root 运行。
- **离线部署**：需预先准备 Node.js 运行时、`backend/node_modules`（或内网 npm 镜像），并确保对应平台的 `dxx-judge-kernel` 预编译内核存在，否则判题会 fail-closed 拒绝执行。
- **沙箱兼容性**：Linux 在禁用非特权 userns 的环境（如 Ubuntu 24.04）可设 `CLIJUDGE_SANDBOX_ALLOW_DEGRADED=1` 安全降级；Windows 缺少沙箱内核时默认拒绝判题，仅本地开发可显式设 `NoldOJ_ALLOW_NO_SANDBOX=1`。

## 快速开始

### 安装与启动

#### 方式一：Windows 一键安装包（推荐）

从 [Releases](https://github.com/dxxjudges/NoldOJ/releases/latest) 下载 `OJDependenciesSetup.exe`（约 424MB），需要管理员权限：

- **必选**：NoldOJ 本体、Node.js
- **可选**：MinGW64（C/C++ 编译）、Git、Java 26 (JDK)、Python、Cloudflared
- **仅局域网内使用请勿勾选 Cloudflared**：它只用于通过 Cloudflare Tunnel 把站点暴露到公网，不选时快捷方式指向 `start.bat`，勾选后指向 `st.bat`
- 默认安装到 `C:\NoldOJ\`，完整安装约 1.9GB（只装必选约 120MB），安装完成后会自动执行 `init.bat` 拉取代码并安装后端依赖

#### 方式二：跨平台源码安装（Windows / Linux / macOS / Android Termux）

```bash
# 1. 克隆仓库
git clone https://github.com/dxxjudges/NoldOJ.git
cd NoldOJ

# 2. 一键初始化（检查系统环境、按需安装编译器等、安装后端依赖与沙箱内核）
#    Windows: init.bat        Linux / macOS / Android Termux: ./init.sh
./init.sh
# 非交互自动安装所有缺失环境：./init.sh --yes
# 只检查不安装：./init.sh --no-install
# 国内网络可改用镜像（可选）：
#   NODE_MIRROR=https://npmmirror.com/mirrors/node NPM_REGISTRY=https://registry.npmmirror.com ./init.sh --yes

# 3a. Windows 启动
start.bat

# 3b. Linux 启动（Ubuntu 24.04 等禁用非特权 userns 的环境可加 CLIJUDGE_SANDBOX_ALLOW_DEGRADED=1）
./start.sh

# 3c. Android (Termux ARM64) 安装运行环境并启动
pkg install nodejs clang python git
./start.sh

# 3d. macOS (Apple Silicon) 安装运行环境并启动
xcode-select --install          # 提供 clang / gcc（C/C++ 判题），Java 可选 brew install openjdk
./start.sh
```

国内镜像：`git clone https://gitcode.com/dxxjudges/NoldOJ.git`

**首次启动时自动迁移 problems/ 目录**：
- 若根目录存在 `problems/` 且 `backend/data/problems/` 不存在，启动脚本会自动将其移动到 `backend/data/problems/`
- 迁移成功后，测试数据与数据库同级（`backend/data/`），便于整体备份

### 更新与卸载（独立更新脚本）

v3.0.0 起更新脚本已独立，**`start.bat` / `start.sh` 不再自动 `git pull`**。升级前请先停服，然后执行：

```bash
# Windows 独立更新
update.bat

# Linux / Android Termux 独立更新
./update.sh
```

- **卸载**：将 `NoldOJ` 目录整体删除；如使用过 Windows 一键安装包，可在「设置 → 应用管理」删除不再需要的运行依赖。

### 默认管理员账户

- **用户名**：`admin`
- **初始密码**：随机生成，首次启动时在启动日志 `log/<时间戳>/server.log` 中显示一次（仅此一次；`start.bat` 将服务输出全部重定向到该文件，控制台窗口不显示服务日志）

> **重要**：登录后请立即修改管理员密码！

## 安全说明与免责

> ⚠️ 在启用第三方模组源之前，请务必阅读本节。

1. **Mod 系统的权限说明**：NoldOJ 的 Mod 系统会加载并执行模组代码，这些代码拥有与 NoldOJ 主进程完全相同的权限，可以读写本地数据库文件、访问配置文件、发起网络请求。安装任何模组前，请确认你信任其来源。
2. **官方模组的定位**：官方源中的模组全部由 NoldOJ 维护者本人编写，不收录任何第三方代码。官方模组按「现状」提供，维护者会尽力修复已知问题，但不保证完全没有缺陷。
3. **自定义源的责任归属**：用户自定义源中的模组内容完全由源提供方负责。NoldOJ 不审核、不担保、不分发、不存储其内容，也不参与其开发与维护。
4. **生产环境建议**：学校、机构等正式部署场景，建议**关闭自定义模组源功能**，仅使用官方源模组。
5. **安全反馈渠道**：若发现官方模组存在安全漏洞或版权问题，请通过项目 Issue 页面反馈（{{REPO_ISSUE_URL}}）。维护者会在核实后尽快修复或下架。
6. **免责声明**：在法律允许的最大范围内，NoldOJ 及其贡献者不对因使用本软件、官方模组或第三方模组所造成的任何直接、间接、偶然或后果性损失承担责任。

## 反馈渠道

| 类型 | 渠道 | 说明 |
|------|------|------|
| Bug / 功能建议 | GitHub Issues | 提交前请先搜索已有 Issue |
| 模组问题 | GitHub Issues | 第三方源模组请联系源提供方 |
| 安全漏洞 | dxxtest@outlook.com（标题加 [SECURITY]） | 请勿开公开 Issue，见 SECURITY.md |

本项目为单人维护的开源项目，我通常会在 7个工作日内首次回应，但不承诺具体的修复或实现时间。

一般性使用问题请先查阅文档与已有 Issue，多数常见问题已有答案。

## 测试

```batch
cd backend
npm test            :: 单元 + 数据库测试（不依赖已启动的服务）
npm run lint        :: ESLint 静态检查
npm run test:server :: 黑盒安全/登录测试（需服务已启动，见下）
```

### 前端样式（Tailwind CSS）

页面通过预编译的 `frontend/css/tailwind.css` 静态引入样式，**不再使用运行时 Play CDN**（避免 `cdn.tailwindcss.com should not be used in production` 警告与运行时 JIT 开销）：

```batch
cd backend
npm run build:css   :: 扫描 frontend/pages 与内置 Mod 前端，重新生成 frontend/css/tailwind.css
```

新增或修改 Tailwind 类后需重新执行一次；扫描范围与 `darkMode: 'class'` 见 `backend/tailwind.config.js`，源样式入口为 `frontend/css/tailwind.src.css`（其中的 `@layer components` 收拢了各页原有 `@apply` 组件类）。

- `npm test` 覆盖计分脚本解释器、输出比较、限流、查重、考试/比赛、问卷、Excel 导入、沙箱真实编译、初始管理员口令策略、私人令牌、细化权限管理、内置 Mod 系统与模组商店等共 31 个测试文件、378 项用例。
- 需要数据库的测试自动使用 `%TEMP%\NoldOJ-test\` 下的独立库，**不读写生产库** `backend/data/NoldOJ.db`，测试中断也不会留下脏数据。
- `sandbox.test.js` 会真实调用 g++ 编译 C++，未安装 MinGW 的环境自动跳过这 3 个用例。
- 三处 Excel 导入均提供站内示例文件（含列说明与可照抄的示例行，放在 `frontend/pages/` 由静态服务以根路径提供）：
  | 导入入口 | 示例文件 | 说明 |
  |---|---|---|
  | 试卷编辑页「Excel 导入」（教师及以上） | `/exam-sample.xlsx` | `试卷题目` + `填写说明` 双表；题型/题目/选项/答案/分值/主观题 10 列 |
  | 管理面板 → 用户 → 「导入 Excel」（su） | `/user-sample.xlsx` | `用户` + `填写说明` 双表；`用户名`/`密码`/`昵称`/`角色` 4 列，角色支持中文别名 |
  | 管理面板 → 用户组 → 「Excel 导入」（su） | `/group-sample.xlsx` | `用户名`（必填）+ `昵称`（选填）2 列；导入时另填默认密码，文件里不存密码 |

  三份示例由 `test/sample-files.test.js` 守护：解析器列名或规则变更而示例未同步时测试立即失败，避免用户导入时才踩坑。
- `test:server` 包含 `security.test.js`（CSP/CORS/上传伪装/SPJ 逃逸/登录爆破等黑盒用例，24 项）与 `reset-login.test.js`（已重写为真断言，6 项断言）；执行前须在**另一窗口**以调试模式启动服务（否则登录被验证码 403 拦截）：
  ```batch
  set NoldOJ_CAPTCHA_DEBUG=1
  npm start
  ```
  该变量使验证码接口附带 `code` 供测试自动作答，**仅限测试环境，生产/日常运行严禁设置**。
- 全新环境首次初始化数据库时 admin 口令为随机生成（仅启动日志显示一次）；CI 黑盒测试以 `NoldOJ_INIT_ADMIN_PASSWORD=admin123` 显式指定初始口令以便 `admin/admin123` 登录，日志不回显明文，**仅测试环境使用**。

## 数据库迁移（sql.js → node:sqlite）

v1.8.0 起数据库引擎从 `sql.js`（WASM 内存库，每次写操作整库导出落盘）更换为 Node 内置的 `node:sqlite`（原生 SQLite，同步直写，无需任何 npm 依赖）。

**关键点**：sql.js 导出的数据库文件本身就是标准 SQLite 格式，旧数据**无需转换**，node:sqlite 可直接打开，所有数据原样保留。

### 迁移步骤

1. **停止服务**：关闭 `start.bat` 窗口（务必先停，避免文件占用）。
2. **更新代码**：
   ```batch
   git pull
   ```
3. **安装依赖**：
   ```batch
   cd backend
   npm install
   ```
   > 无需安装数据库驱动：node:sqlite 是 Node.js 内置模块（要求 Node >= 24）。
4. **（可选但推荐）备份并校验旧库**：
   ```batch
   node scripts\migrate-sqlite.js
   ```
   该脚本会：
   - 自动备份 `backend/data/NoldOJ.db` → `NoldOJ.db.backup-<时间戳>`
   - 执行 `PRAGMA integrity_check` 完整性校验
   - 统计全部业务表行数，确认数据完好
5. **启动服务**：
   ```batch
   start.bat
   ```
   启动时 `initDB()` 会自动打开旧库并执行全部 schema 迁移（新增列/表），无需手工干预。

### 说明

- 数据库仍位于 `backend/data/NoldOJ.db`，路径未变。
- 迁移后数据库目录会出现 `NoldOJ.db-wal` / `NoldOJ.db-shm` 文件（WAL 模式，崩溃安全、读写更快），属正常现象，请勿手动删除。
- 如需回滚：用第 4 步生成的备份覆盖回 `NoldOJ.db` 即可。

## 配置说明

### 配置文件

配置以 `config/` 目录下的配置文件为主；另有一批环境变量可覆盖部署行为（`PORT`、`DB_PATH`、`COOKIE_SECURE`、`SANDBOX_TEMP`、`NoldOJ_PROBLEMS_DIR`、`NoldOJ_JUDGE_THREADS`、`TRUST_PROXY`、`OJ_LOG_DIR`、`NoldOJ_ALLOW_NO_SANDBOX`（Windows 缺 `sandbox_runner.exe` 时默认 fail-closed 拒绝判题，设为 `1` 才允许无沙箱回退）等，完整表见 [wiki 配置说明](https://github.com/dxxjudges/NoldOJ/wiki/Configuration)）。

> **配置示例**：`example-config/` 目录提供了 `ai/cors/email/register` 四个配置示例（含字段说明与默认值），
> 可直接 `copy example-config\* config\` 后按需修改。`config/` 目录已在 `.gitignore` 中忽略，
> 不会提交密钥到仓库；`jwt.txt` 缺失时服务启动会自动生成强随机密钥。

#### `config/ai.txt` — AI 能力配置（安全审查 / AI 提示 / 测试数据生成）

三个功能独立开关，`HINT_*`、`TESTDATA_*` 未配置的 URL/Model/Key 自动回退 `SECURITY_*`：

```
CODE_LENGTH_LIMIT=131072
SECURITY_ENABLED=false
SECURITY_URL=http://localhost:11434/api/chat
SECURITY_MODEL=qwen3:1.7b
SECURITY_KEY=
HINT_ENABLED=false
HINT_URL=
HINT_MODEL=
HINT_KEY=
TESTDATA_ENABLED=false
TESTDATA_URL=
TESTDATA_MODEL=
TESTDATA_KEY=
```

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `CODE_LENGTH_LIMIT` | `131072` | 源代码最大字符数 (128KB)，超出直接拒绝 |
| `SECURITY_ENABLED` | `false` | 是否启用 AI 代码安全审查 |
| `SECURITY_URL` | `http://localhost:11434/api/chat` | AI 服务 API 地址（Ollama 或 OpenAI 兼容 `/api/chat`） |
| `SECURITY_MODEL` | `qwen3:1.7b` | 审查模型名称 |
| `SECURITY_KEY` | 空 | AI 服务 API Key（可选，用于需要认证的服务） |
| `HINT_ENABLED` | `false` | 是否启用 AI 提示（学生失败后思路引导） |
| `TESTDATA_ENABLED` | `false` | 是否启用 AI 测试数据生成（教师一键生成测试点） |

#### `config/email.txt` — 邮件发送配置

```
EMAIL_ENABLED=false
RESEND_API_KEY=
EMAIL_FROM=onboarding@resend.dev
```

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `EMAIL_ENABLED` | `false` | 是否启用邮箱功能（注册验证、密码找回） |
| `RESEND_API_KEY` | 空 | Resend API Key |
| `EMAIL_FROM` | `onboarding@resend.dev` | 发件人地址 |

#### `config/cors.txt` — 跨域访问配置

```
CORS_RESTRICTED=true
```

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `CORS_RESTRICTED` | `true` | `true` 仅允许白名单源携带凭据访问 API；`false` 放开限制（反射任意 Origin），供 `@[url](URL)` 内嵌的外部网页跨源调用 OJ API。放开后凭据仍受 SameSite=strict Cookie + localStorage Token 双重保护 |

> 以下配置在 `config/` 缺失时自动生成或采用默认值，无需手动配置：
> - `captcha.txt` — 验证码开关，缺失时默认开启
> - `jwt.txt` — JWT 密钥，缺失时首次启动自动生成强随机密钥
> - `judge.txt` — 判题并发，缺失时按 CPU 核数自动确定

### 核心配置

编辑 `backend/config/config.js`：

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `port` | 3000 | 服务器端口 |
| `jwt.accessSecret` | 内置默认值 | Access Token 签名密钥 |
| `jwt.refreshSecret` | 内置默认值 | Refresh Token 签名密钥 |
| `jwt.accessExpiry` | `15m` | Access Token 过期时间 |
| `jwt.refreshExpiry` | `7d` | Refresh Token 过期时间 |
| `database.path` | `../data/NoldOJ.db` | SQLite 数据库路径 |
| `sandbox.tempDir` | 系统临时目录 | 沙箱工作目录 |
| `sandbox.maxOutputSize` | 64KB | 最大输出大小 |
| `rateLimit.submissions` | 10次/分钟 | 提交频率限制 |
| `rateLimit.ideRun` | 20次/分钟 | IDE 运行频率限制 |

> 验证码开关（`config/captcha.txt`）、JWT 密钥（`config/jwt.txt`，首次启动自动生成）均采用默认值即可，无需手动配置。

## 项目结构

```
NoldOJ/
├── start.bat               # 一键启动脚本
├── st.bat                  # 一键启动脚本（含cloudflare tunnel启动和混合输出）
├── README.md               # 项目说明
├── docs/                   # 官网（GitHub Pages，https://nold.dxxj.de5.net/）
│   ├── index.html          # 官网首页
│   ├── support.html        # 支持页 / FAQ
│   ├── proxyban.txt        # 下载镜像黑名单
│   └── api/                # APIuse.md 接口文档 + openapi.yaml + index.html 渲染页
├── config/                 # 外部配置文件（已被 .gitignore 忽略）
│   ├── ai.txt              # AI 代码安全审查配置
│   ├── email.txt           # 邮件发送配置
│   └── cors.txt            # 跨域访问配置
├── example-config/         # 配置示例模板（复制到 config/ 后修改）
├── backend/
│   ├── config/             # 核心配置（config.js）
│   ├── database/           # 数据库 schema 和初始化（含自动迁移）
│   ├── data/               # 运行时数据：SQLite 库 + 题目测试数据 problems/（自动创建）
│   ├── middleware/         # 认证、限流、管理员操作日志
│   ├── routes/             # API 路由（26 个文件，28 个挂载前缀，155 个处理函数）
│   ├── services/           # 评测引擎 + IDE 评测 + AI 安全审查 + 验证码 + 查重
│   ├── sandbox/            # 代码执行沙箱 + 计分脚本解释器
│   ├── test/               # 测试（29 个文件：`npm test` 单测 345 项 + 黑盒 `test:server` security 24 项 + reset-login 6 项断言）
│   └── src/                # 服务器入口
├── frontend/
│   ├── css/                # 全局样式（含暗色模式覆盖）
│   ├── js/                 # 公共 JS（API 封装、Markdown 渲染、导航栏）
│   ├── favicon.svg         # 网站图标
│   └── pages/              # HTML 页面（49 个页面，全中文界面，支持 Markdown/KaTeX）
├── scripts/                # 工具脚本（种子数据、favicon 添加等）
├── log/                    # 运行日志（按启动时间戳建目录，已被 .gitignore 忽略）
└── data/                   # 上传文件等运行时数据（自动创建）
```

## 角色权限说明（v3.0.0 四套内置预设 + 自定义角色 + 单人覆写）

| 内置预设 | 说明 | 默认权限范围 |
|------|------|---------|
| **用户 (`user`)** | 普通注册用户 | 做题、提交代码、使用 IDE（需登录）、查看提交记录、加入比赛、查看他人资料、发帖/回复讨论、虚拟参赛、查看题单；可单人额外授权 |
| **教师 (`teacher`)** | 题目与教学管理者 | 创建/编辑题目、管理测试点、创建比赛、试卷/作业管理与批改、重测提交、发布文章、文件上传/图床、管理公告、讨论治理、发起代码查重、创建题单 |
| **管理员 (`admin`)** | 站点运营管理者 | 教师全部权限 + 封禁/解封/强制登出用户、用户组与可见性管理、删除提交与任意讨论/文章、分类管理、查看系统状态 |
| **超级管理员 (`su`)** | 最高权限（防自锁） | 全部权限 + 细化权限与自定义角色管理、Mod 模组管理（`mod.manage`）、内置模组商店（`mod.store`）、重置密码、免密登录、管理语言、系统全局开关 |

## 更新日志

### v3.0.0
- **跨平台沙箱核心（CliJudge `dxx-judge-kernel`）**：集成 `dxx-judge-kernel@^1.2.1` 作为主沙箱引擎，通过异步 `spawn` + JSON stdin/stdout 协议运行不阻塞主事件循环；正式支持 **Windows（x64 / ARM64）**、**Linux（x64 / ARM64）** 与 **Android（Termux ARM64）**，免手动编译 `sandbox_runner.exe`；修复 Windows Node.js Low-IL 及 Linux 下 V8/JVM 虚拟内存限制兼容，Linux/Android 自动调用 `python3` 并对配置密钥文件执行 `chmod 0600`
- **独立更新脚本与跨平台启动脚本**：新增 `update.bat` / `update.sh` 独立更新脚本与 `start.sh`（Linux / Android Termux 启动脚本），`start.bat` 移除自动 `git pull`
- **细化权限管理**：原四级硬编码角色升级为 4 套内置预设（`user` / `teacher` / `admin` / `su`），拆出 8 大分组共 49 项细粒度权限，支持自定义角色 CRUD、内置预设调整与一键还原、单用户级 `grant` / `deny` 独立覆写，内置 `su` 防自锁保护；管理后台新增「权限管理」页
- **NeoForge 风格内置 Mod 系统**：实现完整生命周期（发现 → 拓扑排序依赖解析 → 构造 → `DeferredRegister` → `COMMON_SETUP` → 就绪/卸载）与优先级可取消 `EventBus`，同时兼容 `noldoj.mod.json` 与 `META-INF/noldoj.mods.toml`；按 `modId` 强制独立命名空间隔离（API `/api/v1/mods/<id>/*`、页面 `/mods/<id>/*` 自动注入 CSP nonce 与 `window.NOLDOJ_MOD`、SQLite 表 `mod_<id>_*` 经 `ScopedDB` 拦截跨表 SQL、权限 `mod:<id>:*`、顶部导航栏动态挂载），内置示例 Mod `mods/hello_board`；配套独立仓库 `dxxjudges/noldoj-mod`（`studio` 类 MCreator 网页制作器 + `vscode-extension` 插件）
- **题目界面侧边 IDE**：题目详情页新增可拖拽调整宽度的分栏侧边 IDE 工作台，支持多源文件、按题按语言本地自动保存草稿、CodeMirror 语法高亮（离线自动降级为等宽文本框）、样例一键载入自测与「一键测全部样例」自动比对期望输出、快捷键（`Ctrl+Enter` 运行 / `Ctrl+Shift+Enter` 提交）以及侧边栏直接提交评测并实时回显各测试点状态
- **独立编辑页与右侧实时预览**：新增 `problem-edit.html`、`contest-edit.html`、`announcement-edit.html` 并升级 `homework-edit.html`、`problem-set-edit.html`、`article-edit.html`，创建/编辑均跳转至独立页面并在右侧提供实时 Markdown + KaTeX 预览框
- **全量功能列表站点**：新增 `docs/functions/functions.md` 与 `docs/functions/index.html`（仿照 `docs/api/index.html` 自动渲染并配套侧边目录），并在官网、支持中心、API 文档与 README 中加入超链接入口
- **GitHub / Gitee / GitCode 仓库支持**：内置模组商店原生支持 GitHub、Gitee 与 GitCode 仓库主页 / `.git` / `tree` / `blob` / `raw` 链接解析，404 时自动在 `main` / `master` 分支间回退适配并修正相对包下载地址；独立更新脚本 `update.bat` / `update.sh` 支持 `--gitcode` / `--set-gitcode` 镜像更新、自动将旧 Gitee 源迁移为 GitCode，及 GitHub 失败自动回退 GitCode 镜像（`--gitee` / `--set-gitee` 保留为兼容别名）
- **内置模组商店（权限隔离）**：新增细粒度权限 `mod.store`（仅授权用户可见与调用），默认直连新建官方商店仓库 `dxxjudges/noldoj-mod-store` 的 `registry.json`，支持搜索筛选、版本更新检测、防 SSRF 与 SHA-256 完整性校验后一键热安装，管理员（`mod.manage`）可自定义/启停/重置 GitHub / Gitee / GitCode 商店源
- **测试**：新增 `permissions.test.js`、`mods.test.js`、`mod-store.test.js`、`problem-ide.test.js`、`edit-pages-and-docs.test.js` 及跨平台沙箱用例，`npm test` 394 项全通过

### 新增：私人令牌（PAT）/ 隐私政策与用户协议
- **私人令牌**：新增 `personal_access_tokens` 表与 `/users/me/tokens` 系列接口（列表 / 创建 / 吊销），权限范围 `read` / `submit` / `write` / `account`，有效期支持预设、自定义与永久（上限 3650 天），每人最多 20 个，创建限流 10 次/小时；明文仅创建时返回一次，库中只存 SHA-256 摘要与前缀索引
- **凭据自检**：新增 `GET /auth/tokeninfo`，返回当前凭据类型、对应用户、令牌 scope 与到期时间，任何有效凭据均可调用
- **生命周期联动**：修改密码、重置密码、封禁、强制登出、删除用户时自动吊销该用户全部私人令牌
- **前端**：新增 `/pages/settings.html` 令牌设置页，导航栏加入「令牌」入口（桌面与移动端）
- **合规页面**：新增 `/pages/privacy.html` 隐私政策与 `/pages/terms.html` 用户协议，首页页脚、登录页与注册页加入入口与同意提示
- **测试**：新增 `test/personal-tokens.test.js` 13 项
- **文档**：`docs/api/APIuse.md`、`docs/api/openapi.yaml` 补充 PAT 与 tokeninfo 接口说明

### 新增：私信 / CSV 成绩单导出
- **私信**：新增 `messages` 表与 `/messages` 系列接口（会话列表/历史/发送/已读/删除/未读数）。一对一私信按发送方、接收方分别软删，双方都删后物理清理；发送接口 2000 字上限、30 条/分钟限流，拒绝给自己发信与向封禁用户发信；发送后通过 Socket.IO `message` 事件实时推送给双方，导航栏新增信封入口与未读角标，个人资料页新增「发私信」按钮，新增 `/pages/messages.html`
- **CSV 成绩单导出**：新增 `utils/csv.js`（转义、UTF-8 BOM、`Content-Disposition` 中文文件名）。`GET /exams/:id/export.csv` 支持教师导出全员成绩总表（`scope=all`）与学生导出本人成绩单（`scope=mine`，含逐题明细）；`GET /contests/:id/export.csv` 支持教师导出全员排行榜、参赛者导出自己在榜的一行（与排行榜同口径，含封榜截断）。排行榜页、试卷结果页、比赛页均新增导出按钮
- **测试**：新增 `test/messages.test.js`、`test/csv-export.test.js` 共 16 项；`npm test` 332 项通过

### 新增：通知中心 / 错题本 / 每日一题 / AC 公开代码 / 比赛组队
- **通知中心**：新增 `notifications` 表与 `/notifications` 系列接口（列表/未读数/单条已读/全部已读/删除）。判题结束（考试提交除外）、讨论被回复、全局公告发布、比赛邀请都会写入站内通知，并通过 Socket.IO（房间 `user:<id>`，事件 `notification`）实时推送；导航栏新增通知铃铛与未读角标
- **错题本**：新增 `/notebook` 接口。错题由提交记录自动派生（本人有非考试提交且尚无 AC），`notebook_marks` 只保存人工状态（`mastered` / `dismissed`）与笔记；「移出」写 `dismissed` 而不是删标记，避免该题因已有错提交反复出现；新增 `/pages/notebook.html`
- **每日一题 + 打卡**：`GET /daily/today` 按 UTC 日期对公开非考试题目做确定性哈希选题（同一天全站同一题），`POST /daily/checkin` 需当天已有非考试 AC 才允许打卡；新增 `daily_problems`、`daily_checkins` 两表，首页新增每日一题卡片（题目、通过/打卡状态、连续天数）
- **AC 后公开代码**：`users.public_code`（默认开启）与个人资料开关；`GET /problems/:id/ac-submissions` 返回每题最新 AC（排除考试提交，仅作者公开或查看者本人），`GET /submissions/:id/code` 做二次授权（本人/教师及以上/作者公开）；题目页新增「通过代码」区块
- **比赛组队**：`contests` 新增 `team_mode`、`max_team_size`；新增 `contest_teams`、`contest_team_members` 两表与建队/邀请码加入/我的队伍/队伍列表/退出解散接口；排行榜在组队模式下按队伍聚合（队员逐题取最优，未组队者仍以个人身份入榜）；比赛页新增「队伍」标签页，管理台比赛表单新增组队开关与人数上限
- **数据库**：以上新表/新列均在 `database/schema.sql` 与 `db.js` 启动迁移中同步，旧库可直接升级
- **AI 提示比赛禁用**：`POST /problems/:id/hint` 在比赛/虚拟比赛进行中对参赛者直接返回 403（比赛结束后自动恢复）；题目页从比赛入口进入且比赛进行中时不再显示 AI 提示按钮
- **测试**：新增 `test/notifications.test.js`、`test/notebook-daily.test.js`、`test/public-code.test.js`、`test/contest-teams.test.js`、`test/ai-hint.test.js` 共 34 项；`npm test` 316 项通过

### 新增：试卷「问卷」模式（可匿名）
- **问卷开关**：试卷新增 `is_survey`；开启后**不判分、禁用排行榜**（创建/更新/仓库层三重兜底把 `leaderboard_enabled` 归零，`GET /exams/:id/leaderboard` 直接 404），学生端隐藏分数/及格分与排行榜入口，改显示「📋 问卷」「🕵️ 匿名」徽标与不判分提示
- **匿名开关**：`is_anonymous` 仅在问卷模式下生效（非问卷传 true 会被归零）；开启后不记录个人提交：教师提交列表只回参与人数、名单为空，详情与交卷响应均不返回提交时刻
- **提交语义**：问卷交卷不写 `exam_submissions`/`exam_answers`，改为写 `exam_survey_submissions`（`exam_id,user_id` 去重标记，用于「已提交」判定与计数）与 `exam_survey_answers`（仅 `exam_id,question_id,answer`，无个人维度）；每人仅可提交一次，重复提交 400 `ERR_ALREADY_SUBMITTED`；问卷不支持编程题（创建/更新均 400）
- **统计**：`GET /exams/:id/stats` 对问卷走独立分支——参与人数 + 逐题作答分布（选择题按选项计数、判断题按正确/错误计数、填空/大题只给作答人数，不下发原文），不含任何个人身份
- **数据库**：`exams` 新增 `is_survey`、`is_anonymous`（默认 0），新增 `exam_survey_submissions`、`exam_survey_answers` 两表，旧库启动时渐进迁移
- **页面**：试卷编辑页新增问卷/匿名开关（联动禁用排行榜选项、保存前拦截编程题），试卷列表与答题页展示问卷/匿名状态，`stats.html` 新增问卷统计视图
- **测试与文档**：新增 `test/exam-survey.test.js` 8 项（覆盖创建与匿名归零、编程题拦截、交卷不落个人记录、重复提交、匿名详情与名单、统计分布、排行榜 404、普通试卷不受影响）；`npm test` 282 项通过

### 新增：试卷/比赛数据统计
- **统计接口**：新增 `GET /exams/:id/stats`、`GET /contests/:id/stats`；教师/管理员始终可看，实体 `stats_public=1` 时学生也可看
- **聚合口径**：参与人数、交卷/提交与评分状态、分数分布、逐题均分/正确率（比赛为尝试人数/AC 人数/通过率）；与排行榜同口径（每人最佳一次、封榜截断、比赛时间窗、用户组可见性），不返回个人成绩明细
- **开关**：试卷编辑页新增「允许学生查看统计」；比赛创建表单可勾选，管理台比赛列表可一键「公开统计/关闭统计」
- **页面**：新增 `/pages/stats.html?type=exam|contest&id=X`，试卷详情、比赛详情与管理台提供入口
- **数据库**：`exams` / `contests` 新增 `stats_public INTEGER DEFAULT 0`（启动时自动迁移旧库）

### 新增：用户组与实体可见性（题目/比赛/试卷/题单）
- **注册自动入组**：用户注册后自动加入两个组——「所有用户」系统组（`kind=all_users`，全体注册用户）与个人组（`kind=personal`，显示名=用户名、owner 为本人）；由 SQLite `AFTER INSERT ON users` 触发器实现，注册、管理员建号、初始 admin、测试直插等任何建号途径都覆盖，存量用户由启动迁移幂等回填
- **系统组不可退出**：没有任何自助成员变更接口，成员变更仅 admin/su 可执行且对系统组一律拒绝（403 `ERR_FORBIDDEN`）；系统组不可改名/删除
- **组管理（admin/su）**：建组、改名/描述、删除（组仍绑定实体且未 force → 409 `ERR_INVALID_STATE` 并提示受影响类型与数量，`?force=1` 会把受影响实体回退为公开后再删）、加/减成员
- **实体可见性**：题目/比赛/试卷/题单新增 `visibility` 字段，`public`（默认，所有人可见，匿名也算）或 `groups`（仅绑定组成员 + teacher/admin/su 可见）；**仅 admin/su** 能改可见性与绑定组（teacher 改 → 403），绑定 `groups` 时必须至少给一个组
- **访问控制**：列表接口过滤不可见实体（不报错），详情与直连 URL 一律 403（`ERR_FORBIDDEN`，message 形如 `You do not have permission to view this problem.`）；提交、题解、讨论、提示、收藏、词云、榜单等旁路同步生效
- **管理台**：新增「用户组」tab（建组、改名/删组、增减成员、查看已绑定实体），题目/比赛/试卷/题单编辑页新增可见性选择器（公开 / 指定组可见）
- 文档：`docs/api/openapi.yaml` 补齐 `/groups` 系列与四类实体 `/:id/visibility` 端点，以及 `Group`、`GroupMember`、`VisibilityPayload`、`VisibilityInfo` schema
- **用户组 Excel 批量导入（仅 su）**：管理面板「用户组」tab 新增「Excel 导入 / 下载示例」（站内示例 `/group-sample.xlsx`），读 xlsx/xls 的第一个 sheet，列 `用户名`（必填）/ `昵称`（选填，支持 username/账号、nickname/姓名 别名，其余列忽略，首行非表头时按「用户名|昵称」固定列序读取），文件内重复用户名去重，单次上限 500 行；文件中尚不存在的账号自动注册（角色固定 `user`，**不解析文件里的角色，无法借此提权**），默认密码由操作者在导入前输入并确认（≥8 位且含字母与数字或符号，与建号强度一致，不满足整单拒绝），作为**本批次全部新注册账号**的初始口令（不回显、不写入文件）；权限收紧到**仅超级管理员**（admin 及以下按钮禁用并提示「含未注册用户自动注册，需超级管理员」，服务端同样 403），且**仅自定义组**可导入（个人组与「所有用户」系统组 403）；结果按「共 N 行：新增成员 X 人（其中自动注册 Y 人），已在组内 Z 人」汇总并逐条列出失败行「用户名: 原因」（行级失败不影响其它行，整单级错误如超限/缺默认密码/口令不合规则整体 400）；`test/sample-files.test.js` 同步守护第三份示例文件

### v2.1.0
- **新增试卷系统**：支持选择题、判断题、填空题（客观/主观）、大题四种题型
- 试卷 CRUD：教师可创建/编辑/删除试卷，配置时间限制、及格分、最大尝试次数等
- 智能评分：客观题自动评分，主观题支持 AI 评分（Ollama）和教师手动批改
- 试卷提交：学生可作答并提交，支持时间限制和多次尝试
- 题面支持 Markdown + KaTeX 公式（与题目描述一致的渲染管线：renderMarkdown + DOMPurify + renderMathDefaults）
- 试卷编辑页题面实时 Markdown 预览
- 修复 `prose` 类失效：打包的 `tailwind.js` 不含 typography 插件，`prose`/`prose-sm`/`prose-gray`/`dark:prose-invert` 全为空操作；新增预构建 `css/prose.css` 并在 12 个页面引入（7 个页面直接使用 `prose` 类，另 5 个页面公告详情/文章详情/比赛详情/个人资料/管理面板经 `renderMarkdown` 输出的 `prose` 包裹容器间接使用）
- 修复 `@apply` 失效：Play CDN 仅处理 `style[type="text/tailwindcss"]`，`problem.html`/`exam.html`/`exam-edit.html` 三处普通 `<style>` 内的 `@apply` 规则原本不生效（侧栏卡片、答题卡片无底色/圆角/内边距）
- 移除死文件 `frontend/css/app.css`：全仓库 0 引用，且其 `!important` 暗色覆盖会与 Tailwind `dark:` 变体体系冲突
- 重写 `renderMarkdown` 解析器：补上无序/有序列表、引用、表格、围栏代码块、h4–h6 标题与真正的段落级联；行内改为单趟分词（image 先于 link、strong 先于 em），修复 `![图片](url)` 被链接规则吃掉、`$a*b*c$` 被斜体规则拆开、`$5 到 $10` 被误判为公式等缺陷
- 修复嵌入块/公式占位符失效：`\x00` 占位符在 HTML 解析阶段被浏览器丢弃，改用私有区字符 `\uE000/\uE001`；围栏代码块与公式统一抽为占位符，不再参与行内规则与消毒流程
- 代码块可读性：`prose` 的 `--tw-prose-pre-code` 为浅灰色，`<pre><code>` 显式指定前景色
- 管理面板公告预览补上 KaTeX：占位文案一直声明支持公式，但该页未引入 katex 脚本
- `exam.html` 试卷描述容器 `<p>` 改为 `<div>`：包裹 `renderMarkdown` 的块级输出会被浏览器拆出，导致 `<p>` 上的 class 全部失效
- 修复 `@[url]` 内嵌网页失效：helmet CSP 的 `frame-ancestors 'none'` 会拒绝同源 iframe（与 `X-Frame-Options: SAMEORIGIN` 冲突时 CSP 优先），改为 `'self'`，第三方站点仍被拒绝
- 新增 Markdown 交互演示页 `pages/markdown-demo.html`：基础/扩展/嵌入语法的源码与渲染结果对照 + 实时预览编辑器，配套图片 `img/demo-image.svg`
- 试卷题目支持 Excel 导入：试卷编辑页新增「Excel 导入 / 下载模板」，前端解析 xlsx（题型/题目/选项/答案/分值/主观题列名映射，兼容无表头固定列序），输出结构与手动录入一致；解析逻辑抽到 `js/exam-import.js` 并配套 15 项单元测试；另提供站内示例文件 `/exam-sample.xlsx`（示例题目 + 「填写说明」工作表）可直接下载参考
- 前端页面：试卷列表、答题界面、结果展示、教师批改界面
- 导航栏新增"试卷"入口
- 测试隔离：需要数据库的测试改用 `%TEMP%\NoldOJ-test\` 独立库，不再读写生产库 `backend/data/NoldOJ.db`；`sandbox.test.js` 在无 g++ 环境自动跳过真实编译用例
- 测试入口补全：新增 `npm run test:server` 跑黑盒安全套件 `security.test.js` 与 `reset-login.test.js`（需先 `npm start`），README 补「测试」章节说明用法
- 启动时收敛 IDE 运行残留中间态（`pending/pending_review/compiling/running` → `system_error`），与判题恢复 `recoverInterruptedSubmissions()` 对齐，避免崩溃后永远显示"运行中"
- 启动告警：`sandbox_runner.exe` 未编译（回退无隔离的传统模式）、`CORS_RESTRICTED=false`（反射任意 Origin）等高风险状态现在会在启动日志里明确 WARN
- 补日志的静默空 catch：评测后处理、成就检查、题单进度更新、工作目录清理、启动期孤儿进程/残留上传清理——失败不再毫无痕迹
- 清理死代码：移除 v2.0.0 已废弃的 Sandboxie 配置加载（`loadSandboxieConfig()` + `example-config/sandboxie.txt`）、`config.js` 重复 `problemsDir` 键、`server.js` 重复注释、0 引用的 `backend/_assets.json` 与 0 字节 `intro1.mp4`
- 文档与实现同步：验证码章节改为自绘 SVG（opentype.js）、路由 22 文件/162 端点、41 个页面、11 个测试文件、`docs/api/openapi.yaml` 与 `backend/data/problems/` 路径、Node 要求与 `engines` 统一为 >=24，`APIuse.md` 去掉已移除的 Sandboxie 描述
- 引入 ESLint（`backend/eslint.config.js` + `npm run lint`，eslint:recommended，空 catch 允许、未用变量 `_` 前缀豁免）：首跑清零存量 77 项，并顺带修出两处真实运行时缺陷——`GET /api/v1/submissions/:id/detail` 响应引用未定义的 `test_groups`（必抛 ReferenceError）、`routes/problems.js` 有 7 处在函数外引用未导入的 `config`（删题/改题号/测试数据目录清理会抛 ReferenceError），另清理 21 处未使用变量与 5 处无效赋值
- 新增 CI（`.github/workflows/test.yml`）：`lint-and-test` job 跑 `npm ci` + `npm run lint` + `npm test`；`blackbox` job 以 `NoldOJ_CAPTCHA_DEBUG=1` 启动服务并健康检查后跑 `npm run test:server`（24 项）
- 修 CI 首跑两类失败：Linux 判题回退路径 `runUnix: './{exe}'` 给绝对路径拼出 `.//home/...` 致 spawn ENOENT（`executor.js` 改为 `{exe}`，Windows 分支本就不用 `runUnix`）；全新 runner 初始化出随机 admin 口令致黑盒登录 401（新增 `NoldOJ_INIT_ADMIN_PASSWORD` 环境变量覆盖、日志不回显，配套 `init-password.test.js` 3 项）

### v2.0.0
- **重大重构**：移除 Sandboxie 依赖，改用原生三层安全架构（低完整性级别 + Job Object + 受限令牌/AppContainer）
- 新增题目详情页左右分栏布局：左栏题目内容，右栏统计/信息/操作
- 新增比赛上下文支持：从比赛进入题目页显示比赛信息和"返回比赛"按钮
- 新增比赛提交自动关联：比赛中提交自动纳入比赛排行（通过 contest_id 参数）
- 新增 statistics/wordcloud 接口返回 accepted_count 字段
- 新增题目页"复制为 Markdown"按钮
- 移除在线用户列表功能（admin.html、auth.js、users.js 完整清理）
- 修复 api.js 401 错误处理：仅在账号被封禁时清除 token
- 修复删除题目 Internal Server Error（数据库 DELETE 操作添加 try-catch）
- 移除 Sandboxie 配置文件（config/sandboxie.txt 已废弃）

### v1.9.0
- 新增隐私开关：成就/数据看板/收藏三个独立开关，开启后对其它普通用户隐藏（admin/su 始终可见），个人资料页可编辑，他人入口自动置灰
- 成就/数据看板/收藏页面支持 `user_id` 参数查看他人数据（遵循隐私开关）
- 成就、数据看板、收藏 API 文档补全（openapi.yaml / APIuse.md）

### v1.10.0
- 新增超管管理工具：用户管理工具条「+ 创建用户」表单（含随机强密码生成，可直接转告用户首次登录后修改）
- 新增 Excel 批量导入用户：SheetJS 前端解析，支持中英文表头（username/用户名）与角色中文别名（用户/教师/管理员/超管），实时进度汇总，失败项显示原因
- 新增注册开关：管理员可在用户管理面板一键关闭/开放访客自行注册（仅超管可见），落盘 `config/register.txt` 热生效无需重启；关闭后注册接口返回明确提示并跳过限流计数
- 新增题面多样例：`problem_samples` 表 + admin 编辑器动态行管理 + 旧字段幂等迁移 + problem.html 多样例展示
- 新增 Markdown 增强：`@[office](URL)` Office 文档内嵌 / `@[echarts](JSON)` ECharts 图表 / `@[mermaid]...@[/mermaid]` 流程图渲染
- 新增 AI 提示（AI Hint）：学生对题目失败 2 次后可获取方向性算法提示，60 秒冷却
- 新增 AI 测试数据生成：教师可在管理面板一键生成题目测试用例（正常 + 边界），自动写入磁盘
- 新增 Sandboxie-Classic 三层安全隔离：编译/运行均通过 Sandboxie 沙盒包装，模板克隆 + 路径白名单 + AutoDelete，自动检测 Start.exe + SbieSvc 服务，未安装时静默回退

### v1.8.0
- 数据库引擎从 sql.js 更换为 Node 内置 node:sqlite（原生同步直写，零依赖，性能与可靠性大幅提升）
- 新增数据库迁移脚本 `scripts/migrate-sqlite.js`（备份 + 完整性校验 + 数据统计）
- 修复内嵌 URL（`@[url]`）无法显示问题（CSP frame-src 白名单过窄）
- 修复 sandbox 在非管理员用户下 CreateProcessAsUser 报错 (error 5) 的问题

### v1.7.0
- 新增公告系统（全局/比赛公告，置顶展示，Markdown 支持）
- 新增题目标签与难度系统（预置 10 个算法标签，6 级难度，多维筛选）
- 新增代码 Diff 对比功能（同用户同题两次提交逐行对比）
- 新增多文件提交（支持多源文件项目提交）
- 新增 WebSocket 实时推送（Socket.io 评测状态实时更新）
- 新增比赛排行榜冻结（封榜/解冻，手动控制排名展示）
- 新增题单训练计划（题单 CRUD，进度追踪，公开/私有）
- 新增讨论/题解区（楼中楼回复，官方题解置顶，marked.js + DOMPurify XSS 防护）
- 新增虚拟比赛（独立计时，私有排行榜，不影响原比赛数据）
- 新增代码查重（Token + Jaccard 算法，异步执行，并排代码对比，比赛一键查重）
- 验证码开关迁移至 `config/captcha.txt`
- JWT 密钥改为从 `config/jwt.txt` 读取（首次启动自动生成强随机密钥）
- API 路由扩展至 16 个模块、100+ 端点
- 前端页面扩展至 30 个
- 单元测试扩展至 70+ 用例

### v1.6.0
- 新增 SVG 图形验证码替代 Cloudflare Turnstile（svg-captcha 实现，4位字符+干扰线）
- 新增模糊搜索功能（题目、比赛、文章支持忽略空格匹配）
- 新增用户资料预览（排行榜、比赛、文章、提交等所有页面用户名可点击查看）
- 新增图床限制管理（超级管理员可更改单用户图床限额）
- 配置文件体系化：AI/邮件配置改为从 config/ 目录读取，移除环境变量依赖
- AI 配置新增 KEY 字段，启用默认值改为 false，移除 OLLAMA_ 前缀
- 修复 Token 刷新并发冲突（添加刷新锁，统一时间格式）
- 修复暗色模式下 Markdown/KaTeX 元素显示不明显
- 修复比赛排行榜用户名不可点击
- 修复个性签名和个人简介无法显示
- 修复用户权限逻辑（只能管理更低级或自己，不可管理同级）
- 修复 Task 选了分组但不加上分组
- 修复 Zip 一键上传功能
- 题目列表改为一代上
- 更新依赖：新增 svg-captcha，cookie-parser

### v1.5.0
- 新增黑夜模式一键切换，19 个页面全面暗色适配
- 新增用户偏好语言功能，提交和 IDE 自动选中
- 新增 Markdown 嵌入语法：@[bilibili]、@[url]、@[audio]、@[video]
- 新增 IDE 三阶段状态显示（审查中→编译中→运行中）
- 新增 IDE 队列模式，与提交评测相同机制
- 新增 IDE 内存检测
- 新增题目输入输出样例展示（代码框包裹、一键复制）
- 新增题目提示/说明编辑框，提醒填写数据范围
- 新增 AI 安全审查提示词注入防护（14 种模式检测）
- 新增 force_logout_at 机制，强制登出后 Access Token 立即失效
- 新增计分脚本条件括号支持、min/max/abs 函数
- 新增导航栏 Rating 每 30 秒自动刷新
- 新增提交锁：有未完成提交时禁止再次提交，超管及特权用户豁免
- 新增注册限流：单个 IP 每小时仅可注册 1 次
- 新增用户 ID 可复用：删除用户后编号自动回收
- 新增全部页面 favicon 图标
- 新增 OpenAPI 3.0 规范文档
- 新增 55+ 单元测试
- 修复 Ollama 检测逻辑（API 端口探测替代进程名匹配）
- 修复 evaluateSimple 内存变量名错误
- 修复输入框暗色模式不可见
- 图床功能改为仅教师及以上可用
- 语言管理改为仅超级管理员可用
- AI 安全审查改为异步执行，不阻塞提交响应
- IDE 需要登录才能使用

### v1.4.0
- 新增 setup.bat 端口预留和自动添加系统 PATH 环境变量
- 新增 Rating 排行榜页面
- 新增 LM Studio Gemma 代码安全审查，恶意代码自动封禁
- 新增代码长度限制（128KB）
- 新增封禁用户 Access Token 和 Refresh Token 全拦截
- 新增题目/文章编号删除后自动回收复用
- 新增提交记录删除功能
- 移除动态签名功能
- provider 从用户级改为题目/文章级
- Rating 修改后导航栏实时更新

### v1.3.0
- 新增 Markdown + KaTeX/LaTeX 公式渲染（含超链接）
- 新增题目内容默认左对齐
- 新增用户个性签名、个人简介（Markdown）
- 新增 Rating 等级分系统（CE -2, 新 AC +10）
- 新增文章系统、题解功能
- 新增文件上传/图床功能（单用户 2GB 限额）

### v1.2.0
- 新增比赛邀请制、排行榜、非公开题目可见
- 新增首页统计、提交重测、提交删除、提交详情错误说明

### v1.1.0
- 新增自定义计分脚本、测试分组、管理面板 GUI
- 新增 su 免密登录、角色调整
- 新增封禁/解封/强制登出优化

## 常见问题

**Q: 代码提交后一直显示"评测中"？**
A: 检查启动日志 `log/<时间戳>/server.log` 是否有报错（`start.bat` 将服务输出写入该文件）。可能是编译器未安装或路径未配置。

**Q: 内存显示 0KB？**
A: 沙箱模式下内存由 Job Object 测量；回退模式（无 `sandbox_runner.exe`）在 Windows 上每 150ms 用 `tasklist` 轮询内存、超限即杀（标记 `MEMORY_LIMIT`）。若显示 0KB，通常是非 Windows 回退或 `tasklist` 无采样（进程过早退出），不代表回退模式不测内存。确保 `sandbox/sandbox_runner.exe` 存在（start.bat 每次启动都会从源码重新编译，需 g++）。

**Q: 如何添加新语言？**
A: 以超级管理员登录，进入"语言"管理页面，填写编译/运行命令即可。

**Q: 自定义计分脚本怎么写？**
A: 使用 `@变量` 赋值、`if/fi` 条件判断（支持括号）、`min()`/`max()`/`abs()` 函数。详见 API 文档中计分脚本部分。

**Q: 如何在题目描述中使用公式？**
A: 行内公式用 `$E=mc^2$`，块级公式用 `$$\sum_{i=1}^{n} i$$`。

**Q: 如何嵌入视频/网站？**
A: Bilibili 用 `@[bilibili](BV号)`，任意网站用 `@[url](URL)`，音频 `@[audio](URL)`，视频 `@[video](URL)`，Office 文档用 `@[office](URL)`（须公网 https），ECharts 图表用 `@[echarts]({JSON})`，Mermaid 流程图用 `@[mermaid]` 与 `@[/mermaid]` 包裹多行文本。

**Q: AI 安全审查如何配置？**
A: 编辑 `config/ai.txt` 文件。将 `SECURITY_ENABLED` 设为 `true` 启用审查，通过 `SECURITY_URL` 设置 AI 服务地址（默认 `http://localhost:11434/api/chat`），`SECURITY_MODEL` 设置模型名称（默认 `qwen3:1.7b`），`SECURITY_KEY` 设置 API Key（可选，用于需要认证的服务）。

**Q: 验证码是如何工作的？**
A: 系统自绘 SVG 验证码：启动时用 opentype.js 把捆绑字体的字形转成 `<path>` 轮廓（答案字符串不写入 DOM，天然免疫 DOM 读取），生成 4 位随机字符（排除易混淆的 O/0/I/1，随机数走 `crypto.randomInt`），叠加干扰线与湍流扭曲防 OCR。用户登录/注册时需输入验证码，验证后立即销毁（一次性使用），5 分钟内有效。点击验证码图片可刷新。验证码开关通过 `config/captcha.txt` 中 `CAPTCHA_ENABLED` 控制（设为 `true` 启用，`false` 关闭）。

**Q: 如何修改某用户的图床限额？**
A: 以超级管理员登录，进入用户管理页面，找到目标用户，点击编辑按钮即可修改单文件大小限制和总存储空间。只能管理权限等级低于自己或自己的账号。

**Q: 如何搜索题目/比赛/文章？**
A: 在列表页顶部的搜索框输入关键词即可。搜索支持模糊匹配并忽略空格，例如搜索 `a+b` 可匹配 `A + B Problem`。

**Q: 讨论区如何使用？**
A: 在题目详情页切换到"讨论"Tab 即可查看和发帖。登录用户可发帖、回复（楼中楼最多两层）、编辑/删除自己的帖子。教师可置顶、标记官方题解、锁定讨论。管理员可删除任意帖子。讨论内容支持 Markdown 渲染（marked.js）并经过 DOMPurify XSS 防护。

**Q: 虚拟比赛是什么？**
A: 对已结束的比赛，你可以发起"虚拟参加"获得一个私有实例。计时从你点击"开始"起算，时长等于原比赛时长，期间不可暂停。关闭浏览器计时不停（以服务端时间为准）。你的提交会计入虚拟排行榜但不影响原比赛数据。同一比赛只能虚拟参加一次。

**Q: 代码查重如何使用？**
A: 以教师及以上身份登录管理后台，在题目管理点击"查重"按钮即可对该题发起查重。查重在后台异步执行，报告页实时显示进度。结果按相似度排序：≥85% 高度相似（红）、≥70% 疑似相似（橙）。点击"查看详情"可并排对比两份代码，相同 token 金色高亮。比赛结束后可在比赛管理点击"一键查重"对全部题目发起查重。

**Q: 数据库在哪里？**
A: 默认在 `backend/data/NoldOJ.db`，SQLite 格式，由 Node 内置 node:sqlite 驱动（v1.8.0 起），所有数据在重启后保留。

## 许可证

MIT


