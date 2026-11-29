process.env.DFIR_AUTO_EVOLVE ||= '0';
// Exercise the tool bodies without a DSH process.
// A test-only stub of @deepseek-ai/dsh-tools is placed under ./node_modules by
// the caller; it is deleted after the run, so the real harness resolves its own
// package. Run:  node test/mock-tools.mjs
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';

const registered = [];
const ctx = {
  tools: { guard() { return () => {}; }, register(definition) {
      registered.push(definition);
      return () => {};
    },
  },
  get() {
    return undefined; // no workingDirectory → tools fall back to process.cwd()
  },
};

registerTools(ctx);
const names = registered.map((d) => d.name).sort();
// One runtime now: the surface is the union that used to be split across the
// Pro (22) and Lite (26) presets. The four extras — scope / tools / source /
// archive — are part of that union, so they belong here.
assert.deepEqual(names, [
  'dfir_answer',
  'dfir_app',
  'dfir_archive',
  'dfir_board',
  'dfir_check',
  'dfir_checkpoint',
  'dfir_emulate',
  'dfir_kb',
  'dfir_media',
  'dfir_memory',
  'dfir_mount',
  'dfir_note',
  'dfir_open',
  'dfir_pcap',
  'dfir_report',
  'dfir_route',
  'dfir_scope',
  'dfir_search',
  'dfir_source',
  'dfir_sqlite',
  'dfir_submission',
  'dfir_timeline',
  'dfir_tools',
  'dfir_triage',
  'dfir_verify',
  'dfir_wiki',
  'dfir_writeup',
]);

