process.env.DFIR_AUTO_EVOLVE ||= '0';
// P4 real-evidence regression: drive the tool layer against a real image.
//
//   $env:DFIR_MEM = 'C:\path\to\mem.raw'
//   node --import ./test/register-stub.mjs test/real-case.mjs
//
// Uses the identity defineTool stub, a temp case directory, and the real
// streaming hash. The evidence file is never modified.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';
import { skip } from './preconditions.mjs';

const evidence = process.env.DFIR_MEM;
if (!evidence) {
  // See memory-test.mjs: 'skip:' + exit 0 was counted as a PASS.
  skip('set DFIR_MEM to a real memory image to run this test');
}
await stat(evidence); // fail early with a clear path error

const registered = [];
const ctx = { tools: { guard() { return () => {}; },  register: (d) => registered.push(d) }, get: () => undefined };
registerTools(ctx);

const dir = await mkdtemp(join(tmpdir(), 'dfir-real-'));
// `dfir_report` triggers auto experience capture, which writes into the DSH
// wiki (`wikiRoot()`). Redirect it: an unisolated report test leaves case
// patterns in the live profile, and those then show up as real experience.
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const originalCwd = process.cwd();
process.chdir(dir);
try {
  const started = Date.now();
  const open = registered.find((d) => d.name === 'dfir_open');
  const opened = await open.execute(
    {
      caseName: 'real-memory-regression',
      scenario: 'competition',
      timezone: 'Asia/Shanghai',
      evidence: [{ path: evidence, kind: 'memory' }],
      questions: [
        { id: 'Q1', text: '镜像大小？' },
        { id: 'Q2', text: '待验证题' },
      ],
    },
    { agent: undefined, signal: undefined },
  );
  assert.equal(opened.evidence[0].sha256.length, 64);
  assert.equal(opened.evidence[0].size, 2147483648);
  console.log(`open: ${opened.caseDir} (${Date.now() - started} ms)`);

  const caseJson = JSON.parse(await readFile(join(opened.caseDir, 'case.json'), 'utf8'));
  assert.equal(caseJson.evidence[0].sha256, opened.evidence[0].sha256);

  const check = registered.find((d) => d.name === 'dfir_check');
  const before = await check.execute({}, { agent: undefined, signal: undefined });
  assert.ok(before.issues.some((i) => i.code === 'unanswered' && i.ref === 'Q1'));

  const answer = registered.find((d) => d.name === 'dfir_answer');
  const seeded = await seedObservation(caseDir, {
    evidenceRef: 'ev-1', tool: 'test:seed', locator: 'dfir_open size',
    text: 'size=2147483648',
  });
  await answer.execute(
    { questionId: 'Q1', answer: '2 GiB', basis: citableBasis(seeded, 'dfir_open size=2147483648'), evidenceRefs: ['ev-1'] },
    { agent: undefined, signal: undefined },
  );

  const after = await check.execute({}, { agent: undefined, signal: undefined });
  assert.ok(!after.issues.some((i) => i.code === 'unanswered' && i.ref === 'Q1'));
  assert.ok(after.issues.some((i) => i.code === 'unanswered' && i.ref === 'Q2'));
  assert.equal(after.tools.vol, true, 'vol must be on PATH');
  assert.equal(after.tools.ges.available, true, 'GoldenEyes must be detected');

  const report = registered.find((d) => d.name === 'dfir_report');
  const reported = await report.execute({}, { agent: undefined, signal: undefined });
  const markdown = await readFile(reported.path, 'utf8');
  assert.ok(markdown.includes(opened.evidence[0].sha256), 'report carries the SHA-256');
  assert.ok(markdown.includes('Q1'));

  console.log('real-case regression OK');
} finally {
  process.chdir(originalCwd);
  await rm(dir, { recursive: true, force: true });
}
