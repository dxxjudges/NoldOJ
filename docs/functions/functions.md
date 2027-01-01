# NoldOJ v3.0.0 全量功能列表

本文档按模块完整梳理 **NoldOJ v3.0.0** 当前已实现的全部功能能力、页面入口与技术特性，覆盖评测内核（多语言自动检测、编译选项白名单、批量重判）、题库与侧边 IDE、比赛（ACM/OI 赛制与渐进放题）/试卷/作业/题单、社区互动（含评论点赞与全站检索）、AI 能力、细粒度权限、内置 Mod 生态及跨平台部署运维（自动备份）。

> 官网：https://nold.dxxj.de5.net/ ｜ 支持中心：https://nold.dxxj.de5.net/support.html ｜ API 文档：https://nold.dxxj.de5.net/api/ ｜ GitHub：https://github.com/dxxjudges/NoldOJ ｜ GitCode 镜像：https://gitcode.com/dxxjudges/NoldOJ

---

## 总览与技术规格

| 维度 | 说明 |
| --- | --- |
| **定位** | 跨平台轻量级开源在线评测与教学管理平台（Online Judge + 教学/考试/作业/社区一体化） |
| **支持平台** | Windows 10+（x64 / ARM64）、Linux（x64 / ARM64 glibc）、Android 7+（Termux ARM64） |
| **后端技术栈** | Node.js ≥ 24（内置 `node:sqlite`，零外部数据库依赖）、Express 4、Socket.IO 4、Helmet CSP Nonce |
| **评测内核** | CliJudge 独立预编译沙箱内核（`dxx-judge-kernel@^1.4.0`），异步 `spawn` + JSON 协议非阻塞通信 |
| **前端技术栈** | Tailwind CSS（全站黑夜模式）、CodeMirror 5（支持离线降级）、KaTeX 数学公式、DOMPurify、ECharts、SheetJS |
| **扩展能力** | NeoForge 风格内置 Mod 系统（强制按 `modId` 命名空间隔离）+ 权限隔离多源（GitHub / Gitee / GitCode）模组商店 |

---

## 1. 评测核心与跨平台安全沙箱

### 1.1 CliJudge 跨平台沙箱内核（`dxx-judge-kernel`）
- **零手动编译**：执行 `npm install` 即自动安装 Windows / Linux / macOS / Android 预编译二进制，不再要求手工编译 `sandbox_runner.exe`。
- **Windows 多层隔离**：`CREATE_SUSPENDED` 挂起创建 + Job Object（`KILL_ON_JOB_CLOSE` 强杀整棵进程树、禁用 `BREAKAWAY`）+ 受限令牌（`LUA_TOKEN` + `WRITE_RESTRICTED`，剥离高危特权）+ Low IL 完整性降级 + 最小环境变量白名单（Node.js 自动适配防 `0xC0000142`）。
- **Linux 多层隔离**：Linux Namespaces（`user / mnt / pid / net / ipc / uts`）+ 只读根文件系统 + seccomp 拦截危险系统调用 + `RLIMIT_*` 限额；支持在禁用非特权 userns 的环境（如 Ubuntu 24.04 AppArmor）通过 `CLIJUDGE_SANDBOX_ALLOW_DEGRADED=1` 安全降级；针对 V8 / JVM 多线程运行时自动切换堆上限参数与事后内存校验，避免虚拟地址空间死锁。
- **Android Termux 适配**：内置 `android-arm64` 预编译内核，非 root Termux 环境启动自动降级 userns 并保留 seccomp、RLIMIT 与进程组整组击杀。
- **macOS Apple Silicon 适配**：`dxx-judge-kernel` ≥ 1.5.0 提供 `macos-arm64` 预编译内核，通过 Seatbelt（`sandbox_init` + SBPL 规则限定写盘、网络与 exec）+ `RLIMIT_*` + 5ms 轮询统计内存实现隔离；Intel Mac 无预编译内核，判题默认 fail-closed。
- **异步非阻塞与 Fail-Closed**：后端全程通过异步 `spawn` 调用内核，不阻塞主事件循环；内核不可用时默认拒绝判题，不静默回退裸跑（仅开发显式设置 `NoldOJ_ALLOW_NO_SANDBOX=1` 时放行）。
- **独立临时工作目录**：每次编译与运行在独立临时目录中执行，结束后自动清理；沙箱诊断日志写入 `log/sandbox.log`。

### 1.2 多语言评测与队列机制
- **内置 5 种语言**：C、C++、Python 3（Linux / macOS / Android 自动调用 `python3`）、Java、JavaScript（Node.js）。
- **动态语言管理**：拥有 `language.manage` 权限的超管可在 `/pages/languages.html` 动态新增、编辑、启用/禁用或删除语言及其编译/运行命令模板。
- **语言矩阵自动检测（一期：本机探针）**：`POST /api/v1/languages/detect` 逐个编译并运行 hello world，确认工具链真实可用并记录版本号；默认 dry-run 只返回影响范围（新增/刷新/停用/删除），前端二次确认后才落库。`auto=1` 的条目由检测维护，人工改过命令即降为 `auto=0`，重检只补版本不覆盖配置；本机未检出且无历史提交引用的自动语言会被删除（有引用仅停用），历史提交的语言文本快照不受影响；服务首次启动自动检测一次（可 `NOLDOJ_SKIP_LANG_PROBE=1` 关闭）。
- **编译选项白名单（题目级）**：每道题可按语言配置优化等级（`O0`~`O3`）、C 标准（`c11/c17`）、C++ 标准（`c++17/c++20/c++23`）与静态链接，只接受枚举值，服务端二次校验后翻译为固定 argv 追加到编译命令末尾，杜绝任意编译参数注入，也不改变评测语义。
- **多源文件提交**：支持多文件标签编辑与打包编译评测（按语言推断默认主文件名）。
- **并发队列与实时推送**：多线程并发判题队列（默认 `(CPU 核数 + 1) / 2`，可配 `MAX_THREADS`），通过 WebSocket（Socket.IO）实时推送 `pending / compiling / running / judging / accepted` 等状态，服务重启时自动收敛残留中间态。
- **精确资源计量**：每个测试点精确记录耗时（ms）、峰值内存（KB）、退出码与输出内容；源代码长度硬上限 128KB（可配置），最大输出保护 16MB。
- **单测试点差异化限制**：每个测试点可单独设置时限（1~10000ms）与内存（1~1024MB），留空沿用题目默认；越界或非整数在接口层直接拒绝（整批不落库），前端编辑与批量设置同步做边界提示，不会被静默钳制。
- **远端分布式评测机（`/api/v1/judge-worker/*`）**：支持开启 `REMOTE_JUDGE_ENABLED=true` 并配置 `JUDGE_WORKER_TOKEN` 鉴权，将评测任务交给一台或多台独立评测机（`judge-worker/`，零数据库依赖）执行；协议提供 `heartbeat`（在线监控与续租）、`claim`（原子领取）、`result`（结果与明细回传并统一触发后处理）、`workers`（在线状态查询）与大测试数据文件受控下载，并内置任务租约超时自动回收。**语言+版本上报与交集**：评测机启动探测本机工具链并随心跳上报 `languages: [{name, version}]`，后端取「全部在线且已上报语言的评测机」的交集（版本一致才回填版本号），通过 `GET /judge-worker/workers`、`GET /languages/workers` 与 `GET /system/status` 暴露，避免把语言派发到不支持的评测机；自定义语言可用 `JUDGE_EXTRA_LANGUAGES` 声明。

