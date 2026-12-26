# NoldOJ 题目包格式

题目包用于一次性创建题目及其测试点、子任务分组、标签与分类。支持 `.json` 与 `.zip` 两种形式，格式与 **CliJudge** 兼容：NoldOJ 导出的包可直接导入 CliJudge，CliJudge 的导出包也可直接导入 NoldOJ。ZIP 形式额外携带 `testdata/` 测试数据文件，适合测试点较大的题目。

> 本文档对应实现：`backend/routes/problems/extras.js`（导入 / 导出）与 `backend/routes/problems/helpers.js`（字段归一化）。

## 1. 使用方式

| 项目 | 说明 |
|------|------|
| 管理面板入口 | 「题目管理」→「导入题目」，支持一次选择多个 `.zip` / `.json` 并汇总导入结果 |
| 导入接口 | `POST /api/v1/problems/import`，`multipart/form-data`，文件字段名固定为 `file` |
| 所需权限 | `problem.create`（教师 / 管理员 / 超管默认拥有） |
| 导出接口 | `GET /api/v1/problems/:id/export?format=json\|zip`，需要 `problem.export` 权限 |
| 文件大小 | 单个文件 ≤ 200 MB；ZIP 条目数 ≤ 2000，解压后总大小 ≤ 200 MB |
| 文件类型 | 仅接受 `.zip` 与 `.json` |

导入成功后返回 `201`，响应形如：

```json
{ "message": "导入成功，新题目 ID: 123", "problem": { "id": 123, "title": "A + B Problem" } }
```

题目 ID 由服务端重新分配，导入包内的 ID 不会覆盖既有题目。

## 2. ZIP 目录结构（推荐）

```text
problem.zip
├── problem.json
└── testdata/
    ├── case_1.in
    ├── case_1.out
    ├── case_2.in
    └── case_2.out
```

- `problem.json` 可以位于 ZIP 任意层级，导入时按文件名查找；建议放在根目录。
- `test_cases` 中的 `input_file` / `output_file` 是**相对 ZIP 根目录**的路径；导入时读取文件内容后写库，路径本身不入库。
- 引用的测试点文件缺失时，整包导入失败并返回缺失的文件名。
- 也可以不使用 `testdata/`，直接在 `test_cases` 里用 `input_data` / `output_data` 内联文本（适合小数据）。

## 3. 顶层字段

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `version` | number | 否 | 格式版本，当前为 `1` |
| `exported_at` | string | 否 | 导出时间（ISO 8601），导入时忽略 |
| `problem` | object | **是** | 题目主体，必须包含 `title` |
| `test_cases` | array | 否 | 测试点列表，见第 5 节 |
| `test_groups` | array | 否 | 子任务 / 测试点分组，见第 6 节 |
| `tags` | string[] | 否 | 标签名列表；不存在时自动创建并关联 |
| `categories` | string[] | 否 | 分类名列表；不存在时自动创建并关联 |

## 4. `problem` 字段

### 4.1 基本信息

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `title` | string | — | **必填**，题目标题 |
| `description` | string | `""` | 题面，支持 Markdown / KaTeX |
| `background` | string | `""` | 题目背景 |
| `input_desc` | string | `""` | 输入格式说明 |
| `output_desc` | string | `""` | 输出格式说明 |
| `hint` | string | `""` | 提示 |
| `sample_input` | string | `""` | 单个样例输入（兼容旧字段；多样例请用 `samples`） |
| `sample_output` | string | `""` | 单个样例输出 |
| `samples` | array | `[]` | 多样例，元素为 `{ input, output, note }`；单条 `input` / `output` ≤ 64 KB，`note` ≤ 500 字符 |
| `is_public` | boolean | `true` | 是否公开 |
| `is_hidden` | boolean | `false` | 是否在题目列表中隐藏 |
| `difficulty` | number | `0` | 难度标识 |
| `provider` | string | `""` | 题目来源 / 提供者 |
| `allowed_languages` | string[] | `[]` | 允许的语言名列表；空数组表示不限制 |

