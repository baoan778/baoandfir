// Read-only smoke against a real local case metadata/artifacts copy.
//   DFIR_LOCAL_CASE="D:\\Cases\\competition-case\\cases\\..." node test/local-evidence-smoke.mjs
// The test never writes into the source case; all answers/checkpoints go to a temp copy.
import assert from 'node:assert/strict';
import { access, copyFile, mkdtemp, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';
import { skip } from './preconditions.mjs';

// The default points at one machine's Baidu-Netdisk folder name; it is only a
// convenience. What matters is that a missing case reports SKIP, not PASS.
const source = process.env.DFIR_LOCAL_CASE ||
  'D:\\Cases\\competition-case\\cases\\competition-case-智能门锁-20261024-095945';
try {
  await access(join(source, 'case.json'));
} catch {
  skip(`local evidence case not present (${source}); set DFIR_LOCAL_CASE to a real case dir`);
}

const tools = [];
registerTools({ tools: { guard() { return () => {}; }, register(d) { tools.push(d); return () => {}; } }, get() { return undefined; } }, { modelClass: 'unknown' });
const by = Object.fromEntries(tools.map((t) => [t.name, t]));
const dir = await mkdtemp(join(tmpdir(), 'dfir-local-'));
// One runtime: every dfir_open persists a binding. Without this the test
// writes into the live profile and leaves litter behind.
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
try {
  const caseDir = join(dir, 'case');
  await mkdir(caseDir);
  await copyFile(join(source, 'case.json'), join(caseDir, 'case.json'));
  // Lite v4 refuses to guess the case: a tool call without a bound session is
  // an error by design. Resume explicitly so the rest of the smoke runs against
  // the copied case instead of dying at the first call.
  await by.dfir_scope.execute({ action: 'resume', caseDir }, {});
  const listed = await by.dfir_triage.execute({ action: 'init', caseDir }, {});
  assert.ok(listed.items.length >= 10, `expected questions from real case, got ${listed.items.length}`);
  assert.ok(listed.items.every((x) => x.tdi >= 0 && x.tdi <= 1));
  const next = await by.dfir_triage.execute({ action: 'next', caseDir, includeHigh: true }, {});
  // Lite wraps the queue answer in `flow`; older callers saw `next`. Accept both
  // so the assertion tests the queue, not the envelope.
  const nextId = next.flow?.next?.id || next.next?.questionId;
  assert.ok(nextId, 'expected a next question');

  // A passing answer needs a real observation; this smoke deliberately does not
  // fabricate one. What it does pin down is the bar itself: an answer backed
  // only by case metadata must be refused, on a real case as on a fixture.
  // (The positive path — observation → citation → accepted claim — is covered by
  // claims-test on fixtures and by live-case-test against the real E01.)
  const caseJson = JSON.parse(await readFile(join(caseDir, 'case.json'), 'utf8'));
  const [q1, q2] = listed.items.map((x) => x.questionId);
  assert.ok(caseJson.evidence?.length > 0, 'the copied case must carry the real evidence registration');
  await assert.rejects(() => by.dfir_answer.execute({
    questionId: q1,
    answer: 'smoke',
    basis: `${caseJson.evidence[0].path} 仅登记信息，未读取`,
    confidence: 'medium',
    caseDir,
  }, {}), /evidenceRefs|证据优先门禁/);
  await assert.rejects(() => by.dfir_answer.execute({
    questionId: q2,
    answer: 'guess',
    basis: 'looks like A',
    caseDir,
  }, {}), /evidenceRefs|证据优先门禁/);

  const checkpoint = await by.dfir_checkpoint.execute({ action: 'save', label: 'local-smoke', summary: 'read-only case metadata', caseDir }, {});
  assert.ok(checkpoint.checkpoint?.id);

  // Media planning stays inside the bound case: the runtime refuses paths
  // outside the evidence/case scope, and `source/artifacts` is outside it.
  const artifacts = join(caseDir, 'artifacts');
  await mkdir(artifacts, { recursive: true });
  // `dfir_media` is gated on an inspected source; without GES the inspect call
  // reports offline, but it still has to run first.
  const evidenceRef = listed.items[0]?.evidenceRefs?.[0] || caseJson.evidence?.[0]?.id || 'ev-1';
  await by.dfir_source.execute({ action: 'inspect', evidenceRef }, {});
  const media = await by.dfir_media.execute({ action: 'plan', path: artifacts, caseDir }, {});
  assert.equal(typeof media.plan?.images, 'number');

  const check = await by.dfir_check.execute({ caseDir }, {});
  assert.ok(Array.isArray(check.issues));
  console.log(`local evidence smoke OK: ${listed.items.length} questions, media images=${media.plan.images}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
