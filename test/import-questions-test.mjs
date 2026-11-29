// End-to-end: dfir_open → dfir_scope import-questions → case.json.
//   node test/import-questions-test.mjs
//
// This is the loop that cost ~40 steps / 80k tokens on the measured run: the
// sheet was refused by a chain of gates that each pointed at another, and the
// only way out was registering 20 placeholder questions by hand and rewriting
// each one. Here the same sheet must land in one call, with the section filter
// honoured, the sheet living OUTSIDE the workspace, and the ids matching what
// the answer gate will later ask for.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';

const tools = [];
const ctx = {
  tools: { guard() { return () => {}; }, register(d) { tools.push(d); return () => {}; } },
  get() { return undefined; },
};
registerTools(ctx, { modelClass: 'unknown', liteOptions: { flowOptions: { enforceLeases: false } } });
const by = Object.fromEntries(tools.map((t) => [t.name, t]));

const dir = await mkdtemp(join(tmpdir(), 'dfir-importq-'));
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const old = process.cwd();
process.chdir(dir);
let caseDir = '';

// The sheet deliberately sits OUTSIDE the workspace — that is the real layout
// (`E:\Evidence\题目.txt`), and refusing to read it was one link in the deadlock.
const sheetFile = join(tmpdir(), `dfir-sheet-${Date.now()}.txt`);
const SHEET = [
  '密码：2026JuheCup@SZ86#Jie46',
  '',
  '1. 手机取证问答题6 分未提交',
  '1.请分析手机检材，该设备对应的Android ID是什么？【答案格式：abcd12345ssd55135】',
  '',
  '计算机取证',
  '1. 计算机取证问答题8 分未提交',
  '1.请分析计算机检材，自启动清理脚本删除的临时文件完整路径是什么？【答案格式：C:\\Users\\Public\\Temp\\demo.txt】',
  '2. 计算机取证问答题10 分未提交',
  '2.请分析计算机检材，外层加密卷密码是什么？【答案格式：根据实际值填写】',
  '3. 计算机取证问答题10 分未提交',
  '3.请分析计算机检材，外层密码对应的加密容器文件名是什么？【答案格式：demo.vc】',
  '',
].join('\n');

try {
  await writeFile(sheetFile, SHEET, 'utf8');
  await writeFile('disk.raw', 'not really an image', 'utf8');

  const opened = await by.dfir_open.execute(
    { caseName: 'importq', evidence: [{ path: 'disk.raw', kind: 'computer' }], questionSource: sheetFile },
    {},
  );
  caseDir = opened.caseDir;
  assert.equal(opened.questionCount, 0, '开案时不应有占位题');

  // intake must now READ the external sheet AND report the section menu in the
  // same call, so the model never has to guess a second command.
  const intake = await by.dfir_scope.execute({ action: 'intake', path: sheetFile, caseDir }, {});
  assert.equal(intake.intake, true);
  assert.equal(intake.questionCount, 4, 'intake 应识别出整卷 4 题，得到 ' + intake.questionCount);
  assert.deepEqual(intake.sections.map((s) => s.name), ['手机取证', '计算机取证']);
  assert.match(intake.next, /import-questions/, 'intake 必须直接给出下一步命令');

  // One call imports the whole section.
  const imported = await by.dfir_scope.execute({
    action: 'import-questions', path: sheetFile, section: '计算机取证', caseDir,
  }, {});
  assert.equal(imported.imported, 3, '应导入 3 题，实际 ' + imported.imported);
  assert.deepEqual(imported.ids, ['Q1', 'Q2', 'Q3']);
  assert.equal(imported.coverage.intakeComplete, true, '题单应被视为完整登记');
  assert.equal(imported.coverage.registered, 3);

  const c = JSON.parse(await readFile(join(caseDir, 'case.json'), 'utf8'));
  const texts = c.questions.map((q) => q.text);
  assert.equal(c.questions.length, 3);
  assert.match(texts[0], /自启动清理脚本/);
  assert.match(texts[1], /外层加密卷密码/);
  assert.match(texts[2], /加密容器文件名/);
  // The answer format must survive as printed, backslashes included: it is a
  // Windows path and it is what the submission gate compares against.
  assert.equal(c.questions[0].answerFormat, 'C:\\Users\\Public\\Temp\\demo.txt');
  assert.equal(c.questions[0].topic, 'computer');
  assert.equal(c.questions[0].section, '计算机取证');
  // The sheet is recorded as the manifest source so a report can cite it.
  assert.equal(c.taskManifest.source, sheetFile);
  assert.deepEqual(c.taskManifest.expectedQuestionIds, ['Q1', 'Q2', 'Q3']);
  // The execution plan must know about them, or triage cannot route.
  const plan = JSON.parse(await readFile(join(caseDir, 'execution-plan.json'), 'utf8'));
  assert.ok(plan.nodes.some((n) => n.questionIds.includes('Q1')), '执行图应包含 Q1 节点');

  // A second section imports on top without clobbering the first, and a bad
  // section name must explain the menu rather than silently import nothing.
  const mobile = await by.dfir_scope.execute({
    action: 'import-questions', path: sheetFile, section: '手机取证', caseDir,
  }, {});
  assert.equal(mobile.imported, 1);
  const after = JSON.parse(await readFile(join(caseDir, 'case.json'), 'utf8'));
  assert.equal(after.questions.length, 4, '两个板块应共存，实际 ' + after.questions.length);
  await assert.rejects(
    () => by.dfir_scope.execute({ action: 'import-questions', path: sheetFile, section: '区块链取证', caseDir }, {}),
    (error) => {
      assert.match(error.message, /未从.*解析到题目|可用板块/);
      assert.match(error.message, /计算机取证/, '错误必须给出可用板块，模型才能改参数');
      return true;
    },
  );
  // A missing path is a distinguishable error, not a silent zero.
  await assert.rejects(
    () => by.dfir_scope.execute({ action: 'import-questions', path: join(dir, 'nope.txt'), caseDir }, {}),
    /ENOENT|no such file/i,
  );
} finally {
  process.chdir(old);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  if (caseDir) await rm(caseDir, { recursive: true, force: true }).catch(() => {});
  await rm(sheetFile, { force: true }).catch(() => {});
}

console.log('import-questions test OK');