### 1.3 题型、比对模式与自定义计分
- **7 种题目类型（与 CliJudge 对齐）**：传统题（`traditional`）、文件 IO（`file_io`，等价 `io_mode=file`）、交互题（`interaction`）、自交互题（`self_interaction`，可选中间程序链式运行）、通信题合并编译（`communication`）、通信题 grader 主进程（`communication_exec`）、提交答案（`answers_only`）。旧值 `interactive` / `submit_answer` 仍可识别。
- **输出比对方式**：严格文本（`text_strict`）、宽松文本（`text_relaxed`）、逐行（`text_line`）、忽略空白（`text_no_space`）、浮点容差（`real_number` 及 CliJudge 的 `float_abs` / `float_rel` / `float_all`）、Special Judge（`spj` / `spj_lemon` / `spj_testlib`，独立隔离沙箱校验，阻断 `require` / `process.env` 等越权访问）。
- **动态测试数据**：支持内嵌 C++ 测试点生成器（`generator_code`）或外部生成器（`generator_exe`），评测前以测试点编号为参数运行并读取 `data.in` / `data.out`。
- **交互与通信**：交互器源码（`interactor_code`）或外部交互器（`interactor_data`）与选手双向管道通信，支持 testlib 风格 `verdict` / `score` 判定；通信题通过 `grader_files` 合并编译或由 grader 作为主进程启动选手。自交互题可复用同一组 `interactor_*` 字段作为中间程序，由内核（≥ 1.6.0）链式运行：选手 stdout → 中间程序 stdin → 对端选手 stdin，中间程序失败按系统错误处理。
- **导入导出完全兼容 CliJudge**：`version:1` 的 `{problem, test_cases}` 结构、`case_<sort_order>` 命名、ZIP 内 `problem.json` + `testdata/*.in|.out` 文件引用，全字段往返；完整字段与目录结构见 [题目包格式](https://nold.dxxj.de5.net/problem-package/)。
- **子任务系统（Subtask）**：支持简单模式与高级分组模式；可为每个测试分组设置满分、聚合策略（`sum` / `min` / `max` / `min_score` / `max_time` / `custom`）及前置依赖分组（依赖未通过自动 `skipped`）。
- **自定义计分脚本**：支持题目级与分组级自定义计分脚本，内置变量（`@statusX`、`@scoreX`、`@timeX`、`@memoryX`、`@total_score`、`@final_status` 等）、算术/位/逻辑运算、`if/else/fi` 条件分支及 `min/max/abs` 函数。

### 1.4 批量重判（一期 + 二期 Rating 联动）
- **筛选与预览**：按题目 / 比赛 / 用户三种范围筛选已结束判定的提交，先 `POST /api/v1/rejudge/preview` 预览影响条数（单批次上限 2000），确认后创建批次。
- **低优先级限速调度**：复用既有单条重判链路（`resetForRejudge` + 重新入队），全局每秒最多投递 1 条，重判风暴不会饿死正常提交队列；服务重启后自动续跑未完成批次。
- **审计可追溯**：每条提交保留「旧判定/旧得分 → 新判定/新得分」对照，`rejudge_items` 上 `UNIQUE(batch_id, submission_id)` 保证重试/重启不重复审计。
- **榜单快照与变化量**：创建时固化榜单快照（按用户聚合的解题数/得分），结束后 `GET /api/v1/rejudge/batches/:id/diff` 输出名次、解题数与得分变化量供人工核对；可随时取消剩余条目。
- **Rating 平滑回填（二期）**：重判本身不改 Rating（判题收口经 `isRatingSuppressed` 跳过评分与首 AC 占位）。批次结束后按「解题状态变化」（未解→已解记为胜局、已解→未解记为负局）用 Glicko-2 推演每个受影响用户的 Rating 变化量，存为 `rating_plan`；`GET /rejudge/batches/:id/rating-diff` 只读展示，`POST /rejudge/batches/:id/apply-rating` 由管理员确认后一次性写入（`rating_applied_at` 幂等，不重复叠加）。
- **管理入口**：管理面板「批量重判」页签可预览、创建、查看进度、榜单变化量与 Rating 变化量，并对已结束批次一键应用 Rating 回填。

---

## 2. 题库、独立编辑页与在线 IDE

### 2.1 题库浏览与筛选
- **多维检索**：支持标题/编号模糊搜索、6 级难度筛选（入门到困难）、题目分类筛选、多标签联合筛选、按最新/通过率/提交数排序，URL 参数同步方便分享。
- **题面富文本渲染**：支持标准 Markdown、表格、围栏代码、KaTeX 行内/块级数学公式、自定义嵌入语法（`@[bilibili](BV号)`、`@[url](URL)`、`@[audio](URL)`、`@[video](URL)`），配合 DOMPurify 全链路防 XSS。
- **题目详情辅助**：一键复制单组样例输入/输出、一键导出整道题面为 Markdown、查看公开题解、查看作者公开的 AC 代码、题目收藏、AI 思路提示、题目讨论区。

### 2.2 独立题目编辑页与右侧实时预览（`/pages/problem-edit.html`）
- **独立页面跳转**：从管理面板、题库页或题目详情页新建/编辑题目均跳转至独立全屏编辑页，不再局限于折叠表单。
- **右侧实时题面预览框**：左栏编辑表单与右栏实时题面预览并排联动，所见即所得呈现标题、资源限制徽章、题目背景、题目描述、输入/输出格式、全部多组样例卡片与提示（实时渲染 Markdown 与 KaTeX 公式），支持窄屏切换、固定定位与独立滚动条。
- **题目 AI 独立设置面板**：编辑态内嵌 AI 设置卡片（`hint` / `testdata` / `security`），支持按题单独启停或覆盖端点 URL、模型与 API Key。
- **完整字段管理**：支持题型（含文件 IO）、时限（1~10000ms）、内存（1~1024MB）、比对模式（含浮点容差与 SPJ 代码）、简单/分组模式、难度、允许语言、编译选项（C/C++ 优化等级、标准版本与静态链接白名单）、公开/隐藏状态、提供者、多分类与多标签绑定、多组样例增删与上下排序、用户组可见性设置。
- **测试数据与维护工具**：支持单点编辑、批量添加、一键批量设置分数/时限/内存、ZIP 批量上传、AI 自动生成测试数据、题目 ZIP 导入/导出、题目重编号（`problem.reindex`，同步迁移关联记录）。
- **测试数据体检（零依赖只读）**：`GET /api/v1/problems/:id/testdata/audit` 与测试点面板「数据体检」入口，检查同一输入对应多个标准答案（无 SPJ 必然误判）、重复测试点、空输出、NUL/控制字符、CRLF、行尾空格、超大用例、空子任务与分值异常，并输出输入/输出字节区间、数值极值、最大用例 Top5 与 checker 覆盖度建议（浮点输出 vs 严格比对、SPJ/交互器未配置等）。

### 2.3 题目界面侧边 IDE 工作台
- **可拖拽分栏**：在题目详情页（`/pages/problem.html`）一键开启/收起侧边 IDE，支持拖动中间分隔条自由调整左右宽度比例（双击恢复默认）并持久化用户偏好；窄屏设备自动切换上下排布。
- **专业代码编辑**：集成 CodeMirror 5 语法高亮、括号匹配/自动补全、当前行高亮与暗色主题同步；无外网 CDN 时自动降级为原生等宽文本框（支持 Tab 缩进），确保内网离线可用。
- **多文件与草稿保护**：支持多源文件标签（添加/重命名/删除）、一键插入常用语言模板、按「题目 + 语言」自动本地保存草稿。
- **样例联动与批量自测**：每组题面样例旁提供「载入调试」按钮一键填入标准输入；支持单组「运行调试」（`Ctrl+Enter`）和「测全部样例」批量执行，自动比对实际输出与样例期望输出并并排高亮差异。
- **侧边直投实时判题**：支持直接在侧边 IDE 点击「提交评测」（`Ctrl+Shift+Enter`），完整兼容普通题、比赛、虚拟比赛与作业上下文，无需跳转页面即可实时显示判题状态、得分、耗时、内存与各测试点结果。

### 2.4 独立在线 IDE 与提交详情
- **独立在线编程页（`/pages/ide.html`）**：完整语言切换、自定义标准输入，审查 → 编译 → 运行三阶段实时状态，显示退出码、耗时与峰值内存。
- **提交记录与差异对比（`/pages/submission.html`）**：展示各测试点/子任务得分、编译输出、源码多文件浏览、与上次提交的代码行级 Diff、Wrong Answer 输出差异对比、教师重测与删除提交。

---

## 3. 比赛、虚拟比赛与组队

### 3.1 比赛创建与独立编辑页（`/pages/contest-edit.html`）
- **独立编辑与右侧预览**：新建与编辑比赛跳转至独立页面，左侧配置标题、Markdown 比赛说明、起止时间、封榜时长、统计公开开关、组队模式与最大队伍人数、隐藏状态与用户组可见性，右侧实时预览比赛卡片与说明渲染效果。
- **赛制配置（ACM / OI）**：可选择 ACM 赛制（可配每次错交罚时分钟数，默认 20）或 OI / IOI 总分制（累计每题得分含部分分）；支持「开场全放」与「按间隔渐进放题」（第 i 题在开场 i×间隔 分钟后解锁），服务端对枚举与边界做校验，缺放题间隔直接拒绝。
- **多赛制模板**：内置 `icpc`（ACM 20 罚时）、`cf`（ACM 10 罚时）、`oi`（总分制）、`ioi`（总分制 + 30 分钟渐进放题）、`weekly`（ACM + 20 分钟渐进放题）等模板，创建时传 `template` 或编辑页下拉即可一键套用；`POST /contests/:id/apply-template` 可对已有比赛追加套用，显式字段始终优先于模板。
- **赛题与选手一站式管理**：在编辑页内直接添加/移除比赛题目（支持自定义题号别名如 `A / B / C`）、邀请指定用户参赛或移除参赛者。

### 3.2 比赛运行与排行榜
- **赛前防泄题**：未开赛前普通选手无法查看赛题列表或通过直猜题号提交代码。
- **实时排行榜与封榜**：ACM 赛制按「解题数降序 → 罚时升序 → 总耗时升序」、OI 赛制按「总分降序 → 总耗时升序」实时计算排名（前三名金银铜标识，ACM 同时展示罚时），支持赛末自动封榜与管理员手动解冻（`contest.unfreeze`）。
- **渐进放题**：未到解锁时间的题目在比赛页显示为「未解锁 + 开放时间」占位，不提前泄露标题；解锁前的提交不计入榜单（staff 视角不受限）。
- **比赛组队模式**：支持创建队伍、8 位邀请码加队、退队、转让队长、解散队伍；组队榜按队伍内每题最佳成绩聚合，未组队选手仍以个人计入榜单。
- **虚拟比赛（`/pages/virtual-contest.html`）**：已结束的比赛支持个人发起虚拟参赛，按服务端时间独立计时并生成私有虚拟排行，不影响原比赛数据。
- **赛后工具**：比赛专属公告、聚合统计页面（`/pages/stats.html`）、排行榜 CSV 导出（教师全员 / 学生本人，ACM 输出解题数与罚时、OI 输出总分）、赛后一键全题代码查重、**AI 赛后总结报告**（严格限制仅在 `end_time <= now` 完全结束后可用）。
- **比赛回放（`/pages/contest-replay.html`）**：赛后提供事件流回放（`GET /api/v1/contests/:id/replay`），按比赛时间窗返回全部有效提交及其 `elapsed_seconds`；前端提供进度条与播放/暂停，按 ACM 罚时或 OI 总分实时重算榜单；进行中仅 staff 可查看已发生事件。
- **参赛证书（`/pages/certificate.html`）**：赛后本人（或 staff）可生成参赛证书（`GET /api/v1/contests/:id/certificate/:uid`），返回名次、解题数、总分与签发时间，前端 A4 横向打印样式，浏览器「打印 / 另存为 PDF」即可导出。
- **比赛 AI 独立设置**：在比赛编辑页可单独配置 `hint`（比赛中默认禁用，可显式开启）、`security` 与 `summary`（含自定义模型与上下文预算）。
- **比赛包导入导出**：比赛列表页「导入比赛包」、比赛详情页「导出比赛包」（`GET /api/v1/contests/:id/export`、`POST /api/v1/contests/import`），JSON 内嵌每道题的完整题目包，导入时重建题目与别名/排序，不携带参赛与提交数据；字段说明见 [题目包格式 · 比赛包](https://nold.dxxj.de5.net/problem-package/)。

---

## 4. 试卷、问卷与作业系统

### 4.1 试卷与问卷系统（`/pages/exams.html`、`/pages/exam-edit.html`）
- **5 种题型支持**：单选题、判断题、填空题（自动判分 / 人工批改）、主观大题、试卷内嵌编程题（考试隔离提交，不泄露到全站记录）。
- **独立编辑与实时预览**：支持每道题实时 Markdown + KaTeX 预览、Excel 批量导入题目（含模板下载与示例文件）、配置限时/及格分/最大尝试次数/开考时间窗/自动封榜/提交后是否显示答案/用户组可见性。
- **多模式评分**：客观题自动秒判；主观题支持本地/远程 AI 自动评分与教师人工批改（`/pages/exam-grading.html`）。
- **考后 AI 总结与独立设置**：严格限制仅在试卷存在合法 `end_time <= now` 完全结束后可生成 AI 总结报告（问卷自动遵守匿名保护）；试卷编辑页可单独配置 `security`、`grading`（与 `allow_ai_grading` 双向同步）和 `summary`。
- **问卷模式**：支持切换为不判分、无排行榜的问卷模式，可选匿名作答（仅统计人数与分布，不关联个人身份）。
- **成绩预警（`/pages/stats.html`）**：教师在试卷统计页可设置阈值（分数或百分比，缺省取及格分）查看低于阈值的学生名单与分差，并列出得分率不足 60% 的薄弱题目；作业侧同样提供 `GET /api/v1/homeworks/:id/warnings`。
- **榜单与导出**：支持试卷排行榜（含封榜）、聚合统计与全员/个人 CSV 成绩单导出。
- **试卷包导入导出**：试卷列表页「导入试卷包」、试卷页「导出试卷包」（`GET /api/v1/exams/:id/export`、`POST /api/v1/exams/import`），JSON 包含试卷设置与逐题内容，编程题内联题目配置与测试点，导入时重建内部题目；字段说明见 [题目包格式 · 试卷包](https://nold.dxxj.de5.net/problem-package/)。

### 4.2 作业系统（`/pages/homeworks.html`、`/pages/homework-edit.html`）
- **独立编辑与右侧实时预览**：左侧配置作业基本信息、起止时间窗、及格分、可见性/公开/隐藏开关及逐题内容（选择、判断、填空、大题、关联题库编程题，可设单题最大提交次数），右侧实时预览完整作业说明与各题题干/选项（Markdown + KaTeX）。
- **逐题提交与自动回填**：普通题逐题提交保存，编程题跳转提交后判题完成自动回填作业得分；支持教师待批改列表与逐题评语、作业排行榜、统计看板与 CSV 成绩导出。
- **作业包导入导出**：作业列表页「导入作业包」、作业详情页「导出作业包」（`GET /api/v1/homeworks/:id/export`、`POST /api/v1/homeworks/import`），JSON 格式、编程题内嵌完整题目包，可跨站点重建；字段说明见 [题目包格式 · 作业包](https://nold.dxxj.de5.net/problem-package/)。

### 4.3 答题卡悬浮面板（试卷 / 比赛 / 作业通用，`frontend/js/answer-sheet.js`）
- **题目完成情况示意**：右侧常驻「答题卡」以题号网格展示逐题状态——绿=已做/已通过、黄=评测中或待批改、红=已提交未通过、灰=未做；试卷页随选择/填空/大题输入与编程题评测状态实时刷新，作业页按提交次数与待批改状态着色，比赛页取本人（含组队）排行榜条目按 AC/未通过着色，未解锁题置灰不可点。
- **一键跳转定位**：点击题号平滑滚动到对应题目卡片（试卷、作业）；比赛页跳转对应题目详情并保留 `contest_id` 上下文，未解锁题给出提示。
- **剩余时间常显**：时间行展示限时剩余（以服务端 `attempt_started_at` 锚定，并与考试窗口 `end_time` 取较小值）、考试/作业截止倒计时或比赛「距开始 / 距结束」，未设时间限制显示「不限时」，临近截止按黄/红分级提示，活动结束后显示「已结束 / 已截止」。
- **折叠与移动端适配**：面板可收起为「📋 答题卡 已做 x/n」胶囊，窄屏（<1280px）默认收起避免遮挡作答区；三页共用同一组件，面板样式类已纳入 Tailwind 构建扫描，深浅色主题同步。

---

## 5. 题单、学习工具与个人成长

### 5.1 题单系统（`/pages/problem-sets.html`、`/pages/problem-set-edit.html`）
- **独立编辑与右侧实时预览**：创建与编辑题单均跳转至独立编辑页，支持 Markdown + KaTeX 题单说明、公开/私有与用户组可见性配置、按标题搜索快速追加题目与顺序调整，右侧实时预览题单介绍与题目清单。
- **进度追踪**：列表页与详情页直观展示每位用户的完成数量、完成百分比进度条与逐题 AC 状态标记。

### 5.2 个性化学习闭环
- **每日一题**：首页展示每日推荐题目，支持连续打卡与历史追踪。
- **错题本（`/pages/notebook.html`）**：自动汇总未通过的题目，支持记录复盘笔记、标记掌握状态与快速重试。
- **题目收藏（`/pages/favorites.html`）**：一键收藏/取消收藏题目并集中管理。
- **个人数据看板（`/pages/dashboard.html`）**：提交热力日历、难度分布、语言分布、通过趋势图表（ECharts）与题目词云（`/pages/wordcloud.html`）。
- **Rating 与成就（`/pages/rating.html`、`/pages/achievements.html`）**：基于 Glicko-2 的动态评分（首次 AC 与题目难度对局，编译错误不再扣分；维护 RD 与波动率）、等级称号体系，支持排行榜隐藏开关；手动改分重置 RD/波动率；多维度成就自动解锁与展示。
- **AC 代码公开**：个人设置可自主选择是否在 AC 后向其他登录用户公开通过代码（考试提交永久保密）。
- **个人中心双栏实时预览与昵称编辑（`/pages/profile.html`）**：本人进入编辑态后采用双栏布局，左侧编辑昵称、个性签名、Markdown+KaTeX 个人简介与隐私开关，右侧固定显示实时预览框并带独立滚动条。
- **统一设置中心（`/pages/settings.html`）**：标签页整合昵称资料、双邮箱换绑、密码修改、PAT 私人访问令牌与图床上传（原 `/pages/upload.html` 保留兼容并提示跳转至设置中心）；「邮箱与密码」页内含 **AI 使用额度**只读卡片，按功能展示当日已用/上限/剩余（不限量时显示「不限量」）。
- **知识点图谱（`/pages/knowledge-graph.html`）**：知识点 CRUD（教师，`problem.edit`）与题目多对多打标；图谱页用 ECharts 力导向图展示节点（关联题目数决定大小）与同题共现边（权重=共现题目数），节点可拖拽、缩放。
- **学习路径（`/pages/learning-paths.html`）**：教师创建公开/私有路径并按顺序编排题目（整体替换、保序去重），学生按推荐顺序刷题；详情页登录后展示本人完成进度条与逐题「已通过」标记。

---

## 6. 社区互动与内容管理

- **文章与官方题解（`/pages/articles.html`、`/pages/article-edit.html`）**：独立文章编辑页配右侧实时 Markdown + KaTeX 预览，支持草稿/发布开关、提供者署名、将文章关联为题目官方题解。
- **文章评论与点赞**：文章详情页支持单层评论与回复（回复归并到主楼展示）、评论点赞与文章点赞；可按文章配置开关，登录用户每人每目标仅计一次，计数与状态实时回显。
- **讨论区（`/pages/discussion.html`、`/pages/discussion-edit.html`）**：支持全站讨论与按题目归类的讨论帖、楼中楼嵌套回复、教师/管理员置顶、锁定与标记官方帖。
- **公告系统（`/pages/announcements.html`、`/pages/announcement-edit.html`）**：独立公告编辑页配右侧实时预览，支持全局公告与比赛专属公告、置顶管理与导航栏未读红点提示。
- **站内私信（`/pages/messages.html`）**：一对一私信会话、WebSocket 实时推送与未读角标、发送限流与封禁拦截、收发双方独立软删除（双方均删后物理清理）。
- **通知中心（`/pages/notifications.html`）**：比赛邀请、系统事件等站内通知集中提醒与一键已读。
- **图床与文件管理（`/pages/upload.html`）**：图片与附件上传、Magic Bytes 文件头魔数校验、禁止 SVG 脚本注入、单文件与用户总存储配额控制、非图片文件强制 `attachment` 下载。
- **全站检索（`/api/v1/search`）**：基于 SQLite FTS5 `trigram` 的零依赖全文检索（2 字以内自动回退 LIKE），统一搜索题目、文章与 AC 公开代码；触发器实时同步索引、启动自愈重建，结果严格按可见性与权限过滤（隐藏题目、未公开代码、组可见性、考试提交均不泄露）。
- **文章勘误闭环（`/api/v1/articles/:id/errata`）**：读者在文章页提交勘误（1-1000 字，重复待处理自动拦截），文章作者或具备「管理他人文章」权限者采纳/驳回并填写处理备注；采纳项对所有读者公开、驳回项仅提交者与管理者可见，处理结果经通知中心实时回传提交者。
- **内容举报与敏感词（`/api/v1/reports`）**：文章、文章评论、讨论、讨论回复均可一键举报（不允许举报自己、同一目标仅一条待处理举报）；审核中心（`/pages/moderation.html`）按状态筛选队列，附目标摘要与原文跳转，通过/驳回结果通知举报人。文章标题正文、评论、讨论与回复发布/编辑时统一过敏感词词库（默认内置最小集，可用 `backend/config/sensitive.txt` 覆盖），命中即拒绝且不回显词条。
- **关注与关注动态（`/api/v1/feed`）**：关注/取关开关、关注与粉丝列表、用户资料页关注按钮；关注动态页（`/pages/feed.html`）聚合被关注用户的已发布文章与讨论并按时间倒序分页，形成个性化信息流。

---

## 7. AI 能力与代码查重

### 7.1 AI 服务集成（Ollama / OpenAI 兼容接口）
- **AI 代码安全审查**：提交评测与 IDE 运行前自动检测恶意系统调用、文件攻击、挖矿、提权与信息窃取；内置 14 种提示词注入检测与响应操纵防护；双重确认恶意代码自动封禁并吊销全部令牌；异常默认 Fail-Closed。
- **AI 思路提示**：题目页一键获取引导式思路提示（不直接泄露完整代码）；参赛者处于进行中的比赛或虚拟比赛期间自动禁用，前后端双重防作弊。
- **AI 测试数据生成**：教师在测试点管理界面一键由 AI 生成覆盖边界条件的测试数据。
- **AI 主观题评分**：支持对试卷主观填空与大题给出参考评分与评语。
- **AI 比赛与试卷总结（工具调用 + 上下文压缩）**：提供 `POST /api/v1/contests/:id/ai-summary` 与 `POST /api/v1/exams/:id/ai-summary` 及比赛/试卷页弹窗入口；严格校验完全结束时间（`end_time <= now`）；将题目详情、测试点、选手提交/代码与榜单封装为只读 `tool_calls` 工具；内置 `ContextCompactor` 上下文压缩器在超预算时自动折叠较早工具观察记录；不支持工具调用的端点自动降级为 `prefetch_fallback`。
- **全局与按实体独立配置**：全局支持 `SECURITY_*`、`HINT_*`、`TESTDATA_*`、`SUMMARY_*`（含 `SUMMARY_MAX_CONTEXT_TOKENS`）独立配置；同时支持有权限的教师/管理员通过 `GET/PUT /api/v1/ai-settings/{entityType}/{entityId}` 针对**每道题目**（`hint`/`testdata`/`security`）、**每场比赛**（`hint`/`security`/`summary`）和**每份试卷**（`security`/`grading`/`summary`）单独覆盖开关（跟随全局 / 启用 / 禁用）、端点 URL、模型名、API Key（对外仅返 `has_api_key`，可一键清除）与总结上下文预算，优先级为 **全局 < 题目 < 当前上下文比赛/试卷**。
- **上下文截断与脱敏**：所有把选手代码、评测详情、作答内容拼入 prompt 的位置统一经 `backend/utils/aiContext.js` 处理——超长内容按「头 65% + 尾部」截断并标注，敏感信息（私钥、JWT、PAT、Bearer、密码/密钥赋值、邮箱、手机号、绝对路径、内网 IP）自动脱敏，避免把用户或他人的敏感数据发送给外部模型；管理员可信题面可只截断不脱敏。
- **AI 出题**：教师按主题生成题目草稿（`POST /api/v1/problems/ai-generate`，需 `problem.create`），支持难度 1-5、题型、一次 1-3 道；可先预览再 `create=true` 落库为隐藏题目（`provider='AI 生成'`），由教师补测试点后公开；配置项 `GENERATE_*`，URL/模型/密钥缺省回退 `SECURITY_*`。
- **每日 AI 配额**：按「用户 × 功能 × UTC 自然日」统计 `ai_usage`，默认每日 50 次，`AI_DAILY_QUOTA` 与 `AI_QUOTA_{HINT,TESTDATA,GRADING,SUMMARY,GENERATE}` 可按功能覆盖，`0` 表示不限量；超限统一 429 `ERR_AI_QUOTA_EXCEEDED`（被拒绝的请求不累加），本人用量可通过 `GET /api/v1/users/me/ai-usage` 查询。

### 7.2 代码查重（`/pages/plagiarism-report.html`、`/pages/plagiarism-detail.html`）
- **Token + Jaccard 相似度引擎**：后台异步计算提交代码两两相似度，按 ≥85% 高度相似、≥70% 疑似相似与正常三级归类。
- **并排高亮对比**：支持查看任意两份代码的并排差异并高亮相同 Token 片段。
- **比赛一键查重**：支持针对单道题或整场比赛全部题目一键发起查重任务（带频率限流）。
- **Token 归一化模式**：可选「忽略变量名与数字字面量差异」——标识符按首次出现顺序映射 `id0/id1...`（保留语言关键字）、数字统一为 `num`，用于发现"只改变量名"的抄袭；开关随任务落库（`plagiarism_tasks.normalize`），默认关闭以保持历史口径不变。

---

## 8. 账户、安全与细化权限管理（RBAC）

### 8.1 认证、令牌与防滥用
- **JWT 双令牌认证**：短效 Access Token（15 分钟）+ HttpOnly Cookie Refresh Token 自动续期；封禁或强制登出即时失效所有历史令牌。
- **会话版本与强制登出联动**：`users.token_version` 会话版本随强制登出 / 封禁 / 修改或重置密码 / 关闭两步验证递增，Access Token 内嵌 `ver` 声明，版本不一致立即 401（覆盖已通过 2FA 的会话，WebSocket 握手同样校验），比秒级 `force_logout_at` 更彻底。
- **两步验证（TOTP）**：零依赖自实现 RFC 6238（HMAC-SHA1 / 6 位 / 30 秒 / ±1 窗口），设置页可启用并一次性展示 10 个恢复码（仅存 SHA-256 摘要）；登录分两步（挑战令牌 5 分钟后过期，带 `stage=2fa` 标记不可当 access token）；启用后新建 PAT 需附加一次动态验证码，既有 PAT 保持可用（渐进式接入）。
- **私人访问令牌（PAT，`/pages/settings.html`）**：`noldoj_pat_` 前缀令牌供脚本与 CLI 调用，明文创建时仅展示一次、库内仅存 SHA-256 摘要；支持 `read / submit / write / account` 四种权限范围与自定义有效期（最长 3650 天或永久）；禁止访问凭证敏感接口，改密/封禁/强制登出时联动吊销；提供 `/api/v1/auth/tokeninfo` 自检端点。
- **自绘 SVG 图形验证码**：基于 `opentype.js` 将字符转为矢量 `<path>`，响应不含 `<text>` 明文，防止简单正则识别；可配置开关。
- **邮箱验证、找回密码与双邮箱安全换绑**：集成 Resend 邮件服务，支持注册邮箱验证与忘记密码找回（`/pages/forgot-password.html`）；在设置中心换绑邮箱（`POST /api/v1/users/me/email/send-codes` 与 `/change`）仅允许 JWT 登录会话调用（禁用 PAT），已绑定旧邮箱的账号必须同时校验旧邮箱和新邮箱双验证码（任一错码不消耗另一有效码）。
- **注册邀请码（`/api/v1/invite-codes`）**：超管可批量生成邀请码（限次/限时/备注/停用），注册时原子消费并校验有效期与剩余次数，配合全局「自行注册开关」形成可控准入；管理端提供列表、启停与删除。
- **403 刷新重登与 `/pages/403A.html` 页面**：客户端 `apiCall()` 收到非封禁 403 时，未登录跳转登录页；已登录先自动调用 `refreshAccessToken()`，刷新失败清令牌跳转登录页，刷新成功且重试仍为 403 时跳转新增的 `/pages/403A.html` 无权限说明页。
- **EULA 最终用户许可协议（`/pages/eula.html`）**：提供独立协议页面与首页确认弹窗。
- **全站安全基线**：Helmet CSP Nonce（无 `script-src unsafe-inline`）、可配置 CORS 白名单与无源 CSRF 拦截、登录/提交/IDE/查重多级限流、Zip-Slip 与路径遍历防护、Windows 配置文件 `icacls` / Linux `chmod 0600` 密钥权限收紧、管理员敏感操作审计日志（`admin.log`）。

### 8.2 细化权限管理（4 套预设 + 自定义角色 + 单人覆写）
- **8 大分组 49 项内置权限**：覆盖题目管理、提交与评测、比赛管理、试卷与作业、内容与社区、文件与图床、用户与分组、系统与扩展。
- **4 套内置预设**：`user`（普通用户）、`teacher`（教师）、`admin`（管理员）、`su`（超级管理员），支持后台自定义调整并随时一键还原出厂配置。
- **自定义角色 CRUD**：可创建任意角色（如「出题助教」「阅卷员」），自由勾选权限并设定管理优先级。
- **单用户级覆写**：支持针对单个用户设置 `grant`（单独授予）与 `deny`（单独禁止），叠加在角色基线上即时生效；内置 `su` 防自锁保护。

### 8.3 用户组、班级、可见性隔离与批量运维
- **用户组与实体可见性**：支持自定义用户组管理，题目、比赛、试卷、作业、题单五大实体均支持按「公开」或「仅指定用户组可见」精细隔离。
- **班级（`/pages/classes.html`，需 `group.manage`）**：独立 `classes` 表，每个班级引用一个专属用户组承载成员，班级成员即该组成员，可直接复用到五大实体的组可见性与组队；支持班级增删改、成员按用户名/ID 增删，删除班级时级联清理专属组、成员关系与可见性绑定。
- **Excel 批量导入**：支持 Excel 批量导入用户账号及导入用户组成员（未注册账号自动注册并设统一初始密码），配套示例 Excel 下载。
- **全局运营开关**：超管可在后台热切换「自行注册开关」「代码提交总开关（含 IDE）」，并支持单用户提交锁豁免、重置密码、免密切换登录（sudo）、个人隐私三开关（成就/看板/收藏保密）。

---

## 9. NeoForge 风格内置 Mod 系统与双源模组商店

### 9.1 内置 Mod 系统
- **分阶段生命周期**：自动执行 发现 → 拓扑排序依赖解析 → 构造 → `DeferredRegister` 延迟注册 → `COMMON_SETUP` → 运行就绪 / 热卸载。
- **强制命名空间隔离（`modId === namespace`）**：
  - 后端 API 固定隔离于 `/api/v1/mods/<modId>/*`
  - 前端页面固定隔离于 `/mods/<modId>/*`（自动注入 CSP nonce 与 `window.NOLDOJ_MOD` 运行时上下文）
  - 数据库通过 `ScopedDB` 强制限定仅能操作 `mod_<modId>_*` 前缀表，拦截跨表与系统表 SQL
  - 权限固定前缀 `mod:<modId>:*`，无缝接入细粒度权限体系
  - 支持动态注册顶部导航栏入口
- **双清单与事件总线**：同时兼容 `noldoj.mod.json` 与 `META-INF/noldoj.mods.toml`；提供支持优先级与可取消的事件总线（`EventBus`），覆盖题目创建、提交完成、比赛创建等核心事件；内置示例模组 `mods/hello_board`。
- **Mixin 注入引擎（方法切面 / 代码注入 / 字节流变换）**：支持在清单（`mixins` / `mixinConfigs`）或入口脚本（`ctx.mixins`、`DeferredRegister('mixins')`、`RegisterEvent.registerMixin`）中声明三类可完整回滚的内存级 Mixin：
  - `method`：后端导出函数切面注入（`HEAD` / `RETURN` / `TAIL` / `AROUND` / `OVERWRITE`），提供 `CallbackInfo` 支持取消执行、改参、改返回值，自动兼容同步与异步函数
  - `code`：直接源码注入（后端 `.js` 模块通过可逆 `Module._extensions['.js']` 钩子内存编译，前端 `.html`/`.js`/`.css` 在响应时注入并自动补全 CSP nonce，不修改磁盘源文件）
  - `bytes`：原始字节流 `Buffer` 注入/补丁（`HEAD` / `TAIL` / `BEFORE` / `AFTER` / `REPLACE` / `SPLICE` / `TRANSFORM`，支持 `hex` / `base64` / `utf8` / 文件 / 自定义变换函数，覆盖后端模块、前端静态资源与 `http:*` 响应字节流）
- **可视化与 IDE 开发工具**：独立仓库 `dxxjudges/noldoj-mod` 提供类 MCreator 网页可视化 Mod 制作器（`studio` 分支）与 VSCode 开发插件（`vscode-extension` 分支），一键打包 `.nmod` 压缩包热安装。

### 9.2 权限隔离双源模组商店（GitHub + Gitee）
- **严格权限隔离**：内置模组商店受细粒度权限 `mod.store` 保护，未授权用户界面不可见、接口返回 401/403；商店源增删改受 `mod.manage` 保护。
- **GitHub & Gitee 双平台支持**：默认直连官方商店仓库 `dxxjudges/noldoj-mod-store`，同时原生支持添加自定义 **GitHub** 与 **Gitee** 仓库源（粘贴仓库主页、`.git`、`tree`、`blob` 或 `raw` 地址均可自动转换）。
- **`main` / `master` 自动适配**：拉取 `registry.json` 遇到 404 时自动在 `main` 与 `master` 分支间回退一次，并按实际命中分支修正相对 `.nmod` 包下载地址。
- **安全安装与版本升级**：强制 HTTPS + 阻断内网/回环/云元数据地址（防 SSRF，逐跳校验重定向）；安装前强制核验 `.nmod` 包 SHA-256 完整性与包内 `modId` 命名空间一致性，解压防 Zip-Slip 后立即热加载；自动对比本地与商店版本并提示一键更新。

---

## 10. 跨平台部署、独立更新与运维

- **Windows 一键安装包**：提供 `OJDependenciesSetup.exe`（内置 NoldOJ 本体、Node.js、MinGW64 及可选依赖），官网与支持中心内置多镜像站延迟测速自动选优，并提供 GitCode 镜像直链（`gitcode.com/dxxjudges/NoldOJ/releases/download/1.0/OJDependenciesSetup.exe`）。
- **一键初始化脚本（`init.bat` / `init.sh`）**：提供跨平台初始化引导脚本，支持依赖自动安装、镜像源覆盖、更新前暂存本地改动并预检 `node:sqlite`。
- **三平台启动脚本**：Windows `start.bat`（支持目录自动迁移与日志归档）、Linux / Android Termux `start.sh`（自动授权内核二进制可执行权限）。
- **独立更新脚本与 GitCode 镜像支持**：更新流程与启动彻底解耦，提供 `update.bat` 与 `update.sh`：
  - 支持 `--gitcode` / `--github` / `--set-gitcode` / `--set-github` 参数及 `NOLDOJ_UPDATE_SOURCE`、`NOLDOJ_GITCODE_URL` 环境变量（`--gitee` / `--set-gitee` 保留为兼容别名，实际同样使用 GitCode 镜像）
  - 默认拉取 GitHub 失败且工作区干净时自动回退至 GitCode 镜像（`https://gitcode.com/dxxjudges/NoldOJ.git`）执行 `--ff-only` 更新，并自动同步后端依赖与沙箱内核
  - 若 `origin` 仍指向旧 Gitee 镜像（`gitee.com/dxx114514/NoldOJ`），更新脚本会自动将其切换为 GitCode，GitHub 与自定义源不受影响
- **命令行客户端（NoldOJ CLI）**：独立仓库 `dxxjudges/noldoj-cli`，支持 `npm install -g noldoj-cli` 或下载 Linux / macOS / Windows 预编译二进制；可配置多站点与私人令牌，在终端浏览题目、提交代码、参加比赛，并像 `gh api` 一样请求站点任意接口（`--json` 便于脚本化），文档见 https://nojc.dxxj.de5.net。
- **系统状态监控（`/pages/status.html`）**：实时展示主机 CPU/内存、Node 运行状态、判题队列与沙箱内核健康信息。
- **登录设备与会话管理（`/pages/settings.html`）**：列出账号全部有效会话（IP、User-Agent、登录/最近活跃时间），支持单设备下线与一键下线其它设备；下线当前设备立即失效已签发 access token。
- **个人数据导出与自助注销（`/pages/settings.html`）**：一键导出个人资料、提交、文章、讨论、收藏与成就 JSON（剔除密码/令牌摘要/TOTP 密钥）；自助注销需密码确认（启用 2FA 时另需动态码），禁止超管与最后一名管理员注销，注销为永久级联删除。
- **监控告警与系统运维（`/pages/system.html`）**：按 `config/monitor.txt` 阈值周期巡检内存/磁盘/判题积压，越阈值写入 `system_alerts` 并通知管理员，恢复后自动关闭；同页管理 Webhook 订阅（HMAC-SHA256 签名、失败重试、投递历史）与按角色提交配额分级。
- **前端国际化与 PWA**：`js/i18n.js` + `js/locales/{zh-CN,en-US}.json` 支持中英文界面切换（本地记忆）；提供 `manifest.webmanifest` 与 `service-worker.js`，首页与静态资源可离线打开，`/api/` 与 `/uploads/` 不缓存。
- **数据库运维**：首次启动自动建库与老库自愈迁移；提供 `scripts/migrate-sqlite.js` 停服备份与 `PRAGMA integrity_check` 一致性校验脚本；初始 `admin` 口令首次启动随机生成并仅记录一次（测试环境支持 `NoldOJ_INIT_ADMIN_PASSWORD`）。
- **自动备份（`/api/v1/backup`，管理面板「自动备份」）**：`VACUUM INTO` 生成数据库一致快照并将上传目录打包为 ZIP，支持按间隔小时数定时执行、按保留份数轮转清理、一键立即备份与删除指定备份；策略写入 `config/backup.txt`，全程零外部依赖，备份任务互斥防并发。
- **界面体验与文档体系**：分类折叠顶栏菜单（训练 / 竞赛测评 / 社区数据 / 站务管理 / 扩展模组 / 个人菜单，移动端自动切换分组手风琴）、全站黑夜模式（一键切换、自动记忆、CodeMirror/KaTeX 联动适配）、全部 6 个独立编辑页（题目 / 比赛 / 作业 / 题单 / 公告 / 文章）与个人中心编辑态右侧预览独立滚动条、合规页面（隐私政策、服务条款与 EULA 最终用户许可协议）、Markdown 交互式语法演示页（`/pages/markdown-demo.html`）、交互式官网、支持中心、OpenAPI 3.0 规范与自动渲染文档站。
- **多机分布式部署（前端 / 后端 / 独立评测机）**：
  - 提供三个独立协作分支：`deploy/frontend`（纯静态前端 + 零依赖反向代理 `server.js` + `nginx.conf.example` + 启停脚本，支持 `window.NOLDOJ_API_BASE` 跨域直连）、`deploy/backend`（纯后端 API + 数据库 + WebSocket + 远端评测协议 + `start-backend.{bat,sh}`）与 `deploy/judge`（零数据库依赖独立评测机 + `lib/compare.js` + `dxx-judge-kernel` + `start-judge.{bat,sh}`）
  - 已在本地完成三节点分离端到端实测（经前端反向代理登录、建题、提交、远端评测机沙箱判题并回传），C++ AC / WA / CE / TLE 全链路通过

---

## 附录 A：核心前端页面一览（共 66 页）

| 分类 | 页面路径 | 功能说明 |
| --- | --- | --- |
| **首页与通用** | `/pages/index.html`、`login.html`、`register.html`、`forgot-password.html`、`settings.html`、`403A.html`、`privacy.html`、`terms.html`、`eula.html` | 首页（含每日一题/统计/EULA 弹窗）、登录注册、找回密码、统一设置中心（资料/双邮箱换绑/密码/PAT/图床）、403A 无权限提示页、隐私政策、服务条款与 EULA 协议 |
| **题库与评测** | `/pages/problems.html`、`problem.html`、`problem-edit.html`、`submit.html`、`submissions.html`、`submission.html`、`ide.html` | 题库列表、题目详情（含侧边 IDE）、题目独立编辑页（右侧实时预览+滚动条+AI 独立设置）、提交页、提交列表与详情、独立在线 IDE |
| **比赛体系** | `/pages/contests.html`、`contest.html`、`contest-edit.html`、`virtual-contest.html`、`my-virtual-contests.html`、`stats.html`、`contest-replay.html`、`certificate.html` | 比赛列表、详情与排行榜/组队/AI 赛后总结/回放与证书入口、比赛独立编辑页（右侧实时预览+赛题/选手/AI 独立设置）、虚拟比赛、数据统计与成绩预警、赛后事件回放、参赛证书打印 |
| **试卷与作业** | `/pages/exams.html`、`exam.html`、`exam-edit.html`、`exam-grading.html`、`exam-leaderboard.html`、`homeworks.html`、`homework.html`、`homework-edit.html` | 试卷作答（含 AI 考后总结）/独立编辑（含 AI 独立设置）/批改/排行榜、作业列表/作答/独立编辑页（右侧实时预览） |
| **题单与成长** | `/pages/problem-sets.html`、`problem-set.html`、`problem-set-edit.html`、`knowledge-graph.html`、`learning-paths.html`、`notebook.html`、`favorites.html`、`dashboard.html`、`rating.html`、`achievements.html`、`wordcloud.html`、`profile.html` | 题单浏览与独立编辑页（右侧实时预览）、知识点共现图谱与打标管理、学习路径编排与个人完成进度、错题本、收藏、个人看板、Rating 榜、成就、词云、个人主页（双栏编辑+右侧实时预览） |
| **社区与内容** | `/pages/feed.html`、`articles.html`、`article.html`、`article-edit.html`、`discussion.html`、`discussion-edit.html`、`announcements.html`、`announcement.html`、`announcement-edit.html`、`messages.html`、`notifications.html`、`upload.html`、`markdown-demo.html` | 关注动态流（聚合被关注用户的文章与讨论、关注列表管理）、文章（含勘误与举报）/讨论（含举报）/公告浏览与独立编辑页（右侧实时预览）、私信、通知中心、图床上传（兼容页，入口已整合至设置中心）、Markdown 演示 |
| **后台与运维** | `/pages/admin.html`、`moderation.html`、`languages.html`、`classes.html`、`status.html`、`system.html`、`plagiarism-report.html`、`plagiarism-detail.html` | 管理面板（分类折叠侧栏 + 统一“用户管理”表格卡片风格，覆盖题目/用户/用户组/文章/文件/比赛/分类/标签/公告/权限/邀请码/Mod 与 Mixin/模组商店/自动备份/批量重判）、内容审核中心（举报队列与勘误队列）、语言管理（版本展示 + 本机工具链重检 + 评测机语言交集）、班级管理、系统状态、系统运维（监控告警/Webhook/配额分级）、查重报告与对比 |

## 附录 B：后端 API 模块一览（前缀 `/api/v1`，共 44 组挂载）

| 路由前缀 | 职责 | 路由前缀 | 职责 |
| --- | --- | --- | --- |
| `/auth` | 注册、登录（含两步验证）、刷新令牌、SVG 验证码、邮箱验证、凭据自检 | `/problems` | 题目 CRUD、测试点/子任务/计分脚本、导入导出（兼容 CliJudge）、重编号、AI 提示/数据 |
| `/submissions` | 代码提交、判题状态查询、详情与 Diff、AC 公开代码、重测 | `/ide` | 可用语言、代码安全审查、在线运行与结果轮询 |
| `/contests` | 比赛 CRUD、赛题/选手管理、榜单与封榜解冻、组队、CSV 导出、AI 赛后总结、多赛制模板 | `/virtual-contests` | 虚拟比赛创建、计时与私有排行 |
| `/exams` | 试卷/问卷 CRUD、作答交卷、自动/AI/人工评分、榜单统计与导出、AI 考后总结 | `/homeworks` | 作业 CRUD、逐题提交、人工批改、排行榜与 CSV 导出 |
| `/problem-sets` | 题单 CRUD、题目编排、进度查询与可见性 | `/users` & `/users/me/tokens` | 资料/隐私、双邮箱换绑、后台用户管理、Excel 导入、私人访问令牌 PAT |
| `/groups` | 用户组管理、成员维护、Excel 批量导入 | `/classes` | 班级管理（引用专属用户组承载成员）、成员增删 |
| `/permissions` | 权限目录、预设与自定义角色 CRUD、单用户权限覆写 | `/ai-settings` | 按题目 / 比赛 / 试卷独立配置全部 AI 功能开关与模型参数 |
| `/judge-worker` | 远端评测机心跳（含语言+版本上报）、原子领任务、测试数据下载、结果回传、状态与语言交集监控 | `/mods` | Mod 安装/启停/卸载/配置、Mixin 注入、双源模组商店与动态命名空间路由 |
| `/articles` & `/discussions` & `/announcements` | 文章题解与勘误闭环（提交/采纳/驳回）、讨论楼中楼、全局与比赛公告 | `/messages` & `/notifications` | 站内私信与通知中心 |
| `/notebook` & `/daily` & `/favorites` | 错题本、每日一题、题目收藏 | `/plagiarism` | 题目与比赛代码查重任务与比对详情 |
| `/uploads` & `/tags` & `/categories` | 图床文件上传管理、标签与分类 | `/languages` & `/achievements` & `/statistics` & `/system` | 编程语言配置、本机工具链自动检测与评测机语言交集、成就、数据看板/词云、健康检查与系统状态 |
| `/rejudge` | 批量重判：范围预览、批次创建/进度/取消、新旧判定对照、榜单变化量与 Rating 变化量（人工确认后回填） | `/search` | FTS5 全站检索（题目 / 文章 / AC 公开代码，按可见性与权限过滤） |
| `/invite-codes` | 注册邀请码生成、启停、删除与注册开关 | `/backup` | 自动备份策略、立即备份、备份列表与删除 |
| `/knowledge-points` | 知识点 CRUD、题目打标、同题共现图谱 | `/learning-paths` | 学习路径 CRUD、有序题目编排、个人完成进度 |
| `/reports` | 内容举报提交、审核队列（附目标摘要与跳转）、通过/驳回与通知 | `/feed` | 关注/取关、关注与粉丝列表、关注动态聚合流 |
| `/webhooks` | Webhook 订阅 CRUD、事件白名单、HMAC-SHA256 签名投递、测试投递与投递历史 | `/quotas` | 按角色配置提交配额（次数/窗口），超限 429 并带 Retry-After |
