import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';

const tools = [];
// Single runtime: `mode` is gone. This file keeps its Lite-era assertions because
// the runtime it exercised IS the runtime the one preset now uses.
registerTools({ tools: { guard() { return () => {}; }, register(d) { tools.push(d); return () => {}; } }, get() { return undefined; } }, { modelClass: 'unknown', liteOptions:{flowOptions:{enforceLeases:false}} });
const by = Object.fromEntries(tools.map((t) => [t.name, t]));
const dir = await mkdtemp(join(tmpdir(), 'dfir-gate-lite-'));
// Session bindings must not land in the live profile: `dfir_open` persists one
// per case, so an unisolated test writes test litter into
// <DSH_HOME>/profiles/<profile>/data/dfir-lite-bindings and leaves it there
// forever. 145 such files had accumulated in the real desktop profile before
// this line existed.
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const old = process.cwd();
process.chdir(dir);
try {
  await writeFile('x.raw', 'x');
  const opened = await by.dfir_open.execute(
    { caseName: 'lite-gate', evidence: [{ path: 'x.raw' }], questions: [{ id: 'Q1', text: 'x?' }] },
    {},
  );
  const caseDir = opened.caseDir;
  // The answer gate demands a recorded tool run; seed the same row a real
  // dfir_source/dfir_tools run would have left behind.
  const seed = await seedObservation(caseDir, { evidenceRef: 'ev-1', locator: 'x.raw offset 0', text: 'x.raw@0 => abc' });
  await by.dfir_answer.execute({
    questionId: 'Q1',
    answer: 'abc',
    basis: citableBasis(seed, 'x.raw offset 0 abc; manual review'),
    evidenceRefs: ['ev-1'],
    answerFormat: 'short exact',
    submitValue: 'abc',
    caseDir,
  }, {});
  await by.dfir_verify.execute({
    questionId: 'Q1',
    verdict: 'pass',
    basis: 'manual review of x.raw offset 0',
    selfCheck: true,
    caseDir,
  }, {});
  const wp = await by.dfir_writeup.execute({
    action: 'save',
    questionId: 'Q1',
    content: '答案是 abc。x.raw offset 0 读出 abc；Lite 人工复核记录在 verifications.jsonl，本段超过一百个字符用于满足 WP 最小长度并验证 Lite 门禁。补充一段额外说明，确保 WP 正文长度确实超过平台要求的一百个字符，同时不包含真实敏感数据。',
    submitValue: 'abc',
    answerFormat: 'short exact',
    caseDir,
  }, {});
  assert.equal(wp.status, 'ready', JSON.stringify(wp));
  const pre = await by.dfir_submission.execute({ action: 'precheck', questionId: 'Q1', caseDir }, {});
  assert.equal(pre.allowed, true, JSON.stringify(pre.reasons));
  console.log('Lite submission gate OK');
} finally {
  process.chdir(old);
  await rm(dir, { recursive: true, force: true });
}
