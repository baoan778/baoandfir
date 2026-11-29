// Memory tool smoke test against the real 2 GB image.
//   $env:DFIR_MEM = 'C:\...\mem.raw'
//   node test/memory-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { probeVol, runVol, saveVolArtifact, summarizeVol } from '../lib/memory.js';
import { skip } from './preconditions.mjs';

const image = process.env.DFIR_MEM;
if (!image) {
  // Upper-case SKIP via the helper, not 'skip:' + exit 0: the runner keeps
  // PASS and SKIP separate precisely so an unrun test is never counted as
  // coverage. A lowercase line made this file a PASS that asserted nothing.
  skip('set DFIR_MEM to a real memory image');
}

const vol = await probeVol();
assert.equal(vol.available, true, vol.reason);

const info = await runVol(image, 'info', { timeoutMs: 300000 });
assert.equal(info.ok, true, info.error);
const infoSummary = summarizeVol('info', info.stdout);
assert.ok(infoSummary.summary.includes('NtSystemRoot'), infoSummary.summary);

const ps = await runVol(image, 'pslist', { timeoutMs: 300000 });
assert.equal(ps.ok, true, ps.error);
const psSummary = summarizeVol('pslist', ps.stdout);
assert.ok(psSummary.lines > 20, `pslist rows: ${psSummary.lines}`);

const dir = await mkdtemp(join(tmpdir(), 'dfir-mem-'));
try {
  const path = await saveVolArtifact(dir, 'info', info.stdout, info.stderr);
  const text = await readFile(path, 'utf8');
  assert.ok(text.includes('NtSystemRoot'));
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log(`memory: vol ${vol.version}, pslist ${psSummary.lines} rows, info ${info.elapsedMs} ms`);
console.log('memory test OK');