### 4.2 限制与运行模式

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `time_limit` | number | `1000` | 时间限制（毫秒），导入时限定在 `1 ~ 10000` |
| `memory_limit` | number | `256` | 内存限制（MB），导入时限定在 `1 ~ 1024` |
| `problem_type` | string | `traditional` | 题型，见 4.3 |
| `compare_mode` | string | `text_strict` | 答案比较方式，见 4.4 |
| `subtask_mode` | string | `simple` | 子任务模式：`simple` / `advanced` / `group` / `all_or_nothing` |
| `io_mode` | string | `stdio` | `stdio` 或 `file`；`file_io` / `self_interaction` 强制为 `file` |
| `input_file` | string | `""` | 文件 IO 输入文件名（纯文件名，≤ 64 字符，默认 `in.txt`） |
| `output_file` | string | `""` | 文件 IO 输出文件名（默认 `out.txt`） |
| `answer_file_extension` | string | `out` | 答案文件扩展名（字母数字，≤ 16） |

### 4.3 `problem_type` 取值

| 取值 | 含义 |
|------|------|
| `traditional` | 传统标准输入输出题 |
| `file_io` | 文件输入输出题（导入时映射为 `file_io` + `io_mode=file`） |
| `interactive` / `interaction` | 交互题 |
| `self_interaction` | 自适应交互题 |
| `communication` / `communication_exec` | 通信题 |
| `submit_answer` / `answers_only` | 提交答案题（无代码评测） |

> `submit_answer` 与 `answers_only`、`interactive` 与 `interaction` 互为别名，导出时统一为 CliJudge 规范值。

### 4.4 `compare_mode` 取值

| 取值 | 含义 |
|------|------|
| `text_strict` | 严格文本比较 |
| `text_relaxed` / `text_line` | 宽松文本比较（忽略行尾空白） |
| `text_no_space` | 忽略空白比较 |
| `real_number` / `float_all` | 浮点数比较（绝对 + 相对容差） |
| `float_abs` / `float_rel` | 仅绝对 / 仅相对容差 |
| `spj` / `spj_lemon` / `spj_testlib` | 特殊评测脚本 |

浮点比较容差由以下字段控制（`normalizeTolerance` 校验，必须为有限非负数）：

```json
"real_number_tolerance": { "absolute": 0.001, "relative": 0.001 },
"float_abs_tolerance": 0.001,
"float_rel_tolerance": 0.001
```

### 4.5 特殊评测与高级配置

| 字段 | 类型 | 说明 |
|------|------|------|
| `spj_code` | string | 特殊评测脚本源码，≤ 256 KB |
| `special_judge_exe` | string | 特殊评测可执行文件路径；仅在服务端 `problems` 目录内存在时保留 |
| `interactor_code` | string | 交互器源码，≤ 256 KB |
| `interactor_data` | string | 交互器数据文件路径（同上，跨机导入会被清空） |
| `interactor_name` | string | 交互器文件名 |
| `generator_code` | string | 生成器源码，≤ 256 KB |
| `generator_exe` | string | 生成器可执行文件路径（同上） |
| `grader_files` | object | `{ "相对路径": "源码" }`，总大小 ≤ 1 MB；禁止绝对路径、盘符与 `..` |
| `subtask_dependence` | object | 子任务依赖，如 `{ "2": [1] }` 表示子任务 2 依赖子任务 1 |
| `scoring_script` | string | 自定义计分脚本（NoldOJ 扩展字段） |

## 5. `test_cases` 字段

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `name` | string | — | 测试点名称，如 `case_1`（ZIP 中用于生成文件名） |
| `input_data` | string | `""` | 内联输入数据 |
| `output_data` | string | `""` | 内联输出数据 |
| `input_file` | string | — | ZIP 内输入文件路径（仅 ZIP 模式，优先级低于 `input_data`） |
| `output_file` | string | — | ZIP 内输出文件路径 |
| `score` | number | `0` | 测试点分值 |
| `time_limit` | number | 题目限制 | 单点时间限制（毫秒） |
| `memory_limit` | number | 题目限制 | 单点内存限制（MB） |
| `sort_order` | number | 数组下标 + 1 | 评测顺序 |
| `subtask_id` | number | `1` | 所属子任务编号；无 `test_groups` 时据此自动建组 |
| `group_id` | number | — | 关联 `test_groups[].id`（优先于 `subtask_id`） |

规则说明：

