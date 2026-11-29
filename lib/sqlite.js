/**
 * Read-only SQLite inspection for the forensics mode.
 *
 * Uses Node's built-in node:sqlite (Node >= 22.5), so the bundle needs no
 * external sqlite3 binary. Every connection is opened readOnly; the query
 * action accepts only SELECT / WITH / PRAGMA / EXPLAIN and returns at most
 * `limit` rows through the cursor (never loads the whole table).
 */

import { DatabaseSync } from 'node:sqlite';
import { stat } from 'node:fs/promises';

const READONLY_SQL = /^\s*(select|with|pragma|explain)\b/i;
const WRITE_KEYWORDS = /\b(insert|update|delete|drop|alter|create|replace|attach|detach|vacuum|reindex)\b/i;

function plain(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'bigint') out[key] = value.toString();
    else if (value instanceof Uint8Array) out[key] = `<blob ${value.length} bytes>`;
    else out[key] = value;
  }
  return out;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

async function openReadOnly(dbPath) {
  const info = await stat(dbPath).catch(() => null);
  if (!info || !info.isFile()) throw new Error(`数据库不存在：${dbPath}`);
  return new DatabaseSync(dbPath, { readOnly: true });
}

/** File facts + PRAGMA facts + table count. */
export async function sqliteInfo(dbPath) {
  const file = await stat(dbPath);
  const db = await openReadOnly(dbPath);
  try {
    const pragma = (name) => {
      try {
        return plain(db.prepare(`PRAGMA ${name}`).get() ?? {});
      } catch {
        return {};
      }
    };
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    const wal = await stat(`${dbPath}-wal`).catch(() => null);
    const shm = await stat(`${dbPath}-shm`).catch(() => null);
    return {
      ok: true,
      path: dbPath,
      size: file.size,
      tables,
      tableCount: tables.length,
      pageSize: Object.values(pragma('page_size'))[0] ?? null,
      pageCount: Object.values(pragma('page_count'))[0] ?? null,
      journalMode: Object.values(pragma('journal_mode'))[0] ?? null,
      userVersion: Object.values(pragma('user_version'))[0] ?? null,
      walBytes: wal ? wal.size : null,
      shmBytes: shm ? shm.size : null,
      warning: wal ? '存在 -wal：只读连接通常能读，但分析前最好连同 -wal/-shm 复制一份' : undefined,
    };
  } finally {
    db.close();
  }
}

/** Tables and views, with an approximate row count for small tables. */
export async function sqliteTables(dbPath, { countRows = true } = {}) {
  const db = await openReadOnly(dbPath);
  try {
    const rows = db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const out = [];
    for (const row of rows) {
      const item = { type: String(row.type), name: String(row.name), sql: row.sql ? String(row.sql).slice(0, 500) : null };
      if (countRows && item.type === 'table' && out.length < 100) {
        try {
          const count = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(item.name)}`).get();
          item.rows = typeof count.n === 'bigint' ? count.n.toString() : count.n;
        } catch {
          item.rows = null;
        }
      }
      out.push(item);
    }
    return { ok: true, path: dbPath, tables: out };
  } finally {
    db.close();
  }
}

/** Columns + indexes for one table. */
export async function sqliteSchema(dbPath, table) {
  const db = await openReadOnly(dbPath);
  try {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?")
      .get(table);
    if (!exists) throw new Error(`表不存在：${table}`);
    const columns = db
      .prepare(`PRAGMA table_info(${quoteIdent(table)})`)
      .all()
      .map((c) => ({
        name: String(c.name),
        type: c.type ? String(c.type) : '',
        notNull: Boolean(c.notnull),
        defaultValue: c.dflt_value ?? null,
        primaryKey: Number(c.pk) > 0,
      }));
    const indexes = db
      .prepare(`PRAGMA index_list(${quoteIdent(table)})`)
      .all()
      .map((i) => ({ name: String(i.name), unique: Boolean(i.unique) }));
    const timeCandidates = columns
      .filter((c) => /time|date|created|updated|stamp|ts$|_at$/i.test(c.name))
      .map((c) => c.name);
    return {
      ok: true,
      path: dbPath,
      table,
      columns,
      indexes,
      timeCandidates,
      hint: timeCandidates.length
        ? `候选时间列：${timeCandidates.join(', ')}；先 SELECT typeof(${timeCandidates[0]}), ${timeCandidates[0]} LIMIT 5 确认格式/单位`
        : '未发现明显的时间列；用 tables 查看结构后再 query',
    };
  } finally {
    db.close();
  }
}

/** Cursor-limited read-only query. */
export async function sqliteQuery(dbPath, sql, { limit = 50, signal } = {}) {
  if (!READONLY_SQL.test(sql)) {
    throw new Error('只允许 SELECT / WITH / PRAGMA / EXPLAIN 查询（只读分析）');
  }
  if (WRITE_KEYWORDS.test(sql)) {
    throw new Error('查询里包含写关键字（insert/update/delete/drop/...），已拒绝');
  }
  const db = await openReadOnly(dbPath);
  try {
    const stmt = db.prepare(sql);
    const max = Math.max(1, Math.min(500, limit));
    const rows = [];
    let more = false;
    if (typeof stmt.iterate === 'function') {
      const iterator = stmt.iterate();
      for (const row of iterator) {
        if (signal?.aborted) break;
        if (rows.length >= max) {
          more = true;
          break;
        }
        rows.push(plain(row));
      }
      if (typeof iterator.return === 'function') iterator.return();
    } else {
      rows.push(...stmt.all().slice(0, max).map(plain));
    }
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return { ok: true, path: dbPath, sql, columns, rows, more, limit: max };
  } finally {
    db.close();
  }
}
