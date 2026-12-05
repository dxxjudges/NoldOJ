// mods/scopedDb.js —— 按 Mod 命名空间隔离的 SQLite 封装
// 规则：
//   1. 每个 Mod 只能创建和读写前缀为 mod_<modId>_ 的表；
//   2. 严禁执行 ATTACH / DETACH / PRAGMA / VACUUM 或读写核心表/其他 Mod 的表；
//   3. 跨表查询或核心只读数据须走 ModContext.services 安全接口。
'use strict';

const db = require('../database/db');
const { tablePrefixFor, physicalTableName, validateTableShortName } = require('./resourceLocation');

const FORBIDDEN_SQL_KEYWORD = /\b(attach|detach|pragma|vacuum|reindex|load_extension)\b/i;

function stripLiteralsAndComments(sql) {
  return String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""');
}

// 抽取 SQL 中紧跟表名关键字后的标识符，确保全部落在 mod_<modId>_ 命名空间内
function extractTableRefs(cleanSql) {
  const refs = [];
  const regex = /\b(?:from|join|into|update|table(?:\s+if\s+(?:not\s+)?exists)?|on)\s+([`"[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?)/gi;
  let match;
  while ((match = regex.exec(cleanSql)) !== null) {
    const raw = match[1].replace(/^[`"[]|[`"\]]$/g, '');
    const upper = raw.toUpperCase();
    // 排除子查询/CTE 关键词误命中
    if (['SELECT', 'VALUES', 'SET', 'WHERE', 'AS', 'ON', 'USING'].includes(upper)) continue;
    refs.push(raw);
  }
  return refs;
}

function assertScopedSql(modId, sql) {
  const prefix = tablePrefixFor(modId);
  const raw = String(sql || '').trim();
  if (!raw) throw new Error('SQL statement cannot be empty.');
  const clean = stripLiteralsAndComments(raw);

  // 禁止多语句拼接注入
  const withoutTrailingSemicolon = clean.replace(/;\s*$/, '');
  if (withoutTrailingSemicolon.includes(';')) {
    throw new Error(`[mod:${modId}] Multiple SQL statements in a single call are not allowed.`);
  }
  if (FORBIDDEN_SQL_KEYWORD.test(clean)) {
    throw new Error(`[mod:${modId}] Forbidden SQL directive (ATTACH/PRAGMA/VACUUM/etc.).`);
  }

  const refs = extractTableRefs(clean);
  if (refs.length === 0) {
    throw new Error(`[mod:${modId}] SQL must target a table inside namespace "${prefix}*".`);
  }
  for (const tbl of refs) {
    if (!tbl.startsWith(prefix)) {
      throw new Error(`[mod:${modId}] Cross-namespace SQL access denied for table "${tbl}". Only "${prefix}*" is allowed.`);
    }
  }
}

function createScopedDb(modId) {
  const prefix = tablePrefixFor(modId);
  const ownedTables = new Set();

  function tableName(shortName) {
    return physicalTableName(modId, shortName);
  }

  function createTable(shortName, columnsOrSql, indexes = []) {
    const check = validateTableShortName(shortName);
    if (!check.ok) throw new Error(check.error);
    const fullName = `${prefix}${check.name}`;

    let columnsDef;
    if (Array.isArray(columnsOrSql)) {
      const parts = [];
      for (const col of columnsOrSql) {
        const colName = String(col.name || '').trim();
        const colType = String(col.type || 'TEXT').trim();
        if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(colName)) {
          throw new Error(`[mod:${modId}] Invalid column name: "${colName}"`);
        }
        if (/[;]|--|\/\*/.test(colType) || FORBIDDEN_SQL_KEYWORD.test(colType)) {
          throw new Error(`[mod:${modId}] Invalid column definition for "${colName}"`);
        }
        parts.push(`${colName} ${colType}`);
      }
      if (parts.length === 0) throw new Error(`[mod:${modId}] Table "${shortName}" must define at least one column.`);
      columnsDef = parts.join(', ');
    } else {
      columnsDef = String(columnsOrSql || '').trim();
      if (!columnsDef || columnsDef.includes(';') || FORBIDDEN_SQL_KEYWORD.test(columnsDef)) {
        throw new Error(`[mod:${modId}] Invalid columns SQL for table "${shortName}".`);
      }
    }

    db.exec(`CREATE TABLE IF NOT EXISTS ${fullName} (${columnsDef})`);
    ownedTables.add(fullName);

    if (Array.isArray(indexes)) {
      for (const idx of indexes) {
        const idxCols = Array.isArray(idx.columns) ? idx.columns : [];
        if (idxCols.length === 0) continue;
        for (const c of idxCols) {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(c)) {
            throw new Error(`[mod:${modId}] Invalid index column: "${c}"`);
          }
        }
        const suffix = String(idx.name || idxCols.join('_')).replace(/[^a-zA-Z0-9_]/g, '_');
        const idxName = `idx_${fullName}_${suffix}`;
        const unique = idx.unique ? 'UNIQUE ' : '';
        db.exec(`CREATE ${unique}INDEX IF NOT EXISTS ${idxName} ON ${fullName} (${idxCols.join(', ')})`);
      }
    }
    return fullName;
  }

  function prepare(sql) {
    assertScopedSql(modId, sql);
    return db.prepare(sql);
  }

  function listTables() {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE ? ORDER BY name").all(`${prefix}%`);
    return rows.map(r => r.name);
  }

  function dropAllOwnedTables() {
    const tables = listTables();
    for (const tbl of tables) {
      if (tbl.startsWith(prefix)) {
        db.exec(`DROP TABLE IF EXISTS ${tbl}`);
      }
    }
    ownedTables.clear();
    return tables;
  }

  return {
    prefix,
    tableName,
    createTable,
    prepare,
    listTables,
    dropAllOwnedTables
  };
}

module.exports = {
  createScopedDb,
  assertScopedSql
};
