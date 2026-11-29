// SQLite tool test: create a real DB, inspect it through the read-only helpers.
//   node test/sqlite-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { sqliteInfo, sqliteQuery, sqliteSchema, sqliteTables } from '../lib/sqlite.js';

const dir = await mkdtemp(join(tmpdir(), 'dfir-sqlite-'));
const path = join(dir, 'app.db');
try {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, sender TEXT, body TEXT, sent_at INTEGER);
    INSERT INTO users (name, created_at) VALUES ('alice', '2026-05-28 09:00:00');
    INSERT INTO users (name, created_at) VALUES ('bob', '2026-05-28 09:05:00');
    INSERT INTO messages (sender, body, sent_at) VALUES ('alice', 'hello', 1779958800000);
  `);
  db.close();

  const info = await sqliteInfo(path);
  assert.equal(info.tableCount, 2);
  assert.ok(info.size > 0);

  const tables = await sqliteTables(path);
  assert.equal(tables.tables.find((t) => t.name === 'users').rows, 2);
  assert.ok(tables.tables.find((t) => t.name === 'messages'));

  const schema = await sqliteSchema(path, 'messages');
  assert.ok(schema.columns.find((c) => c.name === 'sent_at'));
  assert.ok(schema.timeCandidates.includes('sent_at'), schema.timeCandidates.join(','));

  const query = await sqliteQuery(path, 'SELECT id, name FROM users ORDER BY id', { limit: 10 });
  assert.equal(query.rows.length, 2);
  assert.deepEqual(query.columns, ['id', 'name']);
  assert.equal(query.rows[0].name, 'alice');

  await assert.rejects(() => sqliteQuery(path, 'DELETE FROM users'), /只允许|写关键字/);
  await assert.rejects(() => sqliteQuery(path, 'INSERT INTO users (name) VALUES (\'x\')'), /只允许|写关键字/);

  console.log(`sqlite: ${info.tableCount} tables, query ${query.rows.length} rows, timeCandidates=${schema.timeCandidates.join(',')}`);
  console.log('sqlite test OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
