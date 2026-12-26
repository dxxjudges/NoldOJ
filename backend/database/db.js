const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config/config');
const { logInfo } = require('../utils/logger');

let sqlDb = null;

// node:sqlite 的 StatementSync 原生提供 get/all/run，直接透传即可
function prepare(sql) {
  if (!sqlDb) throw new Error('Database not initialized, call initDB() first');
  return sqlDb.prepare(sql);
}

// 表名白名单: 防止 SQL 注入（findNextId 仅由内部代码调用，但显式校验更安全）
const ALLOWED_TABLES = new Set([
  'users', 'problems', 'submissions', 'submission_details', 'test_cases',
  'test_groups', 'languages', 'contests', 'contest_problems', 'articles',
  'uploaded_files', 'refresh_tokens', 'ide_runs', 'tags', 'problem_tags',
  'categories', 'problem_categories', 'email_codes', 'announcements',
  'submission_files', 'problem_sets', 'problem_set_items', 'problem_set_progress',
  'discussions', 'discussion_replies', 'virtual_contests', 'plagiarism_tasks', 'plagiarism_pairs',
  'user_favorites', 'achievements', 'user_achievements',
  'exams', 'exam_questions', 'exam_submissions', 'exam_answers'
]);
// groups / user_groups / resource_group_access 不在白名单内：groups 主键是
// AUTOINCREMENT（id 由 SQLite 经 sqlite_sequence 分配），不需要 MAX(id)+1 分配器，
// 因此不需要 findNextId 支持；user_groups / resource_group_access 是纯复合主键关联表，
// 本就没有独立 id。

// 试卷内编程题的题目号段起点：题库普通题目 id 恒 < 此值，
// 试卷内部题目 id 恒 >= 此值，两侧独立分配（见 findNextId 特判与 exams.js 分配逻辑）。
const EXAM_PROBLEM_ID_BASE = 1000000;

// 返回表中的下一个可用 ID。
// node:sqlite 全程同步执行，调用方均在 findNextId 与 INSERT 之间无异步间隙，
// 单线程模型下不存在并发取到相同 ID 的竞态窗口。
// 使用 MAX(id)+1 保证 O(1) 性能（不复用空洞，避免大表线性扫描）。
function findNextId(table) {
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`findNextId: invalid table name "${table}"`);
  }
  if (table === 'problems') {
    // 题库只在普通号段（id < EXAM_PROBLEM_ID_BASE）内分配，避免与试卷内部题目撞号
    const row = sqlDb.prepare('SELECT MAX(id) as m FROM problems WHERE id < ?').get(EXAM_PROBLEM_ID_BASE);
    const next = (row?.m || 0) + 1;
    if (next >= EXAM_PROBLEM_ID_BASE) {
      throw new Error('findNextId: problems id space exhausted below EXAM_PROBLEM_ID_BASE');
    }
    return next;
  }
  const row = sqlDb.prepare(`SELECT MAX(id) as m FROM ${table}`).get();
  return (row?.m || 0) + 1;
}

function exec(sql) {
  sqlDb.exec(sql);
}

// 关闭数据库连接（进程退出时调用，确保 WAL 数据落盘）
function closeDB() {
  if (sqlDb) {
    try { sqlDb.close(); } catch { /* 退出路径上的关闭失败不再处理，WAL 已由 SQLite 兜底 */ }
    sqlDb = null;
  }
}

// 读取表列名（用于渐进式 ALTER 迁移）
function tableCols(table) {
  return sqlDb.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
}

// 检查表是否存在
function tableExists(name) {
  return !!sqlDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}

// R11-?: 修复 submissions 表重建迁移遗留的悬空外键。
// 旧迁移 ALTER TABLE submissions RENAME TO submissions_old 会把其它表中指向
// submissions 的外键一并改写为 submissions_old；随后新建 submissions 并 DROP 旧表，
// 使 submission_details 等子表仍引用已删除的 submissions_old，任何相关语句在
// prepare() 即抛 "no such table: main.submissions_old"（表现为删除提交 Internal server error）。
// 本函数无条件（幂等）扫描 sqlite_master，重建仍引用 submissions_old 的子表并改写回 submissions。
function repairDanglingSubmissionsOldRefs() {
  const rows = sqlDb.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND sql LIKE '%submissions_old%'"
  ).all();
  if (rows.length === 0) return;
  sqlDb.exec('PRAGMA foreign_keys = OFF');
  try {
    for (const r of rows) {
      const name = String(r.name);
      const fixedSql = String(r.sql).replace(/REFERENCES\s*"?submissions_old"?/gi, 'REFERENCES submissions');
      if (fixedSql === String(r.sql)) continue;
      const backup = `${name}_migrate_old`;
      sqlDb.exec(`ALTER TABLE ${name} RENAME TO ${backup}`);
      sqlDb.exec(fixedSql);
      const cols = tableCols(backup);
      sqlDb.exec(`INSERT INTO ${name} (${cols.join(',')}) SELECT ${cols.join(',')} FROM ${backup}`);
      sqlDb.exec(`DROP TABLE ${backup}`);
      logInfo('DB', `repaired dangling FK in ${name}: submissions_old -> submissions`);
    }
  } finally {
    sqlDb.exec('PRAGMA foreign_keys = ON');
  }
}

