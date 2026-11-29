process.env.DFIR_AUTO_EVOLVE ||= '0';
// One runtime now: EVERY `dfir_open` persists a session binding, so any test
// that opens a case must redirect this or it writes into the live profile.
// The temp dir is created below; set it immediately after.

// Output-contract test: every tool result must pass the real dsh-tools schema
// validator. This catches the class of bugs the identity stub in mock-tools
// cannot see (undefined keys, null where object is required, oneOf drift).
//
// Run: node test/output-contract.mjs
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';

import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';

const tools = [];
registerTools(
  { tools: { guard() { return () => {}; }, register(d) { tools.push(d); return () => {}; } }, get() { return undefined; } },
  { modelClass: 'unknown' },
);
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

const dir = await mkdtemp(join(tmpdir(), 'dfir-contract-'));
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
// `dfir_report` triggers auto experience capture, which writes into the DSH
// wiki (`wikiRoot()`). Redirect it: an unisolated report test leaves case
// patterns in the live profile, and those then show up as real experience.
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
const original = process.cwd();
process.chdir(dir);
const failures = [];
function validate(name, value) {
  const violations = validateJsonSchemaValue(byName[name].output.schema, value, 'value') || [];
  if (violations.length) failures.push(`${name}: ${JSON.stringify(violations)}`);
  console.log(`${name}: ${violations.length ? 'FAIL' : 'OK'}`);
}
// A tool that shells out (dfir_mount probe, dfir_search over WSL) cannot run
// under a sandbox that denies child_process.spawn. That is an environment limit,
// not a contract violation, so it is recorded as a skip instead of a failure —
// and only for the specific "cannot spawn / no WSL" shapes, never for a generic
// error that could hide a real schema bug.
const ENV_UNAVAILABLE = /spawn EPERM|spawn EACCES|spawn ENOENT|EPERM: operation not permitted|WSL|tshark not found|command not found/i;
const skipped = [];
async function check(name, args) {
  try {
    const value = await byName[name].execute(args, { signal: undefined });
    validate(name, value);
  } catch (error) {
    if (ENV_UNAVAILABLE.test(error.message)) {
      skipped.push(`${name}: ${error.message}`);
      console.log(`${name}: SKIP (environment) ${error.message}`);
      return;
    }
    failures.push(`${name}: THREW ${error.message}`);
    console.log(`${name}: THREW ${error.message}`);
  }
}

