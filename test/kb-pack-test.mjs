/**
 * The corpus archive is now the only copy that ships, so the packer has to be
 * trusted on three properties at once: it round-trips byte for byte, it is
 * deterministic (the blob is hashed in FULL-MANIFEST.json, so a re-pack must
 * not change its bytes), and kb-build falls back to it when the loose markdown
 * is gone.
 *
 * That last one is not hypothetical: Windows Defender quarantines
 * kb/corpus/htb-misc/.../reverse-shells.md as Backdoor:JS/WebShellz.E!MTB, and
 * a clean clone outside the exclusion list therefore has no loose corpus at
 * all. If the fallback broke, `tools/kb-build.mjs` would die on someone else's
 * machine while passing here.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeCorpus, encodeCorpus, loadCorpus, readCorpus } from '../tools/kb-pack.mjs';

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');

const dir = await mkdtemp(join(tmpdir(), 'dfir-kbpack-'));
try {
  // --- round trip -------------------------------------------------------
  const sample = {
    'b/second.md': '# second\n\nline with a \u0000-ish tab\there\n',
    'a/first.md': '---\ntitle: first\n---\n\n\ufeffunicode: 中文 / emoji 🧪 / CRLF next\n',
    'a/crlf.md': 'one\r\ntwo\r\n',
  };
  const blob = encodeCorpus(sample);
  const back = decodeCorpus(blob);
  assert.deepEqual(Object.keys(back), ['a/crlf.md', 'a/first.md', 'b/second.md'], 'keys come back sorted, not in insertion order');
  for (const rel of Object.keys(sample)) {
    assert.equal(back[rel], sample[rel], `round trip changed ${rel}`);
  }

  // --- determinism ------------------------------------------------------
  const again = encodeCorpus({ 'a/crlf.md': sample['a/crlf.md'], 'b/second.md': sample['b/second.md'], 'a/first.md': sample['a/first.md'] });
  assert.equal(sha(blob), sha(again), 'insertion order must not leak into the bytes');
  assert.equal(sha(encodeCorpus(sample)), sha(blob), 'encoding is not deterministic');

  // --- loose files win, archive is the fallback -------------------------
  const corpusDir = join(dir, 'corpus');
  await mkdir(join(corpusDir, 'nested'), { recursive: true });
  await writeFile(join(corpusDir, 'one.md'), '# one\n', 'utf8');
  await writeFile(join(corpusDir, 'nested', 'two.md'), '# two\n', 'utf8');
  await writeFile(join(corpusDir, 'ignore.txt'), 'not markdown', 'utf8');
  const archivePath = join(dir, 'corpus.json.gz');
  await writeFile(archivePath, encodeCorpus({ 'archived.md': '# archived\n' }));

  const fromDir = await loadCorpus(corpusDir, archivePath);
  assert.equal(fromDir.from, 'directory');
  assert.deepEqual(Object.keys(fromDir.files), ['nested/two.md', 'one.md'], 'readCorpus must skip non-markdown and relativize');
  assert.deepEqual(await readCorpus(corpusDir), fromDir.files, 'loadCorpus and readCorpus disagree');

  const emptyDir = join(dir, 'empty');
  await mkdir(emptyDir, { recursive: true });
  const fromArchive = await loadCorpus(emptyDir, archivePath);
  assert.equal(fromArchive.from, 'archive', 'an empty corpus directory must fall through to the archive');
  assert.deepEqual(fromArchive.files, { 'archived.md': '# archived\n' });

  const missingDir = await loadCorpus(join(dir, 'does-not-exist'), archivePath);
  assert.equal(missingDir.from, 'archive', 'a quarantined (missing) corpus directory must fall through to the archive');

  // --- failures are readable, never silent ------------------------------
  assert.throws(() => decodeCorpus(Buffer.from('not gzip at all')), /无法解析/, 'a truncated blob must say so');
  const wrongFormat = encodeCorpus({ x: 'y' });
  const parsed = JSON.parse((await import('node:zlib')).gunzipSync(wrongFormat).toString('utf8'));
  parsed.format = 'something/else';
  const { gzipSync } = await import('node:zlib');
  assert.throws(() => decodeCorpus(gzipSync(JSON.stringify(parsed))), /格式不符/, 'a foreign format must be refused');
} finally {
  await rm(dir, { recursive: true, force: true });
}

// --- the shipped archive ------------------------------------------------
// The archive is a local-only asset: a clean clone has no kb/corpus.json.gz
// until the corpus is fetched and packed (docs/OPEN-SOURCE.md). The local
// round-trip and fallback assertions above still run; only this section is
// conditional.
const shippedPath = new URL('../kb/corpus.json.gz', import.meta.url);
let shippedRels = null;
try {
  const shipped = decodeCorpus(await (await import('node:fs/promises')).readFile(shippedPath));
  shippedRels = Object.keys(shipped);
} catch {
  console.log('note: kb/corpus.json.gz is absent (local-only asset); shipped-archive assertions skipped');
}
if (shippedRels) {
  assert.ok(shippedRels.length >= 100, `shipped archive only has ${shippedRels.length} files`);
  assert.ok(shippedRels.every((rel) => rel.endsWith('.md')), 'shipped archive must only carry markdown');
  assert.ok(
    shippedRels.some((rel) => rel.includes('reverse-shells')),
    'the Defender-flagged cheatsheet must survive inside the archive — it is the whole reason the archive exists',
  );
}

console.log(`kb pack OK: deterministic round trip${shippedRels ? `, ${shippedRels.length}-file shipped archive readable` : ', archive absent'}, directory->archive fallback proven`);
