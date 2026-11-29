/**
 * case-brief-test.mjs — the brief must summarize a case without inventing
 * state, and `--write` must preserve user text outside its marked block.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readAnswers, readCase, readMounts, readNotes } from '../lib/case-store.js';
import { BRIEF_END, BRIEF_START, buildBrief, mergeBrief, renderBrief, timeRange } from '../tools/case-brief.mjs';

let passed = 0;
function ok(name, fn) {
  try { fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}: ${error.message}`); throw error; }
}

const dir = await mkdtemp(join(tmpdir(), 'dfir-brief-'));
try {
  await writeFile(join(dir, 'case.json'), JSON.stringify({
    caseId: 'c1', caseName: '测试案', scenario: 'contest', caseDir: dir, timezone: 'UTC+8',
    evidence: [{ id: 'ev-1', kind: 'disk', size: 1024, sha256: 'a'.repeat(64), path: 'E:/x.E01' }],
    questions: [{ id: 'Q1' }, { id: 'Q2' }, { id: 'Q3' }],
  }), 'utf8');
  await writeFile(join(dir, 'answers.jsonl'), [
    JSON.stringify({ questionId: 'Q1', answer: '12', status: 'answered', confidence: 'high', basis: 'registry' }),
    JSON.stringify({ questionId: 'Q2', answer: '无法读取', status: 'blocked', unblockCondition: '补 BitLocker 恢复密钥' }),
  ].join('\n'), 'utf8');
  await writeFile(join(dir, 'notes.jsonl'), [
    JSON.stringify({ kind: 'timeline', occurredAt: '2026-05-28T01:00:00Z', text: '登录' }),
    JSON.stringify({ kind: 'timeline', occurredAt: '2026-05-28T03:00:00Z', text: '外传' }),
  ].join('\n'), 'utf8');
  await writeFile(join(dir, 'mounts.json'), JSON.stringify([{ mountPoint: '/mnt/x', imagePath: 'E:/x.E01' }]), 'utf8');

  const caseObj = await readCase(dir);
  const answers = await readAnswers(dir);
  const notes = await readNotes(dir);
  const mounts = await readMounts(dir);
  const brief = buildBrief({ caseObj, answers, notes, mounts, generatedAt: '2026-11-28T00:00:00Z' });

  ok('counts: answered/blocked/unanswered are separate', () => {
    assert.equal(brief.questions, 3);
    assert.equal(brief.answered, 1);
    assert.equal(brief.blocked, 1);
    assert.equal(brief.unanswered, 1, 'Q3 has no answer row');
  });

  ok('blocked rows carry the unblock condition', () => {
    assert.equal(brief.blockedRows.length, 1);
    assert.match(brief.blockedRows[0].unblockCondition, /BitLocker/);
  });

  ok('time range comes only from timeline notes', () => {
    assert.deepEqual(timeRange(notes), { from: '2026-05-28T01:00:00.000Z', to: '2026-05-28T03:00:00.000Z', count: 2 });
    assert.equal(brief.timeline.count, 2);
  });

  ok('evidence table has id, kind, size and a short hash', () => {
    const md = renderBrief(brief);
    assert.match(md, /\| ev-1 \| disk \| 1.0 KB \| aaaaaaaaaaaa \| E:\/x\.E01 \|/);
  });

  ok('render marks blocked, missing unblock and the next step', () => {
    const md = renderBrief(brief);
    assert.match(md, /阻塞（需要什么才能解锁）/);
    assert.match(md, /Q2：无法读取；解锁条件：补 BitLocker 恢复密钥/);
    assert.match(md, /还有 1 题未答/);
    assert.match(md, /本简报是索引，不是证据/);
    assert.ok(md.startsWith(BRIEF_START) && md.trimEnd().endsWith(BRIEF_END));
  });

  ok('missing unblockCondition is called out, not hidden', () => {
    const without = buildBrief({
      caseObj: caseObj, answers: new Map([['Q2', { questionId: 'Q2', answer: 'x', status: 'blocked', unblockCondition: '' }]]),
      notes: [], mounts: [],
    });
    assert.match(renderBrief(without), /缺 unblockCondition/);
    assert.match(renderBrief(without), /有 blocked 题没写 unblockCondition/);
  });

  ok('mergeBrief prepends into an empty file', () => {
    const merged = mergeBrief('', renderBrief(brief));
    assert.ok(merged.startsWith(BRIEF_START));
  });

  ok('mergeBrief preserves user text and is idempotent', () => {
    const existing = '# 用户自己的规则\n\nkeep me\n';
    const block = renderBrief(brief);
    const once = mergeBrief(existing, block);
    assert.match(once, /keep me/);
    assert.match(once, /案件简报/);
    const twice = mergeBrief(once, block);
    assert.equal(twice, once, 're-merging the same brief must not duplicate');
  });

  ok('mergeBrief replaces only its own old block', () => {
    const oldBlock = `${BRIEF_START}\n# 旧简报\n${BRIEF_END}`;
    const existing = `head\n\n${oldBlock}\n\ntail stays\n`;
    const merged = mergeBrief(existing, renderBrief(brief));
    assert.match(merged, /head/);
    assert.match(merged, /tail stays/);
    assert.doesNotMatch(merged, /旧简报/);
  });

  console.log(`\ncase-brief: ${passed} checks OK`);
} finally {
  await rm(dir, { recursive: true, force: true });
}