async function initDB() {
  const dbDir = path.dirname(config.database.path);
  if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

  sqlDb = new DatabaseSync(config.database.path);
  sqlDb.exec('PRAGMA journal_mode = WAL');
  sqlDb.exec('PRAGMA foreign_keys = ON');
  // R9-18: 外部写者持有锁时等待而非立即 SQLITE_BUSY（如判题线程与其他进程并发）
  sqlDb.exec('PRAGMA busy_timeout = 5000');

  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  sqlDb.exec(schema);

  const cols = tableCols('users');
  if (!cols.includes('signature')) sqlDb.exec("ALTER TABLE users ADD COLUMN signature TEXT DEFAULT ''");
  if (!cols.includes('bio')) sqlDb.exec("ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''");
  if (!cols.includes('provider')) sqlDb.exec("ALTER TABLE users ADD COLUMN provider TEXT DEFAULT ''");
  if (!cols.includes('rating')) sqlDb.exec("ALTER TABLE users ADD COLUMN rating INTEGER DEFAULT 1500");
  // Glicko-2 评分状态（RD / 波动率 / 最近更新时刻）：存量用户默认给"新用户"水平
  if (!cols.includes('rating_deviation')) sqlDb.exec('ALTER TABLE users ADD COLUMN rating_deviation REAL DEFAULT 350');
  if (!cols.includes('rating_volatility')) sqlDb.exec('ALTER TABLE users ADD COLUMN rating_volatility REAL DEFAULT 0.06');
  if (!cols.includes('rating_updated_at')) sqlDb.exec("ALTER TABLE users ADD COLUMN rating_updated_at TEXT DEFAULT ''");
  if (!cols.includes('hide_rating')) sqlDb.exec("ALTER TABLE users ADD COLUMN hide_rating INTEGER DEFAULT 0");
  // 隐私开关: 成就/看板/收藏 对其它非 admin 用户保密（admin/su 始终可见）
  if (!cols.includes('hide_achievements')) sqlDb.exec("ALTER TABLE users ADD COLUMN hide_achievements INTEGER DEFAULT 0");
  if (!cols.includes('hide_dashboard')) sqlDb.exec("ALTER TABLE users ADD COLUMN hide_dashboard INTEGER DEFAULT 0");
  if (!cols.includes('hide_favorites')) sqlDb.exec("ALTER TABLE users ADD COLUMN hide_favorites INTEGER DEFAULT 0");
  if (!cols.includes('preferred_language')) sqlDb.exec("ALTER TABLE users ADD COLUMN preferred_language TEXT DEFAULT ''");
  if (!cols.includes('force_logout_at')) sqlDb.exec("ALTER TABLE users ADD COLUMN force_logout_at TEXT DEFAULT ''");
  if (!cols.includes('role_id')) sqlDb.exec('ALTER TABLE users ADD COLUMN role_id INTEGER DEFAULT NULL');

  const probCols = tableCols('problems');
  if (!probCols.includes('provider')) sqlDb.exec("ALTER TABLE problems ADD COLUMN provider TEXT DEFAULT ''");
  if (!probCols.includes('sample_input')) sqlDb.exec("ALTER TABLE problems ADD COLUMN sample_input TEXT DEFAULT ''");
  if (!probCols.includes('sample_output')) sqlDb.exec("ALTER TABLE problems ADD COLUMN sample_output TEXT DEFAULT ''");
  if (!probCols.includes('difficulty')) sqlDb.exec("ALTER TABLE problems ADD COLUMN difficulty INTEGER DEFAULT 0");
  // 隐藏功能: 后台可设为隐藏，公开列表/详情对非授权用户不可见
  if (!probCols.includes('is_hidden')) sqlDb.exec("ALTER TABLE problems ADD COLUMN is_hidden INTEGER DEFAULT 0");
  if (!probCols.includes('background')) sqlDb.exec("ALTER TABLE problems ADD COLUMN background TEXT DEFAULT ''");
  // 文件 IO 题：程序读写的具体文件名（judge-kernel 以 workDir 为 CWD，判题前写入/判题后读取）
  if (!probCols.includes('input_file')) sqlDb.exec("ALTER TABLE problems ADD COLUMN input_file TEXT DEFAULT ''");
  if (!probCols.includes('output_file')) sqlDb.exec("ALTER TABLE problems ADD COLUMN output_file TEXT DEFAULT ''");
  // CliJudge 兼容字段：io_mode / 浮点容差 / SPJ 可执行文件 / 答案扩展名 / 交互器 / grader / 生成器
  const cliProbCols = [
    ["io_mode", "TEXT DEFAULT 'stdio'"],
    ['float_abs_tolerance', 'REAL DEFAULT 0'],
    ['float_rel_tolerance', 'REAL DEFAULT 0'],
    ['special_judge_exe', "TEXT DEFAULT ''"],
    ['answer_file_extension', "TEXT DEFAULT 'out'"],
    ['source_file_name', "TEXT DEFAULT ''"],
    ['subtask_dependence', "TEXT DEFAULT '{}'"],
    ['interactor_code', "TEXT DEFAULT ''"],
    ['interactor_data', "TEXT DEFAULT ''"],
    ['interactor_name', "TEXT DEFAULT ''"],
    ['grader_files', "TEXT DEFAULT '{}'"],
    ['generator_code', "TEXT DEFAULT ''"],
    ['generator_exe', "TEXT DEFAULT ''"],
    ['compile_options', "TEXT DEFAULT '{}'"]
  ];
  for (const [col, ddl] of cliProbCols) {
    if (!probCols.includes(col)) sqlDb.exec(`ALTER TABLE problems ADD COLUMN ${col} ${ddl}`);
  }
  // problem_type / compare_mode / subtask_mode 的 CHECK 约束无法 ALTER，需重建表。
  // 触发条件：旧定义里没有 CliJudge 的题型/比较模式/子任务模式取值。
  const probRow = sqlDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='problems'").get();
  const probSql = probRow ? String(probRow.sql) : '';
  if (probSql && (!probSql.includes("'answers_only'") || !probSql.includes("'text_line'") || !probSql.includes("'all_or_nothing'"))) {
    sqlDb.exec('PRAGMA foreign_keys = OFF');
    try {
      sqlDb.exec(`CREATE TABLE problems_migrate (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT DEFAULT '',
        background TEXT DEFAULT '',
        input_desc TEXT DEFAULT '',
        output_desc TEXT DEFAULT '',
        hint TEXT DEFAULT '',
        time_limit INTEGER DEFAULT 1000,
        memory_limit INTEGER DEFAULT 256,
        problem_type TEXT DEFAULT 'traditional' CHECK(problem_type IN ('traditional','file_io','interactive','interaction','self_interaction','communication','communication_exec','submit_answer','answers_only')),
        io_mode TEXT DEFAULT 'stdio' CHECK(io_mode IN ('stdio','file')),
        input_file TEXT DEFAULT '',
        output_file TEXT DEFAULT '',
        compare_mode TEXT DEFAULT 'text_strict' CHECK(compare_mode IN ('text_strict','text_relaxed','real_number','spj','text_line','text_no_space','float_abs','float_rel','float_all','spj_lemon','spj_testlib')),
        real_number_tolerance TEXT DEFAULT '{"absolute":0.001,"relative":0.001}',
        float_abs_tolerance REAL DEFAULT 0,
        float_rel_tolerance REAL DEFAULT 0,
        spj_code TEXT DEFAULT '',
        special_judge_exe TEXT DEFAULT '',
        answer_file_extension TEXT DEFAULT 'out',
        source_file_name TEXT DEFAULT '',
        subtask_dependence TEXT DEFAULT '{}',
        interactor_code TEXT DEFAULT '',
        interactor_data TEXT DEFAULT '',
        interactor_name TEXT DEFAULT '',
        grader_files TEXT DEFAULT '{}',
        generator_code TEXT DEFAULT '',
        generator_exe TEXT DEFAULT '',
        allowed_languages TEXT DEFAULT '[]',
        compile_options TEXT DEFAULT '{}',
        subtask_mode TEXT DEFAULT 'simple' CHECK(subtask_mode IN ('simple','advanced','group','all_or_nothing')),
        scoring_script TEXT DEFAULT '',
        sample_input TEXT DEFAULT '',
        sample_output TEXT DEFAULT '',
        difficulty INTEGER DEFAULT 0,
        is_public INTEGER DEFAULT 1,
        is_hidden INTEGER DEFAULT 0,
        visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','groups')),
        provider TEXT DEFAULT '',
        created_by INTEGER,
        exam_id INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (created_by) REFERENCES users(id),
        FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
      )`);
      const oldProbCols = tableCols('problems');
      const newProbCols = tableCols('problems_migrate');
      const pick = newProbCols.filter(c => oldProbCols.includes(c));
      sqlDb.exec(`INSERT INTO problems_migrate (${pick.join(',')}) SELECT ${pick.join(',')} FROM problems`);
      sqlDb.exec('DROP TABLE problems');
      sqlDb.exec('ALTER TABLE problems_migrate RENAME TO problems');
      logInfo('DB', 'problems table rebuilt with CliJudge problem types / compare modes');
    } finally {
      sqlDb.exec('PRAGMA foreign_keys = ON');
    }
  }

  const artCols = tableCols('articles');
  if (!artCols.includes('provider')) sqlDb.exec("ALTER TABLE articles ADD COLUMN provider TEXT DEFAULT ''");
  if (!artCols.includes('is_hidden')) sqlDb.exec("ALTER TABLE articles ADD COLUMN is_hidden INTEGER DEFAULT 0");

  const ctestCols = tableCols('contests');
  if (!ctestCols.includes('is_hidden')) sqlDb.exec("ALTER TABLE contests ADD COLUMN is_hidden INTEGER DEFAULT 0");

  const subRow = sqlDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='submissions'").get();
  if (subRow && !String(subRow.sql).includes('pending_review')) {
    // 必须关闭 foreign_keys（与下面 exam_questions 重建同理）：
    // FK 开启时 RENAME 会把 submission_details 等子表的 REFERENCES 一并改写成 submissions_old，
    // 紧接着 DROP TABLE submissions_old 又会触发 ON DELETE CASCADE 把 submission_details
    // 全部清空（数据永久丢失），repairDanglingSubmissionsOldRefs 只能修回引用、找不回行。
    sqlDb.exec('PRAGMA foreign_keys = OFF');
    try {
      sqlDb.exec("ALTER TABLE submissions RENAME TO submissions_old");
      sqlDb.exec(`CREATE TABLE submissions (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        problem_id INTEGER NOT NULL,
        language TEXT NOT NULL,
        source_code TEXT DEFAULT '',
        answer_data TEXT DEFAULT '',
        status TEXT DEFAULT 'pending' CHECK(status IN ('pending','running','compiling','judging','accepted','wrong_answer','time_limit_exceeded','memory_limit_exceeded','runtime_error','compile_error','system_error','pending_rejudge','pending_review')),
        score REAL DEFAULT 0,
        time_used INTEGER DEFAULT 0,
        memory_used INTEGER DEFAULT 0,
        compile_output TEXT DEFAULT '',
        JudgerDetail TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id),
        FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
      )`);
      // R9-14: 显式列名映射而非 SELECT *——旧表若被 ALTER 加过列，位置序会错位。
      // 新表列 = 上述 CREATE 的固定列；按名取交集后逐列复制，缺列给默认值。
      const oldCols = tableCols('submissions_old');
      const pick = ['id','user_id','problem_id','language','source_code','answer_data','status','score','time_used','memory_used','compile_output','JudgerDetail','created_at']
        .filter(c => oldCols.includes(c));
      sqlDb.exec(`INSERT INTO submissions (${pick.join(',')}) SELECT ${pick.join(',')} FROM submissions_old`);
      sqlDb.exec("DROP TABLE submissions_old");
      sqlDb.exec("CREATE INDEX IF NOT EXISTS idx_submissions_user ON submissions(user_id)");
      sqlDb.exec("CREATE INDEX IF NOT EXISTS idx_submissions_problem ON submissions(problem_id)");
      sqlDb.exec("CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status)");
      logInfo('DB', 'submissions table CHECK constraint updated with pending_review');
    } finally {
      sqlDb.exec('PRAGMA foreign_keys = ON');
    }
  }

  // R11-?: 修复上述迁移（或历史上更早版本）遗留的 submissions_old 悬空外键（幂等）。
  repairDanglingSubmissionsOldRefs();

  // R9-12: 首 AC 原子占位列（判题并发去重 Rating 发放）
  const subCols = tableCols('submissions');
  if (!subCols.includes('first_accepted')) sqlDb.exec("ALTER TABLE submissions ADD COLUMN first_accepted INTEGER DEFAULT 0");
  // R9-18: 热查询索引（对已有库补齐）
  sqlDb.exec("CREATE INDEX IF NOT EXISTS idx_submissions_user_id ON submissions(user_id, id)");
  sqlDb.exec("CREATE INDEX IF NOT EXISTS idx_submissions_user_problem_status ON submissions(user_id, problem_id, status)");
  sqlDb.exec("CREATE INDEX IF NOT EXISTS idx_submissions_problem_status ON submissions(problem_id, status)");

  // ═══ 试卷编程题（exam program）迁移 ═══
  // 1) problems/submissions/exam_answers 新列（旧库渐进 ALTER；新装 schema.sql 已含）
  if (!probCols.includes('exam_id')) sqlDb.exec('ALTER TABLE problems ADD COLUMN exam_id INTEGER');
  if (!subCols.includes('exam_id')) sqlDb.exec('ALTER TABLE submissions ADD COLUMN exam_id INTEGER');
  if (!subCols.includes('exam_attempt')) sqlDb.exec("ALTER TABLE submissions ADD COLUMN exam_attempt INTEGER DEFAULT 0");
  const eaCols = tableCols('exam_answers');
  if (!eaCols.includes('code_submission_id')) sqlDb.exec('ALTER TABLE exam_answers ADD COLUMN code_submission_id INTEGER');

  // 2) exam_questions：CHECK 需扩展 'program' + 增 problem_id 列（SQLite 无法 ALTER CHECK → 重建）。
  //    重建期间必须关闭 foreign_keys：否则 DROP/RENAME 会改写/级联 exam_answers 的 FK 引用
  //    （与 R11 修复的 submissions_old 悬空外键同源）。FK 关闭时 RENAME 不改写他人 REFERENCES，
  //    exam_answers 仍指向同名新表，语义正确。幂等：重建后 sql 含 'program'，下次启动跳过。
  const eqRow = sqlDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='exam_questions'").get();
  if (eqRow && !String(eqRow.sql).includes("'program'")) {
    sqlDb.exec('PRAGMA foreign_keys = OFF');
    try {
      sqlDb.exec(`CREATE TABLE exam_questions_migrate (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        exam_id INTEGER NOT NULL,
        question_type TEXT NOT NULL CHECK(question_type IN ('choice','true_false','fill_blank','long_answer','program')),
        title TEXT NOT NULL,
        options TEXT DEFAULT '[]',
        correct_answer TEXT DEFAULT '',
        score REAL DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        is_subjective INTEGER DEFAULT 0,
        ai_grading_prompt TEXT DEFAULT '',
        problem_id INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
        FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
      )`);
      const oldEqCols = tableCols('exam_questions');
      const eqPick = ['id', 'exam_id', 'question_type', 'title', 'options', 'correct_answer', 'score', 'sort_order', 'is_subjective', 'ai_grading_prompt', 'created_at']
        .filter(c => oldEqCols.includes(c));
      sqlDb.exec(`INSERT INTO exam_questions_migrate (${eqPick.join(',')}) SELECT ${eqPick.join(',')} FROM exam_questions`);
      sqlDb.exec('DROP TABLE exam_questions');
      sqlDb.exec('ALTER TABLE exam_questions_migrate RENAME TO exam_questions');
      logInfo('DB', "exam_questions table rebuilt with 'program' type + problem_id");
    } finally {
      sqlDb.exec('PRAGMA foreign_keys = ON');
    }
  }

  // 3) 新列索引（旧库 schema.sql 的 CREATE INDEX 跑在 ALTER 之前会因缺列报错，故只在此建）
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_exam_answers_code_sub ON exam_answers(code_submission_id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_problems_exam ON problems(exam_id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_submissions_exam ON submissions(exam_id, user_id, exam_attempt)');

  // ═══ 试卷时间窗与排行榜（exam leaderboard）迁移 ═══
  // 旧库渐进 ALTER；新装 schema.sql 已含。语义见 exams.js 的 resolveFreeze/窗口门禁。
  const exCols = tableCols('exams');
  if (!exCols.includes('start_time')) sqlDb.exec('ALTER TABLE exams ADD COLUMN start_time TEXT');
  if (!exCols.includes('end_time')) sqlDb.exec('ALTER TABLE exams ADD COLUMN end_time TEXT');
  if (!exCols.includes('freeze_minutes')) sqlDb.exec("ALTER TABLE exams ADD COLUMN freeze_minutes INTEGER DEFAULT 0");
  if (!exCols.includes('leaderboard_enabled')) sqlDb.exec("ALTER TABLE exams ADD COLUMN leaderboard_enabled INTEGER DEFAULT 1");
  if (!exCols.includes('leaderboard_view_incomplete')) sqlDb.exec("ALTER TABLE exams ADD COLUMN leaderboard_view_incomplete INTEGER DEFAULT 0");
  if (!exCols.includes('manual_frozen')) sqlDb.exec("ALTER TABLE exams ADD COLUMN manual_frozen INTEGER DEFAULT 0");
  if (!exCols.includes('manual_frozen_at')) sqlDb.exec('ALTER TABLE exams ADD COLUMN manual_frozen_at TEXT');
  if (!exCols.includes('unfrozen')) sqlDb.exec("ALTER TABLE exams ADD COLUMN unfrozen INTEGER DEFAULT 0");
  if (!exCols.includes('stats_public')) sqlDb.exec("ALTER TABLE exams ADD COLUMN stats_public INTEGER DEFAULT 0");
  // 问卷/匿名问卷：语义见 repositories/exams.js 的 createSurveySubmission 与 stats 路由
  if (!exCols.includes('is_survey')) sqlDb.exec("ALTER TABLE exams ADD COLUMN is_survey INTEGER DEFAULT 0");
  if (!exCols.includes('is_anonymous')) sqlDb.exec("ALTER TABLE exams ADD COLUMN is_anonymous INTEGER DEFAULT 0");

  // ═══ 作业系统（homeworks）迁移 ═══
  // 新库由 schema.sql 建表；老库在此补齐表与 submissions 关联列。
  // 作业提交复用 submissions 表，homework_id 非空即代表该代码提交属于某次作业。
  const subHwCols = tableCols('submissions');
  if (!subHwCols.includes('homework_id')) sqlDb.exec('ALTER TABLE submissions ADD COLUMN homework_id INTEGER');
  if (!subHwCols.includes('homework_question_id')) sqlDb.exec('ALTER TABLE submissions ADD COLUMN homework_question_id INTEGER');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_submissions_homework ON submissions(homework_id, user_id)');

  if (!tableExists('homeworks')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS homeworks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      start_time TEXT,
      end_time TEXT,
      total_score REAL DEFAULT 0,
      pass_score REAL DEFAULT 0,
      is_public INTEGER DEFAULT 1,
      is_hidden INTEGER DEFAULT 0,
      visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','groups')),
      leaderboard_enabled INTEGER DEFAULT 1,
      stats_public INTEGER DEFAULT 0,
      creator_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (creator_id) REFERENCES users(id) ON DELETE CASCADE
    )`);
  }
  if (!tableExists('homework_questions')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS homework_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      homework_id INTEGER NOT NULL,
      question_type TEXT NOT NULL CHECK(question_type IN ('choice','true_false','fill_blank','long_answer','program')),
      title TEXT NOT NULL,
      options TEXT DEFAULT '[]',
      correct_answer TEXT DEFAULT '',
      score REAL DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      is_subjective INTEGER DEFAULT 0,
      max_submissions INTEGER DEFAULT 0,
      problem_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (homework_id) REFERENCES homeworks(id) ON DELETE CASCADE,
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
    )`);
  }
  if (!tableExists('homework_submissions')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS homework_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      homework_id INTEGER NOT NULL,
      question_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      attempt_no INTEGER NOT NULL DEFAULT 1,
      answer TEXT DEFAULT '',
      score REAL DEFAULT 0,
      max_score REAL DEFAULT 0,
      is_correct INTEGER DEFAULT 0,
      is_subjective INTEGER DEFAULT 0,
      grading_status TEXT DEFAULT 'pending' CHECK(grading_status IN ('pending','graded')),
      comment TEXT DEFAULT '',
      code_submission_id INTEGER,
      submitted_at TEXT DEFAULT (datetime('now')),
      graded_at TEXT,
      graded_by INTEGER,
      FOREIGN KEY (homework_id) REFERENCES homeworks(id) ON DELETE CASCADE,
      FOREIGN KEY (question_id) REFERENCES homework_questions(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (graded_by) REFERENCES users(id) ON DELETE SET NULL
    )`);
  }
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_homeworks_creator ON homeworks(creator_id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_homework_questions_hw ON homework_questions(homework_id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_homework_submissions_hw ON homework_submissions(homework_id, user_id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_homework_submissions_q ON homework_submissions(question_id, user_id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_homework_submissions_code ON homework_submissions(code_submission_id)');

  const ideCols = tableCols('ide_runs');
  if (!ideCols.includes('status')) sqlDb.exec("ALTER TABLE ide_runs ADD COLUMN status TEXT DEFAULT 'pending'");
  if (!ideCols.includes('compile_output')) sqlDb.exec("ALTER TABLE ide_runs ADD COLUMN compile_output TEXT DEFAULT ''");
  if (!ideCols.includes('memory_used')) sqlDb.exec("ALTER TABLE ide_runs ADD COLUMN memory_used INTEGER DEFAULT 0");

  const rtCols = tableCols('refresh_tokens');
  if (!rtCols.includes('token_prefix')) sqlDb.exec("ALTER TABLE refresh_tokens ADD COLUMN token_prefix TEXT DEFAULT ''");
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_refresh_tokens_prefix ON refresh_tokens(user_id, token_prefix)');

  // 令牌权限细化：resources 为空数组表示不限制资源（兼容旧令牌）
  const patCols = tableCols('personal_access_tokens');
  if (!patCols.includes('resources')) sqlDb.exec("ALTER TABLE personal_access_tokens ADD COLUMN resources TEXT NOT NULL DEFAULT '[]'");

  if (!cols.includes('submit_lock_exempt')) sqlDb.exec("ALTER TABLE users ADD COLUMN submit_lock_exempt INTEGER DEFAULT 0");
  if (!cols.includes('email')) sqlDb.exec("ALTER TABLE users ADD COLUMN email TEXT DEFAULT ''");
  if (!cols.includes('email_verified')) sqlDb.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0");
  if (!cols.includes('max_file_size')) sqlDb.exec("ALTER TABLE users ADD COLUMN max_file_size INTEGER DEFAULT 0");
  if (!cols.includes('max_storage')) sqlDb.exec("ALTER TABLE users ADD COLUMN max_storage INTEGER DEFAULT 0");
  // 两步验证（TOTP）与令牌版本：版本递增后旧 access token 立即失效（强制登出/改密联动）
  if (!cols.includes('token_version')) sqlDb.exec('ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0');
  if (!cols.includes('totp_secret')) sqlDb.exec("ALTER TABLE users ADD COLUMN totp_secret TEXT DEFAULT ''");
  if (!cols.includes('totp_enabled')) sqlDb.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER DEFAULT 0');
  if (!cols.includes('totp_recovery_codes')) sqlDb.exec("ALTER TABLE users ADD COLUMN totp_recovery_codes TEXT DEFAULT ''");
  if (!cols.includes('totp_enabled_at')) sqlDb.exec("ALTER TABLE users ADD COLUMN totp_enabled_at TEXT DEFAULT ''");

  const tcCols = tableCols('test_cases');
  if (!tcCols.includes('time_limit')) sqlDb.exec("ALTER TABLE test_cases ADD COLUMN time_limit INTEGER");
  if (!tcCols.includes('memory_limit')) sqlDb.exec("ALTER TABLE test_cases ADD COLUMN memory_limit INTEGER");

  if (!tableExists('tags')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      color TEXT DEFAULT '#6366f1',
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS problem_tags (
      problem_id INTEGER NOT NULL,
      tag_id INTEGER NOT NULL,
      PRIMARY KEY (problem_id, tag_id),
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
    )`);
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_problem_tags_problem ON problem_tags(problem_id)');
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_problem_tags_tag ON problem_tags(tag_id)');
  }

  // 预置标签
  const presetTagCount = sqlDb.prepare('SELECT COUNT(*) as c FROM tags').get()?.c || 0;
  if (presetTagCount === 0) {
    const presetTags = [
      ['模拟', '#6366f1'], ['贪心', '#10b981'], ['DP', '#f59e0b'], ['图论', '#3b82f6'],
      ['数据结构', '#8b5cf6'], ['数学', '#ef4444'], ['字符串', '#14b8a6'],
      ['搜索', '#ec4899'], ['二分', '#0ea5e9'], ['构造', '#84cc16']
    ];
    const ins = sqlDb.prepare('INSERT OR IGNORE INTO tags (name, color) VALUES (?, ?)');
    for (const [name, color] of presetTags) ins.run(name, color);
  }

  if (!tableExists('categories')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      description TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS problem_categories (
      problem_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      PRIMARY KEY (problem_id, category_id),
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
    )`);
    const catCount = sqlDb.prepare('SELECT COUNT(*) as c FROM categories').get().c;
    if (catCount === 0) {
      const ins = sqlDb.prepare('INSERT INTO categories (name, description, sort_order) VALUES (?, ?, ?)');
      ins.run('一代上', '第一学年 上学期', 1);
      ins.run('一代下', '第一学年 下学期', 2);
      ins.run('二代上', '第二学年 上学期', 3);
      ins.run('二代下', '第二学年 下学期', 4);
      ins.run('三代上', '第三学年 上学期', 5);
      ins.run('三代下', '第三学年 下学期', 6);
    }
  }

  // R12-1: 多样例 problem_samples 表(题面样例点不再限一个)
  if (!tableExists('problem_samples')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS problem_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id INTEGER NOT NULL,
      input TEXT DEFAULT '',
      output TEXT DEFAULT '',
      note TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0,
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
    )`);
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_problem_samples_problem ON problem_samples(problem_id)');
  }
  // 旧单样例字段一次性迁移: 非空且该题尚无样例记录 → 迁移为首条(幂等)
  {
    const legacyRows = sqlDb.prepare("SELECT id, sample_input, sample_output FROM problems WHERE IFNULL(sample_input,'') != '' OR IFNULL(sample_output,'') != ''").all();
    const hasSample = sqlDb.prepare('SELECT COUNT(*) as c FROM problem_samples WHERE problem_id = ?');
    const insSample = sqlDb.prepare("INSERT INTO problem_samples (problem_id, input, output, note, sort_order) VALUES (?, ?, ?, '', 1)");
    for (const r of legacyRows) {
      if (hasSample.get(r.id).c === 0) insSample.run(r.id, r.sample_input || '', r.sample_output || '');
    }
  }

  if (!tableExists('email_codes')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS email_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_email_codes_email ON email_codes(email)');
  }
  // D-M3: email_codes 增加失败计数，防验证码暴力枚举
  const emailCodeCols = tableCols('email_codes');
  if (!emailCodeCols.includes('attempts')) sqlDb.exec('ALTER TABLE email_codes ADD COLUMN attempts INTEGER DEFAULT 0');

  // 功能6：contests 表添加冻结字段
  const contestCols = tableCols('contests');
  if (!contestCols.includes('freeze_minutes')) sqlDb.exec("ALTER TABLE contests ADD COLUMN freeze_minutes INTEGER DEFAULT 0");
  if (!contestCols.includes('unfrozen')) sqlDb.exec("ALTER TABLE contests ADD COLUMN unfrozen INTEGER DEFAULT 0");
  if (!contestCols.includes('unfrozen_at')) sqlDb.exec("ALTER TABLE contests ADD COLUMN unfrozen_at TEXT");
  if (!contestCols.includes('stats_public')) sqlDb.exec("ALTER TABLE contests ADD COLUMN stats_public INTEGER DEFAULT 0");
  // 赛制细分：ACM 罚时 / OI 总分 / 定时渐进放题
  if (!contestCols.includes('scoring_mode')) sqlDb.exec("ALTER TABLE contests ADD COLUMN scoring_mode TEXT DEFAULT 'acm'");
  if (!contestCols.includes('penalty_minutes')) sqlDb.exec('ALTER TABLE contests ADD COLUMN penalty_minutes INTEGER DEFAULT 20');
  if (!contestCols.includes('release_mode')) sqlDb.exec("ALTER TABLE contests ADD COLUMN release_mode TEXT DEFAULT 'all'");
  if (!contestCols.includes('release_interval_minutes')) sqlDb.exec('ALTER TABLE contests ADD COLUMN release_interval_minutes INTEGER DEFAULT 0');

  // 功能7：题单表
  if (!tableExists('problem_sets')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS problem_sets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      creator_id INTEGER NOT NULL,
      is_public INTEGER DEFAULT 1,
      type TEXT DEFAULT 'public' CHECK(type IN ('public','personal')),
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (creator_id) REFERENCES users(id)
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS problem_set_items (
      set_id INTEGER NOT NULL,
      problem_id INTEGER NOT NULL,
      sort_order INTEGER DEFAULT 0,
      PRIMARY KEY (set_id, problem_id),
      FOREIGN KEY (set_id) REFERENCES problem_sets(id) ON DELETE CASCADE,
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS problem_set_progress (
      user_id INTEGER NOT NULL,
      set_id INTEGER NOT NULL,
      problem_id INTEGER NOT NULL,
      solved INTEGER DEFAULT 0,
      solved_at TEXT,
      PRIMARY KEY (user_id, set_id, problem_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (set_id) REFERENCES problem_sets(id) ON DELETE CASCADE,
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
    )`);
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_problem_sets_public ON problem_sets(is_public)');
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_problem_set_items_set ON problem_set_items(set_id)');
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_problem_set_progress_user ON problem_set_progress(user_id)');
  }

  // 渐进式：problem_sets 增加 type 列（区分公开题单/个人私有题单）
  const psCols = tableCols('problem_sets');
  if (!psCols.includes('type')) sqlDb.exec("ALTER TABLE problem_sets ADD COLUMN type TEXT DEFAULT 'public'");

  // 功能8：讨论 / 题解区
  if (!tableExists('discussions')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS discussions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id INTEGER,
      contest_id INTEGER,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      is_official INTEGER DEFAULT 0,
      pinned INTEGER DEFAULT 0,
      locked INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE,
      FOREIGN KEY (contest_id) REFERENCES contests(id) ON DELETE CASCADE,
      FOREIGN KEY (author_id) REFERENCES users(id)
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS discussion_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      discussion_id INTEGER NOT NULL,
      parent_id INTEGER,
      content TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (discussion_id) REFERENCES discussions(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_id) REFERENCES discussion_replies(id) ON DELETE CASCADE,
      FOREIGN KEY (author_id) REFERENCES users(id)
    )`);
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_discussions_problem ON discussions(problem_id)');
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_discussions_contest ON discussions(contest_id)');
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_discussions_pinned ON discussions(pinned)');
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_discussion_replies_discussion ON discussion_replies(discussion_id)');
  }

  // 功能9：虚拟比赛
  if (!tableExists('virtual_contests')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS virtual_contests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contest_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      status TEXT DEFAULT 'running',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (contest_id) REFERENCES contests(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(contest_id, user_id)
    )`);
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_virtual_contests_user ON virtual_contests(user_id)');
  }
  // submissions 表添加 virtual_contest_id 列
  const subCols2 = tableCols('submissions');
  if (!subCols2.includes('virtual_contest_id')) sqlDb.exec("ALTER TABLE submissions ADD COLUMN virtual_contest_id INTEGER");

  // 功能10：代码查重任务表
  if (!tableExists('plagiarism_tasks')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS plagiarism_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id INTEGER NOT NULL,
      status TEXT DEFAULT 'pending',
      total_pairs INTEGER DEFAULT 0,
      checked_pairs INTEGER DEFAULT 0,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      finished_at TEXT,
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS plagiarism_pairs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      user_a INTEGER NOT NULL,
      user_b INTEGER NOT NULL,
      sub_a_id INTEGER NOT NULL,
      sub_b_id INTEGER NOT NULL,
      similarity REAL NOT NULL,
      level TEXT DEFAULT 'low',
      FOREIGN KEY (task_id) REFERENCES plagiarism_tasks(id) ON DELETE CASCADE
    )`);
    sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_plagiarism_pairs_task ON plagiarism_pairs(task_id)');
  }
  // 第 32 项：查重任务新增「token 归一化」开关列（老库渐进 ALTER）
  if (tableExists('plagiarism_tasks') && !tableCols('plagiarism_tasks').includes('normalize')) {
    sqlDb.exec('ALTER TABLE plagiarism_tasks ADD COLUMN normalize INTEGER NOT NULL DEFAULT 0');
  }

  // 功能11：题目收藏
  if (!tableExists('user_favorites')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS user_favorites (
      user_id INTEGER NOT NULL,
      problem_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, problem_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
    )`);
  }

  // 功能12：成就系统
  if (!tableExists('achievements')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS achievements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      icon TEXT DEFAULT '🏅',
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS user_achievements (
      user_id INTEGER NOT NULL,
      achievement_id INTEGER NOT NULL,
      unlocked_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, achievement_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (achievement_id) REFERENCES achievements(id) ON DELETE CASCADE
    )`);
  }

  // 预置成就种子
  const presetAchievements = [
    ['first_ac', '初见杀', 'AC 人生中的第一道题', '🎯'],
    ['ac_10', '小有所成', '累计通过 10 道题', '🌟'],
    ['ac_50', '刷题达人', '累计通过 50 道题', '🔥'],
    ['ac_100', '百题斩', '累计通过 100 道题', '⚔️'],
    ['submit_100', '笔耕不辍', '累计提交 100 次', '📝'],
    ['all_rounder', '全能选手', '用 C++、Python、Java 三种语言 AC 同一道题', '🌈'],
    ['night_owl', '夜猫子', '在凌晨 2 点到 5 点之间 AC 一道题', '🦉'],
    ['streak_3', '三日不辍', '连续 3 天登录并做题', '📅'],
    ['streak_7', '坚持不懈', '连续 7 天登录并做题', '🏃'],
    ['streak_30', '月满勤', '连续 30 天登录并做题', '👑']
  ];
  const achCount = sqlDb.prepare('SELECT COUNT(*) as c FROM achievements').get()?.c || 0;
  if (achCount === 0) {
    const ins = sqlDb.prepare('INSERT INTO achievements (code, name, description, icon) VALUES (?, ?, ?, ?)');
    for (const [code, name, desc, icon] of presetAchievements) ins.run(code, name, desc, icon);
  }

  // 批量重判（二期）：Rating 变化量计划列。老库由 schema.sql 的 CREATE TABLE IF NOT EXISTS
  // 建表时缺这两列，这里渐进补列。
  const rjbCols = tableCols('rejudge_batches');
  if (!rjbCols.includes('rating_plan')) sqlDb.exec('ALTER TABLE rejudge_batches ADD COLUMN rating_plan TEXT DEFAULT NULL');
  if (!rjbCols.includes('rating_applied_at')) sqlDb.exec('ALTER TABLE rejudge_batches ADD COLUMN rating_applied_at TEXT DEFAULT NULL');

  // 语言矩阵自动检测（1a）：版本快照 / 自动维护标记 / 探针时间
  const langCols = tableCols('languages');
  if (!langCols.includes('version')) sqlDb.exec("ALTER TABLE languages ADD COLUMN version TEXT DEFAULT ''");
  if (!langCols.includes('auto')) sqlDb.exec('ALTER TABLE languages ADD COLUMN auto INTEGER DEFAULT 1');
  if (!langCols.includes('probed_at')) sqlDb.exec("ALTER TABLE languages ADD COLUMN probed_at TEXT DEFAULT ''");

  const langCount = sqlDb.prepare('SELECT COUNT(*) as c FROM languages').get()?.c || 0;
  if (langCount === 0) {
    const ins = sqlDb.prepare('INSERT INTO languages (name, display_name, compile_cmd, run_cmd, extension) VALUES (?, ?, ?, ?, ?)');
    ins.run('c', 'C', 'gcc -O2 -Wall -o "{exe}" "{src}"', '"{exe}"', '.c');
    ins.run('cpp', 'C++', 'g++ -O2 -Wall -std=c++17 -o "{exe}" "{src}"', '"{exe}"', '.cpp');
    ins.run('python3', 'Python 3', '', 'python "{src}"', '.py');
    ins.run('java', 'Java', 'javac "{src}" -d "{workdir}"', 'java -cp "{workdir}" Main', '.java');
    ins.run('javascript', 'JavaScript', '', 'node "{src}"', '.js');
  }

  const adminCount = sqlDb.prepare("SELECT COUNT(*) as c FROM users WHERE username = 'admin'").get()?.c || 0;
  if (adminCount === 0) {
    // 初始管理员默认使用随机口令，避免硬编码默认密码；口令仅在本次启动日志中显示一次。
    // 自动化/CI 可通过 NoldOJ_INIT_ADMIN_PASSWORD 显式指定初始口令（例如黑盒测试）。
    const envPw = process.env.NoldOJ_INIT_ADMIN_PASSWORD;
    const initialPw = envPw && envPw.length > 0
      ? envPw
      : Array.from(crypto.getRandomValues(new Uint8Array(12)))
        .map(b => 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$'.charAt(b % 58))
        .join('');
    const hash = bcrypt.hashSync(initialPw, 10);
    sqlDb.prepare('INSERT INTO users (username, password_hash, nickname, role) VALUES (?, ?, ?, ?)').run('admin', hash, 'Super Admin', 'su');
    // 仅在数据库刚初始化、且此前不存在 admin 时输出；环境变量指定的口令不回显
    if (envPw && envPw.length > 0) {
      logInfo('DB', '初始管理员账号 admin 已创建，初始密码由环境变量 NoldOJ_INIT_ADMIN_PASSWORD 指定（不回显）');
    } else {
      logInfo('DB', '初始管理员账号 admin 已创建，初始密码（仅此一次显示）: ' + initialPw);
    }
  }

  // ═══ 用户组与实体可见性（groups / user_groups / resource_group_access）═══
  // 1) 新表：schema.sql 已含（CREATE TABLE IF NOT EXISTS），此处沿用 tags/categories 的
  //    tableExists 惯例再兜一层（老库若被外部删表仍可自愈）。DDL 与 schema.sql 逐字一致，
  //    两处都要放：schema.sql 保证新库全量，这里保证老库升级。
  if (!tableExists('groups')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'custom' CHECK(kind IN ('custom','personal','all_users')),
      owner_id INTEGER,
      created_at TEXT NOT NULL
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS user_groups (
      user_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (user_id, group_id)
    )`);
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS resource_group_access (
      resource_type TEXT NOT NULL CHECK(resource_type IN ('problem','contest','exam','problem_set','homework')),
      resource_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      PRIMARY KEY (resource_type, resource_id, group_id)
    )`);
  }
  // 索引与自动入组触发器：无条件重建（IF NOT EXISTS，幂等）。
  // 既有惯例"新列索引只建在 initDB"（见上方 exam 段）针对的是 problems.exam_id 这类
  // 既有表的新列——旧库跑 schema.sql 时 CREATE INDEX 会在 ALTER 之前因缺列报错。
  // 下面三张表在 schema.sql 中由 CREATE TABLE IF NOT EXISTS 先行建出，故两处都能安全
  // 建索引；此处再无条件兜一遍，覆盖老库缺表自愈、以及触发器随版本更新的路径。
  sqlDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_personal ON groups(owner_id) WHERE kind=\'personal\'');
  sqlDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_all_users ON groups(kind) WHERE kind=\'all_users\'');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_user_groups_group ON user_groups(group_id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_rga_resource ON resource_group_access(resource_type, resource_id)');
  // 老库升级：resource_group_access 的 CHECK 早于 homework 类型，SQLite 无法修改 CHECK，
  // 只能原子重建（复制数据 → 换新表）。新库 schema.sql 已是新 CHECK，此处自动跳过。
  {
    const rgaDef = sqlDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='resource_group_access'").get();
    if (rgaDef && rgaDef.sql && !rgaDef.sql.includes('homework')) {
      sqlDb.exec('ALTER TABLE resource_group_access RENAME TO resource_group_access_old');
      sqlDb.exec(`CREATE TABLE resource_group_access (
        resource_type TEXT NOT NULL CHECK(resource_type IN ('problem','contest','exam','problem_set','homework')),
        resource_id INTEGER NOT NULL,
        group_id INTEGER NOT NULL,
        PRIMARY KEY (resource_type, resource_id, group_id)
      )`);
      sqlDb.exec('INSERT OR IGNORE INTO resource_group_access (resource_type, resource_id, group_id) SELECT resource_type, resource_id, group_id FROM resource_group_access_old');
      sqlDb.exec('DROP TABLE resource_group_access_old');
      sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_rga_resource ON resource_group_access(resource_type, resource_id)');
    }
  }
  sqlDb.exec(`CREATE TRIGGER IF NOT EXISTS trg_users_default_groups AFTER INSERT ON users
    BEGIN
      INSERT OR IGNORE INTO groups (name, description, kind, owner_id, created_at) VALUES (NEW.username, '个人组', 'personal', NEW.id, datetime('now'));
      UPDATE groups SET name = NEW.username WHERE kind = 'personal' AND owner_id = NEW.id;
      INSERT OR IGNORE INTO user_groups (user_id, group_id, joined_at) SELECT NEW.id, id, datetime('now') FROM groups WHERE kind='personal' AND owner_id = NEW.id;
      INSERT OR IGNORE INTO user_groups (user_id, group_id, joined_at) SELECT NEW.id, id, datetime('now') FROM groups WHERE kind='all_users';
    END;`);

  // 班级表（第 2 期第 11 项）：DDL 与 schema.sql 逐字一致，老库在此自愈
  if (!tableExists('classes')) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS classes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      group_id INTEGER NOT NULL UNIQUE,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    )`);
  }
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_classes_group ON classes(group_id)');

  // 2) 实体可见性列：老库渐进 ALTER。DEFAULT 'public' 即满足"存量实体全部公开"，
  //    无需额外回填语句。CHECK 约束随 ALTER 一并落到表定义上。
  const visCol = (t) => {
    if (tableCols(t).includes('visibility')) return;
    sqlDb.exec(`ALTER TABLE ${t} ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','groups'))`);
  };
  for (const t of ['problems', 'contests', 'exams', 'problem_sets']) visCol(t);

  // 3) 回填（幂等，可反复执行）：全体组 + 每个用户的个人组与两条成员关系。
  //    触发器已覆盖本次启动之后的新注册用户，这里处理存量用户（含本次启动新建的 admin）。
  {
    if (!sqlDb.prepare("SELECT id FROM groups WHERE kind='all_users'").get()) {
      sqlDb.prepare(`
        INSERT INTO groups (name, description, kind, owner_id, created_at)
        VALUES ('所有用户', '系统默认组，所有注册用户自动加入', 'all_users', NULL, datetime('now'))
      `).run();
    }
    const allUsersId = sqlDb.prepare("SELECT id FROM groups WHERE kind='all_users'").get()?.id;
    const findPersonal = sqlDb.prepare("SELECT id FROM groups WHERE kind='personal' AND owner_id = ?");
    const insPersonal = sqlDb.prepare(`
      INSERT OR IGNORE INTO groups (name, description, kind, owner_id, created_at)
      VALUES (?, '个人组', 'personal', ?, datetime('now'))
    `);
    const insMember = sqlDb.prepare("INSERT OR IGNORE INTO user_groups (user_id, group_id, joined_at) VALUES (?, ?, datetime('now'))");
    for (const u of sqlDb.prepare('SELECT id, username FROM users').all()) {
      const personal = findPersonal.get(u.id);
      const personalId = personal ? personal.id : insPersonal.run(u.username, u.id).lastInsertRowid;
      insMember.run(u.id, personalId);
      if (allUsersId) insMember.run(u.id, allUsersId);
    }
  }

  // ═══ 通知中心 / 错题本 / 每日一题 / 比赛组队（老库渐进升级）═══
  // DDL 与 schema.sql 逐字一致：schema.sql 保证新库全量，这里保证老库自愈。
  if (!cols.includes('public_code')) sqlDb.exec("ALTER TABLE users ADD COLUMN public_code INTEGER DEFAULT 1");
  const ctColsUp = tableCols('contests');
  if (!ctColsUp.includes('team_mode')) sqlDb.exec("ALTER TABLE contests ADD COLUMN team_mode INTEGER DEFAULT 0");
  if (!ctColsUp.includes('max_team_size')) sqlDb.exec("ALTER TABLE contests ADD COLUMN max_team_size INTEGER DEFAULT 3");

  sqlDb.exec(`CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'system',
    title TEXT NOT NULL,
    content TEXT DEFAULT '',
    link TEXT DEFAULT '',
    is_read INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read)');

  sqlDb.exec(`CREATE TABLE IF NOT EXISTS notebook_marks (
    user_id INTEGER NOT NULL,
    problem_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'mastered' CHECK(status IN ('mastered','dismissed')),
    note TEXT DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, problem_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
  )`);

  sqlDb.exec(`CREATE TABLE IF NOT EXISTS daily_problems (
    day TEXT PRIMARY KEY,
    problem_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
  )`);

  sqlDb.exec(`CREATE TABLE IF NOT EXISTS daily_checkins (
    user_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    problem_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, day),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
  )`);

  sqlDb.exec(`CREATE TABLE IF NOT EXISTS contest_teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contest_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    invite_code TEXT UNIQUE NOT NULL,
    owner_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (contest_id) REFERENCES contests(id) ON DELETE CASCADE,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE(contest_id, name)
  )`);

  sqlDb.exec(`CREATE TABLE IF NOT EXISTS contest_team_members (
    team_id INTEGER NOT NULL,
    contest_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    joined_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (contest_id, user_id),
    FOREIGN KEY (team_id) REFERENCES contest_teams(id) ON DELETE CASCADE,
    FOREIGN KEY (contest_id) REFERENCES contests(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_contest_team_members_team ON contest_team_members(team_id)');

  sqlDb.exec(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    receiver_id INTEGER NOT NULL,
    content TEXT NOT NULL,
    is_read INTEGER DEFAULT 0,
    deleted_by_sender INTEGER DEFAULT 0,
    deleted_by_receiver INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (receiver_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_messages_receiver ON messages(receiver_id, is_read)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, id)');

  // 私人访问令牌：DDL 与 schema.sql 逐字一致（新库由 schema.sql 建出，老库在此自愈）
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS personal_access_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    scopes TEXT NOT NULL DEFAULT '[]',
    expires_at TEXT DEFAULT NULL,
    last_used_at TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_pat_prefix ON personal_access_tokens(token_prefix)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_pat_user ON personal_access_tokens(user_id)');

  // 细化权限管理：roles（4 套内置预设 + 自定义角色）与 user_permission_overrides（单用户覆盖）
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_preset INTEGER DEFAULT 0,
    is_super INTEGER DEFAULT 0,
    priority INTEGER DEFAULT 0,
    permissions TEXT NOT NULL DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )`);
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS user_permission_overrides (
    user_id INTEGER NOT NULL,
    permission TEXT NOT NULL,
    effect TEXT NOT NULL CHECK(effect IN ('grant', 'deny')),
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, permission),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_user_perm_overrides_user ON user_permission_overrides(user_id)');

  const { seedPresetRoles } = require('../utils/permissions');
  seedPresetRoles(sqlDb);

  // 内置 Mod 系统状态表（老库自愈）
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS mods_state (
    mod_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    installed_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )`);

  // 内置模组商店源表（老库自愈，默认初始化官方 GitHub 源仓库）
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS mod_store_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    url TEXT UNIQUE NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    is_official INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )`);
  const storeCount = sqlDb.prepare('SELECT COUNT(*) as c FROM mod_store_sources').get()?.c || 0;
  if (storeCount === 0) {
    const defaultStoreUrl = process.env.NOLDOJ_MOD_STORE_URL
      || 'https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json';
    sqlDb.prepare(
      'INSERT OR IGNORE INTO mod_store_sources (name, url, enabled, is_official) VALUES (?, ?, 1, 1)'
    ).run('NoldOJ 官方模组商店 (GitHub)', defaultStoreUrl);
  }

  // 学习路径（第 14 项）：DDL 与 schema.sql 逐字一致，老库/被外部删表时自愈
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS learning_paths (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_public INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  )`);
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS learning_path_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path_id INTEGER NOT NULL,
    problem_id INTEGER NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    note TEXT DEFAULT '',
    UNIQUE (path_id, problem_id),
    FOREIGN KEY (path_id) REFERENCES learning_paths(id) ON DELETE CASCADE,
    FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_lpi_path ON learning_path_items(path_id, sort_order)');

  // 知识点图谱（第 12 项）：DDL 与 schema.sql 逐字一致，老库/被外部删表时自愈
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS knowledge_points (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    description TEXT DEFAULT '',
    parent_id INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (parent_id) REFERENCES knowledge_points(id) ON DELETE SET NULL
  )`);
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS problem_knowledge_points (
    problem_id INTEGER NOT NULL,
    knowledge_point_id INTEGER NOT NULL,
    PRIMARY KEY (problem_id, knowledge_point_id),
    FOREIGN KEY (problem_id) REFERENCES problems(id) ON DELETE CASCADE,
    FOREIGN KEY (knowledge_point_id) REFERENCES knowledge_points(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_pkp_kp ON problem_knowledge_points(knowledge_point_id)');

  // AI 每日用量（第 3 期第 33 项）：DDL 与 schema.sql 逐字一致，老库/被外部删表时自愈
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS ai_usage (
    user_id INTEGER NOT NULL,
    feature TEXT NOT NULL,
    day TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, feature, day),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_ai_usage_day ON ai_usage(day)');

  // 第 4 期第 18 项 文章勘误：DDL 与 schema.sql 逐字一致，老库/被外部删表时自愈
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS article_errata (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
    handler_id INTEGER DEFAULT NULL,
    handle_note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (handler_id) REFERENCES users(id) ON DELETE SET NULL
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_article_errata_article ON article_errata(article_id, id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_article_errata_user ON article_errata(user_id, id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_article_errata_status ON article_errata(status, id)');

  // 第 4 期第 19 项 内容举报：含"同一用户对同一目标仅一条待处理"的部分唯一索引
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS content_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_type TEXT NOT NULL CHECK(target_type IN ('article','comment','discussion','reply')),
    target_id INTEGER NOT NULL,
    reporter_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    detail TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved','rejected')),
    handler_id INTEGER DEFAULT NULL,
    handle_note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (reporter_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (handler_id) REFERENCES users(id) ON DELETE SET NULL
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_content_reports_status ON content_reports(status, id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_content_reports_target ON content_reports(target_type, target_id)');
  sqlDb.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_content_reports_pending_uniq
    ON content_reports(target_type, target_id, reporter_id) WHERE status = 'pending'`);

  // 第 4 期第 20 项 关注关系：复合主键，取消关注即删行
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS user_follows (
    follower_id INTEGER NOT NULL,
    followee_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (follower_id, followee_id),
    FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (followee_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_user_follows_followee ON user_follows(followee_id, follower_id)');

  // 第 5 期第 23 项：设备/会话管理所需的会话元数据（老库渐进 ALTER）
  const rtMetaCols = tableCols('refresh_tokens');
  if (!rtMetaCols.includes('ip')) sqlDb.exec("ALTER TABLE refresh_tokens ADD COLUMN ip TEXT DEFAULT ''");
  if (!rtMetaCols.includes('user_agent')) sqlDb.exec("ALTER TABLE refresh_tokens ADD COLUMN user_agent TEXT DEFAULT ''");
  if (!rtMetaCols.includes('last_seen_at')) sqlDb.exec("ALTER TABLE refresh_tokens ADD COLUMN last_seen_at TEXT DEFAULT ''");
  if (!rtMetaCols.includes('token_sha256')) sqlDb.exec("ALTER TABLE refresh_tokens ADD COLUMN token_sha256 TEXT DEFAULT ''");

  // 第 5 期第 27 项：系统监控告警（DDL 与 schema.sql 逐字一致）
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS system_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'warning' CHECK(level IN ('warning','critical')),
    title TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    metric_value REAL DEFAULT 0,
    threshold REAL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
    resolved_by INTEGER DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    resolved_at TEXT DEFAULT NULL,
    FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_system_alerts_status ON system_alerts(status, id)');
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_system_alerts_type ON system_alerts(type, status)');

  // 第 5 期第 29 项：Webhook 订阅与投递记录
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    secret TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    events TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER DEFAULT NULL,
    failure_count INTEGER NOT NULL DEFAULT 0,
    last_status INTEGER DEFAULT NULL,
    last_delivery_at TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_webhooks_enabled ON webhooks(enabled, id)');
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    webhook_id INTEGER NOT NULL,
    event TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '',
    status_code INTEGER DEFAULT NULL,
    success INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
  )`);
  sqlDb.exec('CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_hook ON webhook_deliveries(webhook_id, id)');

  // 第 5 期第 29 项：配额分级（按角色提交限流）
  sqlDb.exec(`CREATE TABLE IF NOT EXISTS quota_tiers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role_slug TEXT NOT NULL UNIQUE,
    submit_max INTEGER NOT NULL DEFAULT 0,
    submit_window_seconds INTEGER NOT NULL DEFAULT 60,
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now'))
  )`);

  return sqlDb;
}

const db = { prepare, exec, findNextId, closeDB, EXAM_PROBLEM_ID_BASE };
module.exports = db;
module.exports.initDB = initDB;