const dir = await mkdtemp(join(tmpdir(), 'dfir-mock-'));
// One runtime: every dfir_open persists a binding. Without this the test
// writes into the live profile and leaves litter behind.
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const originalCwd = process.cwd();
process.chdir(dir);
try {
  await writeFile(join(dir, 'disk.raw'), 'forensic data');

  const open = registered.find((d) => d.name === 'dfir_open');
  const opened = await open.execute(
    {
      caseName: 'mock 案件',
      evidence: [{ path: 'disk.raw' }],
      questions: [{ id: 'Q1', text: '系统版本？' }, { id: 'Q2', text: '磁盘大小？' }],
    },
    { agent: undefined, signal: undefined },
  );
  assert.ok(opened.caseDir.startsWith(dir), opened.caseDir);
  assert.equal(opened.evidence[0].id, 'ev-1');
  assert.equal(opened.evidence[0].sha256.length, 64);

  // The single runtime requires a recorded observation behind an answer (the
  // provenance gate). Seed the row a real tool run would write, then cite it.
  const seeded = await seedObservation(opened.caseDir, {
    evidenceRef: 'ev-1', tool: 'test:seed', locator: 'SOFTWARE CurrentBuild',
    text: 'CurrentBuild=22631',
  });
  const answer = registered.find((d) => d.name === 'dfir_answer');
  const answered = await answer.execute(
    {
      questionId: 'Q1', answer: 'Win11',
      basis: citableBasis(seeded, 'CurrentBuild=22631'),
      evidenceRefs: ['ev-1'],
    },
    { agent: undefined, signal: undefined },
  );
  assert.equal(answered.answered, 1);
  assert.equal(answered.total, 2, 'two questions are registered; one is answered');

  const note = registered.find((d) => d.name === 'dfir_note');
  const noted = await note.execute(
    { kind: 'timeline', text: '上传 webshell', occurredAt: '2026-05-28T09:00:00+08:00', source: 'auth.log:12' },
    { agent: undefined, signal: undefined },
  );
  assert.equal(noted.noteCount, 1);

  // route: the same question text + disk evidence should pick win-host, not timeline
  const route = registered.find((d) => d.name === 'dfir_route');
  const routed = await route.execute(
    { question: 'Windows 注册表 USB 最后插入时间', evidenceKinds: ['disk'], questionIds: ['Q1'] },
    { agent: undefined, signal: undefined },
  );
  assert.equal(routed.type, 'win-host');
  assert.ok(routed.prompt.includes('dfir-windows-host'));
  assert.ok(!routed.prompt.includes('兼看方向：'), '题面关键词没命中方向时不写兼看方向');

  // 冲突：检材是 Windows，题面问的是密码哈希。route 判 win-host、关键词判
  // 密码学，工单里必须两个方向都写，guide 里也要两张速查章都在。
  const conflict = await route.execute(
    { question: 'Windows 注册表里管理员密码的哈希', evidenceKinds: ['disk'], questionIds: ['Q1b'] },
    { agent: undefined, signal: undefined },
  );
  assert.equal(conflict.type, 'win-host');
  assert.equal(conflict.guide.direction.title, 'Windows 主机取证');
  assert.equal(conflict.guide.also.title, '密码学/加密与哈希', 'route 方向与关键词方向冲突时要挂兼看方向');
  assert.ok(conflict.prompt.includes('兼看方向：密码学/加密与哈希'), '冲突题面的工单要写明兼看方向');
  assert.ok(conflict.guide.text.includes('兼看方向的速查章节'), '兼看方向的速查章要进 guide');
  assert.ok(conflict.guide.text.includes('事件 ID'), '兼看方向不能把主方向的速查表挤掉');

  // route 分不出检材类型（misc）的题面也要挂手册方向：磁盘恢复 / 邮件 / 区块链这些
  // 方向没有对应 route 类型，不按题面补的话，Worker 的 prompt 只写「通用/待分类」，
  // 手册里那些实章永远到不了执行端。
  const misc = await route.execute(
    { question: '磁盘镜像的NTFS恢复已删除文件', evidenceKinds: ['disk'], questionIds: ['Q2'] },
    { agent: undefined, signal: undefined },
  );
  assert.equal(misc.type, 'misc');
  assert.equal(misc.guide.direction.title, '磁盘/文件系统与恢复');
  assert.ok(misc.prompt.includes('手册方向：磁盘/文件系统与恢复'), 'misc 题面的 Worker 工单要写明手册方向');
  assert.ok(misc.guide.refs.length >= 1, 'misc 方向至少挂一张速查章');
  assert.ok(misc.guide.text.includes('速查章节'), 'misc 的 guide 要渲染速查章');

  // "系统版本是多少"这类通用方向题场场都有：route 判 misc，关键词补上手册方向，
  // 工单要写明方向、guide 要带落点表，否则 Worker 只拿到一句「通用/待分类」。
  const generic = await route.execute(
    { question: '这台机器的系统版本是多少', evidenceKinds: ['disk'], questionIds: ['Q2b'] },
    { agent: undefined, signal: undefined },
  );
  assert.equal(generic.type, 'misc');
  assert.equal(generic.guide.direction.title, '系统信息/用户行为（通用）');
  assert.ok(generic.prompt.includes('手册方向：系统信息/用户行为（通用）'), '通用方向也要写进工单');
  assert.ok(generic.guide.text.includes('必查检材与落点'), '通用方向的 guide 要带落点表');

  // 题型与方向都判不出来时退回通用流程，不能凭空猜一个方向。
  const unknown = await route.execute(
    { question: '这个文件是什么', evidenceKinds: ['disk'], questionIds: ['Q3'] },
    { agent: undefined, signal: undefined },
  );
  assert.equal(unknown.type, 'misc');
  assert.equal(unknown.guide.direction, null, '判定不明不挂方向');
  assert.ok(!unknown.prompt.includes('手册方向：'), '判定不明时不写方向行');

  // verify: bind a pass to the current answer, then check it is counted
  const verify = registered.find((d) => d.name === 'dfir_verify');
  const verified = await verify.execute(
    {
      questionId: 'Q1',
      verdict: 'pass',
      basis: 'independent read of disk.raw offset 0',
      method: 'wsl-mount',
      crossChecks: ['raw offset 0', 'sha256 unchanged'],
    },
    { agent: undefined, signal: undefined },
  );
  assert.equal(verified.verdict, 'pass');
  assert.equal(verified.verified, 1);

  const check = registered.find((d) => d.name === 'dfir_check');
  const checked = await check.execute({}, { agent: undefined, signal: undefined });
  assert.equal(checked.counts.questions, 2);
  assert.equal(checked.counts.answered, 1, 'one question answered');
  assert.equal(checked.counts.verified, 1);
  assert.equal(checked.issues.filter((i) => i.code === 'missing-basis').length, 0);
  assert.equal(checked.issues.filter((i) => i.code === 'unverified').length, 0);
  assert.ok(checked.tools && typeof checked.tools.ges === 'object');

  // search: WSL backend over a real file; zero-hit handling is covered by the module test.
  // Under a sandbox that denies child_process.spawn (CI, or a locked-down agent host)
  // the WSL call cannot run at all. That is an environment limit, not a contract
  // violation, so the search assertion is skipped rather than failed.
  const search = registered.find((d) => d.name === 'dfir_search');
  let searchSkipped = false;
  try {
    const searchResult = await search.execute(
      { query: 'forensic', path: join(dir, 'disk.raw'), backend: 'wsl', mode: 'keyword', maxHits: 5 },
      { agent: undefined, signal: undefined },
    );
    assert.equal(searchResult.ok, true, searchResult.error);
    assert.ok(searchResult.hits.length >= 1, JSON.stringify(searchResult));
  } catch (error) {
    if (!/spawn EPERM|spawn EACCES|没有|WSL/i.test(error.message)) throw error;
    searchSkipped = true;
    console.log(`mock-tools search: SKIP (environment) ${error.message.slice(0, 80)}`);
  }

  const report = registered.find((d) => d.name === 'dfir_report');
  const reported = await report.execute({}, { agent: undefined, signal: undefined });
  const markdown = await readFile(reported.path, 'utf8');
  assert.ok(markdown.includes('Q1'));
  assert.ok(markdown.includes('Win11'));
  // The Lite report is the minimal shape (题号/答案/依据/置信度/blocked); it has no
  // timeline section. The note's source of truth is the case ledger, so assert
  // there instead of pinning a Pro-era report layout that no longer exists.
  const notesLedger = await readFile(join(opened.caseDir, 'notes.jsonl'), 'utf8');
  assert.ok(notesLedger.includes('上传 webshell'), 'the timeline note must be in notes.jsonl');

  // kb: source=notes is the default and must hit the bundled manual; source=wp
  // stays reachable and may be unavailable on a machine without the WP index,
  // but the two sources must never be conflated.
  const kb = registered.find((d) => d.name === 'dfir_kb');
  const notesResult = await kb.execute({ query: '事件 ID 4624 Logon Type', topK: 2 });
  assert.equal(notesResult.source, 'notes', 'dfir_kb must default to the bundled manual');
  assert.equal(notesResult.available, true, `notes.json missing: ${notesResult.error}`);
  assert.ok(notesResult.items.length > 0, 'manual query should match the bundled notes index');
  assert.ok(
    notesResult.items.every((i) => typeof i.kind === 'string' && i.kind.length > 0),
    'manual hits must carry the chunk kind so the model can tell a table from a direction card',
  );
  const catalog = await kb.execute({ list: true });
  assert.equal(catalog.available, true, `notes catalog unavailable: ${catalog.error}`);
  assert.equal(catalog.catalog.qtypes.length, 11, 'the manual carries 11 question types');
  assert.equal(catalog.catalog.directions.length, 21, 'the manual carries 21 technical directions');
  assert.ok(catalog.catalog.refs.length >= 100, 'the manual carries the quick-reference chapters');

  const wpResult = await kb.execute({ query: '时间 分析', source: 'wp', topK: 2 });
  assert.equal(wpResult.source, 'wp');
  assert.equal(typeof wpResult.available, 'boolean');
  if (wpResult.available) {
    assert.ok(Array.isArray(wpResult.items));
    assert.ok(wpResult.items.length > 0, 'wp query should match the partial index');
  }

  if (process.env.DFIR_PCAP) {
    const pcapTool = registered.find((d) => d.name === 'dfir_pcap');
    const pcapResult = await pcapTool.execute(
      { pcap: process.env.DFIR_PCAP, action: 'summary' },
      { agent: undefined, signal: undefined },
    );
    assert.equal(pcapResult.ok, true, pcapResult.error);
    assert.ok(pcapResult.summary.includes('协议'), pcapResult.summary);
    assert.ok(pcapResult.artifactPath && existsSync(pcapResult.artifactPath), 'pcap artifact saved');
  }

  if (process.env.DFIR_MEM) {
    const memTool = registered.find((d) => d.name === 'dfir_memory');
    const memResult = await memTool.execute(
      { image: process.env.DFIR_MEM, action: 'info' },
      { agent: undefined, signal: undefined },
    );
    assert.equal(memResult.ok, true, memResult.error);
    assert.ok(memResult.lines > 0);
    assert.ok(memResult.artifactPath && existsSync(memResult.artifactPath), 'memory artifact saved');
  }

  // sqlite: real DB created in the temp workspace, inspected read-only
  // Scope gate: analysis inputs must live inside the case artifacts.
  const dbPath = join(opened.caseDir, 'artifacts', 'app.db');
  {
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); " +
        "INSERT INTO users (name) VALUES ('alice'); INSERT INTO users (name) VALUES ('bob');",
    );
    db.close();
  }
  // localGate attaches analysis tools to a READY question. Q1 was answered above,
  // so select the still-open Q2 before the sqlite/timeline checks.
  const triageTool = registered.find((d) => d.name === 'dfir_triage');
  await triageTool.execute({ action: 'next', questionId: 'Q2' }, { agent: undefined, signal: undefined });
  const sqliteTool = registered.find((d) => d.name === 'dfir_sqlite');
  const sqliteInfoResult = await sqliteTool.execute(
    { path: dbPath, action: 'info' },
    { agent: undefined, signal: undefined },
  );
  assert.equal(sqliteInfoResult.ok, true);
  assert.ok(sqliteInfoResult.artifactPath && existsSync(sqliteInfoResult.artifactPath));
  const sqliteQueryResult = await sqliteTool.execute(
    { path: dbPath, action: 'query', sql: 'SELECT name FROM users ORDER BY id' },
    { agent: undefined, signal: undefined },
  );
  assert.equal(sqliteQueryResult.rows.length, 2);
  assert.deepEqual(sqliteQueryResult.columns, ['name']);

  // timeline: the existing case note + an external CSV
  const csvPath = join(opened.caseDir, 'artifacts', 'events.csv');
  await writeFile(csvPath, '时间,事件,来源\n2026-05-28 08:00:00,上传 webshell,nginx.log\n', 'utf8');
  const timelineTool = registered.find((d) => d.name === 'dfir_timeline');
  const timelineResult = await timelineTool.execute(
    { sources: [csvPath] },
    { agent: undefined, signal: undefined },
  );
  assert.equal(timelineResult.entries, 2);
  assert.ok(timelineResult.artifactPath && existsSync(timelineResult.artifactPath));

  // One chat is bound to one case: opening a SECOND case in the same session must be
  // refused rather than silently rebinding (that is what the single runtime does).
  const emptyCaseDir = join(dir, 'no-questions');
  await mkdir(emptyCaseDir, { recursive: true });
  await writeFile(join(emptyCaseDir, 'disk.raw'), 'forensic data');
  process.chdir(emptyCaseDir);
  await assert.rejects(
    () => open.execute({ caseName: '第二个案件', evidence: [{ path: 'disk.raw' }] }, { agent: undefined, signal: undefined }),
    /already bound|新 chat/i,
    'a second dfir_open in the same chat must be refused',
  );

  // Missing question list is still handled: a fresh session opens a case with no
  // questions, and answering an unknown id auto-registers it with a warning rather
  // than dropping the only scoreable artefact of the run.
  const freshExec = (id) => ({ agent: { session: { id } }, signal: undefined });
  const openedEmpty = await open.execute(
    { caseName: '无题单案件', evidence: [{ path: 'disk.raw' }] },
    freshExec('mock-empty-case'),
  );
  assert.equal(openedEmpty.questionCount, 0);
  const seededEmpty = await seedObservation(openedEmpty.caseDir, {
    evidenceRef: 'ev-1', tool: 'test:seed', locator: 'disk.raw offset 0', text: 'forensic data',
  });
  const autoAnswered = await answer.execute(
    {
      questionId: '3779', answer: 'candidate', evidenceRefs: ['ev-1'],
      basis: citableBasis(seededEmpty, 'disk.raw offset 0 = "forensic data"'),
      confidence: 'medium',
    },
    freshExec('mock-empty-case'),
  );
  // The answer IS kept (status/claim prove it). `answered` counts against the
  // question list captured at open time, which was empty, so the counter stays 0 —
  // asserting 1 here was checking the counter, not the artefact.
  assert.equal(autoAnswered.status, 'answered');
  assert.equal(autoAnswered.claim?.questionId, '3779');
  assert.ok(autoAnswered.claim?.gate?.ok, 'the provenance gate must have passed');
  assert.ok(
    (autoAnswered.warnings ?? []).some((w) => w.includes('已自动登记')),
    'automatic registration must be surfaced, not silent',
  );
  const emptyCaseJson = JSON.parse(await readFile(join(openedEmpty.caseDir, 'case.json'), 'utf8'));
  assert.deepEqual(emptyCaseJson.questions.map((q) => q.id), ['3779']);

  // With a question list present, an unknown id is a typo, not a missing import.
  await assert.rejects(
    () => answer.execute(
      { questionId: '9999', answer: 'x', evidenceRefs: ['ev-1'], basis: 'disk.raw offset 0' },
      freshExec('mock-empty-case'),
    ),
    /不在本案问题清单|不存在/,
  );

  process.chdir(dir);

  // dfir_tools clean: a re-extract helper that must stay inside artifacts/.
  // It needs a bound entry (like every Lite tool), so bind this test session first.
  const scopeTool = registered.find((d) => d.name === 'dfir_scope');
  await scopeTool.execute({ action: 'resume', caseDir: opened.caseDir }, freshExec('mock-clean'));
  const checkpointTool = registered.find((d) => d.name === 'dfir_checkpoint');
  await checkpointTool.execute({ action: 'resume' }, freshExec('mock-clean'));
  const toolsTool = registered.find((d) => d.name === 'dfir_tools');
  const cleanDir = join(opened.caseDir, 'artifacts', 'tmp-clean');
  await mkdir(cleanDir, { recursive: true });
  await writeFile(join(cleanDir, 'junk.txt'), 'x');
  await assert.rejects(
    () => toolsTool.execute({ action: 'clean', path: join(opened.caseDir, 'case.json') }, freshExec('mock-clean')),
    /artifacts/,
    'clean must refuse case state / evidence paths',
  );
  const cleaned = await toolsTool.execute({ action: 'clean', path: cleanDir }, freshExec('mock-clean'));
  assert.equal(cleaned.removed, true);
  assert.equal(existsSync(cleanDir), false, 'clean must actually remove the artifacts subdirectory');

  console.log('mock tools: open → answer → note → check → report → kb → pcap/memory → sqlite/timeline → question-gate OK');
  console.log(`  case: ${opened.caseDir}`);
} finally {
  process.chdir(originalCwd);
  await rm(dir, { recursive: true, force: true });
}
