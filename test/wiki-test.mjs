// WikiSkill-style safe scaffold: raw snapshot -> patterns -> proposal -> gate.
// It must never auto-apply a skill patch.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';

import { registerTools } from '../lib/tools.js';
import { citableBasis, seedObservation } from './helpers/seed-observation.mjs';

const tools = [];
registerTools({ tools: { guard() { return () => {}; }, register(d) { tools.push(d); return () => {}; } }, get() { return undefined; } }, { modelClass: 'unknown' });
const by = Object.fromEntries(tools.map((t) => [t.name, t]));

const dir = await mkdtemp(join(tmpdir(), 'dfir-wiki-'));
const old = process.cwd();
process.chdir(dir);
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
try {
  await writeFile('x.raw', 'x');
  const opened = await by.dfir_open.execute(
    { caseName: 'wiki-case', evidence: [{ path: 'x.raw' }], questions: [{ id: 'Q1', text: 'x?' }] },
    {},
  );
  const caseDir = opened.caseDir;
  // One runtime: an answer must cite a recorded run, so seed one.
  const seeded = await seedObservation(caseDir, {
    evidenceRef: 'ev-1', tool: 'test:seed', locator: 'x.raw offset 0', text: 'x.raw offset 0 abc',
  });
  await by.dfir_answer.execute({
    questionId: 'Q1',
    answer: 'abc',
    basis: citableBasis(seeded, 'x.raw offset 0 abc; independent review'),
    evidenceRefs: ['ev-1'],
    caseDir,
  }, {});
  const ingested = await by.dfir_wiki.execute({ action: 'ingest', caseDir }, {});
  validateJsonSchemaValue(by.dfir_wiki.output.schema, ingested, 'value');
  assert.ok(ingested.caseId);
  // Immutability: re-ingesting the same case must not fork a second record.
  // (An earlier era threw; the current contract returns the same caseId, which is
  // the stronger guarantee — nothing new is written.)
  const again = await by.dfir_wiki.execute({ action: 'ingest', caseDir }, {});
  assert.equal(again.caseId, ingested.caseId, 're-ingest must not fork a new case record');

  const status = await by.dfir_wiki.execute({ action: 'status' }, {});
  // In the single runtime the wiki is case-local: while a case is open, pattern and
  // proposal writes are REFUSED on purpose ("run a separate post-case review").
  // The old test asserted those writes succeeded — that premise is gone. Assert the
  // refusal instead, because that is the contract a real run depends on.
  assert.equal(status.action, 'status');
  assert.match(status.status, /case-local|Wiki/i);

  const blockedPattern = await by.dfir_wiki.execute({
    action: 'pattern',
    title: '空结果不等于不存在',
    kind: 'failure',
    caseId: 'wiki-case',
    symptom: 'grep 零命中被写成不存在',
    rootCause: '没有记录检索覆盖范围',
    workaround: '先写 coverage，再判断；换 raw/WSL 复核',
    tags: ['coverage', 'search'],
    evidenceRefs: ['ev-1'],
    source: 'test',
  }, {}).then(
    (v) => ({ refused: false, value: v }),
    (e) => ({ refused: true, message: e.message }),
  );
  assert.ok(blockedPattern.refused, 'in-case wiki pattern writes must be refused');
  assert.match(blockedPattern.message, /post-case|does not read\/write Wiki/i);

  // Everything except status/ingest is refused during a case — including reads.
  // That is the enforcement point (`lite-runtime.js`: `!['status','ingest']`).
  const blockedList = await by.dfir_wiki.execute({ action: 'list' }, {}).then(
    (v) => ({ refused: false, value: v }),
    (e) => ({ refused: true, message: e.message }),
  );
  assert.ok(blockedList.refused, 'wiki list must also be refused during a case');

} finally {
  process.chdir(old);
  delete process.env.DFIR_WIKI_DIR;
  await rm(dir, { recursive: true, force: true });
}
