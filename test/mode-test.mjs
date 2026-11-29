// Delivery is chosen per conversation: no preset-level workMode gates.
// Both Pro and Lite expose writeup + submission; the agent decides when to use
// them. This test also keeps the post-report auto experience capture covered.
process.env.DFIR_AUTO_EVOLVE = '1';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';

// ONE preset, two model classes. `modelClass` moves the text budget AND the
// visible tool surface (local = core 13, online/unknown = full 27); delivery
// shape is still chosen per conversation, never gated by a preset mode.
function toolsFor(modelClass) {
  const list = [];
  registerTools(
    { tools: { guard() { return () => {}; }, register(d) { list.push(d); return () => {}; } }, get() { return undefined; } },
    { modelClass },
  );
  return Object.fromEntries(list.map((t) => [t.name, t]));
}

const dir = await mkdtemp(join(tmpdir(), 'dfir-mode-'));
// Session bindings must not land in the live profile: `dfir_open` persists one
// per case, so an unisolated test writes test litter into
// <DSH_HOME>/profiles/<profile>/data/dfir-lite-bindings and leaves it there
// forever. 145 such files had accumulated in the real desktop profile before
// this line existed.
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const old = process.cwd();
process.chdir(dir);
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
try {
  await writeFile('x.raw', 'x');
  const onlineTools = toolsFor('online');
  assert.ok(onlineTools.dfir_writeup, 'online must expose writeup');
  assert.ok(onlineTools.dfir_submission, 'online must expose submission');

  const opened = await onlineTools.dfir_open.execute(
    { caseName: 'auto-delivery-case', evidence: [{ path: 'x.raw' }], questions: [{ id: 'Q1', text: 'x?' }] },
    {},
  );
  const caseDir = opened.caseDir;
  const seeded = await seedObservation(caseDir, {
    evidenceRef: 'ev-1', tool: 'test:seed', locator: 'x.raw offset 0', text: 'x.raw offset 0 abc',
  });
  await onlineTools.dfir_answer.execute({
    questionId: 'Q1', answer: 'abc', evidenceRefs: ['ev-1'],
    basis: citableBasis(seeded, 'x.raw offset 0 abc'), caseDir,
  }, {});

  // No preset gate: calling writeup in a daily-looking case is allowed.
  const wp = await onlineTools.dfir_writeup.execute({
    action: 'save',
    questionId: 'Q1',
    content: '答案是 abc。x.raw offset 0 读出 abc；本段超过一百个字符用于验证按对话交付时 WP 工具始终可用，不包含真实敏感数据。补充说明：默认日常不需要 WP，但用户要求时可以生成。',
    submitValue: 'abc',
    answerFormat: 'short exact',
    caseDir,
  }, {});
  assert.ok(['draft', 'ready'].includes(wp.status), JSON.stringify(wp));

  // No arena gate: precheck is callable, but still blocks without Checker/WP
  // state rather than throwing a mode error.
  const pre = await onlineTools.dfir_submission.execute({ action: 'precheck', questionId: 'Q1', caseDir }, {});
  assert.equal(typeof pre.allowed, 'boolean');
  assert.equal(pre.allowed, false, 'precheck must still block missing Checker pass');

  // The local class exposes the core surface only (context is the constraint),
  // while `online`/`unknown` keep the full 27. Delivery tools are still in the
  // code; they are simply not put in front of a small model by default.
  const localTools = toolsFor('local');
  assert.ok(localTools.dfir_answer, 'local exposes the answer spine');
  assert.ok(localTools.dfir_open, 'local exposes open');
  assert.ok(!localTools.dfir_writeup, 'local hides writeup by default');
  assert.ok(!localTools.dfir_submission, 'local hides submission by default');
  assert.ok(!localTools.dfir_pcap, 'local hides the niche analysis tools');

  // Escape hatch: a user who really wants the full surface on a local model.
  process.env.DFIR_FULL_TOOLSET = '1';
  const forced = toolsFor('local');
  assert.ok(forced.dfir_writeup, 'DFIR_FULL_TOOLSET=1 must restore the full surface');
  assert.ok(forced.dfir_pcap, 'DFIR_FULL_TOOLSET=1 restores niche tools');
  delete process.env.DFIR_FULL_TOOLSET;

  const report = await onlineTools.dfir_report.execute({ caseDir }, {});
  assert.ok(report.evolution);
  assert.equal(report.workMode, 'auto');
  assert.ok(report.evolution.ingested !== undefined);
  assert.ok(report.path.endsWith('report.md'));
  console.log('per-conversation delivery + auto-evolve test OK');
} finally {
  process.chdir(old);
  delete process.env.DFIR_WIKI_DIR;
  await rm(dir, { recursive: true, force: true });
}
