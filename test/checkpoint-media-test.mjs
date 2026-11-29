// Checkpoint + media indexing/plan: bounded external memory and OCR cost gate.
//   node test/checkpoint-media-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCase } from '../lib/case-store.js';
import { saveCheckpoint, listCheckpoints, loadCheckpoint } from '../lib/checkpoint-v4.js';
import { indexMedia, planMedia } from '../lib/media.js';

const dir = await mkdtemp(join(tmpdir(), 'dfir-checkpoint-'));
try {
  await writeFile(join(dir, 'disk.raw'), 'disk');
  const caseObj = await createCase({
    baseDir: dir,
    caseName: 'checkpoint test',
    evidence: [{ path: join(dir, 'disk.raw') }],
    questions: [{ id: 'Q1', text: '系统版本？' }],
  });
  const saved = await saveCheckpoint(caseObj.caseDir, { label: 'phase-1', summary: 'initial evidence reviewed' });
  assert.ok(saved.id);
  assert.equal(saved.questions, 1);
  const list = await listCheckpoints(caseObj.caseDir);
  assert.equal(list.length, 1);
  const loaded = await loadCheckpoint(caseObj.caseDir, saved.id);
  assert.equal(loaded.id, saved.id);
  assert.ok(loaded.summary.includes('initial'));

  const images = join(dir, 'images');
  await mkdir(images);
  for (let i = 0; i < 21; i++) await writeFile(join(images, `img-${i}.jpg`), 'fake');
  const index = await indexMedia(images);
  assert.equal(index.total, 21);
  const plan = planMedia(index, { threshold: 20 });
  assert.equal(plan.images, 21);
  assert.equal(plan.askUser, true);
  assert.equal(plan.calls, 2);
  const low = planMedia(index, { threshold: 50 });
  assert.equal(low.askUser, false);
  console.log('checkpoint + media plan OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
