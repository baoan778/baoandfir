// Submission-gate regression: no answer reaches the platform without a local
// answer, independent Checker pass, ready WP, exact format, and attempt budget.
//
// Run: node test/gate-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';

// ONE runtime now: there is no `mode`. The submission gate must hold on the
// single surface, so this test uses the same registration the preset uses.
// `guard` is part of the official tool API and the runtime refuses to run
// without it (loudly, by design) — the stub provides it.
const tools = [];
registerTools(
  {
    tools: {
      guard() { return () => {}; },
      register(d) { tools.push(d); return () => {}; },
    },
    get() { return undefined; },
  },
  { modelClass: 'unknown' },
);
const by = Object.fromEntries(tools.map((t) => [t.name, t]));

const dir = await mkdtemp(join(tmpdir(), 'dfir-gate-'));
// The single runtime always binds a Lite session, and `dfir_open` persists one
// binding per case. Without a redirect this test writes into the live profile
// (<DSH_HOME>/profiles/<p>/data/dfir-lite-bindings) and leaves it there — the
// exact litter 0.15.2 had to clean out by hand. Redirect before any tool runs.
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
process.env.DFIR_AUTO_EVOLVE = '0';
const old = process.cwd();
process.chdir(dir);
try {
  await writeFile('disk.raw', 'forensic data');
  const opened = await by.dfir_open.execute(
    { caseName: 'gate', evidence: [{ path: 'disk.raw' }], questions: [{ id: 'Q1', text: '版本？' }] },
    {},
  );
  const caseDir = opened.caseDir;

  // The single runtime requires the answer to cite a recorded observation: that
  // IS the point of the provenance gate (an answer with no run behind it is a
  // guess). Seed the same record a real GES/WSL run would have written, then quote
  // its digest in the basis.
  const seeded = await seedObservation(caseDir, {
    evidenceRef: 'ev-1',
    tool: 'test:seed',
    locator: 'Q1',
    text: 'CurrentBuildNumber=7601 buildlab=7601',
  });
  const basis = citableBasis(seeded, 'SOFTWARE hive CurrentBuildNumber=7601; buildlab=7601');
  await by.dfir_answer.execute({
    questionId: 'Q1',
    answer: '7601.0',
    basis,
    evidenceRefs: ['ev-1'],
    answerFormat: 'short exact',
    submitValue: '7601.0',
    method: 'wsl',
    caseDir,
  }, {});

  const before = await by.dfir_submission.execute({ action: 'precheck', questionId: 'Q1', caseDir }, {});
  assert.equal(before.allowed, false, 'precheck must fail before Checker pass');
  assert.ok(before.reasons.some((r) => r.includes('Checker')));

  await by.dfir_verify.execute({
    questionId: 'Q1',
    verdict: 'pass',
    basis: 'independent wsl read of SOFTWARE CurrentBuildNumber',
    method: 'wsl-mount',
    crossChecks: ['CurrentBuild', 'CurrentBuildNumber'],
    caseDir,
  }, {});
  const noWp = await by.dfir_submission.execute({ action: 'precheck', questionId: 'Q1', caseDir }, {});
  assert.equal(noWp.allowed, false, 'precheck must fail before ready WP');
  assert.ok(noWp.reasons.some((r) => r.includes('WP')));

  const wp = await by.dfir_writeup.execute({
    action: 'save',
    questionId: 'Q1',
    content: '答案是 7601.0。SOFTWARE hive 的 CurrentBuildNumber=7601，BuildLabEx 给出 7601.24384；独立 wsl-mount 复核一致。本段用于验证 WP 长度、逐字答案和 Checker 门禁，超过一百个字符，不包含真实敏感数据。',
    submitValue: '7601.0',
    answerFormat: 'short exact',
    caseDir,
  }, {});
  assert.equal(wp.status, 'ready');

  const allowed = await by.dfir_submission.execute({ action: 'precheck', questionId: 'Q1', caseDir }, {});
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.submitValue, '7601.0');

  const wrong1 = await by.dfir_submission.execute({ action: 'record', questionId: 'Q1', result: 'wrong', submitValue: '7601.0', caseDir }, {});
  assert.equal(wrong1.next, 'new-evidence-required');

  const blockedByWrong = await by.dfir_submission.execute({ action: 'precheck', questionId: 'Q1', caseDir }, {});
  assert.equal(blockedByWrong.allowed, false);
  assert.ok(blockedByWrong.reasons.some((r) => r.includes('newEvidence')));

  const retry = await by.dfir_submission.execute({
    action: 'precheck',
    questionId: 'Q1',
    caseDir,
    newEvidence: 'bootkit log shows 7601.24384; fresh EVTX install event',
    formatRechecked: true,
  }, {});
  assert.equal(retry.allowed, true);

  const wrong2 = await by.dfir_submission.execute({ action: 'record', questionId: 'Q1', result: 'wrong', submitValue: '7601.0', caseDir }, {});
  assert.equal(wrong2.next, 'park');
  assert.equal(wrong2.attempts.wrong, 2);

  const parked = await by.dfir_submission.execute({ action: 'precheck', questionId: 'Q1', caseDir, newEvidence: 'more', formatRechecked: true }, {});
  assert.equal(parked.allowed, false);
  assert.ok(parked.reasons.some((r) => r.includes('park')));

  const list = await by.dfir_submission.execute({ action: 'list', caseDir }, {});
  assert.equal(list.records.length, 2);
  console.log('submission gate tests OK');
} finally {
  process.chdir(old);
  await rm(dir, { recursive: true, force: true });
}
