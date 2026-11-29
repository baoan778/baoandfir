// Evidence-first claim gate: no unsupported Lite answer, blocked answers exempt.
//   node test/claims-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendClaim, claimSummary, evaluateClaim, readClaims } from '../lib/claims.js';

assert.equal(evaluateClaim({ basis: 'C:/case/disk.raw offset 0x10 => needle', evidenceRefs: ['ev-1'] }).ok, true);
assert.equal(evaluateClaim({ basis: 'MFT 记录 42 的文件名 = invoice.pdf，偏移 0x400', evidenceRefs: [] }).ok, true);
assert.equal(evaluateClaim({ basis: 'looks like A', evidenceRefs: [] }).ok, false);
assert.equal(evaluateClaim({ basis: 'short', evidenceRefs: [] }).ok, false);
assert.equal(evaluateClaim({ status: 'blocked', basis: 'not available', evidenceRefs: [] }).ok, true);
assert.equal(evaluateClaim({ status: 'not_determinable', basis: '', evidenceRefs: [] }).ok, true);

const dir = await mkdtemp(join(tmpdir(), 'dfir-claims-'));
try {
  await appendClaim(dir, { questionId: 'Q1', answer: 'needle', basis: 'disk.raw offset 0x10', evidenceRefs: ['ev-1'] });
  await appendClaim(dir, { questionId: 'Q1', answer: 'needle2', basis: 'disk.raw offset 0x20', evidenceRefs: ['ev-1'] });
  await appendClaim(dir, { questionId: 'Q2', status: 'blocked', inference: true });
  const claims = await readClaims(dir);
  assert.equal(claims.length, 3);
  assert.equal(claims[0].questionId, 'Q1');
  const summary = await claimSummary(dir);
  assert.equal(summary.total, 3);
  assert.equal(summary.questions, 2);
  assert.equal(summary.inference, 1);
  assert.equal(summary.evidenceRefs, 1);
  console.log('claim evidence gate + summary OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