- ZIP 模式下若只提供 `input_file` / `output_file`，导入时读取对应文件并转为内联数据。
- 两者都未提供时该测试点数据为空字符串（仍会创建测试点）。
- `test_groups` 中的 `id` 会在导入时重映射为数据库新 ID，`test_cases.group_id` 自动跟随。

## 6. `test_groups` 字段（可选）

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `id` | number | — | 分组 ID，供 `test_cases.group_id` 引用 |
| `subtask_id` | number | — | 对应子任务编号 |
| `score` | number | `0` | 分组总分 |
| `aggregator` | string | `sum` | 聚合方式：`sum` / `min` / `max` 等 |
| `dependency` | array \| string | `[]` | 依赖的其他分组 ID |
| `scoring_script` | string | `""` | 分组计分脚本 |

未提供 `test_groups` 但测试点带 `subtask_id` 时，服务端按 `subtask_id` 自动建立 `sum` 分组，保证分组计分与再次导出可往返。

## 7. JSON 题目包完整示例

```json
{
  "version": 1,
  "exported_at": "2026-12-26T12:00:00",
  "problem": {
    "title": "A + B Problem",
    "description": "输入两个整数 $a,b$，输出它们的和。",
    "input_desc": "一行两个整数 a、b。",
    "output_desc": "一个整数，表示 a + b。",
    "hint": "注意使用 64 位整数。",
    "time_limit": 1000,
    "memory_limit": 256,
    "problem_type": "traditional",
    "compare_mode": "text_strict",
    "is_public": true,
    "samples": [
      { "input": "1 2\n", "output": "3\n", "note": "基础样例" }
    ],
    "allowed_languages": ["C", "C++", "Python 3", "Java"]
  },
  "test_cases": [
    { "name": "case_1", "input_data": "1 2\n", "output_data": "3\n", "score": 50, "subtask_id": 1 },
    { "name": "case_2", "input_data": "1000000000 1000000000\n", "output_data": "2000000000\n", "score": 50, "subtask_id": 1 }
  ],
  "tags": ["入门", "数学"],
  "categories": ["基础题"]
}
```

等价的 ZIP 版本中，把两个测试点改为文件引用：

```json
"test_cases": [
  { "name": "case_1", "input_file": "testdata/case_1.in", "output_file": "testdata/case_1.out", "score": 50, "subtask_id": 1 },
  { "name": "case_2", "input_file": "testdata/case_2.in", "output_file": "testdata/case_2.out", "score": 50, "subtask_id": 1 }
]
```

## 8. 导入校验与错误信息

以下情况会返回 `400`（`code: 1`、`reason: "ERR_INVALID_ARGUMENT"`）：

- 未上传文件，或文件扩展名不是 `.zip` / `.json`
- ZIP 超过 2000 个条目或解压总大小超过 200 MB（Zip Bomb 防御）
- ZIP 中找不到 `problem.json`，或引用的测试点文件不存在
- 缺少 `problem` 或 `problem.title`
- 题型、比较方式、子任务模式、容差、交互器 / 生成器 / grader 字段非法
- `input_file` / `output_file` 不是纯文件名（含路径分隔符或 `..`）

## 9. 与 CliJudge 的兼容映射

| NoldOJ 字段 | 导出为 CliJudge | 导入时接受 |
|-------------|----------------|-----------|
| `problem_type=submit_answer` | `answers_only` | 两者均可 |
| `problem_type=interactive` | `interaction` | 两者均可 |
| `problem_type=file_io` | `traditional` + `io_mode=file` | `file_io` 或 `traditional` + `io_mode=file` |
| `compare_mode=text_relaxed` | `text_line` | 两者均可 |
| `compare_mode=real_number` | `float_all` | 两者均可 |

`test_groups`、`tags`、`categories`、`samples`、`scoring_script` 等 NoldOJ 扩展字段位于顶层或 `problem` 内，CliJudge 会忽略未知字段，不影响其判题。

## 10. 相关链接

- 在线文档：<https://nold.dxxj.de5.net/problem-package/>
- 全量功能列表：<https://nold.dxxj.de5.net/functions/>
- API 文档：<https://nold.dxxj.de5.net/api/>
- 源码：<https://github.com/dxxjudges/NoldOJ>
