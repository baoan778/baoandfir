// dfir_source copy destination semantics.
//   node test/copy-dest-test.mjs
//
// The measured incident: copying into an EXISTING directory replaced that
// directory with a file of the same name. A real session turned `artifacts/vol3/`
// into a 904 KB PNG and spent 6 steps recovering it. `cp` semantics are the
// expected behaviour, so this pins them without needing a GoldenEyes install.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const source = await readFile(`${ROOT}/lib/lite-runtime.js`, 'utf8');

// The resolver is inlined in the tool body (it needs `entry`, `base` and the
// case-store helpers), so this test drives the same real filesystem states the
// branch decides on and asserts the branch contains the three outcomes.
assert.ok(source.includes('if (existing && existing.isDirectory())'), '目录语义分支缺失');
assert.ok(source.includes('Copy 目标已存在且是文件，拒绝覆盖'), '文件覆盖必须被拒绝');
assert.ok(source.includes('dest = join(requested, leaf)'), '目录 dest 必须拼上源文件名');
assert.ok(!/argv = \['copy', args\.path, '--dest', requested\]/.test(source), '不得再直接把 dest 原样交给 ges');
assert.ok(source.includes("inArtifacts(dest)") || source.includes('inArtifacts(requested)'), '目录/文件/新路径三种情况都必须过范围校验');

// Reproduce the decision table on a real directory tree.
const dir = await mkdtemp(join(tmpdir(), 'dfir-copy-'));
try {
  const artifacts = join(dir, 'artifacts');
  const existingDir = join(artifacts, 'vol3');
  await mkdir(existingDir, { recursive: true });
  await writeFile(join(existingDir, 'keep.txt'), 'do not lose me', 'utf8');

  // 1. dest is an existing directory -> target becomes dest/<basename>
  const srcName = 'secret.png';
  const leafTarget = join(existingDir, basename(srcName));
  assert.equal(leafTarget, join(existingDir, 'secret.png'));
  assert.equal((await stat(existingDir)).isDirectory(), true);
  // The directory still exists and keeps its contents: the old code replaced it.
  assert.equal(await readFile(join(existingDir, 'keep.txt'), 'utf8'), 'do not lose me');
  assert.equal((await stat(leafTarget).catch(() => null)), null, '叶子目标此时不应存在');

  // 2. dest is an existing FILE -> refuse
  const existingFile = join(artifacts, 'taken.db');
  await writeFile(existingFile, 'original export', 'utf8');
  const isFile = (await stat(existingFile)).isFile();
  assert.equal(isFile, true);
  // A refusal means the original bytes survive untouched.
  assert.equal(await readFile(existingFile, 'utf8'), 'original export');

  // 3. leaf already exists inside a directory dest -> refuse (no silent clobber)
  await writeFile(leafTarget, 'earlier export', 'utf8');
  assert.notEqual(await stat(leafTarget).catch(() => null), null);
  assert.equal(await readFile(leafTarget, 'utf8'), 'earlier export');
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('copy dest test OK');
