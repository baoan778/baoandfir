import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';
import { loadCheckpoint, searchCheckpoints, planCheckpoints } from '../lib/checkpoint-v4.js';
import { appendAnswer, readAnswers } from '../lib/case-store.js';
import { metadataHasExactPath, losslessJson, isReadOnlyDiagnosis } from '../lib/lite-runtime.js';

const dir = await mkdtemp(join(tmpdir(), 'dfir-v4-'));
// `dfir_report` triggers auto experience capture, which writes into the DSH
// wiki (`wikiRoot()`). Redirect it: an unisolated report test leaves case
// patterns in the live profile, and those then show up as real experience.
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
// Session bindings must not land in the live profile: `dfir_open` persists one
// per case under <DSH_HOME>/profiles/<profile>/data/dfir-lite-bindings, so an
// unisolated test leaves test litter in the real profile forever (145 such
// files had accumulated in the desktop profile before this was isolated).
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const evidence = join(dir, 'computer.E01'), other = join(dir, 'same-name-other-case.E01');
let matched = true, delayProbe = false, releaseProbe, calls = [];
const gesRunner = async argv => {
  calls.push(argv);
  if (delayProbe && argv.includes('status')) await new Promise(r => { releaseProbe = r; });
  let data;
  if (argv.includes('status')) data = { cid: '11', ges_url: 'http://127.0.0.1:8927', evidence_mounts: [{ eid: '7', route: '/evidence_mounts/eid-7', mount_point: join(dir, 'mounted') }] };
  else if (argv.includes('evidence')) data = { evidences: [{ eid: '7', name: 'computer.E01', path: matched ? evidence : other, status: 'complete' }] };
  else if (argv.includes('/case/')) data = { entries: [{ path: '/case/computer.E01', is_dir: true }, { path: '/case/UNRELATED', is_dir: true }] };
  else if (argv.includes('read')) return { ok: true, stdout: argv.some(a => a.includes('检材信息')) ? `originalPath=${evidence}` : 'OSVersion=Windows 11; row=2', stderr: '' };
  else data = { entries: [{ path: '/evidence_mounts/eid-7/Windows', is_dir: true }] };
  return { ok: true, stdout: JSON.stringify(data), stderr: '' };
};
let guard;
const list = [];
const ctx = { tools: { guard() { return () => {}; }, register(d) { list.push(d); }, guard(fn) { guard = fn; } }, get(name) { if (name === 'workingDirectory') return { get: () => dir }; }, on() {} };
registerTools(ctx, { modelClass: 'unknown', liteOptions: { flowOptions:{enforceLeases:false}, gesRunner } });
const by = Object.fromEntries(list.map(t => [t.name, t]));
const exec = id => ({ agent: { session: { id } }, signal: undefined });
async function run(name, args, id = 'case-A') {
  const value = await by[name].execute(args, exec(id));
  assert.deepEqual(validateJsonSchemaValue(by[name].output.schema, value), [], `${name}: canonical output`);
  assert.ok(by[name].output.render(args, value)[0].text);
  return value;
}
try {
  assert.equal(metadataHasExactPath('原始路径,"E:\\cases\\a.E01"\n', 'E:/cases/a.E01'), true);
  assert.equal(metadataHasExactPath('原始路径,"E:\\cases\\a.E01.other"\n', 'E:/cases/a.E01'), false);
  await writeFile(evidence, 'synthetic E01 fixture, never an actual image');
  await writeFile(other, 'unrelated evidence must not be read'); await mkdir(join(dir, 'mounted'));
  assert.match(guard({ ...exec('case-A'), name: 'read_file', arguments: { path: evidence } }), /先 dfir_open/);
  await assert.rejects(run('dfir_checkpoint', { action: 'list' }), /未绑定/);
  assert.throws(() => registerTools({ tools: { register() {} } }, { modelClass: 'unknown', liteOptions:{flowOptions:{enforceLeases:false}} }), /tools.guard/);
  const questions = Array.from({ length: 30 }, (_, n) => ({ id: `Q${n + 1}`, text: n < 5 ? '系统版本字段？' : n < 8 ? '远联软件账号？' : n < 10 ? 'Excel 表格筛选？' : '其他题目', topic: n < 5 ? 'system' : n < 8 ? 'remote' : n < 10 ? 'spreadsheet' : 'general', evidenceRefs: ['ev-1'] }));
  const opened = await run('dfir_open', { caseName: 'synthetic-30q', evidence: [{ path: evidence, kind: 'computer' }], questions });
  // One runtime: answers must cite a recorded run.
  const __caseDir = opened.caseDir;
  const __seeded = await seedObservation(__caseDir, { evidenceRef: 'ev-1', tool: 'test:seed', locator: 'row 2', text: 'OSVersion=Windows 11' });
  const __basis = (extra) => citableBasis(__seeded, extra);

  const caseDir = opened.caseDir;
  const plan = await run('dfir_checkpoint', { action: 'plan' });
  assert.deepEqual(plan.plan.groups.slice(0, 3).map(g => g.questionIds), [['Q1','Q2','Q3','Q4','Q5'], ['Q6','Q7','Q8'], ['Q9','Q10']]);
  assert.match(guard({ ...exec('case-A'), name: 'read_file', arguments: { path: evidence } }), /dfir_source inspect/);
  await assert.rejects(run('dfir_answer', { questionId: 'Q1', answer: 'Windows 11', evidenceRefs: ['ev-1'], basis: 'registry key ProductName Windows11' }), /mandatory/);
  const inspected = await run('dfir_source', { action: 'inspect', evidenceRef: 'ev-1' });
  assert.ok(inspected.skills.some(s => s.name === 'ges-case-analysis' && s.content.includes('ges')));
  assert.equal(inspected.source.ready, true);
  assert.ok(calls.find(a => a.includes('--no-discover')));
  assert.ok(!calls.some(a => a.some(x => x.includes('UNRELATED'))));
  await assert.rejects(run('dfir_source', { action: 'fallback', evidenceRef: 'ev-1', reason: '数据库没有覆盖，需要定向提取 SQLite', query: 'sqlite' }), /query/);
  await assert.rejects(run('dfir_source', { action: 'query', evidenceRef: 'ev-1', command: 'read', path: '/case/UNRELATED/data.csv' }), /outside/);
  await assert.rejects(run('dfir_source', { action: 'query', evidenceRef: 'ev-1', path: '/case/computer.E01/../UNRELATED' }), /traversal/);
  await run('dfir_source', { action: 'query', evidenceRef: 'ev-1', command: 'read', path: '/case/computer.E01/系统/data.csv' });
  for (let q = 1; q <= 5; q++) await run('dfir_answer', { questionId: `Q${q}`, answer: 'Windows 11', evidenceRefs: ['ev-1'], basis: '/case/computer.E01/系统/data.csv row 2 字段 OSVersion=Windows 11', confidence: 'high' });
  let cps = await run('dfir_checkpoint', { action: 'list' });
  assert.equal(cps.checkpoints.filter(cp => cp.groupId === 'g1-system').length, 1);
  const cp = cps.checkpoints.find(cp => cp.groupId === 'g1-system');
  assert.equal((await run('dfir_checkpoint', { action: 'search', evidenceRef: 'ev-1', tags: ['system'] })).matches[0].id, cp.id);
  await run('dfir_answer', { questionId: 'Q1', answer: 'Windows 10', evidenceRefs: ['ev-1'], basis: '/case/computer.E01/系统/data.csv row 2 字段 OSVersion=Windows 10 更正' });
  const stale = await loadCheckpoint(caseDir, cp.id); assert.deepEqual(stale.staleQuestions, ['Q1']);
  assert.equal((await readAnswers(caseDir)).get('Q1').answer, 'Windows 10', 'load must not restore stale answers');
  const cpPath = join(caseDir, 'checkpoints', cp.id + '.json'), data = JSON.parse(await readFile(cpPath, 'utf8'));
  data.summary = 'tampered'; await writeFile(cpPath, JSON.stringify(data));
  await assert.rejects(loadCheckpoint(caseDir, cp.id), /integrity/);
  assert.ok(!(await searchCheckpoints(caseDir, { tags: ['system'] })).some(cp2 => cp2.id === cp.id));
  await assert.rejects(loadCheckpoint(caseDir, '../scope'), /traversal/);
  await assert.rejects(planCheckpoints(caseDir, { groups: [{ id:'bad',questionIds:['Q1'] }] }), /Every question/);
  await run('dfir_triage', { action: 'update', questionId: 'Q6', dependsOn: ['Q7'] });
  await assert.rejects(run('dfir_triage', { action: 'update', questionId: 'Q7', dependsOn: ['Q6'] }), /Cyclic/);
  assert.notEqual((await run('dfir_triage', { action: 'next' })).next.questionId, 'Q6');
  await run('dfir_source', { action: 'fallback', evidenceRef: 'ev-1', reason: '已解析系统字段完整，但业务库未覆盖，需本地 SQLite 提取', query: 'sqlite' });
  await assert.rejects(run('dfir_sqlite', { path: other, action: 'info', evidenceRefs: ['ev-1'] }), /范围外/);
  await assert.rejects(run('dfir_mount', { imagePath: other, action: 'mount', evidenceRefs: ['ev-1'] }), /范围外/);
  assert.match(guard({ ...exec('case-A'), name: 'pwsh', arguments: { command: `Get-Content "${other}"` } }), /未登记|超出当前检材与本案产物范围/);
  await assert.rejects(run('dfir_answer', { questionId:'Q8', answer:'x', evidenceRefs:['ev-2'], basis:'file row 1 x' }), /Unknown/);
  await assert.rejects(run('dfir_wiki', { action:'list' }), /separate/);
  const report = await run('dfir_report', {});
  assert.equal(report.evolution.reviewStatus, 'unreviewed'); assert.equal(report.evolution.skillChanged, false);
  assert.ok(JSON.parse(await readFile(report.evolution.path, 'utf8')).files.some(f => f.path === 'claims.jsonl'));
  await assert.rejects(run('dfir_checkpoint', { action:'list' }, 'case-B'), /未绑定/);
  await run('dfir_scope', { action:'resume', caseDir }, 'case-B');
  await assert.rejects(run('dfir_answer', { questionId:'Q8',answer:'x',evidenceRefs:['ev-1'],basis:'file row 1 x' }, 'case-B'), /mandatory/);
  matched = false;
  const mismatch = await run('dfir_source', { action:'inspect',evidenceRef:'ev-1' }, 'case-B');
  assert.equal(mismatch.source.ready, false, 'same name or current case cannot replace exact evidence identity');
  matched = true; delayProbe = true;
  const pending = run('dfir_source', { action:'inspect',evidenceRef:'ev-1' }, 'case-B');
  while (!releaseProbe) await new Promise(r => setTimeout(r, 5));
  await assert.rejects(run('dfir_checkpoint', { action:'list' }, 'case-B'), /await|one dependent/);
  releaseProbe(); await pending;
  const exam = join(dir, 'exam.txt'); await writeFile(exam,'Q1: 系统版本？');
  const intake = await run('dfir_open',{caseName:'intake',evidence:[{path:evidence,kind:'computer'},{path:exam,kind:'question'}]},'case-C');
  assert.equal(guard({...exec('case-C'),name:'read_file',arguments:{path:exam}}),undefined,'only explicitly registered question documents bypass image analysis gate');
  await run('dfir_scope',{action:'questions',questions:[{id:'Q1',text:'系统版本？',topic:'system',evidenceRefs:['ev-1']}]},'case-C');
  assert.equal((await run('dfir_checkpoint',{action:'plan'},'case-C')).plan.groups[0].questionIds[0],'Q1');
  await assert.rejects(run('dfir_scope',{action:'questions',questions:[{id:'Q2',text:'覆盖旧题？'}]},'case-C'),/silently replaced/);
  // ISSUE-002: older checkpoint records have no `staleQuestions`/`scopeChanged`,
  // so resume returned `undefined` fields and the host rejected the result with
  // "value is not lossless JSON" after the recovery itself had succeeded.
  const cyclic = { a: 1 }; cyclic.self = cyclic;
  const sanitized = losslessJson({
    checks: [{ id: 'c1', staleQuestions: undefined, scopeChanged: undefined }],
    n: NaN,
    big: 1n,
    cyclic,
  });
  assert.equal('staleQuestions' in sanitized.checks[0], false, 'undefined fields must be dropped');
  assert.deepEqual(sanitized, {
    checks: [{ id: 'c1' }],
    n: null,
    big: '1',
    cyclic: { a: 1, self: '[circular]' },
  });
  // P0-1 / INC-012: only read-only evidence enumeration is exempt from the
  // question lease when every question is blocked; anything that can produce
  // evidence (copy) or run an arbitrary CLI still needs one.
  assert.equal(isReadOnlyDiagnosis('dfir_source', { action: 'query', command: 'ls' }), true);
  assert.equal(isReadOnlyDiagnosis('dfir_source', { action: 'query', command: 'grep' }), true);
  assert.equal(isReadOnlyDiagnosis('dfir_source', { action: 'query', command: 'copy' }), false);
  assert.equal(isReadOnlyDiagnosis('dfir_source', { action: 'inspect' }), false);
  assert.equal(isReadOnlyDiagnosis('dfir_tools', { action: 'run' }), false);
  console.log('Lite v4 routing/scope/checkpoint/serial/canonical-output regressions passed (synthetic GES; real Skill reads).');
} finally { await rm(dir, { recursive: true, force: true }); }