try {
  await writeFile('disk.raw', 'forensic data needle');
  const opened = await byName.dfir_open.execute(
    {
      caseName: 'contract',
      evidence: [{ path: 'disk.raw', kind: 'file' }],
      questions: [{ id: 'Q1', text: '答案？' }, { id: 'Q2', text: '无法判定？' }],
    },
    { signal: undefined },
  );
  validate('dfir_open', opened);
  const caseDir = opened.caseDir;
  // Artifacts dir: analysis fixtures (sqlite/timeline/media) must live inside the
  // case, because the runtime's scope gate rejects workspace paths by design.
  const artDir = join(caseDir, 'artifacts');
  await mkdir(artDir, { recursive: true });
  // Analysis tools attach to the CURRENT question. Two questions share this one
  // evidence item, so the runtime requires an explicit pick first — that ambiguity
  // guard is deliberate. Select Q1, then the search has a node to attach to.
  await check('dfir_triage', { action: 'next', questionId: 'Q1', caseDir });
  await check('dfir_search', { query: 'needle', path: join(dir, 'disk.raw'), backend: 'wsl', caseDir });

  // SQLite / timeline also attach to the current question, so they run here while
  // Q1 is still open. After both questions are answered there is no ready node and
  // the runtime refuses — correct, but it would make this ordering-dependent.
  const db = new DatabaseSync(join(artDir, 'app.db'));
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, payload BLOB)');
  db.prepare('INSERT INTO t (name, payload) VALUES (?, ?)').run('alice', new Uint8Array([1, 2, 3]));
  db.close();
  await check('dfir_sqlite', { path: join(artDir, 'app.db'), action: 'query', sql: 'SELECT * FROM t' });

  await writeFile(join(artDir, 'events.csv'), '时间,事件,来源\n2026-05-28 08:00:00,上传,nginx.log\n', 'utf8');
  await check('dfir_timeline', { sources: [join(artDir, 'events.csv')] });
  await check('dfir_triage', { action: 'update', questionId: 'Q1', status: 'in_progress', cost: 'low', caseDir });
  await check('dfir_triage', { action: 'list', caseDir });
  await check('dfir_checkpoint', { action: 'save', label: 'phase-1', summary: 'first checkpoint', caseDir });
  await check('dfir_checkpoint', { action: 'list', caseDir });
  await check('dfir_checkpoint', { action: 'load', caseDir });
  // The single runtime enforces the evidence scope: a media path outside the
  // registered evidence is rejected (correctly — that is the scope gate). Put the
  // fixtures under the case dir, which is where a real run writes them.
  const imgDir = join(caseDir, 'artifacts', 'images');
  await mkdir(imgDir, { recursive: true });
  await writeFile(join(imgDir, 'a.jpg'), 'fake-jpeg');
  await writeFile(join(imgDir, 'b.png'), 'fake-png');
  await check('dfir_media', { action: 'index', path: imgDir, caseDir });
  await check('dfir_media', { action: 'plan', path: imgDir, caseDir, threshold: 20 });
  await check('dfir_media', { action: 'ocr', path: imgDir, caseDir, limit: 1 });

  // The answer gate now requires a recorded observation to cite (the provenance
  // gate). Seed the same row a real tool run writes, then quote its digest — this
  // is exactly the "no answer without evidence" contract the test is about.
  const seeded = await seedObservation(caseDir, {
    evidenceRef: 'ev-1', tool: 'test:seed', locator: 'disk.raw offset 0',
    text: 'needle at disk.raw offset 0',
  });
  await check('dfir_answer', {
    questionId: 'Q1',
    answer: 'needle',
    basis: citableBasis(seeded, 'disk.raw offset 0 command head'),
    evidenceRefs: ['ev-1'],
    method: 'wsl',
    answerFormat: 'short exact',
    submitValue: 'needle',
    caseDir,
  });
  const triageAfterAnswer = await byName.dfir_triage.execute({ action: 'list', caseDir }, { signal: undefined });
  assert.equal(triageAfterAnswer.items.find((x) => x.questionId === 'Q1')?.status, 'done');
  validate('dfir_triage', triageAfterAnswer);
  await check('dfir_answer', {
    questionId: 'Q2',
    answer: '无法判定：缺内存镜像',
    basis: citableBasis(seeded, 'disk.raw 已查，swap 未采集'),
    evidenceRefs: ['ev-1'],
    status: 'not_determinable',
    unblockCondition: '提供内存镜像或 swap 原始文件',
    caseDir,
  });
  await check('dfir_note', {
    kind: 'absence',
    text: 'disk.raw 全文件扫描 0 命中；覆盖范围 0..EOF',
    source: 'dfir_search wsl 覆盖 0..EOF',
    caseDir,
  });
  await check('dfir_verify', {
    questionId: 'Q1',
    verdict: 'pass',
    basis: 'independent wsl read offset 0',
    method: 'wsl-mount',
    crossChecks: ['offset 0', 'sha256'],
    caseDir,
  });
  await check('dfir_writeup', {
    action: 'save',
    questionId: 'Q1',
    content: '答案是 needle。disk.raw 的 offset 0 读出 needle；独立 wsl-mount 复核一致；本段用于验证 WP 长度与逐字答案检查，确保超过一百个字符并包含可复现证据路径，不包含任何真实敏感数据。',
    submitValue: 'needle',
    answerFormat: 'short exact',
    caseDir,
  });
  await check('dfir_writeup', { action: 'validate', questionId: 'Q1', caseDir });
  await check('dfir_submission', { action: 'precheck', questionId: 'Q1', caseDir });
  await check('dfir_submission', { action: 'record', questionId: 'Q1', result: 'correct', submitValue: 'needle', caseDir });
  await check('dfir_route', { question: 'Windows 注册表 USB 最后插入时间', evidenceKinds: ['disk'] });
  await check('dfir_mount', { action: 'probe' });
  await check('dfir_emulate', { action: 'probe' });
  // Emulation requires a prior `dfir_source inspect` of the exact image, and that
  // inspect spawns the vendor CLI / TSK (unavailable here). Keep the schema check
  // but do not treat the missing precondition as a contract failure.
  try {
    const v = await byName.dfir_emulate.execute(
      { action: 'preflight', expectedGuestIps: ['192.168.91.100'], imagePaths: [join(artDir, 'a.E01')] },
      { signal: undefined },
    );
    validate('dfir_emulate', v);
  } catch (error) {
    if (/source inspect|spawn EPERM/i.test(error.message)) console.log(`dfir_emulate: SKIP (environment) ${error.message}`);
    else { failures.push(`dfir_emulate: THREW ${error.message}`); console.log(`dfir_emulate: THREW ${error.message}`); }
  }
  await check('dfir_app', { action: 'health' });
  await check('dfir_kb', { query: '时间线', topK: 2 });
  await check('dfir_kb', { query: '事件 ID 4624', source: 'notes', topK: 2 });
  await check('dfir_kb', { list: true });
  await check('dfir_kb', { query: '时间线', source: 'wp', topK: 2 });

  await check('dfir_check', { caseDir });
  await check('dfir_report', { caseDir });

  assert.deepEqual(failures, [], failures.join('\n'));
  console.log('output contract OK: all tool results pass the real schema validator');
} finally {
  process.chdir(original);
  await rm(dir, { recursive: true, force: true });
}
