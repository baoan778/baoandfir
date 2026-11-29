process.env.DFIR_AUTO_EVOLVE ||= '0';
// Smoke test for the pure layer: no DSH process, no network.
//   node test/smoke.mjs
//
// Covers: streaming hash, case creation/readback, append-only answers/notes,
// deterministic self-check (unanswered / missing basis / unknown ref / timeline
// time / hash drift), and report rendering.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  appendAnswer,
  appendNote,
  createCase,
  hashFile,
  readAnswers,
  readCase,
  readNotes,
  slug,
} from '../lib/case-store.js';
import { inspectCase } from '../lib/check.js';
import { gesAvailability } from '../lib/ges.js';
import { BAOANDFIR_PROTOCOL } from '../lib/protocol.js';
import { renderReport } from '../lib/report.js';

const root = await mkdtemp(join(tmpdir(), 'dfir-smoke-'));
try {
  const evidence = join(root, 'mem.raw');
  await writeFile(evidence, 'hello forensics');
  const expected = createHash('sha256').update('hello forensics').digest('hex');
  assert.equal(await hashFile(evidence), expected, 'streaming sha256 must match');

  const caseObj = await createCase({
    baseDir: root,
    caseName: '测试案件 2026',
    evidence: [{ path: evidence }],
    questions: [
      { id: 'Q1', text: '系统版本？' },
      { id: 'Q2', text: '攻击时间？' },
      { id: 'Q3', text: '加密卷密码？' },
    ],
  });
  assert.equal(caseObj.evidence[0].sha256, expected);
  assert.equal(caseObj.evidence[0].kind, 'memory');
  const loaded = await readCase(caseObj.caseDir);
  assert.equal(loaded.caseId, caseObj.caseId);

  // last answer per question wins
  await appendAnswer(caseObj.caseDir, {
    questionId: 'Q1',
    answer: 'Win11 23H2',
    basis: 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\CurrentBuild=22631',
    evidenceRefs: ['ev-1'],
    status: 'answered',
  });
  await appendAnswer(caseObj.caseDir, {
    questionId: 'Q1',
    answer: 'Win11 23H2 (updated)',
    basis: 'same key, re-read',
    evidenceRefs: ['ev-1'],
    status: 'answered',
  });
  await appendAnswer(caseObj.caseDir, {
    questionId: 'Q2',
    answer: '',
    basis: '',
    status: 'partial',
  });
  await appendAnswer(caseObj.caseDir, {
    questionId: 'Q3',
    answer: '',
    basis: 'BitLocker 缺恢复密码，枚举与尝试已记录',
    evidenceRefs: ['ev-1'],
    status: 'blocked',
    unblockCondition: '拿到 48 位恢复密码或 .bek',
  });
  await appendAnswer(caseObj.caseDir, {
    questionId: 'Q9',
    answer: 'x',
    basis: 'y',
    evidenceRefs: ['ev-9', 'Goldeneyes://C2026/123#4'],
    status: 'answered',
  });

  await appendNote(caseObj.caseDir, { kind: 'timeline', text: '上传 webshell' });
  await appendNote(caseObj.caseDir, {
    kind: 'timeline',
    text: '登录',
    occurredAt: '2026-05-28T09:00:00+08:00',
    source: 'auth.log:12',
  });

  const answers = await readAnswers(caseObj.caseDir);
  assert.equal(answers.get('Q1').answer, 'Win11 23H2 (updated)');
  assert.equal((await readNotes(caseObj.caseDir)).length, 2);

  const report = await inspectCase(caseObj.caseDir);
  const codes = new Set(report.issues.map((i) => i.code));
  assert.ok(codes.has('missing-basis'), 'Q2 answer without basis must be flagged');
  assert.ok(codes.has('unknown-question'), 'Q9 is not in the declared question list');
  assert.ok(codes.has('unknown-evidence-ref'), 'ev-9 does not exist');
  assert.ok(codes.has('timeline-missing-time'), 'timeline note without occurredAt');
  assert.equal(report.counts.answered, 2, 'only declared questions count toward progress');
  assert.equal(report.counts.blocked, 1, 'blocked answers are counted separately, never as answered');
  assert.equal(report.counts.questions, 3);
  assert.ok(codes.has('blocked'), 'blocked answers stay visible as an issue');
  assert.equal(answers.size, 4, 'Q1/Q2/Q3 plus the stray Q9 all live in the answer store');
  assert.ok(
    !report.issues.some((i) => i.code === 'unknown-evidence-ref' && i.message.includes('Goldeneyes')),
    'Goldeneyes:// refs must be accepted',
  );

  const notes = await readNotes(caseObj.caseDir);
  const md = renderReport({ caseObj: loaded, answers, notes });
  assert.ok(md.includes('## 3. 问题与答案'));
  assert.ok(md.includes('Win11 23H2 (updated)'));

  // opt-in rehash catches drift
  await appendFile(evidence, 'x');
  const drifted = await inspectCase(caseObj.caseDir, { rehash: true });
  assert.ok(drifted.issues.some((i) => i.code === 'hash-drift'), 'changed evidence must be detected');

  assert.ok(BAOANDFIR_PROTOCOL.includes('火眼'));
  assert.equal(slug('2026 美亚杯 个人赛'), '2026-美亚杯-个人赛');

  console.log('smoke: case-store / check / report OK');
  const ges = gesAvailability();
  console.log(
    'smoke: ges',
    ges.available ? `available at ${ges.home}` : `unavailable (${ges.reason})`,
  );
  console.log('ALL OK');
} finally {
  await rm(root, { recursive: true, force: true });
}
