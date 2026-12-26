# NoldOJ API 接口文档

所有接口前缀为 `/api/v1`。响应格式统一为 JSON。

## 通用说明

### 认证方式

大部分接口需要在请求头中携带 JWT Token：

```
Authorization: Bearer <access_token>
```

Access Token 有效期 15 分钟，过期后通过 `POST /auth/refresh` 刷新（需携带 HttpOnly Cookie 中的 refresh_token）。

封禁用户和被强制登出用户的 Access Token 和 Refresh Token 均会被拒绝（通过 `force_logout_at` 时间戳 + JWT `iat` 比对）。

#### 私人访问令牌（PAT）

除 JWT 外，也可使用在「令牌」设置页创建的私人访问令牌作为 Access Token，适合脚本、CLI 等无法走浏览器登录的场景：

```
Authorization: Bearer noldoj_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

- 格式为 `noldoj_pat_` + 32 位 base64url 随机串，**明文只在创建时返回一次**，之后无法再次获取。
- 有效期：创建时指定天数（默认 30 天，上限 3650 天），或传 `0` 表示永久有效；过期后鉴权返回 401。
- 权限范围（scope），多个 scope 取并集，未授予的对应请求返回 403 `ERR_FORBIDDEN`：

| scope | 允许的操作 |
| --- | --- |
| `read` | 所有 GET / HEAD / OPTIONS 请求 |
| `submit` | `POST /submissions`、`POST /exams/:id/submit`、`POST /homeworks/:id/questions/:qid/submit`、`/ide` 下的非 GET 请求 |
| `write` | 其他非 GET 写操作（受限接口与 `/users/me*` 除外） |
| `account` | `/users/me` 及其子路径的写操作（令牌管理除外） |

- 资源范围（`resources`，可选）：留空表示**不限制**资源；指定后，请求必须落在对应模块，否则返回 403 `ERR_FORBIDDEN`。可用值：`problems`、`submissions`、`contests`、`exams`、`homeworks`、`users`、`content`、`files`、`discussions`、`notifications`、`mods`、`system`。登录态自查接口（`/auth/*`、`/users/me`）不受资源范围限制。

- 以下凭证类接口**禁止 PAT 访问**，只能使用登录会话（JWT）：`/users/me/tokens*`、`/auth/change-password`、`/users/sudo-login`、`/users/:id/reset-password`。
- 被封禁用户、已吊销或已过期的令牌都会被拒绝；修改密码、重置密码、封禁、强制登出、删除用户时，该用户全部 PAT 会同步吊销。
- 携带 PAT 且不带 Cookie 的写请求不受 CSRF / Origin 校验限制。
- 任何有效凭据（JWT 或 PAT）均可调用 `GET /auth/tokeninfo` 查询自身权限与到期时间。

### 角色层级

```
user（用户） < teacher（教师） < admin（管理员） < su（超级管理员）
```

### 错误响应格式

```json
{
  "code": 错误码,
  "reason": "ERR_错误类型",
  "message": "错误描述"
}
```

错误码：`1`=参数错误，`2`=状态错误，`3`=未找到，`4`=限流，`5`=未认证，`6`=权限不足。

### 安全审查

提交代码时自动调用配置的 AI 服务（默认 `localhost:11434`，模型 `qwen3:1.7b`）进行安全审查。发现恶意代码将自动封禁用户。代码少于 50 字符跳过审查。源代码上限 128KB (131072 字符)。

**提示词注入防护**：14 种注入模式检测、代码截断脱敏、AI 响应操纵检测。

可通过 `config/ai.txt` 配置（AI 提示/AI 测试数据另有 `HINT_*`/`TESTDATA_*` 同名键，回退 `SECURITY_*`）：
- `SECURITY_ENABLED` — 启用/禁用 AI 审查
- `SECURITY_URL` — AI 服务 API 地址
- `SECURITY_MODEL` — 审查模型名称
- `SECURITY_KEY` — API Key（可选）

---

## 1. 认证模块 `/auth`

### GET /auth/captcha — 获取图形验证码

无需认证。返回验证码 id + SVG 图像（自绘 SVG，opentype.js 字形转 `<path>`，非 svg-captcha），用于登录/注册。在 `config` 中禁用验证码时返回 404。

**响应：**
```json
{
  "captcha_id": "xxx",
  "svg": "<svg>...</svg>"
}
```

### POST /auth/send-code — 发送邮箱验证码

无需认证（有邮件限流）。向注册邮箱发送验证码，用于邮箱校验。

**请求体：**
```json
{ "email": "user@example.com" }
```

### POST /auth/verify-code — 校验邮箱验证码

无需认证（有限流）。校验 `email_codes` 表中的验证码，通过后标记邮箱已验证。

**请求体：**
```json
{ "email": "user@example.com", "code": "123456" }
```

### GET /auth/email-enabled — 查询邮箱功能是否启用

无需认证。返回邮箱注册/验证功能是否开启，同时返回 `invite_required`（自行注册是否必须携带邀请码）。

### POST /auth/login — 登录

无需认证。封禁用户无法登录。

**请求体：**
```json
{
  "username": "admin",
  "password": "<初始密码，见控制台日志>"
}
```

**成功响应 (200)：**
```json
{
  "access_token": "eyJhbGci...",
  "user": {
    "id": 1,
    "username": "admin",
    "nickname": "Super Admin",
    "role": "su",
    "rating": 1500,
    "preferred_language": ""
  }
}
```

同时在 Cookie 中设置 `refresh_token`（HttpOnly）。

> 若账号已启用两步验证（2FA），密码校验通过后不会直接返回 `access_token`，而是返回
> `{ "two_factor_required": true, "challenge_token": "..." }`；需再调用 `POST /auth/2fa/verify`
> 提交动态验证码或恢复码换取正式会话（见「24. 两步验证」）。

---

### POST /auth/register — 注册

无需认证。**限流**：单个 IP 每小时仅可注册 1 次。

**请求体：**
```json
{
  "username": "newuser",
  "password": "123456",
  "nickname": "新用户",
  "invite_code": "ABCDE-FGHJK"
}
```

**校验规则：** 用户名 3-32 字符不重复，密码至少 6 字符。开启 `INVITE_REQUIRED` 时 `invite_code` 必填且必须有效（未用完、未停用、未过期），邀请码在建号同一事务内原子消费。

---

### POST /auth/refresh — 刷新 Token

无需认证，需携带 HttpOnly Cookie 中的 refresh_token。封禁用户和被强制登出用户的 refresh token 会被拒绝并删除。

---

### POST /auth/logout — 退出登录

需认证。删除所有 refresh_token 并清除 Cookie。

---

### GET /auth/tokeninfo — 检测当前凭据

需认证（JWT 或 PAT 均可，且不要求任何 scope）。返回当前请求所用的凭据类型与对应用户；使用 PAT 时额外返回该令牌的名称、权限范围、到期信息与是否已过期。响应头带 `Cache-Control: no-store`。

**响应（PAT）：**
```json
{
  "auth_type": "pat",
  "user": { "id": 7, "username": "alice", "nickname": "Alice", "role": "user" },
  "token": {
    "id": 3,
    "name": "CI deploy",
    "prefix": "noldoj_pat_AbCdEfGhIjKlM",
    "scopes": ["read", "submit"],
    "resources": ["problems", "submissions"],
    "expires_at": "2027-01-01 00:00:00",
    "permanent": false,
    "expired": false,
    "last_used_at": "2026-11-08 10:00:00",
    "created_at": "2026-11-01 09:00:00"
  }
}
```

**响应（JWT）：** `auth_type` 为 `"jwt"`，`token` 为 `null`。

`expires_at` 为 UTC 时间；`permanent=true` 表示永久令牌（此时 `expires_at` 为 `null`）。`expired` 仅反映到期时间是否已过，不代表令牌已被吊销。

---

### POST /auth/change-password — 修改密码

需认证，且仅限登录会话（PAT 不能调用）。修改后所有 refresh_token 与该用户全部 PAT 失效。

**请求体：**
```json
{ "old_password": "旧密码", "new_password": "新密码" }
```

---

### POST /auth/forgot-password — 申请重置密码

无需认证（有独立限流 + 图形验证码）。校验「用户名 + 已绑定且已验证的邮箱」是否匹配，匹配则向该邮箱发送 6 位验证码；不匹配时返回统一提示，避免枚举账号。邮件服务未启用或发送失败返回 500。

**请求体：**
```json
{ "username": "newuser", "email": "user@example.com" }
```

**响应：** `{ "message": "重置邮件已发送，请查收。" }`

---

### POST /auth/reset-password — 校验验证码并重置密码

无需认证（有独立限流）。校验验证码后写入新密码，并使该账号所有 refresh_token 失效。新密码须至少 8 位且包含字母与数字或符号。

**请求体：**
```json
{ "username": "newuser", "email": "user@example.com", "code": "123456", "new_password": "NewPass123" }
```

**响应：** `{ "message": "密码已重置，请使用新密码登录。" }`

---

## 2. 题目模块 `/problems`

### GET /problems — 题目列表

无需认证。支持分页、搜索和标签筛选。

### GET /problems/:id — 题目详情

非公开题目需教师权限。返回题目描述（支持 Markdown）、提供者等。

### GET /problems/:id/visibility — 读取题目可见性

需认证。返回 `{ visibility, groups }`；`visibility` 为 `public` 或 `groups`，`groups` 为绑定的用户组 id 列表（见 `GET /groups`）。

### PUT /problems/:id/visibility — 设置题目可见性

需 admin/su。请求体 `{ "visibility": "public" | "groups", "group_ids": [1, 2] }`；`visibility=groups` 时 `group_ids` 必填且每个组必须存在。返回新的 `{ visibility, groups }`。

### POST /problems — 创建题目

需教师权限。支持 `provider`（提供者）、`sample_input`（输入样例）、`sample_output`（输出样例）字段。

**多样例（R12-1）**：可传 `samples` 数组，每项 `{ input: string, output: string, note?: string }`（note 为可选说明，≤500 字符；input/output ≤64KB）。传入后全量写入并以首条同步旧 `sample_input`/`sample_output` 字段。不传则沿用旧单样例字段。

**文件 IO（`problem_type=file_io`）**：可传 `input_file` / `output_file` 指定选手程序读写的具体文件名，缺省 `in.txt` / `out.txt`。仅接受纯文件名（字母、数字、`.`、`_`、`-`，≤64 字符，不能含路径或 `..`）。判题时把本测试点输入写入 `input_file`，运行结束后读取 `output_file` 作为实际输出参与比对；非 `file_io` 题型会强制清空这两个字段。

```json
{
  "title": "A+B Problem",
  "samples": [
    { "input": "1 2\n", "output": "3\n", "note": "最小数据" },
    { "input": "100 200\n", "output": "300\n" }
  ]
}
```

### GET /problems/:id — 题目详情

返回体含 `samples` 数组（按 sort_order 排序）。兼容旧数据：无多样例记录时由旧字段构造单元素数组。

### PUT /problems/:id — 更新题目

需教师权限。不能更新已在比赛中的题目。`problem_type=file_io` 时同创建接口一样接受并校验 `input_file` / `output_file`；切换题型时服务端会自动补齐默认文件名或清空。

`samples` 数组语义：
- **传数组（含空数组）**：全量替换该题样例，首条双写旧字段
- **不传**：不影响样例；若单独更新 `sample_input`/`sample_output`，会同步覆盖新表首条

### DELETE /problems/:id — 删除题目

需教师权限。级联删除测试点、分组、提交记录。编号自动回收。

### PUT /problems/:id/reindex — 题目重编号

需 admin/su。请求体 `{ "new_id": 128 }`。把题目 id 改到指定空位（正整数、未被占用、目标测试数据目录不存在），事务内同步所有引用 `problem_id` 的表并迁移磁盘测试数据目录。试卷内编程题（`exam_id` 非空）使用独立号段，不允许与题库题目跨号段重编号。成功返回新题目对象（含 `old_id`）。

### POST /problems/:id/testcases — 添加测试点

需教师权限。批量添加内联测试点。

### PUT /problems/:id/testcases/:tcid — 更新测试点

### DELETE /problems/:id/testcases/:tcid — 删除单个测试点

### DELETE /problems/:id/testcases — 删除所有测试点

### GET /problems/:id/testdata — 查看测试点列表

### POST /problems/:id/testdata — 上传测试数据文件

multipart/form-data，字段名 `files`，文件命名 `name.in`/`name.out`。

### POST /problems/:id/testdata-zip — 上传ZIP测试数据

需教师权限。multipart/form-data，字段名 `file`，上传 `.zip` 文件。

### POST /problems/:id/ai-testdata — AI 生成测试数据

需教师权限。自动为题目生成测试用例（正常 + 边界），参数：`samples`（1-10）、`edge_cases`（0-10）。详见上方「AI 测试数据生成」一节。

**ZIP 结构说明：**
```
├── Script.txt           # 题目级计分脚本（可选）
├── 1.in / 1.out         # 根目录测试点（无分组）
├── subtask1/            # 文件夹名作为 Subtask ID
│   ├── Require.txt      # 依赖的 Subtask 名称（空格或换行分隔）
│   ├── Script.txt       # Subtask 级计分脚本（可选）
│   ├── a.in / a.out     # 测试点
│   └── b.in / b.out
├── subtask2/
│   ├── Require.txt      # 依赖 subtask1
│   └── c.in / c.out
```

- 测试点文件：`name.in` + `name.out` 或 `name.ans`
- `Require.txt`：空格或换行分隔依赖的 Subtask 名称
- 上传会清空原有测试数据并重建

### GET /problems/:id/export — 导出题目

需教师权限。`?format=json|zip`（默认 `zip`）。导出结构以 CliJudge 为准：`{ version: 1, exported_at, problem, test_cases }`，`problem` 与 `test_cases` 均不含数据库 `id`。`problem` 含题面、时限/内存、`problem_type`、`compare_mode`、`io_mode`、浮点容差、SPJ、交互器/生成器/grader、答案扩展名、子任务依赖等 CliJudge 字段（`file_io` 导出为 `traditional` + `io_mode=file`，`submit_answer` 导出为 `answers_only`）；`test_cases` 以 `case_<sort_order>` 命名并带 `subtask_id`。`json` 直接下载 `problem_<id>.json`；`zip` 额外附带 `testdata/case_N.in|.out` 并把测试点改为 `input_file`/`output_file` 引用。两种格式均可直接被 CliJudge 导入，也可通过 `POST /problems/import` 重新导入。

### POST /problems/import — 导入题目

需教师权限。multipart/form-data，字段名 `file`，支持 `.json` 或 `.zip`。兼容 CliJudge 的 `{version, problem, test_cases}`、CliJudge 旧原生格式 `{problem, test_cases}` 以及 NoldOJ 早期导出包。ZIP 内须含 `problem.json`；测试点通过 `input_file`/`output_file` 引用 `testdata/*.in|.out` 时按引用回读文件，缺少引用条目直接报错（与 CliJudge 一致）。导入会新建题目并复用/创建标签与分类；若包内没有 `test_groups`，则按测试点 `subtask_id` 自动建组以便分组计分。返回 201 `{ message, problem }`。ZIP 条目数与解压总大小有上限（2000 条 / 200MB）。

### POST /problems/:id/groups — 创建测试分组

需教师权限。

**请求体：**
```json
{
  "subtask_id": "st1",
  "score": 30,
  "aggregator": "sum",
  "dependency": [],
  "scoring_script": ""
}
```

### PUT /problems/:id/groups/:gid — 更新测试分组

### DELETE /problems/:id/groups/:gid — 删除测试分组

### PUT /problems/:id/scoring-script — 设置题目级计分脚本

### PUT /problems/:id/testcases/:tcid/group — 设置测试点所属分组

### GET /problems/:id/solutions — 获取题目题解列表

可选认证。教师/管理员可见全部；普通用户仅见已发布题解且隐藏正文内容。

### POST /problems/:id/solutions — 链接文章为题解

需教师权限。请求体：`article_id`、`sort_order`（可选）、`show_after_contest`（可选）。

### DELETE /problems/:id/solutions/:sid — 移除题解

需教师权限。

### GET /problems/:id/groups — 列出子任务分组

需教师权限。

### PUT /problems/:id/batch-testcases — 批量更新测试点

需教师权限。批量修改多个测试点的字段（输入/输出/分组等）。

### GET /problems/:id/discussions — 题目讨论列表





无需认证。分页返回该题目下的讨论帖列表（含回复数）。





### GET /problems/:id/ac-submissions — 题目通过代码列表

可选认证。返回每题「最新一条 AC」的用户列表（每人最多一条，最多 50 条）。仅包含作者开启 `public_code` 的非考试提交；查看者本人的提交始终可见；匿名访问只返回已公开的代码。

### POST /problems/:id/plagiarism-check — 对题目发起代码查重

需教师权限。异步启动查重任务，返回 `task_id`。

**请求体：**
```json
{
  "threshold": 80,
  "min_submissions": 2,
  "start_time": "",
  "end_time": ""
}
```

### GET /problems/:id/plagiarism-report — 获取题目查重报告

需教师权限。返回该题查重任务结果（查重对列表）。

---

## 2.5 标签模块 `/tags`

### GET /tags — 标签列表

返回所有标签，按名称排序。

### GET /tags/:id — 标签详情

可选认证。返回标签本身（含 `problem_count`）；非 staff 的 `problem_count` 只统计其可见的题目。

### POST /tags — 创建标签

需教师权限。

**请求体：**
```json
{
  "name": "动态规划",
  "color": "#6366f1"
}
```

### PUT /tags/:id — 更新标签

需教师权限。

### DELETE /tags/:id — 删除标签

需教师权限。级联删除关联关系。

### GET /tags/problem/:problemId — 获取题目标签

返回指定题目的所有标签。

### POST /tags/problem/:problemId — 设置题目标签

需教师权限。替换题目的所有标签。

**请求体：**
```json
{
  "tag_ids": [1, 2, 3]
}
```

---

## 3. 提交模块 `/submissions`

### GET /submissions — 提交列表

需认证。普通用户只能看自己的。支持 `user_id`、`problem_id`、`status` 筛选。

### GET /submissions/:id — 提交详情

需认证。包含详细错误说明和每个测试点的内存使用量。

### POST /submissions — 提交代码

需认证，有速率限制。源代码上限 128KB (131072 字符)。

**提交锁**：有未完成提交（pending_review/pending/running/compiling/judging）时禁止再次提交，返回 429。超级管理员和特权用户（`submit_lock_exempt`）豁免。

**比赛提交**：从比赛页面提交时传入 `contest_id` 参数，提交将自动纳入该比赛排行。系统会自动检查比赛状态、题目归属，并自动加入比赛（如未加入）。

**作业提交**：从作业页面提交编程题时传入 `homework_id` 与 `homework_question_id`，提交会写入作答记录并纳入作业成绩。服务端校验：作业可见性与时间窗、题目属于该作业且为编程题、`problem_id` 与作业题目一致、未超过该题最大提交次数（`max_submissions`，0=无限）；作业题不支持与 `contest_id`/`virtual_contest_id` 混用。判题完成后自动按测试点比例折算为该题得分（见「11.55 作业模块」）。

**提交流程：**
1. 创建提交记录，状态为 `pending_review`
2. 立即返回 `submission_id`
3. 后台异步 AI 安全审查
4. 审查通过 → 状态改为 `pending` → 入队编译运行
5. 审查不通过 → 封禁用户 + 状态 `system_error`

### GET /submissions/:id/detail — 提交详细信息

需认证。返回详细信息（用户只可看自己的）。

### GET /submissions/:id/diff — 与上次提交的代码对比

需认证。返回与上一次 AC/有效提交的代码 diff；WA 时附期望输出与实际输出。

### POST /submissions/:id/rejudge — 重测提交

需教师权限。

### DELETE /submissions/:id — 删除提交

需管理员权限。编号自动回收。

### GET /submissions/:id/code — 读取通过代码

需认证。仅 `accepted` 且非考试提交可读；允许作者本人、教师及以上角色、或作者开启 `public_code` 时访问。返回 `{ id, language, source_code, files }`。

**安全隔离**：用户代码在三层隔离环境中执行（低完整性级别 + Job Object 资源限制 + 受限令牌/AppContainer 权限隔离）。编译与运行阶段均在受控环境中执行，Job Object 兜底 CPU/内存/进程数限制。

---

## 4. 在线编程模块 `/ide`

### GET /ide/languages — 获取可用语言列表

### POST /ide/review — 代码安全审查

用于前端状态显示（"审查中..."），不控制实际逻辑。`/ide/run` 始终自己审查。

**请求体：**
```json
{
  "language": "cpp",
  "source_code": "#include..."
}
```

**响应：**
```json
{
  "safe": true,
  "reason": "...",
  "threat_level": "none"
}
```

### POST /problems/:id/hint — AI 提示（AI Hint）

需认证。学生对某题失败 2 次后可获取方向性算法提示（不给完整代码，300 字以内中文）。每用户每题 60 秒冷却。

**比赛禁用**：用户参与的比赛（含虚拟比赛）正在进行且包含该题时，直接返回 `403`（`比赛「…」进行中，AI 思路提示已禁用`），比赛结束后自动恢复。

**请求体：**
```json
{}
```

**响应：**
```json
{
  "hint": "建议考虑贪心策略..."
}
```

### POST /problems/:id/ai-testdata — AI 生成测试数据

需教师权限。为指定题目自动生成测试用例（正常用例 + 边界用例），自动写入磁盘。

**请求体：**
```json
{
  "samples": 3,
  "edge_cases": 3
}
```

- `samples`：正常用例数量（1-10，默认 3）
- `edge_cases`：边界用例数量（0-10，默认 3）

**响应：**
```json
{
  "test_cases": [
    { "name": "ai_1", "input": "...", "expected_output": "..." }
  ],
  "count": 6
}
```

### POST /ide/run — 运行代码（队列模式）

需认证，有速率限制。审查通过后入队编译运行。

**请求体：**
```json
{
  "language": "cpp",
  "source_code": "#include...",
  "stdin": "1 2"
}
```

**响应：**
```json
{
  "run_id": 1,
  "status": "pending"
}
```

### GET /ide/run/:id — 查询运行状态

轮询此接口获取运行结果。

**响应：**
```json
{
  "id": 1,
  "status": "accepted",
  "stdout": "3",
  "stderr": "",
  "compile_output": "",
  "exit_code": 0,
  "time_used": 12,
  "memory_used": 3200,
  "language": "cpp",
  "created_at": "2026-07-19 12:00:00"
}
```

状态流转：`pending` → `compiling` → `running` → `accepted`/`compile_error`/`runtime_error`

**安全隔离**：运行环境与提交评测相同，Windows 原生三层隔离（低完整性级别 + Job Object + 受限令牌/AppContainer）。

---

## 5. 用户管理模块 `/users`

### GET /users/rating — Rating 排行榜

无需认证。按 Rating 降序排列。

### GET /users — 用户列表

需管理员权限。返回 Rating 和 provider 字段。

### GET /users/:id — 用户管理详情

需管理员权限。返回指定用户的完整管理视图（含角色、封禁状态、上传限制、提交锁豁免等）。

### GET /users/:id/profile — 公开用户资料

无需认证。返回公开资料（签名、简介、Rating、三个隐私开关 `hide_achievements`/`hide_dashboard`/`hide_favorites` 等）。隐藏 Rating 的用户会隐藏 Rating。三个隐私开关字段供前端判断是否展示该用户的成就/看板/收藏入口。

### GET /users/me — 获取当前用户信息

需认证。返回 `preferred_language`、`force_logout_at`、`hide_achievements`、`hide_dashboard`、`hide_favorites` 等字段。

### GET /users/me/virtual-contests — 我的虚拟比赛列表

需认证。返回当前用户的虚拟比赛记录列表。

### PUT /users/me — 更新个人资料

需认证。可更新 `nickname`、`signature`（1000字限制）、`bio`（Markdown）、`hide_rating`、`preferred_language`，以及三个隐私开关 `hide_achievements`、`hide_dashboard`、`hide_favorites`（boolean，开启后对其它普通用户隐藏对应数据，admin/su 始终可见）。

PAT 调用需要 `account` scope。

### GET /users/me/tokens — 我的访问令牌列表

需登录会话（JWT），PAT 不能调用（返回 403）。返回当前用户的全部令牌，**不含明文与摘要**。

**响应：**
```json
{
  "tokens": [
    {
      "id": 3,
      "name": "CI deploy",
      "prefix": "noldoj_pat_AbCdEfGhIjKlM",
      "scopes": ["read", "submit"],
      "resources": ["problems", "submissions"],
      "expires_at": "2027-01-01 00:00:00",
      "permanent": false,
      "last_used_at": "2026-11-08 10:00:00",
      "created_at": "2026-11-01 09:00:00"
    }
  ]
}
```

永久令牌的 `expires_at` 为 `null`、`permanent` 为 `true`；`last_used_at` 未使用过时为 `null`（服务端按 60 秒节流更新）。

### POST /users/me/tokens — 创建访问令牌

需登录会话（JWT），PAT 不能调用。**限流**：每用户每小时最多 10 次。**数量上限**：每人最多 20 个令牌，超出返回 400。

**请求体：**
```json
{
  "name": "CI deploy",
  "expires_in_days": 30,
  "scopes": ["read", "submit"],
  "resources": ["problems", "submissions"]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 令牌名称，≤50 字符，去除前后空白后不能为空 |
| `expires_in_days` | 否 | 有效天数，整数 `0`~`3650`；`0`=永久；缺省为 `30` |
| `scopes` | 是 | 至少一个合法值：`read` / `submit` / `write` / `account`；出现未知值或为空返回 400 |
| `resources` | 否 | 资源白名单；缺省或空数组表示不限制，出现未知资源名返回 400 |

**成功响应 (201)**（`Cache-Control: no-store`；明文 `token` 只在本次返回，请立即保存）：

```json
{
  "id": 3,
  "name": "CI deploy",
  "token": "noldoj_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "prefix": "noldoj_pat_AbCdEfGhIjKlM",
  "scopes": ["read", "submit"],
  "expires_at": "2027-01-01 00:00:00",
  "permanent": false,
  "created_at": "2026-11-01 09:00:00"
}
```

### DELETE /users/me/tokens/:id — 吊销访问令牌

需登录会话（JWT），PAT 不能调用。只能吊销属于自己的令牌；令牌不存在或不属于当前用户时返回 404。

**响应：**
```json
{ "revoked": true, "id": 3 }
```

### PUT /users/:id/role — 修改角色

需超级管理员权限。不能修改自己的角色，不能降级另一个超级管理员。

### POST /users/:id/ban — 封禁用户

需管理员权限。封禁时踢出登录，设置 `force_logout_at` 使 Access Token 立即失效，并吊销该用户全部 PAT。

### POST /users/:id/unban — 解封用户

### POST /users/:id/force-logout — 强制登出

需管理员权限。删除 refresh_token + 设置 `force_logout_at`，Access Token 立即失效，同时吊销该用户全部 PAT。

### POST /users/:id/reset-password — 重置密码

需超级管理员权限，仅限登录会话（PAT 不能调用）。重置后该用户所有 refresh_token 与 PAT 失效。

### PUT /users/:id/rating — 修改 Rating

需超级管理员权限。`{ "rating": 1800 }`。手动覆盖 Rating 时，其 Glicko-2 评分偏差（RD）与波动率会一并重置为新用户水平（350 / 0.06），避免沿用陈旧置信度导致后续对局跳变。

### PUT /users/:id/hide-rating — 切换隐藏 Rating

需管理员权限。不能修改权限高于自己或同级用户的隐藏状态。

### PUT /users/:id/upload-limits — 设置上传限制

需超级管理员权限。设置用户上传大小/容量限制。

**请求体：**
```json
{ "max_file_size": 10485760, "max_storage": 2147483648 }
```

两字段均为字节数，`0` 表示使用系统默认（10MB / 2GB）。

### PUT /users/:id/submit-lock-exempt — 设置提交锁豁免

需超级管理员权限。设置用户免提交等待限制。

**请求体：**
```json
{ "submit_lock_exempt": true }
```

### POST /users/sudo-login — 免密登录

需超级管理员权限。以指定用户身份生成 Token。

### POST /users — 创建用户

需超级管理员权限。

### DELETE /users/:id — 删除用户

需超级管理员权限。不能删除最后一个超级管理员。

### GET /users/register-enabled — 查询注册开关状态

需超级管理员权限。返回 `{ "enabled": true/false }`。

### PUT /users/register-enabled — 切换注册开关

需超级管理员权限。请求体 `{ "enabled": true/false }`（布尔值，必填）。

- 写入 `config/register.txt` 并热更新内存态，无需重启
- 关闭后 `POST /auth/register` 返回 403 `ERR_REGISTER_DISABLED` 且不消耗注册限流配额
- 超管通过 `POST /users` 创建账号不受此开关影响

### GET /users/submission-enabled — 查询代码提交总开关

需超级管理员权限。返回 `{ "enabled": true/false }`，默认 `true`。

### PUT /users/submission-enabled — 切换代码提交总开关

需超级管理员权限。请求体 `{ "enabled": true/false }`（布尔值，必填）。

- 写入 `config/submission.txt` 并热更新内存态，无需重启
- 关闭后以下接口一律返回 403 `ERR_SUBMISSION_DISABLED`（`code: 2`）：
  - `POST /submissions`（判题提交，含考试编程题）
  - `POST /ide/run`（IDE 运行）
  - `POST /ide/review`（IDE 代码安全审查）
- 未登录请求仍先返回 401，不暴露开关状态；`GET` 类查询接口不受影响

---

## 6. 语言管理模块 `/languages`（仅超级管理员）

### GET /languages — 语言列表

无需认证。

### POST /languages — 添加语言

需超级管理员权限。

### PUT /languages/:id — 更新语言

需超级管理员权限。

### DELETE /languages/:id — 删除语言

需超级管理员权限。

---

## 7. 比赛模块 `/contests`

### GET /contests — 比赛列表

### GET /contests/:id — 比赛详情

包含参赛人数。

### GET /contests/:id/visibility — 读取比赛可见性

需认证。返回 `{ visibility, groups }`。

### PUT /contests/:id/visibility — 设置比赛可见性

需 admin/su。请求体 `{ "visibility": "public" | "groups", "group_ids": [1, 2] }`。

### POST /contests — 创建比赛

需教师及以上。必填 `title`、`start_time`、`end_time`；可选 `description`、`is_virtual`、`freeze_minutes`（结束前 N 分钟封榜）、`is_hidden`、`stats_public`（1=学生可查看统计，默认 0）。

### PUT /contests/:id — 更新比赛

需教师及以上。字段同创建（只更新传入的字段），其中 `stats_public` 可单独传以切换统计公开状态。

### DELETE /contests/:id — 删除比赛

### POST /contests/:id/problems — 添加题目到比赛

### DELETE /contests/:id/problems/:pid — 从比赛中移除题目

### POST /contests/:id/invite — 邀请用户参赛

需教师权限。

### POST /contests/:id/join — 加入比赛

### GET /contests/:id/participants — 参赛用户列表

需教师权限。

### DELETE /contests/:id/participants/:uid — 移除参赛用户

### GET /contests/:id/leaderboard — 比赛排行榜

按总分降序、耗时升序排列。可选认证（传 Token 可识别角色/参赛身份）：

- **参赛者 / teacher / admin / su**：返回完整排行榜（`leaderboard` 含 `rank`、`total_score`、`total_time`、各题得分）
- **非参赛者 / 未登录**：仅返回冻结状态，`leaderboard` 为空数组，不泄露排名
- 排行榜冻结时只统计冻结时刻之前的提交

### GET /contests/:id/export.csv — 导出排行榜 CSV

可选认证。教师/管理员可导出全员（默认，`?scope=all`）；参赛者只能导出自己在榜的一行（`scope=mine`），非参赛者 403。数据与 `GET /contests/:id/leaderboard` 完全同源（同一封榜/时间窗口径）。列：排名、用户/队伍、类型、成员、总分、总用时(ms)、各题（`AC 分数 (用时)` 或 `未通过`）。响应为 `text/csv; charset=utf-8`，带 UTF-8 BOM 与 `Content-Disposition` 下载头。

### GET /contests/:id/stats — 比赛数据统计

可选认证。教师/管理员始终可看；`stats_public=1` 时学生也可看（否则 403「统计未公开，仅教师可见。」）。与排行榜同口径：仅统计参赛者、比赛时间窗内的已判定提交，封榜时截断到冻结时刻；非 staff 不返回隐藏题。仅输出聚合数据（参赛人数、有提交人数、提交/AC 数、全通过人数、人均通过题数，以及逐题提交数/尝试人数/AC 人数/通过率），不含个人成绩明细。

### POST /contests/:id/unfreeze — 解除排行榜冻结

需管理员权限。解冻后广播给该比赛房间。

### GET /contests/:id/announcements — 比赛内公告列表

无需认证。返回该比赛的公告列表。

### POST /contests/:id/virtual-start — 发起虚拟参赛

需认证。为当前用户启动该比赛的虚拟参赛。

### POST /contests/:id/plagiarism-check — 对比赛所有题目一键查重

需教师权限。异步启动查重任务，返回 `task_id`。

### GET /contests/:id/discussions — 比赛讨论列表

无需认证。分页返回该比赛的讨论帖列表。

### GET /contests/:id/teams — 队伍列表（仅组队模式）

可选认证。`team_mode=1` 时返回队伍、成员与人数上限；`invite_code` 只回给该队队员与教师及以上角色，其他查看者为 `null`。

### POST /contests/:id/teams — 创建队伍

需认证。请求体 `{ name }`（1-40 字符）。创建者自动成为队长/队员并自动报名该比赛；同一比赛一人只能在一个队伍，队名比赛内唯一。

### POST /contests/:id/teams/join — 用邀请码加入

需认证。请求体 `{ invite_code }`。校验队伍属于该比赛、未满员（`max_team_size`）、本人尚未组队；成功后自动报名比赛。

### GET /contests/:id/teams/mine — 我的队伍

需认证。未组队时返回 `{ "team": null }`，否则返回队伍（含 `is_owner`、成员列表）与 `max_team_size`。

### DELETE /contests/:id/teams/mine — 退出/解散队伍

需认证。队长退出则解散整队（成员一并移除，`dissolved: true`），普通成员仅退出。

### DELETE /contests/:id/teams/:tid — 解散队伍

需认证。队长或教师及以上角色可解散。

**排行榜聚合**：组队模式下 `GET /contests/:id/leaderboard` 以队伍为条目（`is_team`、`team_name`、`members`），队员成绩逐题取最优（AC 优先 → 分数 → 用时）后累计；未组队的参赛者仍以个人身份入榜。

---

## 8. 文章模块 `/articles`

### GET /articles — 文章列表

教师+可见所有文章（含未发布），普通用户仅见已发布。

### GET /articles/:id — 文章详情

### POST /articles — 发布文章

需教师权限。支持 `is_published` 控制是否发布。

### PUT /articles/:id — 编辑文章

### DELETE /articles/:id — 删除文章

### GET /articles/:id/comments — 评论列表

与文章详情同口径的可见性校验。返回 `{ total, page, limit, comments }`，`parent_id` 为空的是一层评论，非空的是回复。

### POST /articles/:id/comments — 发表评论 / 回复

需登录。`{ content, parent_id? }`，内容 1-2000 字；回复只保留一层，回复一条回复会归并到同一顶层评论。每 IP 每分钟 20 条。

### DELETE /articles/comments/:cid — 删除评论

评论作者本人或持有 `article.manage_all` 权限者可删除。

### POST /articles/:id/like — 点赞 / 取消点赞

需登录，开关语义。返回 `{ liked, likes }`；文章详情额外返回 `likes`、`liked`、`comment_count`。

---

## 9. 文件上传模块 `/uploads`（仅教师及以上）

### GET /uploads — 文件列表

需认证（教师+）。普通用户只能看自己的文件。

### POST /uploads — 上传文件

需认证（教师+）。multipart/form-data，字段名 `file`。最大 10MB，单用户最大 2GB。

### GET /uploads/:filename — 访问文件

无需认证。

### DELETE /uploads/:id — 删除文件

需管理员权限。

---

## 10. 统计接口 `/stats`

### GET /stats — 首页统计数据

返回题目数、提交数、用户数、语言数。

---

## 10.5 分类模块 `/categories`

### GET /categories — 分类列表

无需认证。返回所有分类（含题目数）。

### GET /categories/:id — 分类详情

无需认证。

### POST /categories — 创建分类

需管理员权限。

### PUT /categories/:id — 更新分类

需管理员权限。

### DELETE /categories/:id — 删除分类

需管理员权限。级联删除关联关系。

### POST /categories/:id/problems/:pid — 把题目加入分类

需教师权限。

### DELETE /categories/:id/problems/:pid — 把题目移出分类

需教师权限。

---

## 10.6 公告模块 `/announcements`

### GET /announcements — 公告列表

无需认证。支持 `type` 过滤，默认 global，置顶优先。

### GET /announcements/:id — 公告详情

无需认证。

### POST /announcements — 创建公告

需教师权限。global 公告通过 WebSocket 广播。

### PUT /announcements/:id — 更新公告

需教师权限。不能修改他人公告。

### DELETE /announcements/:id — 删除公告

需教师权限。不能删除他人公告。

---

## 10.7 题单模块 `/problem-sets`

### GET /problem-sets — 题单列表

无需认证。仅返回公开题单；登录用户携带进度。

### GET /problem-sets/mine — 我创建的题单

需认证。返回当前用户创建的全部题单（含私有），`{ problem_sets: [...] }`。

### GET /problem-sets/:id — 题单详情

可选认证。私有题单仅创建者/admin/su 可见。

### GET /problem-sets/:id/visibility — 读取题单可见性

需认证。返回 `{ visibility, groups }`。

### PUT /problem-sets/:id/visibility — 设置题单可见性

需 admin/su。请求体与题目可见性一致：`{ "visibility": "public" | "groups", "group_ids": [1, 2] }`。

### GET /problem-sets/:id/progress — 当前用户解题进度

需认证。返回该题单中每道题的 AC 状态。

### POST /problem-sets — 创建题单

需教师权限。

### PUT /problem-sets/:id — 更新题单信息

需教师权限。可更新 `title`、`description`、`is_public`。

### PUT /problem-sets/:id/problems — 覆盖式设置题单题目列表

需教师权限。整体替换题单包含的题目。

**请求体：**
```json
{ "problemIds": [1, 2, 3] }
```

### DELETE /problem-sets/:id — 删除题单

需教师权限。级联删除条目与进度记录。

### POST /problem-sets/:id/progress/:pid — 标记题目已 AC

需认证。需该题存在 accepted 提交。

---

## 10.8 虚拟比赛模块 `/virtual-contests`

### GET /virtual-contests/:id — 虚拟比赛详情

需认证（仅本人或 admin/su）。返回题目、剩余时间、我的提交。

### GET /virtual-contests/:id/ranking — 本人排名数据

需认证（仅本人或 admin/su）。返回该虚拟比赛中本人各题得分与排名。

---

## 10.9 代码查重模块 `/plagiarism`

### GET /plagiarism/pairs/:pair_id — 查重对详情

需教师权限。返回两份代码并排展示 + 高亮 token。

### GET /plagiarism/:task_id — 查重任务进度/结果

需教师权限。返回任务状态、进度、查重对列表。

---

## 10.10 成就模块 `/achievements`

### GET /achievements — 成就列表

需认证。返回全部成就及指定用户的解锁状态。

| 参数 | 类型 | 说明 |
|------|------|------|
| `user_id` | integer | 可选。指定查看的用户的成就。缺省查看当前登录用户本人。 |

**返回：**
```json
{
  "total": 10,
  "unlocked": 3,
  "achievements": [
    { "id": 1, "code": "first_ac", "name": "初见杀", "description": "...", "icon": "🎯", "unlocked": true, "unlocked_at": "2026-08-17 12:00:00" }
  ]
}
```

**隐私**：查看他人成就时，若目标用户开启了 `hide_achievements`，则非本人且非 admin/su 的访问返回 `403`。

### 错误码

- `401`：未登录
- `403`：目标用户已隐藏成就，且当前访问者非本人/admin/su
- `404`：user_id 对应的用户不存在
- `400`：user_id 格式非法

---

## 10.11 数据看板模块 `/statistics`

### GET /statistics/me/stats — 个人数据看板

需认证。返回提交日历（近 365 天）、语言分布、AC 题目难度分布、概览统计。

| 参数 | 类型 | 说明 |
|------|------|------|
| `user_id` | integer | 可选。指定查看的用户的看板。缺省查看当前登录用户本人。 |

**返回：**
```json
{
  "overview": { "totalAccepted": 42, "totalSubmits": 100, "totalProblems": 20, "totalFavorites": 5, "achievements": 3 },
  "calendar": [ { "date": "2025-08-18", "submits": 3, "acs": 2 } ],
  "languages": [ { "language": "cpp", "submits": 60, "acs": 30 } ],
  "difficulty": [ { "difficulty": 1, "count": 8 } ]
}
```

**隐私**：查看他人看板时，若目标用户开启了 `hide_dashboard`，则非本人且非 admin/su 的访问返回 `403`。

### GET /statistics/wordcloud — 提交云图

可选认证。按题目统计提交次数，返回 `[{ id, title, submission_count, accepted_count }]`，按提交数降序、最多 200 条。仅统计公开非隐藏且当前用户可见（用户组维度）的题目。

### 错误码

- `401`：未登录
- `403`：目标用户已隐藏看板，且当前访问者非本人/admin/su
- `404`：user_id 对应的用户不存在
- `400`：user_id 格式非法

---

## 10.12 收藏模块 `/favorites`

### GET /favorites — 收藏列表

需认证。返回指定用户的收藏题目列表（分页）。

| 参数 | 类型 | 说明 |
|------|------|------|
| `user_id` | integer | 可选。指定查看的用户的收藏。缺省查看当前登录用户本人。 |
| `page` | integer | 页码，默认 1 |
| `size` | integer | 每页数量，默认 20，上限 50 |

**返回：**
```json
{
  "total": 5,
  "page": 1,
  "size": 20,
  "favorites": [
    { "problem_id": 1, "title": "A + B Problem", "difficulty": 1, "problem_type": "traditional", "created_at": "2026-08-17 12:00:00", "solved": true }
  ]
}
```

**隐私**：查看他人收藏时，若目标用户开启了 `hide_favorites`，则非本人且非 admin/su 的访问返回 `403`。

### GET /favorites/status — 批量检查收藏状态

需认证。查询当前登录用户是否收藏了指定题目。参数 `ids=1,2,3`（逗号分隔，最多 500 个）。

### POST /favorites/:problemId — 收藏题目

需认证。将指定题目加入当前登录用户的收藏。返回 `{ "favorited": true }`。

### DELETE /favorites/:problemId — 取消收藏

需认证。将指定题目移出当前登录用户的收藏。返回 `{ "favorited": false }`。

### 错误码

- `401`：未登录
- `403`：目标用户已隐藏收藏，且当前访问者非本人/admin/su
- `404`：user_id 对应的用户不存在，或收藏/取消收藏的题目不存在
- `400`：user_id 格式非法

---

## 10.13 通知中心 `/notifications`

### GET /notifications — 通知列表

需认证。查询参数 `page`、`size`（默认 20、上限 50）、`unread=1`（只看未读）。返回 `{ total, page, size, unread, notifications }`，按 id 倒序。

### GET /notifications/unread-count — 未读数量

需认证。返回 `{ unread }`。

### PUT /notifications/read-all — 全部标记已读

需认证。返回 `{ unread: 0 }`。

### PUT /notifications/:id/read — 标记单条已读

需认证。仅能操作本人通知，重复标记不报错。

### DELETE /notifications/:id — 删除通知

需认证。仅能删除本人通知。

**推送**：新增通知通过 Socket.IO 房间 `user:<id>` 的 `notification` 事件实时下发；判题结束（考试提交除外）、讨论被回复、全局公告发布、比赛邀请均会写入通知。

---

## 10.14 错题本 `/notebook`

### GET /notebook — 错题列表

需认证。分页返回 `{ total, page, size, items }`。错题 = 本人有非考试提交、但尚无 AC 的题目；`dismissed` 的题目不再返回。`items` 含 `problem_id,title,difficulty,attempt_count,last_status,mark_status,note,updated_at`。

### PUT /notebook/:problemId — 标记/保存笔记

需认证。请求体 `{ status, note }`，`status` 取 `mastered` 或 `dismissed`，`note` 最长 2000 字符；已存在的标记会被更新（幂等）。

### DELETE /notebook/:problemId — 移出错题本

需认证。以 `dismissed` 标记隐藏（不删除标记），避免该题因已有错提交而重新出现。

---

## 10.15 每日一题 `/daily`

### GET /daily/today — 今日题目与打卡状态

可选认证。按 UTC 日期对公开非考试题目做确定性哈希选题（同一天全站同一题），返回 `{ day, problem, solved, checked_in, streak }`。

### POST /daily/checkin — 打卡

需认证。需当天已有该题的非考试 AC 提交，否则 400「请先通过今日题目后再打卡。」；重复打卡幂等，返回 `{ checked_in: true, day, streak }`。

---

## 10.16 私信模块 `/messages`

一对一私信，需认证。文本上限 2000 字符；发送接口限流 30 条/分钟。

### GET /messages — 会话列表

`?page&size`（默认 20，上限 100）。返回 `{ total, page, size, unread, conversations }`；每个会话含 `peer`（`id`/`username`/`nickname`/`role`）、`last_message`（`id`/`content`/`sender_id`/`is_read`/`created_at`）与该对端 `unread`。

### GET /messages/unread-count — 未读总数

返回 `{ unread }`，供导航信封角标使用。

### GET /messages/:username — 与某用户的历史消息

`?limit`（默认 30，上限 100）与 `?before_id`（向上翻页，只取更早的消息）。返回 `{ peer, messages, unread }`；`messages` 按 id 升序，读取本身不改变已读状态。

### POST /messages — 发送私信

请求体：`{ "to": "用户名", "content": "..." }`（也可用 `receiver_id`）。成功返回 201 与完整消息行；不能给自己发信（400），对封禁用户发信返回 403，接收者不存在返回 404。发送后通过 Socket.IO `message` 事件实时推送给双方。

### PUT /messages/:username/read — 标记会话已读

将本人接收的该会话消息全部置为已读，返回新的 `unread` 总数。

### DELETE /messages/:id — 删除单条消息

仅移除本人一侧（发送方/接收方各自软删），双方都删后物理清理；非本人消息返回 404。

---

## 10.17 用户组模块 `/groups`

用户组用于题单/题目/比赛/试卷的可见性绑定（`visibility=groups`）。系统组（`personal` 个人组、`all_users` 全体组）由触发器/回填维护，不可改名、删除或手工增删成员。

### GET /groups — 全部用户组

需管理员权限。返回 `{ groups: [...] }`，每组含 `id`、`name`、`description`、`kind`、`owner_id`、`member_count`、`resource_count`。

### GET /groups/mine — 我加入的组

需认证。返回当前用户所属组（含系统组）的最小字段 `{ id, name, description, kind }`，`{ groups: [...] }`。

### POST /groups — 创建用户组

需管理员权限。请求体 `{ "name": "必修一班", "description": "..." }`，名称必填。返回 201 `{ group }`。

### PUT /groups/:id — 修改用户组

需管理员权限。请求体可含 `name`、`description`（至少传一个）。系统组返回 403。

### DELETE /groups/:id — 删除用户组

需管理员权限。默认 `?force` 未设置时，若仍有实体绑定该组返回 409（message 列出受影响类型与数量）；传 `?force=1` 会先把因本组消失而再无可见组的实体回退为 `public`，再删除组。系统组返回 403。

### GET /groups/:id/members — 组内成员（分页）

需管理员权限。`?page`（默认 1）、`?limit`（默认 20，上限 100）。返回 `{ total, members: [{ id, username, nickname, role }] }`。

### POST /groups/:id/members — 添加成员

需管理员权限。请求体 `{ "user_id": 12 }`。全体组（`all_users`）不可手工加人（403）；个人组仅 owner 本人可加入。

### DELETE /groups/:id/members/:userId — 移除成员

需管理员权限。系统组成员关系不可手工变更（403）。

### POST /groups/:id/import — 批量导入成员

需 **su**。请求体 `{ "users": [{ "username": "...", "nickname": "..." }], "default_password": "..." }`；单次最多 500 行，文件内重复用户名保留首次。未注册账号会用 `default_password` 自动建号（密码须至少 8 位且含字母与数字或符号），账号角色固定为 `user`。系统组返回 403。行级失败不中断整单，返回结果含成功/失败明细。

---

## 11. 讨论模块 `/discussions`

### GET /discussions/:id — 讨论详情

返回讨论内容及楼中楼回复树（一级回复含 `children`，最多两层）。

### POST /discussions — 创建讨论

需登录。请求体：`problem_id` / `contest_id`（择一）、`title`、`content`。

### PUT /discussions/:id — 更新讨论

需登录（作者本人或 admin）。请求体字段：`title`、`content`、`pinned`、`locked`、`is_official`。

### DELETE /discussions/:id — 删除讨论

需登录（作者或 admin）。删除讨论及其全部回复。

### POST /discussions/:id/replies — 发表回复

需登录。请求体：`content`、`parent_id`（可选，二级回复指向一级回复 id）。

### DELETE /discussions/:id/replies/:rid — 删除回复

需登录（作者或 admin）。删除该回复时**级联删除其所有直接子回复**。

### PUT /discussions/:id/pin — 置顶/取消置顶

需教师及以上。请求体：`pinned`（boolean）。

### PUT /discussions/:id/lock — 锁定/解锁

需教师及以上。请求体：`locked`（boolean）。

### PUT /discussions/:id/official — 标记官方题解

需教师及以上。请求体：`is_official`（boolean）。

---

## 11.5 试卷模块 `/exams`

### GET /exams — 试卷列表

公开未隐藏卷可匿名查看；教师/管理员可见全部。

### POST /exams — 创建试卷

需教师及以上。必填 `title`；可选 `description`、`time_limit`、`pass_score`、`max_attempts`、`show_answer`、`is_public`、`is_hidden`、`allow_ai_grading`、`questions`（题目数组），以及时间窗/排行榜：`start_time`、`end_time`（ISO8601，须同时设置或同时留空，结束须晚于开考）、`freeze_minutes`（结束前 N 分钟自动封榜，0 关闭）、`leaderboard_enabled`、`leaderboard_view_incomplete`、`stats_public`（1=学生可查看统计，默认 0）、`is_survey`（1=问卷模式，默认 0）、`is_anonymous`（1=匿名问卷，仅 `is_survey=1` 时生效，否则归零）。

问卷模式下不判分、排行榜强制关闭（即使传 `leaderboard_enabled=true` 也会落库为 0），且不允许包含编程题（含编程题时返回 400「问卷模式不支持编程题（不判分）。」）。

### GET /exams/:id — 试卷详情

开考前对考生返回 403「考试尚未开始。」；教师/管理员不受时间窗限制。返回 `is_survey`、`is_anonymous` 与 `survey_submitted`（当前用户是否已提交问卷）、`survey_submitted_at`（提交时刻）；匿名问卷的 `survey_submitted_at` 恒为 `null`，非问卷 `survey_submitted` 恒为 `false`。

### PUT /exams/:id — 编辑试卷

需教师及以上。字段同创建（含 `is_survey`/`is_anonymous`）；另支持封榜控制：`manual_frozen`（`true` 封榜、`false` 解封）、`unfrozen`（`true` 恢复自动封榜，与 `manual_frozen:false` 搭配使用）、`stats_public`（切换学生能否查看统计）。关闭问卷会连带清空 `is_anonymous`；问卷模式下排行榜开关一律落库为 0；携带编程题时同样 400。

### GET /exams/:id/visibility — 读取试卷可见性

需认证。返回 `{ visibility, groups }`。

### PUT /exams/:id/visibility — 设置试卷可见性

需 admin/su。请求体 `{ "visibility": "public" | "groups", "group_ids": [1, 2] }`。

### DELETE /exams/:id — 删除试卷

需教师及以上。

### POST /exams/:id/submit — 交卷

需登录且在时间窗内（开考前/结束后 403）。服务端汇总客观/主观得分并折算程序题得分。

问卷（`is_survey=1`）走独立分支：不判分、不写 `exam_submissions`/`exam_answers`，只记录「已提交」标记（`exam_survey_submissions`，用于去重与计数）与匿名作答（`exam_survey_answers`，仅题目与答案）；每人仅可提交一次，重复提交 400 `ERR_ALREADY_SUBMITTED`。成功返回 201 `{ survey: true, anonymous, submitted_at }`，匿名问卷 `submitted_at` 为 `null`。

### GET /exams/:id/submission/:sid — 考生答卷详情

需登录。返回成绩、逐题作答与代码提交。问卷无个人答卷，不适用。

### GET /exams/:id/submissions — 试卷提交列表

需教师及以上。问卷返回 `{ total, page, limit, survey: true, anonymous, submissions }`：`total` 为已提交人数；非匿名问卷的 `submissions` 为已提交用户名单，匿名问卷恒为空数组（只回计数）。

### POST /exams/:id/grade/:sid — 手动批改

需教师及以上。保存主观题批改分数。

### POST /exams/:id/ai-grade/:sid — AI 批改

需教师及以上。调用 AI 服务批改主观题。

### GET /exams/:id/leaderboard — 试卷排行榜

门禁顺序：试卷 404 → 隐藏 403 → `leaderboard_enabled=0` 返回 404 → 未完成 403（`leaderboard_view_incomplete=1` 时放开）。问卷（`is_survey=1`）一律 404。`?limit=` 默认 100、上限 200。每人最佳一次尝试、总分降序、同分先交卷者靠前，仅 `role=user` 入榜；封榜期只计冻结时刻前的提交；返回 `my`（本人名次）。

### GET /exams/:id/stats — 试卷数据统计

可选认证。教师/管理员始终可看；`stats_public=1` 时学生也可看（否则 403「统计未公开，仅教师可见。」）。门禁与排行榜一致：隐藏/私有试卷、用户组不可见均拒绝；封榜期只统计冻结时刻前的交卷。聚合返回参与人数、交卷次数、评分状态分布、平均/中位/最高/最低分、满分与及格人数、按满分百分比 11 档的分数分布，以及逐题作答人数/均分/满分人数/正确率/待批改数；每人取最佳一次尝试，不含个人成绩明细。

问卷返回独立结构：`{ is_survey: true, is_anonymous, summary: { participants }, questions: [...] }`，无分数相关字段；`participants` 为已提交人数，每题给 `answered`（作答人数）与 `distribution`（选择题按选项、判断题按正确/错误计数），填空/大题只给作答人数、不下发原文。

### GET /exams/:id/export.csv — 导出成绩单 CSV

可选认证。门禁与统计/排行榜一致（隐藏/私有试卷、用户组不可见均拒绝）。

- `scope=all`（仅教师及以上）：全员成绩总表，列：排名、用户名、昵称、总分、满分、状态、尝试次数、交卷时间。学生请求 `scope=all` 返回 403。
- `scope=mine`（学生默认）：本人最佳一次尝试的成绩单，含汇总行与逐题明细（序号、题目、题型、满分、得分、是否正确、批改状态）；未交卷返回 404。教师显式传 `scope=mine` 也可导出本人成绩单。

问卷（`is_survey=1`）没有成绩单，返回 404。响应为 `text/csv; charset=utf-8`，带 UTF-8 BOM 与 `Content-Disposition` 下载头。

## 11.55 作业模块 `/homeworks`

作业与试卷的区别：作业**逐题提交、逐题判分**，不做「一次性交卷」；题型与试卷一致（choice / true_false / fill_blank / long_answer / program），每道题可单独限制提交次数（`max_submissions`，默认 `0` = 无限）。成绩口径：每人每题取最高分，总分 = 各题最高分之和；仅 `role=user` 进入排行榜。

### GET /homeworks — 作业列表

可选认证。教师/管理员可见全部（含隐藏/私有）；普通用户仅见 `is_public=1 AND is_hidden=0`。支持 `page`、`limit`、`search`（忽略空格模糊匹配标题）与用户组可见性过滤。

### POST /homeworks — 创建作业

需教师及以上。必填 `title`；可选 `description`、`start_time`、`end_time`（ISO8601，可只设其一，同时设置时截止须晚于开始）、`pass_score`、`is_public`、`is_hidden`、`leaderboard_enabled`（默认 1）、`stats_public`（默认 0）与 `questions` 数组。

每道题字段：`question_type`、`title`、`score`、`sort_order`、`is_subjective`、`max_submissions`（0=无限）、`correct_answer`（客观题必填）、`options`（选择题 ≥2 项），编程题另需 `problem_id`。

编程题只能关联**公开、非隐藏、未归档**的题库题目（否则 400）。创建成功后自动计算 `total_score`。

### GET /homeworks/:id — 作业详情

可选认证。隐藏作业对非教师返回 403；开考前对非教师返回 403「作业尚未开始。」。教师视图包含标准答案、编程题题目信息与 `pending_grading`（待批改数量）；学生视图不下发 `correct_answer`，并按题返回 `attempts_used`、`remaining`（null=无限）、`my_best_score`、`my_last_answer`、`my_last_status`、`my_comment`，附 `window_state`（null/not_started/running/ended）与 `server_now`。

### PUT /homeworks/:id — 编辑作业

需教师及以上。字段同创建（传 `questions` 时按 id 增量替换：保留的题保留作答，移除的题级联清理其作答）。`start_time`/`end_time` 传 `null` 表示清除。

### DELETE /homeworks/:id — 删除作业

需教师及以上。级联删除题目与作答，并把关联代码提交的 `homework_id`/`homework_question_id` 置空（提交记录本身保留）。

### GET /homeworks/:id/visibility — 读取作业可见性

需认证。返回 `{ visibility, groups }`。

### PUT /homeworks/:id/visibility — 设置作业可见性

需 admin/su。请求体 `{ "visibility": "public" | "groups", "group_ids": [1, 2] }`。

### POST /homeworks/:id/questions/:qid/submit — 逐题提交

需认证，且在作业时间窗内（开考前/截止后对非教师 403）。请求体 `{ "answer": "..." }`（≤20000 字符）。编程题请改用 `POST /submissions` 携带 `homework_id`/`homework_question_id`。

- 选择题答案须为有效选项字母；判断题接受 `true`/`false`（与「正确/错误」归一化比对）。
- 客观题（选择/判断/非主观填空）立即判分并写 `grading_status='graded'`；主观题（大题、勾选人工批改的填空）写 `pending` 等待教师批改。
- 达到 `max_submissions` 后返回 400 `ERR_MAX_SUBMISSIONS`；教师/管理员不受次数与时间窗限制（便于测试）。
- 返回 `{ answer_id, attempt_no, attempts_used, remaining, score, max_score, is_correct, grading_status }`。

### GET /homeworks/:id/questions/:qid/answers — 查看某题作答

需教师及以上。`?status=pending|graded`、`?limit=`、`?offset=`；返回作答行、作答用户、分数与状态。

### PUT /homeworks/:id/answers/:aid/grade — 批改主观题

需教师及以上。请求体 `{ "score": 18, "comment": "思路正确" }`；`score` 须在 0 到该题满分之间，客观题不可批改（400）。

### GET /homeworks/:id/grading — 待批改总览

需教师及以上。默认只返回主观题中 `grading_status='pending'` 的作答；`?status=all` 返回全部主观题作答。

### GET /homeworks/:id/leaderboard — 排行榜

可选认证；`leaderboard_enabled=0` 返回 404。`?limit=` 默认 100、上限 200。每人每题取最高分求和，总分降序、同分按最后提交时间早者靠前，返回 `leaderboard` 与 `my`。

### GET /homeworks/:id/stats — 数据统计

可选认证。教师/管理员始终可看；`stats_public=1` 时学生也可看（否则 403）。返回参与人数、提交次数、平均/中位/最高/最低分、满分与及格人数、11 档分数分布，以及逐题作答人数/平均最高分/满分人数/正确率/待批改人数。

### GET /homeworks/:id/export.csv — 导出 CSV

可选认证。`scope=all`（仅教师）导出全员总表；`scope=mine`（默认）导出本人逐题明细。响应为 `text/csv; charset=utf-8`，带 UTF-8 BOM 与下载头。

## 11.6 系统状态 `/system`

### GET /system/status — 系统运行状态仪表盘

需 `system.status` 权限（默认 admin/su）。返回版本号、运行时长、主机/平台、沙箱内核状态、CPU、内存、Node 版本、数据库大小、资源计数（users/problems/submissions/testCases/pendingReview）、今日统计与判题队列（最近 20 条）。

---

## 11.7 细化权限管理模块 `/permissions`

### GET /permissions/catalog — 获取权限目录与内置预设列表

需 `permission.manage` 或 `user.view_list` 权限。返回按分组聚合的全部权限项（含内置权限与 Mod 动态注册权限）及内置预设列表（`user` / `teacher` / `admin` / `su`）。

### GET /permissions/roles — 列出全部角色

需 `permission.manage` 或 `user.view_list` 权限。返回 4 套内置预设及所有自定义角色。

### POST /permissions/roles — 创建自定义角色

需 `permission.manage` 权限。请求体：`{ name, slug?, description?, priority?, permissions? }`（`priority` 为 0-99 整数，100 保留给超级管理员）。

### PUT /permissions/roles/:id — 更新角色

需 `permission.manage` 权限。可更新 `name`、`description`、`permissions`；自定义角色可更新 `priority`；超级管理员预设不允许缩减权限。

### POST /permissions/roles/:id/reset — 恢复内置预设出厂默认权限

需 `permission.manage` 权限，仅对内置预设生效。

### DELETE /permissions/roles/:id — 删除自定义角色

需 `permission.manage` 权限。内置预设不可删除；原属该角色的用户自动回退为普通用户预设。

### GET /permissions/users/:userId — 查询用户权限详情

需 `permission.manage` 权限。返回用户基础角色、基础权限、单用户覆盖（`grants` / `denies`）与最终生效权限 `effective_permissions`。

### PUT /permissions/users/:userId — 更新用户角色与单用户权限覆盖

需 `permission.manage` 权限。请求体可包含 `role` 或 `role_id` 以及 `grants` / `denies` 权限数组。

---

## 11.8 内置 Mod 与模组商店模块 `/mods`

### GET /mods/public/ui — 公开导航与 UI 元数据

可选认证。返回当前用户可见的已启用 Mod 导航项与 UI 元数据。

### GET /mods/events — 列出可用核心事件目录

需 `mod.manage` 权限。

### GET /mods/mixins — 列出已注册的 Mod Mixin

需 `mod.manage` 权限。返回全部活跃 Mixin（方法切面 `method`、源码注入 `code`、字节流变换 `bytes`）的归属模组、目标路径、注入位置、优先级与生效状态。

### GET /mods — 列出所有已发现 Mod

需 `mod.manage` 权限。返回全部 Mod 状态、命名空间、表、路由、页面、导航项与事件钩子摘要。

### POST /mods/upload — 上传安装 `.nmod` / `.zip` 模组包

需 `mod.manage` 权限，`multipart/form-data`，字段名 `file`（最大 16MB）。安装后自动热重载。

### POST /mods/reload — 热重载 `mods/` 目录

需 `mod.manage` 权限。

### GET /mods/:modId/meta — 查询单个 Mod 详情

需 `mod.manage` 权限。

### PUT /mods/:modId/toggle — 启用或禁用指定 Mod

需 `mod.manage` 权限。请求体：`{ "enabled": true | false }`。

### PUT /mods/:modId/config — 更新指定 Mod 独立配置 JSON

需 `mod.manage` 权限。请求体：`{ "config": { ... } }`。

### DELETE /mods/:modId — 卸载指定 Mod

需 `mod.manage` 权限。可选查询参数 `drop_tables=1`（或 `true`）同步删除该 Mod 的命名空间数据表。

### GET /mods/store/sources — 列出模组商店源

需 `mod.store` 权限。返回各商店源及自动识别的来源类型（`github` / `gitee` / `custom`）。

### POST /mods/store/sources — 添加模组商店源

需 `mod.manage` 权限。请求体：`{ "name": "...", "url": "..." }`，支持 GitHub、Gitee 仓库/目录链接或自定义 HTTPS `registry.json`。

### PUT /mods/store/sources/:id — 更新模组商店源

需 `mod.manage` 权限。请求体：`{ name?, url?, enabled? }`。

### DELETE /mods/store/sources/:id — 删除模组商店源

需 `mod.manage` 权限。

### POST /mods/store/sources/reset — 恢复官方模组商店源

需 `mod.manage` 权限。

### GET /mods/store/catalog — 浏览模组商店目录

需 `mod.store` 权限。支持查询参数 `q`、`category`、`refresh=1|true`。

### POST /mods/store/install — 从模组商店安装模组

需 `mod.store` 权限。请求体：`{ "modId": "...", "sourceId": 1, "refresh": false }`（`sourceId`、`refresh` 可选）。下载后校验 SHA-256 并自动安装启用。

> 已启用 Mod 动态注册的命名空间接口统一挂载在 `/api/v1/mods/:modId/*`，前端页面与静态资源挂载在 `/mods/:modId/*`。

---

## 12. 系统端点（server.js 直接定义）

### GET /api/v1/health — 健康检查

无需认证。返回 `{ ok: true, ts: <时间戳> }`。

### GET /api/v1/stats — 平台统计

无需认证。返回 `{ problems, submissions, users, languages }`。

### GET /api/v1/jobs — 任务重定向

302 重定向到 `/api/v1/submissions`。

### GET /api/v1/jobs/:id — 任务详情重定向

302 重定向到 `/api/v1/submissions/:id`。

---

## 13. 注册邀请码 `/invite-codes`（仅超管 `user.create`）

邀请码是建号凭证：开启后自行注册必须携带有效邀请码；管理员在后台创建的账号不受限制。

### GET /invite-codes — 邀请码列表

分页 + `keyword` 模糊匹配码值/备注，返回 `{ total, page, limit, codes }`。

### POST /invite-codes — 批量生成

`{ count(1-50), max_uses(0=不限), expires_at?, note? }`。只给 `YYYY-MM-DD` 时按当天 23:59:59（UTC）过期。码值形如 `ABCDE-FGHJK`（去除 I/O/0/1 易混字符）。

### PUT /invite-codes/:id — 停用 / 启用

`{ disabled: boolean }`。停用后立即无法用于注册，已注册用户不受影响。

### DELETE /invite-codes/:id — 删除

### GET /invite-codes/settings — 查询开关

返回 `{ invite_required, register_enabled }`，需 `system.settings`。

### PUT /invite-codes/settings — 切换注册邀请码

`{ invite_required: boolean }`。与 `PUT /users/register-enabled` 写入同一 `config/register.txt`，两个键互不覆盖。

> 注册接口 `POST /auth/register` 新增 `invite_code` 字段；公开配置 `GET /auth/email-enabled` 同时返回 `invite_required`，注册页据此条件渲染输入框。邀请码在「建号 + 首 token」同一事务内原子消费，并发抢完会整笔回滚，不会出现扣了码却没建号。

---

## 14. 自动备份 `/backup`（需 `system.settings`）

### GET /backup — 设置与备份列表

返回 `{ settings: { enabled, intervalHours, keep, dir }, backups: [{ stamp, db, uploads }] }`。

### PUT /backup/settings — 修改策略

`{ enabled?, interval_hours?(1-720), keep?(1-100) }`，写入 `config/backup.txt`。

### POST /backup/run — 立即备份

`VACUUM INTO` 生成数据库一致快照（无需停服），并将上传目录打包为 `uploads-<stamp>.zip`；完成后按保留份数清理最旧备份。正在执行时返回 409 `ERR_BACKUP_BUSY`。

### DELETE /backup/:stamp — 删除备份

`stamp` 形如 `20261225-143000`，删除该份 db 与 zip。

> 定时策略：服务启动后按 `BACKUP_INTERVAL_HOURS` 检查，默认每 24 小时一份、保留 7 份；备份目录默认 `data/backups`，可用环境变量 `NoldOJ_BACKUP_DIR` 覆盖。

---

## 15. 全文检索 `/search`

### GET /search — 全站搜索

`?q=<关键词>&type=all|problem|article|code&page=&limit=(≤50)`。

- 基于 SQLite FTS5 `trigram`，零外部依赖；2 字以内（如两字中文）自动回退 LIKE。
- 题目：`is_public=1`、未隐藏、通过组可见性过滤；文章：仅已发布且未隐藏。
- AC 代码：`status=accepted` 且非考试提交；作者开启 `public_code`、本人或持有 `submission.view_all` 才可见，且所属题目必须对当前用户可见；游客代码结果恒为空。
- 返回 `{ q, page, limit, problems, articles, codes }`。

---

## 16. 语言矩阵自动检测 `/languages`

### GET /languages — 语言列表

公开返回 `id/name/display_name/extension/is_enabled/version`，**不返回 `compile_cmd/run_cmd`**；持 `language.manage` 的管理员额外拿到 `compile_cmd/run_cmd/auto/probed_at`。

### POST /languages/detect — 本机工具链检测（需 `language.manage`）

请求体 `{ "apply": false }`：

- `apply=false`（默认）：只返回 `{ applied:false, plan, results }`，`plan` 为影响范围，前端二次确认后再提交。
- `apply=true`：落库。`auto=1` 的行会被刷新版本与命令；`auto=0`（人工改过命令）只补版本，命令保持不变；本机未检出且 **无历史提交引用** 的自动语言会被删除，有引用则仅停用（`is_enabled=0`），历史提交的 `language` 文本快照不受影响。
- 探针为 5 种内置语言（c / cpp / python3 / java / javascript），逐个编译并运行 hello world；限流每 IP 每分钟 3 次。

### PUT /languages/:id — 修改语言

修改 `name/display_name/compile_cmd/run_cmd/extension` 任一字段会把 `auto` 置 0（摘除自动维护），后续重检不再覆盖。

---

## 17. 编译选项（题目级白名单）

题目对象新增 `compile_options`，形如：

```json
{ "cpp": { "optimize": "O0", "std": "c++20", "static": true }, "c": { "std": "c17" } }
```

- 只允许 `c` / `cpp`；`optimize` ∈ `O0/O1/O2/O3`，`std`：c 为 `c11/c17`、cpp 为 `c++17/c++20/c++23`，`static` 为布尔值。
- 非枚举值、未知语言、非布尔 `static` 一律 `400 ERR_INVALID_ARGUMENT`（不接受任意编译参数）。
- 判题时翻译为固定 argv 追加到编译命令末尾，覆盖语言默认命令里的同名 `-O`/`-std`；不改变评测语义与运行参数。`python3/java/javascript` 不生效。

---

## 18. 批量重判 `/rejudge`（需 `submission.rejudge`）

一期边界：重判本身**只更新判定与得分展示，不即时改动 Rating**（不发放/扣除分数，也不抢占首 AC 标记）。二期在批次结束后生成 Rating 变化量计划，由管理员显式确认后一次性回填（见 `rating-diff` / `apply-rating`）。

### POST /rejudge/preview — 预览影响范围

`{ "scope": "problem|contest|user", "problem_id"?: 1, "contest_id"?: 1, "user_id"?: 1 }`，返回 `{ count, over_limit, max_batch_size, sample }`。判定中（pending/running/judging…）的提交不会被纳入；单批次上限 2000 条。

### POST /rejudge/batches — 创建批次

同参，返回 `{ batch_id, total, snapshot }`。`snapshot` 是创建时固化的榜单快照（按用户聚合的解题数/得分）。

### GET /rejudge/batches — 批次列表（分页）

### GET /rejudge/batches/:id — 批次详情

返回 `{ batch, total, items }`；每条含 `old_status/new_status/old_score/new_score/state`（pending/queued/done/failed），构成新旧判定对照审计。

### GET /rejudge/batches/:id/diff — 榜单变化量

返回 `{ snapshot_at, rows, changed }`，`rows` 为相对快照有变化的用户（`before/after/delta`）。只展示，不写回任何分数。

### GET /rejudge/batches/:id/rating-diff — Rating 变化量（二期，只读）

返回 `{ snapshot_at, applied, applied_at, rows, changed }`。`rows` 为受“解题状态变化”影响的用户，含 `before/after`（`rating/deviation/volatility`）与 `delta.rating`、`events`（每题 `win` 与 `difficulty`）。判定口径：

- 旧判定非 AC、新判定 AC → 该题由未解变已解（一场胜局）；
- 旧判定 AC、新判定非 AC → 该题由已解变未解（一场负局）；
- 同一 `(用户, 题目)` 只计一次；以“非本批次的 AC 提交”为基准，避免与其它提交重复计数。

每次对局按 Glicko-2 由题目难度映射出的“题目 Rating”推演（难度 d：`1200 + d×80`，未设难度取中性 1500）。批次结束（`status=done`）时固化到 `rating_plan`，此处只读、不写库。

### POST /rejudge/batches/:id/apply-rating — 应用 Rating 回填（二期，幂等）

一次性把 `rating_plan` 推演的 `after` 写入受影响用户（事务原子）。仅 `status=done` 的批次可应用；已应用（`rating_applied_at` 非空）再次调用返回 `409 ERR_ALREADY_APPLIED`，不会重复叠加。返回 `{ applied_count, users }`。

### POST /rejudge/batches/:id/cancel — 取消

未投递条目置 `failed`；已投递的自然判完并回填。已结束批次返回 `409`。

调度：全局每秒最多投递 1 条（低优先级，避免饿死正常队列）；`rejudge_items` 上 `UNIQUE(batch_id, submission_id)` 保证重试/重启不重复审计。

---

## 19. 测试数据体检 `/problems/:id/testdata/audit`（需 `problem.testdata`）

`GET`，只读。返回：

- `summary`：`cases/analyzed/skipped/total_bytes/errors/warnings/infos`；
- `issues[]`：`{ level: error|warn|info, code, message, case_ids }`，覆盖空输出、NUL/控制字符、CRLF、行尾空格、文件不可读、同一输入多答案（`MULTI_ANSWER`）、重复测试点、空子任务、分值为 0/合计非 100 等；
- `duplicates[]`：相同输入对应的测试点集合与不同输出个数；
- `ranges`：输入/输出字节区间、数值区间、最大用例 Top5；
- `checker`：`compare_mode` 与覆盖度检查项（浮点输出 vs 严格比对、SPJ/交互器未配置、行尾空白与比较方式是否匹配等）。

单点超过 2MB 只统计大小不做内容分析；最多分析前 500 个测试点。

---

## 20. 比赛赛制（`/contests` 字段扩展）

`contests` 新增：

| 字段 | 取值 | 说明 |
|---|---|---|
| `scoring_mode` | `acm`（默认）/`oi` | acm=解题数+罚时；oi/ioi=总分制（含部分分） |
| `penalty_minutes` | 0~600，默认 20 | ACM 赛制下每次错误提交的罚时（分钟） |
| `release_mode` | `all`（默认）/`schedule` | 开场全放 / 按间隔渐进放题 |
| `release_interval_minutes` | 0~1440 | 第 i 题在开场 i×间隔 分钟后解锁，`schedule` 时必须 >0 |

- 榜单（`GET /contests/:id/leaderboard`）返回 `scoring_mode/penalty_minutes/release_mode/release_interval_minutes/release_at`，每行新增 `solved/penalty`；ACM 排序为 解题数↓→罚时↑→用时↑，OI 为 总分↓→用时↑。
- 渐进放题：解锁前的提交不计入榜单；`GET /contests/:id` 的 `problems[]` 增加 `released_at/locked`，锁定题目对非 staff 返回空标题（不提前泄题）。
- CSV 导出同源：ACM 输出「解题数/罚时」，OI 输出「总分」。

---

## 21. 多赛制模板 `/contests/templates`

- `GET /contests/templates`（公开只读）返回内置模板：`icpc`（ACM 20 罚时）、`cf`（ACM 10 罚时）、`oi`（总分制）、`ioi`（总分制 + 30 分钟渐进放题）、`weekly`（ACM + 20 分钟渐进放题）。每项含 `id/name/description/scoring_mode/penalty_minutes/release_mode/release_interval_minutes`。
- 创建比赛时传 `template` 即可一键套用赛制字段：`POST /contests { title, start_time, end_time, template: "ioi" }`。显式传入的 `scoring_mode/penalty_minutes/release_mode/release_interval_minutes` 优先于模板（模板只补空缺）。
- 对已有比赛套用：`POST /contests/:id/apply-template { template: "icpc" }`（需 `contest.manage`）会覆盖上述四个赛制字段。

---

## 22. 班级 `/classes`（需 `group.manage`）

班级是「用户组」之上的一层教学组织，每个班级引用一个专属 `group` 承载成员，因此班级成员可直接用于题目/比赛/试卷/作业的 groups 可见性与既有组队能力。

- `GET /classes` → `{ total, classes }`，每项含 `id/name/description/group_id/group_name/member_count`。
- `POST /classes { name, description? }` → 创建班级并自动生成专属 `kind=custom` 用户组；重名返回 `409`。
- `GET /classes/:id` → `{ class, members }`，`members` 为组内用户（`id/username/nickname/role`）。
- `PUT /classes/:id { name?, description? }` → 重命名/改说明（同步组名）；重名返回 `409`。
- `DELETE /classes/:id` → 删除班级，同时清理成员关系、可见性绑定与专属用户组。
- `POST /classes/:id/members { user_id | username }` → 添加成员（写穿到班级用户组）。
- `DELETE /classes/:id/members/:uid` → 移除成员。

---

## 23. 评测机语言矩阵交集

远端评测机（`REMOTE_JUDGE_ENABLED=true`）启动时探测本机工具链，并随心跳上报 `languages: [{ name, version }]`：
- `POST /judge-worker/heartbeat` 新增可选字段 `languages`（数组，元素为 `{name, version}` 或 `name` 字符串）。后端按去重/限长存储。
- `GET /judge-worker/workers` 新增 `languages_summary`：`{ online, reporting, common: [{ name, version, versions }], workers: [{ worker_id, platform, languages }] }`。`common` 是「全部在线且已上报语言的评测机」支持的语言交集；若各机版本不一致，该语言仍保留但 `version` 为空、`versions` 列出全部版本。
- `GET /languages/workers`（需 `language.manage`）返回同一份交集汇总，供语言管理页展示。
- `GET /system/status` 的 `workers` 字段同样包含该汇总。
- 评测机可通过环境变量 / 配置文件 `JUDGE_EXTRA_LANGUAGES`（逗号分隔）声明后端自定义语言（版本留空）。

---

## 24. 两步验证 `/auth/2fa`（TOTP，RFC 6238）

基于 Node 内置 `crypto` 自实现（HMAC-SHA1 / 6 位 / 30 秒步长 / 允许 ±1 个时间窗），零外部依赖。配置类接口仅允许登录会话（JWT），PAT 调用一律 403。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/auth/2fa/status` | 返回 `{ enabled, enabled_at, pending_secret, recovery_codes_remaining }` |
| POST | `/auth/2fa/setup` | 生成 base32 密钥并置为「待确认」，返回 `{ secret, otpauth_url, issuer, account }`；已启用时返回 400 |
| POST | `/auth/2fa/enable` | body `{ code }`，校验一次 TOTP 后启用；一次性返回 `recovery_codes`（10 个），库中只存 SHA-256 摘要 |
| POST | `/auth/2fa/disable` | body `{ password? , code? }`，密码或当前动态验证码二选一确认；关闭后递增会话版本并删除全部 refresh_token 与 PAT，强制重新登录 |
| POST | `/auth/2fa/verify` | 无需鉴权。body `{ challenge_token, code? , recovery_code? }`，用登录返回的挑战令牌换取正式会话（响应同登录成功），并设置 refresh_token Cookie |

要点：
- 登录二步校验：`POST /auth/login` 在密码正确且账号已启用 2FA 时返回 `two_factor_required: true` 与 5 分钟有效的 `challenge_token`；该令牌带 `stage=2fa` 标记，**不能**作为 access token 使用（鉴权中间件与 WebSocket 握手都会拒绝）。
- 恢复码一次性使用：每次成功使用后从库中剔除，接口不回显剩余明文。
- 与 PAT 的渐进协作：已启用的 2FA 只约束「登录」与「新建 PAT」——`POST /users/me/tokens` 需附加 `totp_code`（缺失 `ERR_TOTP_REQUIRED`，错误 `ERR_TOTP_INVALID`）。既有 PAT 不受影响，避免破坏已有自动化脚本；如需立即吊销全部 PAT，请使用管理员强制登出或修改密码。
- 设置页「邮箱与密码」标签内提供 2FA 启用 / 恢复码展示 / 关闭的完整 UI。

---

## 25. 会话版本与强制登出联动（任务 23）

`users.token_version` 是单调递增的会话版本，access token 的载荷包含 `ver` 声明。鉴权时版本不一致即视为已登出，比原有 `force_logout_at`（秒级时间戳）更彻底，避免同秒签发的令牌漏吊销。

以下操作会递增 `token_version`，使**所有已签发 access token（包括已通过 2FA 的会话）立即失效**：

| 触发 | 额外动作 |
|---|---|
| `POST /auth/logout` | 删除当前 refresh_token（其余会话需重新刷新） |
| `POST /users/:id/force-logout`（管理员） | 删除该用户全部 refresh_token 与 PAT |
| `POST /users/:id/ban` / 恶意代码自动封禁 | 同上，并置 `banned=1` |
| 修改密码 / 重置密码 / 管理端重置密码 | 删除全部 refresh_token 与 PAT |
| 关闭两步验证 | 删除全部 refresh_token 与 PAT，客户端需重新登录 |

- 旧版本令牌（无 `ver` 声明）按 `ver=0` 处理，升级后存量会话保持兼容。
- WebSocket 握手同样校验 `token_version`，强制登出后实时连接不再可用。

---

## 26. AI 上下文截断与脱敏（任务 13）

所有把选手代码、评测详情、作答内容拼入 prompt 送往 LLM 的位置，统一经 `backend/utils/aiContext.js` 处理：

- `truncateForAi(text, maxChars)`：超长内容保留头 65% + 尾部，插入「已截断 N 字符」标记，避免巨量输入污染上下文。
- `redactSensitive(text)`：屏蔽 PEM 私钥、JWT、NoldOJ PAT、`Authorization: Bearer`、`password/token/api_key` 赋值、邮箱、中国大陆手机号、Windows/UNC/Unix 私有绝对路径与 IPv4。
- `sanitizeAiContext(value, { maxChars, redact })`：统一入口，默认脱敏 + 截断；管理员可信的题面内容可传 `redact: false` 只截断。

已接入：`POST /problems/:id/hint`（选手代码）、AI 批改试卷（学生作答）、比赛/试卷 AI 总结（选手代码与编译输出、作答预览）、AI 生成测试点（题面截断）。

---

## 27. AI 每日配额（任务 33）

- `config/ai.txt` 支持 `AI_DAILY_QUOTA=<n>`（默认 50，`0` = 不限量）与单功能覆盖 `AI_QUOTA_HINT / AI_QUOTA_TESTDATA / AI_QUOTA_GRADING / AI_QUOTA_SUMMARY / AI_QUOTA_GENERATE`。
- 统计粒度为「用户 × 功能 × UTC 自然日」，落在 `ai_usage` 表；被拒绝的请求不累加。
- 接入点：AI 思路提示、AI 测试数据、AI 主观题批改（每份答案 1 次）、AI 赛后/考后总结、AI 出题。
- 超限统一返回 HTTP 429：`{ code: 4, reason: "ERR_AI_QUOTA_EXCEEDED", feature, used, limit, remaining: 0 }`。

查询本人当日用量：

```
GET /api/v1/users/me/ai-usage
```

响应：`{ day, features: [{ feature, label, used, limit, unlimited, remaining }] }`（`limit=0` 时 `unlimited=true`、`remaining=null`）。

---

## 28. 知识点图谱 `/knowledge-points`（任务 12）

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| GET | `/knowledge-points` | 公开 | 知识点列表（含 `problem_count`） |
| GET | `/knowledge-points/graph` | 公开 | `{ nodes:[{id,name,parent_id,count}], edges:[{source,target,weight}] }`，边为同题共现次数 |
| POST | `/knowledge-points` | `problem.edit` | body `{ name, description?, parent_id? }`，重名 409 |
| PUT | `/knowledge-points/:id` | `problem.edit` | 同上，`parent_id` 不可指向自身 |
| DELETE | `/knowledge-points/:id` | `problem.edit` | 同时解除题目关联 |

题目打标：

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| GET | `/problems/:id/knowledge-points` | 可见性同题目详情 | 返回该题知识点 |
| PUT | `/problems/:id/knowledge-points` | `problem.edit` | body `{ knowledge_point_ids: [1,2] }`，整体替换 |

前端页面：`/pages/knowledge-graph.html`（ECharts 力导向图 + 教师增删）。

---

## 29. 学习路径 `/learning-paths`（任务 14）

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| GET | `/learning-paths` | 公开（教师可见私有） | 路径列表（含 `problem_count`） |
| GET | `/learning-paths/:id` | 公开 / 私有仅创建者或教师 | 详情 + 有序题目 + 登录用户的 `progress` |
| POST | `/learning-paths` | `problem.edit` | body `{ title, description?, is_public? }` |
| PUT | `/learning-paths/:id` | `problem.edit` | 同上（缺省字段保持不变） |
| DELETE | `/learning-paths/:id` | `problem.edit` | 删除路径及其题目项 |
| PUT | `/learning-paths/:id/items` | `problem.edit` | body `{ items: [{ problem_id, note? }] }`，按数组顺序整体替换 |

详情中的进度口径：`solved` = 本人对该题存在 `accepted` 提交；`percent = round(solved/total*100)`。

前端页面：`/pages/learning-paths.html`。

---

## 30. 成绩预警（任务 16）

```
GET /api/v1/exams/:id/warnings?threshold=60         # 分数阈值（缺省取 pass_score）
GET /api/v1/exams/:id/warnings?threshold=60%        # 百分比阈值（按试卷总分折算）
GET /api/v1/homeworks/:id/warnings?threshold=60
```

- 权限：试卷需 `exam.grade` 或 `exam.manage`；作业需 `homework.grade` 或 `homework.manage`。
- 口径：仅 `role='user'` 的学生；试卷每人取最佳一次交卷，作业每题取最高分求和。
- 响应：`{ exam|homework, threshold:{type,value,score_threshold}, total, warning_count, warnings:[{user_id,username,nickname,total_score,max_score,delta,weak_questions:[{question_id,title,score,max_score}]}] }`。
- `weak_questions` 为得分率 < 60% 的题目（最多 5 道，按得分率升序）。
- 问卷试卷返回 400（问卷无成绩）。

前端入口：`/pages/stats.html?type=exam&id=X` 的「成绩预警」卡片。

---

## 31. AI 出题（任务 15）

```
POST /api/v1/problems/ai-generate      # 需 problem.create
body: { topic, difficulty=3, problem_type="traditional", count=1, create=false }
```

- 生效配置：`resolveAiFeatureConfig('generate')`，对应 `config/ai.txt` 的 `GENERATE_ENABLED / GENERATE_URL / GENERATE_MODEL / GENERATE_KEY`（URL/模型/密钥缺省回退 `SECURITY_*`）。
- 未启用返回 503；超过每日配额返回 429；限流 10 次/分钟。
- 预览（`create=false`）：`{ created:false, drafts:[{title,description,input_desc,output_desc,hint,samples:[{input,output,note}],tags}] }`。
- 落库（`create=true`）：`{ created:true, problem_ids:[...], drafts }`，题目以 `is_hidden=1`、`provider='AI 生成'` 写入并保存样例，需教师后续补测试点再公开。

---

## 32. 查重 token 归一化（任务 32）

- `POST /problems/:id/plagiarism-check` 与 `POST /contests/:id/plagiarism-check` 的 body 新增 `{ normalize: true }`。
- `normalize=true` 时：标识符按首次出现顺序映射为 `id0/id1/...`（保留语言关键字），数字字面量统一为 `num`，用于发现"只改变量名"的抄袭；默认行为保持原样。
- 任务记录字段 `plagiarism_tasks.normalize`（0/1），`GET /plagiarism/:task_id` 会返回该字段。

---

## 33. 比赛回放（任务 8）

```
GET /api/v1/contests/:id/replay
```

- 比赛结束后所有人可看；比赛进行中仅 staff（`contest.view_hidden`）可看已发生事件。
- 返回：`{ contest:{id,title,start_time,end_time,scoring_mode,penalty_minutes,team_mode}, ended, total_events, problems:[{problem_id,alias,title}], events:[{submission_id,at,elapsed_seconds,user_id,username,nickname,problem_id,alias,title,status,score,time_used,accepted}] }`。
- 事件仅含比赛时间窗内、非考试/虚拟比赛的已评测提交，按 `created_at, id` 升序。

前端页面：`/pages/contest-replay.html?id=X`（进度条 + 播放/暂停，前端按 ACM 罚时或 OI 总分实时重算榜单）。

---

## 34. 参赛证书（任务 21）

```
GET /api/v1/contests/:id/certificate/:uid
```

- `uid` 可为 `me`（需登录）或数字用户 ID；仅本人或 staff 可查。
- 比赛未结束返回 400；未参赛（榜单中无记录）返回 404；组队赛返回队伍名次并附 `team_name`。
- 返回：`{ contest, user:{id,username,nickname}, rank, solved, score, penalty, is_team, team_name, total_participants, issued_at }`。

前端页面：`/pages/certificate.html?contest_id=X&user_id=me`（A4 横向打印样式，浏览器「打印 / 另存为 PDF」）。

---

## 35. 文章勘误闭环（任务 18）

读者可对文章提交勘误，文章作者或具备 `article.manage_all` 权限者可采纳/驳回；处理结果经通知中心回传提交者。

```
POST /api/v1/articles/:id/errata              # 提交勘误（登录，1-1000 字，10 次/分钟）
GET  /api/v1/articles/:id/errata              # 勘误列表（游客仅见已采纳；作者/管理员见全部）
GET  /api/v1/articles/errata/mine             # 我提交的勘误（登录）
GET  /api/v1/articles/errata/queue?status=    # 全站勘误队列（需 article.manage_all，status=pending/accepted/rejected）
POST /api/v1/articles/errata/:eid/accept      # 采纳（文章作者或 article.manage_all）
POST /api/v1/articles/errata/:eid/reject      # 驳回（同上）
```

- 同一用户对同一文章仅允许一条 `pending` 勘误，重复提交返回 `ERR_DUPLICATE`。
- 采纳/驳回可带 `{ note }` 处理备注（≤500 字），并给提交者发站内通知。
- 命中敏感词返回 `400 { reason: "ERR_SENSITIVE_CONTENT" }`。

前端页面：`/pages/article.html?id=X`（勘误区支持提交、作者/管理员采纳驳回）。

---

## 36. 内容举报与审核（任务 19）

支持举报文章、文章评论、讨论、讨论回复；具备 `article.manage_all`、`discussion.manage_all` 或 `discussion.moderate` 任一权限者处理举报。

```
POST /api/v1/reports                          # 提交举报（登录，10 次/分钟）
GET  /api/v1/reports?status=pending&page=1    # 审核队列（内容管理者）
POST /api/v1/reports/:id/resolve              # 确认违规（可带 { note }）
POST /api/v1/reports/:id/reject               # 驳回举报（可带 { note }）
```

- 请求体：`{ target_type: "article|comment|discussion|reply", target_id, reason(1-200), detail? }`。
- 不允许举报自己发布的内容；同一用户对同一目标仅一条 `pending` 举报。
- 队列返回项附带 `target: { title, excerpt }` 与 `link`，目标已删除时 `target` 为 `null`。
- 处理结果给举报人发站内通知。

**敏感词过滤**：文章标题/正文、文章评论、讨论标题/正文与回复在发布/编辑时统一走 `services/sensitive.js` 校验，命中即 `400 ERR_SENSITIVE_CONTENT`（不回显具体词）。
词库默认内置最小集，可在 `backend/config/sensitive.txt` 中每行一个词覆盖（`#` 开头为注释），匹配前会小写化并剔除空白与常见分隔符。

前端页面：文章/讨论页「举报」按钮 + `/pages/moderation.html` 审核中心。

---

## 37. 关注与关注动态 `/feed`（任务 20）

```
POST /api/v1/feed/follow/:userId              # 关注/取关开关（登录）
GET  /api/v1/feed/status?user_id=             # 关注状态与粉丝数（可选登录）
GET  /api/v1/feed/following?user_id=&page=1   # 关注列表（user_id 缺省为本人）
GET  /api/v1/feed/followers?user_id=&page=1   # 粉丝列表
GET  /api/v1/feed?page=1&limit=20             # 关注动态（登录）
```

- 不能关注自己；目标用户不存在返回 404。
- 动态流聚合被关注用户的已发布文章与讨论（隐藏文章排除），按时间倒序，返回项含 `type`、`title`、`excerpt`、作者与 `link`。

前端页面：`/pages/feed.html`（动态流 + 关注列表）；用户资料页「+ 关注 / 已关注」按钮。

---

## 38. 登录设备与会话管理（任务 23）

```
GET  /api/v1/users/me/sessions                 # 有效会话列表（登录）
POST /api/v1/users/me/sessions/:id/revoke      # 下线指定会话（登录）
POST /api/v1/users/me/sessions/revoke-others   # 下线其它设备（登录）
```

- 会话来源为 `refresh_tokens`，签发时记录 IP 与 User-Agent，`last_seen_at` 在每次刷新/签到时更新。
- 返回 `sessions[]`（`id`、`ip`、`user_agent`、`created_at`、`expires_at`、`last_seen_at`、`current`）与 `current_session_id`；当前会话通过 refresh_token Cookie 的 SHA-256 精确匹配。
- 下线当前会话会同时递增 `token_version` 并清除 Cookie，已签发的 access token 立即失效（返回 `logged_out: true`）。
- 下线其它设备只删除对方 refresh token（其 access token 最长 15 分钟后自然过期），不会把当前设备一并踢下线。

前端：账号设置页「邮箱与密码」标签下的「登录设备」卡片。

---

## 39. 个人数据导出与自助注销（任务 24）

```
GET  /api/v1/users/me/export   # 导出本人数据（JSON 附件，登录）
POST /api/v1/users/me/delete   # 永久注销账号（登录，禁止 PAT）
```

- 导出内容：个人资料、提交（含源码）、文章、讨论与回复、收藏、成就、PAT 元数据、上传文件清单；不包含密码哈希、令牌摘要与 TOTP 密钥。响应头 `Content-Disposition: attachment`。
- 注销需提交 `{ password, code? }`：`password` 必填；启用两步验证时 `code` 必填。校验失败返回 `403 ERR_FORBIDDEN`。
- 禁止注销：`su` 账号、站内最后一个管理员（`role=admin` 且 admin+su 仅剩 1 人）。
- 注销为永久删除（级联清理与管理员删除用户一致），并对外投递 `user.deleted` Webhook 事件。PAT 调用一律 403。

---

## 40. 系统监控告警（任务 27）

```
GET  /api/v1/system/alerts?status=open|resolved&limit=100   # 告警列表（system.status）
POST /api/v1/system/alerts/check                            # 立即巡检（system.settings）
POST /api/v1/system/alerts/:id/resolve                      # 人工标记恢复（system.settings）
```

- 巡检指标：进程 RSS 占系统内存百分比、数据库所在磁盘剩余空间、判题队列积压数。
- 阈值来自 `backend/config/monitor.txt`（`MEMORY_PERCENT` / `DISK_FREE_MIN_MB` / `JUDGE_QUEUE_MAX` / `INTERVAL_SECONDS` / `ENABLED`），文件缺失时使用内置缺省值（90% / 500MB / 100 / 60s）。
- 越阈值写入 `system_alerts`（同一 `type` 同时最多一条 open 记录），向 admin/su 推送站内通知，并对外投递 `system.alert` Webhook 事件；指标恢复后自动标记 resolved。
- 服务启动时自动启动周期巡检；`POST /alerts/check` 便于手动验证阈值。

前端：`/pages/system.html`「监控告警」卡片（system.status 可见）。

---

## 41. Webhook 订阅（任务 29）

```
GET    /api/v1/webhooks                    # 订阅列表 + 事件白名单（system.settings）
POST   /api/v1/webhooks                    # 新建订阅
PUT    /api/v1/webhooks/:id                # 修改 URL/事件/密钥/启停
DELETE /api/v1/webhooks/:id                # 删除订阅
POST   /api/v1/webhooks/:id/test           # 测试投递
GET    /api/v1/webhooks/:id/deliveries     # 最近 100 条投递记录
```

- 事件白名单：`submission.judged`、`user.registered`、`user.deleted`、`content.reported`、`system.alert`。
- 投递方式：`POST` JSON（`{ event, timestamp, data }`），请求头 `X-NoldOJ-Event` 与 `X-NoldOJ-Signature: sha256=HMAC_SHA256(secret, body)`；超时 5s，失败重试 1 次。
- 单条 payload 上限 64KB（超限替换为截断标记），每个订阅保留最近 100 条投递记录。
- 考试提交不投递 `submission.judged`，避免经 Webhook 泄露试题提交信息。

前端：`/pages/system.html`「Webhook 订阅」卡片。

---

## 42. 提交配额分级（任务 29）

```
GET    /api/v1/quotas              # 配额配置 + 角色清单（user.manage_limits）
PUT    /api/v1/quotas/:roleSlug    # 新建/更新 { submit_max, submit_window_seconds, note }
DELETE /api/v1/quotas/:roleSlug    # 删除配置（恢复不限）
```

- `submit_max=0` 或未配置该角色表示不限；`submit_window_seconds` 取值 10-86400。
- 生效位置：`POST /submissions`（在全局 IP 限流之后按「用户当前生效角色 + 用户」计数），超限返回 `429 ERR_QUOTA_EXCEEDED` 并带 `Retry-After`。

前端：`/pages/system.html`「提交配额分级」卡片。

---

## 43. 前端国际化与 PWA（任务 28 / 31）

- i18n：`frontend/js/i18n.js` + `frontend/js/locales/{zh-CN,en-US}.json`；页面元素用 `data-i18n` / `data-i18n-placeholder` 标记，`i18n.setLanguage('en-US')` 切换并保存在 `localStorage`（键 `noldoj_lang`）。账号设置页提供语言下拉框。
- PWA：`GET /manifest.webmanifest`（application/manifest+json）与 `GET /service-worker.js`（no-cache + `Service-Worker-Allowed: /`）。SW 仅缓存同源静态资源与首页导航结果，`/api/` 与 `/uploads/` 永不缓存；`api.js` 在 http/https 环境自动注册 SW。

---

## 自定义计分脚本

计分脚本用于自定义测试点组或整题的评分逻辑。

### 语法

**语句**：以分号 `;` 分隔。

**变量**：以 `@` 开头，如 `@total_score`、`@status1`。

**赋值**：`@var = value;`

**算术运算**：`+`、`-`、`*`、`/`、`%`

**位运算**：`and`、`or`、`not`、`xor`

**比较运算**：`==`、`!=`、`>=`、`<=`、`>`、`<`

**逻辑运算**：`and`、`or`、`not`（在条件语句中）

**条件括号**：条件表达式支持 `()`，例如 `if (cond1 and cond2) or cond3; then ... fi`

**内置函数**：
- `min(a, b)` — 取最小值
- `max(a, b)` — 取最大值
- `abs(a)` — 取绝对值

**条件语句**：
```
if 条件; then
    语句;
else
    语句;
fi
```

### 常量

测试点：`AC`(1)、`WA`(2)、`TLE`(3)、`MLE`(4)

Subtask/整题：`AC`(1)、`UNAC`(2)

### 传入变量

`@statusX`、`@scoreX`、`@timeX`、`@memoryX`（X 为测试点/Subtask ID）

### 需定义变量

`@total_score`、`@final_status`、`@final_time`、`@final_memory`

### 示例

```
if (@status4==AC) and (@status3==AC or @status5==AC); then
    @total_score = 30;
    @final_status = AC;
    @final_time = @time4;
    @final_memory = @memory4;
else
    @total_score = 0;
    @final_status = UNAC;
fi
```

```
@total_score = min(@score1 + @score2, 30);
@final_time = max(@time1, @time2);
@final_memory = abs(@memory1 - @memory2);
```

---

## Markdown 增强语法

在题目描述、文章、个人简介等所有支持 Markdown 的页面中可用：

| 语法 | 效果 | 示例 |
|------|------|------|
| `$E=mc^2$` | 行内数学公式 | `$E=mc^2$` |
| `$$\sum_{i=1}^{n} i$$` | 块级数学公式 | `$$\sum_{i=1}^{n} i$$` |
| `@[bilibili](BV号)` | 嵌入 Bilibili 视频 | `@[bilibili](BV1xx411c7mD)` |
| `@[url](URL)` | 嵌入任意网站 iframe | `@[url](https://example.com)` |
| `@[audio](URL)` | 嵌入音频播放器 | `@[audio](https://example.com/song.mp3)` |
| `@[video](URL)` | 嵌入视频播放器 | `@[video](https://example.com/video.mp4)` |

---

## 前端页面

| 页面 | 路径 | 说明 |
|------|------|------|
| 首页 | `/pages/index.html` | 系统介绍、统计信息 |
| 题库 | `/pages/problems.html` | 题目列表、搜索、标签筛选 |
| 题目详情 | `/pages/problem.html?id=X` | Markdown 题面、题解、嵌入媒体 |
| 提交代码 | `/pages/submit.html?id=X` | 代码编辑器、自动选中偏好语言 |
| 提交记录 | `/pages/submissions.html` | 提交历史列表 |
| 提交详情 | `/pages/submission.html?id=X` | 评测详情、错误说明、重测、每点内存 |
| 在线编程 | `/pages/ide.html` | IDE（需登录，三阶段状态，内存检测） |
| 比赛 | `/pages/contests.html` | 比赛列表 |
| 比赛详情 | `/pages/contest.html?id=X` | 题目列表、排行榜、赛后回放/证书入口 |
| 比赛回放 | `/pages/contest-replay.html?id=X` | 按时间轴重放提交并实时重算榜单 |
| 参赛证书 | `/pages/certificate.html?contest_id=X&user_id=me` | A4 横向打印/另存 PDF |
| 知识点图谱 | `/pages/knowledge-graph.html` | 共现图谱与知识点管理 |
| 学习路径 | `/pages/learning-paths.html` | 有序刷题路径与完成进度 |
| 数据统计 | `/pages/stats.html?type=exam&id=X` | 试卷/比赛聚合统计（教师始终可见，学生需开关打开；问卷显示参与人数与逐题作答分布） |
| 文章 | `/pages/articles.html` | 文章列表 |
| 文章详情 | `/pages/article.html?id=X` | Markdown 文章（含勘误提交/采纳与举报入口） |
| 文章编辑 | `/pages/article-edit.html` | 发布/编辑文章 |
| 关注动态 | `/pages/feed.html` | 被关注用户的文章与讨论聚合流、关注列表管理 |
| 内容审核 | `/pages/moderation.html` | 举报队列与勘误队列（需内容管理权限） |
| 系统运维 | `/pages/system.html` | 监控告警、Webhook 订阅、提交配额分级（需 system.status / system.settings / user.manage_limits） |
| 个人资料 | `/pages/profile.html?id=X` | 签名、简介、偏好语言、隐私开关编辑、成就/看板/收藏入口 |
| Rating 排行 | `/pages/rating.html` | Rating 排行榜 |
| 私信 | `/pages/messages.html?user=用户名` | 会话列表、历史消息、实时收发（导航信封角标） |
| 成就 | `/pages/achievements.html?user_id=X` | 我的/TA 的成就（user_id 缺省为本人） |
| 数据看板 | `/pages/dashboard.html?user_id=X` | 我的/TA 的数据看板（user_id 缺省为本人） |
| 我的收藏 | `/pages/favorites.html?user_id=X` | 我的/TA 的收藏（user_id 缺省为本人，他人视图无取消收藏） |
| 图床 | `/pages/upload.html` | 文件上传、URL 复制（仅教师+） |
| 管理面板 | `/pages/admin.html` | 题目/用户/文章/文件/比赛管理 |
| 语言管理 | `/pages/languages.html` | 动态语言配置 |
| 登录 | `/pages/login.html` | 用户登录 |
| 注册 | `/pages/register.html` | 用户注册 |

