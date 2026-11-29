// ISSUE-006 / P1-3 regression: the case sandbox treated the whole workspace as
// evidence, so a maintenance session could not read the repository source or
// write a handoff outside the case. Maintenance mode is an explicit, audited,
// default-off root: read-only unless `write=true`, never overlapping evidence
// and never containing the case directory.
//
// Run: node test/maintenance-mode-test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';

const dir = await mkdtemp(join(tmpdir(), 'dfir-maintenance-'));
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
try {
  const repo = join(dir, 'repo');
  await mkdir(join(repo, 'lib'), { recursive: true });
  await writeFile(join(repo, 'lib', 'source.js'), 'export const answer = 1;\n');
  const evidence = join(dir, 'evidence.txt');
  await writeFile(evidence, 'case evidence bytes\n');

  const list = [];
  let guard;
  const ctx = {
    tools: { guard(fn) { guard = fn; }, register(d) { list.push(d); } },
    get(name) { return name === 'workingDirectory' ? { get: () => dir } : undefined; },
    on() {},
  };
  registerTools(ctx, { modelClass: 'unknown', liteOptions: {} });
  const by = Object.fromEntries(list.map((t) => [t.name, t]));
  const session = { agent: { session: { id: 'maint-A' } }, signal: undefined };
  const run = async (name, args) => by[name].execute(args, session);
  const check = (name, path) => guard({ name, arguments: { path }, agent: session.agent });
  const read = () => join(repo, 'lib', 'source.js');

  const opened = await run('dfir_open', {
    caseName: 'maintenance',
    evidence: [{ path: evidence, kind: 'file' }],
    questions: [{ id: 'Q1', text: '版本？' }],
  });
  const caseDir = opened.caseDir;

  // Without maintenance, repository access is (correctly) out of scope.
  assert.match(check('read_file', read()), /超出|范围/);
  assert.match(check('write_file', read()), /原始检材只读/);

  const enabled = await run('dfir_scope', { action: 'maintenance', path: repo, reason: '修复取证智能体缺陷，只读仓库源码', caseDir });
  assert.equal(enabled.maintenance.write, false);

  // Read-only maintenance: source readable, source not writable.
  assert.equal(check('read_file', read()), undefined, '维护根内的源码必须可读');
  assert.match(check('write_file', read()), /maintenance write=true/);

  await run('dfir_scope', { action: 'maintenance', path: repo, write: true, reason: '需要把修复写回仓库 lib/ 并补回归测试', caseDir });
  assert.equal(check('write_file', read()), undefined, 'write=true 的维护根可写');
  assert.match(check('write_file', join(dir, 'outside.txt')), /原始检材只读/, '维护根之外仍然拒绝');
  assert.match(check('write_file', evidence), /原始检材只读/, '检材始终只读');
  assert.match(check('write_file', join(caseDir, 'case.json')), /Case state files/, '案件状态文件只能经 API 修改');
  assert.equal(check('write_file', join(caseDir, 'HANDOFF.md')), undefined, '案卷根交接书可写');

  // Turning it off restores the narrow scope.
  await run('dfir_scope', { action: 'maintenance', disable: true, reason: '维护完成，恢复取证沙箱', caseDir });
  assert.match(check('read_file', read()), /超出|范围/);
  // Evidence overlapping roots and camera-case roots are rejected outright.
  await assert.rejects(
    run('dfir_scope', { action: 'maintenance', path: dir, reason: '把整个工作区都打开' , caseDir }),
    /overlap evidence|contain the case directory/,
  );
  await assert.rejects(
    run('dfir_scope', { action: 'maintenance', path: caseDir, reason: '把案卷目录也当维护根' , caseDir }),
    /already writable/,
  );
  console.log('Maintenance mode gate OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}