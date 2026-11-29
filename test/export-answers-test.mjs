/**
 * export-answers-test.mjs — CSV must open cleanly in Excel (BOM + CRLF) and
 * must not lose or merge rows when answers contain commas, quotes or newlines.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ANSWER_COLUMNS, collectAnswerRows, collectTimelineRows, csvEscape, toCsv } from '../tools/export-answers.mjs';

let passed = 0;
function ok(name, fn) {
  try { fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}: ${error.message}`); throw error; }
}

ok('plain values stay unquoted', () => {
  assert.equal(csvEscape('Q1'), 'Q1');
  assert.equal(csvEscape(12), '12');
  assert.equal(csvEscape(null), '');
});

ok('commas, quotes and newlines are quoted and escaped', () => {
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
  assert.equal(csvEscape('line1\nline2'), '"line1\nline2"');
});

ok('CSV starts with a BOM and uses CRLF', () => {
  const csv = toCsv(['a', 'b'], [{ a: '1', b: '2' }]);
  assert.ok(csv.startsWith('\uFEFF'), 'BOM for Excel');
  assert.ok(csv.includes('\r\n'));
  assert.equal(csv, '\uFEFFa,b\r\n1,2\r\n');
});

const dir = await mkdtemp(join(tmpdir(), 'dfir-csv-'));
try {
  await writeFile(join(dir, 'case.json'), JSON.stringify({
    caseId: 'c1', caseName: 't', caseDir: dir,
    evidence: [], questions: [{ id: 'Q2' }, { id: 'Q1' }, { id: 'Q3' }],
  }), 'utf8');
  await writeFile(join(dir, 'answers.jsonl'), [
    JSON.stringify({ questionId: 'Q2', answer: 'B', status: 'answered', confidence: 'high', evidenceRefs: ['ev-1', 'ev-2'], at: '2026-01-02T00:00:00Z' }),
    JSON.stringify({ questionId: 'Q1', answer: 'say "hi", then\nnext line', status: 'partial', confidence: 'low', basis: 'a,b', at: '2026-01-01T00:00:00Z', inference: true }),
    JSON.stringify({ questionId: 'Q3', answer: '', status: 'blocked', unblockCondition: 'need key' }),
  ].join('\n'), 'utf8');
  await writeFile(join(dir, 'notes.jsonl'), [
    JSON.stringify({ kind: 'timeline', occurredAt: '2026-05-28T01:00:00Z', text: '登录', source: 'auth.log' }),
    JSON.stringify({ kind: 'clue', text: 'not a timeline' }),
  ].join('\n'), 'utf8');

  const rows = await collectAnswerRows(dir);
  ok('rows sorted by question order', () => {
    assert.deepEqual(rows.map((row) => row.questionId), ['Q2', 'Q1', 'Q3']);
  });
  ok('robust fields: refs joined, inference normalised, blocked kept', () => {
    const q2 = rows.find((row) => row.questionId === 'Q2');
    const q1 = rows.find((row) => row.questionId === 'Q1');
    const q3 = rows.find((row) => row.questionId === 'Q3');
    assert.equal(q2.evidenceRefs, 'ev-1;ev-2');
    assert.equal(q1.inference, 'true');
    assert.equal(q1.status, 'partial');
    assert.equal(q3.status, 'blocked');
    assert.equal(q3.unblockCondition, 'need key', 'a blocked row must stay visible in the CSV');
  });
  ok('multiline/quote answer survives a CSV round-trip', () => {
    const csv = toCsv(ANSWER_COLUMNS, rows);
    assert.ok(csv.includes('"say ""hi"", then\nnext line"'));
  });
  const timeline = await collectTimelineRows(dir);
  ok('timeline export only includes timeline notes', () => {
    assert.equal(timeline.length, 1);
    assert.equal(timeline[0].event, '登录');
    assert.equal(timeline[0].source, 'auth.log');
  });

  console.log(`\nexport-answers: ${passed} checks OK`);
} finally {
  await rm(dir, { recursive: true, force: true });
}