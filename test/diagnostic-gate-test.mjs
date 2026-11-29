// P0-1 / INC-012 regression: with every remaining question blocked the flow
// used to be a dead end — `dfir_triage next` said done, no lease could be
// issued, and there was no blocked→pending transition, so even enumerating
// evidence to find the unblock condition was refused.
//
// This test deliberately keeps leases ON (the default); the permissive flow in
// lite-v4-test would hide exactly the gate that deadlocked the case.
//
// Run: node test/diagnostic-gate-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';
import { seedObservation } from './helpers/seed-observation.mjs';

const dir = await mkdtemp(join(tmpdir(), 'dfir-diagnostic-'));
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
try {
  const evidence = join(dir, 'PC.E01');
  await writeFile(evidence, 'synthetic E01 fixture, never an actual image');
  await mkdir(join(dir, 'mounted'));
  const gesRunner = async (argv) => {
    if (argv.includes('status')) {
      return { ok: true, stdout: JSON.stringify({ cid: '11', ges_url: 'http://127.0.0.1:8927', evidence_mounts: [{ eid: '7', route: '/evidence_mounts/eid-7', mount_point: join(dir, 'mounted') }] }), stderr: '' };
    }
    if (argv.includes('evidence')) return { ok: true, stdout: JSON.stringify({ evidences: [{ eid: '7', name: 'PC.E01', path: evidence, status: 'complete' }] }), stderr: '' };
    if (argv.includes('/case/')) return { ok: true, stdout: JSON.stringify({ entries: [{ path: '/case/PC.E01', is_dir: true }] }), stderr: '' };
    if (argv.includes('read')) return { ok: true, stdout: argv.some((a) => a.includes('检材信息')) ? `originalPath=${evidence}` : 'OSVersion=Windows 11; row=1', stderr: '' };
    return { ok: true, stdout: JSON.stringify({ entries: [] }), stderr: '' };
  };

  const list = [];
  const ctx = {
    tools: {
      guard(fn) { guard = fn; },
      register(d) { list.push(d); },
    },
    get(name) { return name === 'workingDirectory' ? { get: () => dir } : undefined; },
    on() {},
  };
  let guard;
  registerTools(ctx, { modelClass: 'unknown', liteOptions: { gesRunner } });
  const by = Object.fromEntries(list.map((t) => [t.name, t]));
  const run = async (name, args) => {
    const value = await by[name].execute(args, { agent: { session: { id: 'diag-A' } }, signal: undefined });
    return value;
  };

  const opened = await run('dfir_open', {
    caseName: 'diagnostic-gate',
    evidence: [{ path: evidence, kind: 'computer' }],
    questions: [{ id: 'Q1', text: '系统版本？', evidenceRefs: ['ev-1'] }],
  });
  const caseDir = opened.caseDir;
  await seedObservation(caseDir, { evidenceRef: 'ev-1', tool: 'test:seed', locator: 'row 1', text: 'OSVersion=Windows 11' });
  const inspected = await run('dfir_source', { action: 'inspect', evidenceRef: 'ev-1' });
  assert.equal(inspected.source.ready, true, JSON.stringify(inspected.source));
  await run('dfir_answer', {
    questionId: 'Q1', answer: '', evidenceRefs: ['ev-1'], status: 'blocked',
    unblockCondition: '拿到恢复密码后继续', basis: '该卷被加密挡住，先记录解锁条件；已 inspect 并 seed 观测',
  });

  const blocked = await run('dfir_triage', { action: 'next' });
  assert.equal(blocked.flow.retryable, true, 'blocked 题组必须标记可重试');
  assert.equal(blocked.flow.done, true);
  assert.equal(blocked.flow.blocked[0].id, 'Q1');
  assert.match(blocked.flow.reason, /reopen/);

  // P1-1: `status` (flow) and `list`/`update` (triage.json) must describe the
  // same question set, and a blocked→pending update must go through the flow
  // instead of writing a projection the next call overwrites.
  const triageList = await run('dfir_triage', { action: 'list' });
  assert.ok(triageList.items.some((item) => item.questionId === 'Q1'), JSON.stringify(triageList.items));
  await assert.rejects(
    run('dfir_triage', { action: 'update', questionId: 'Q1', status: 'blocked' }),
    /由答案决定/,
    'blocked/done 只能由 dfir_answer 决定',
  );
  const updated = await run('dfir_triage', { action: 'update', questionId: 'Q1', status: 'pending', note: '分区表显示该卷在可读分区' });
  assert.equal(updated.flow.reopened.nodeId, 'Q1', JSON.stringify(updated).slice(0, 400));
  const afterUpdate = await run('dfir_triage', { action: 'next' });
  assert.equal(afterUpdate.flow.next?.id, 'Q1', 'update pending 之后必须能再次选题组');
  // Put it back to blocked for the diagnostics/reopen part below.
  await run('dfir_answer', {
    questionId: 'Q1', answer: '', evidenceRefs: ['ev-1'], status: 'blocked',
    unblockCondition: '仍缺恢复密码', basis: '复核后该卷仍不可读，重新记为 blocked；已有 seed 观测',
  });

  // Read-only enumeration is the way to discover the unblock condition: it must
  // run without a lease. Anything that can produce evidence stays gated.
  const diag = await run('dfir_source', { action: 'query', evidenceRef: 'ev-1', command: 'ls', path: '/case/PC.E01' });
  assert.equal(diag.ok, true, JSON.stringify(diag));
  await assert.rejects(
    run('dfir_source', { action: 'query', evidenceRef: 'ev-1', command: 'copy', path: '/case/PC.E01', dest: join(dir, 'copy.bin') }),
    /No ready question|triage next/,
    '可产出证据的 copy 不得借诊断豁免绕过题组租约',
  );

  const reopened = await run('dfir_triage', { action: 'reopen', nodeId: 'Q1', reason: '分区表显示该卷在可读分区' });
  assert.equal(reopened.flow.reopened.nodeId, 'Q1');
  const after = await run('dfir_triage', { action: 'next' });
  assert.equal(after.flow.next?.id, 'Q1', 'reopen 后必须能再次领到该题组的动作');
  console.log('Blocked-node diagnosis/reopen gate OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}