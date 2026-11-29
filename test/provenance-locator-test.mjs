// ISSUE-001 regression: the provenance gate rejected real citations whenever
// the analyst wrote the artifact the way a report writes it — relative to the
// case (`artifacts/scripts/facecrop.sh`) or as the digest a tool printed
// (`sha1=806e27d8…`) — while the observation row stored an absolute Windows
// path. In the measured case that blocked 12 answered questions as `blocked`.
//
// The gate must still reject vocabulary and digests no run produced.
//
// Run: node test/provenance-locator-test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { evaluateProvenance } from '../lib/provenance.js';

const dir = await mkdtemp(join(tmpdir(), 'dfir-provenance-'));
try {
  const obsDir = join(dir, 'artifacts', 'observations');
  await mkdir(obsDir, { recursive: true });
  // A pwsh run saved its output here; the sha1 it printed lives only in the
  // receipt, never in a structured field of the observation row.
  const receipt = join(obsDir, 'pwsh-run.json');
  await writeFile(
    receipt,
    JSON.stringify({
      tool: 'pwsh',
      arguments: { command: 'sha1sum /case/artifacts/stego/face_crop.png' },
      result: { stdout: '806e27d89ff275558d2e15d2181278acf382bded  /case/artifacts/stego/face_crop.png' },
    }),
    'utf8',
  );
  const queryReceipt = join(obsDir, 'query-run.json');
  await writeFile(queryReceipt, JSON.stringify({ tool: 'dfir_source:query', result: { stdout: 'ok' } }), 'utf8');

  const evidence = [{ id: 'ev-1', path: 'E:\\case', kind: 'computer' }];
  const observations = [
    // The run that carries the ev-N link (this is what the old gate treated as
    // the only citable pool).
    {
      evidenceRef: 'ev-1',
      tool: 'dfir_source:query',
      artifactPath: queryReceipt,
      outputDigest: 'a'.repeat(64),
      locator: 'Users/Administrator',
      ok: true,
      paths: [],
      keys: [],
      tables: [],
      offsets: [],
    },
    // The run that actually produced the cited artifact, recorded without ev-N
    // because ad-hoc `pwsh` / `write` calls cannot be attributed automatically.
    {
      evidenceRef: '',
      tool: 'pwsh',
      artifactPath: receipt,
      outputDigest: 'b'.repeat(64),
      locator: 'result',
      ok: true,
      paths: ['E:\\case\\artifacts\\scripts\\facecrop.sh'],
      keys: [],
      tables: [],
      offsets: [],
    },
  ];
  const base = {
    status: 'answered',
    evidenceRefs: ['ev-1'],
    evidence,
    observations,
    questionText: '合照中的人名是什么？',
  };

  // 1. Relative artifact path, exactly how the report cites it.
  let r = evaluateProvenance({ ...base, basis: '产物 artifacts/scripts/facecrop.sh 第 3 行逐字输出了图片哈希' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.cited.includes('artifacts/scripts/facecrop.sh'), JSON.stringify(r.cited));

  // 2. Digest quoted from a tool's output (sha1 of the artifact, not outputDigest).
  r = evaluateProvenance({ ...base, basis: 'face_crop.png sha1=806e27d8… 与答案中的哈希前八位一致' });
  assert.equal(r.ok, true, JSON.stringify(r));

  // 3. A digest no recorded run ever printed stays rejected.
  r = evaluateProvenance({ ...base, basis: '推断该文件 sha1=deadbeef 与参考答案一致，置信度高' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.reason, 'no-concrete-locator');

  // 4. Vocabulary from the question is still not a citation.
  r = evaluateProvenance({ ...base, basis: '综合上述 result 与 output 字段可知答案就是该值，无需再查' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.reason, 'no-concrete-locator');

  console.log('provenance locator aliases OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}