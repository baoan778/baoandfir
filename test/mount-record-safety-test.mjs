// Hostile mount records must not reach a root shell.
//   node test/mount-record-safety-test.mjs
//
// mounts.json lives inside a case directory, so anything that can write a case
// file (a prompt-injected agent, a hand-edited record) can put text there. The
// unmount path runs `asRoot: true`, which makes every interpolation a root
// command injection. These assertions pin both halves of the fix: rejection at
// the record gate, and opaque quoting in the verify script.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { unsafeMountRecords, unmountImage } from '../lib/mount.js';

const LEGIT = { id: 'ok', workDir: '/tmp/dsh-mount-abc', mountPoint: '/tmp/dsh-mount-abc/root', loop: '/dev/loop7' };

// 1. The record gate itself: legitimate shapes pass, hostile ones do not.
assert.equal(unsafeMountRecords([LEGIT]).length, 0, 'legit record must pass');
assert.equal(unsafeMountRecords([{ ...LEGIT, mountPoint: '/tmp/dsh-mount-abc' }]).length, 0, 'mountPoint == workDir must pass');
assert.equal(unsafeMountRecords([{ ...LEGIT, loop: '' }]).length, 0, 'empty loop must pass');
assert.equal(unsafeMountRecords([{ ...LEGIT, loop: '/dev/mapper/vg-root' }]).length, 0, 'LVM mapper must pass');

const HOSTILE = [
  ['command substitution', { ...LEGIT, mountPoint: '/tmp/dsh-mount-abc/$(id)' }],
  ['backtick', { ...LEGIT, mountPoint: '/tmp/dsh-mount-abc/`id`' }],
  ['semicolon', { ...LEGIT, mountPoint: '/tmp/dsh-mount-abc/a;id' }],
  ['newline', { ...LEGIT, mountPoint: '/tmp/dsh-mount-abc/a\nid' }],
  ['single quote', { ...LEGIT, mountPoint: "/tmp/dsh-mount-abc/a'b" }],
  ['double quote', { ...LEGIT, mountPoint: '/tmp/dsh-mount-abc/a"b' }],
  ['traversal', { ...LEGIT, mountPoint: '/tmp/dsh-mount-abc/../../etc' }],
  ['prefix sibling', { ...LEGIT, mountPoint: '/tmp/dsh-mount-abcdef/root' }],
  ['foreign workDir', { ...LEGIT, workDir: '/tmp/other', mountPoint: '/tmp/other' }],
  ['hostile loop', { ...LEGIT, loop: '/dev/loop0;id' }],
  ['hostile mapper', { ...LEGIT, loop: '/dev/mapper/x$(id)' }],
];
for (const [label, record] of HOSTILE) {
  assert.equal(unsafeMountRecords([record]).length, 1, `record gate must refuse ${label}`);
  assert.equal(unsafeMountRecords([record, LEGIT]).length, 1, `one bad record must not hide a good one (${label})`);
}

const dir = await mkdtemp(join(tmpdir(), 'dfir-mount-safety-'));
try {
  // 2. unmountImage must refuse before it writes any root script.
  await writeFile(join(dir, 'mounts.json'), JSON.stringify([{ ...LEGIT, mountPoint: '/tmp/dsh-mount-abc/$(id)' }]), 'utf8');
  const r = await unmountImage(dir, { id: 'ok' });
  assert.equal(r.ok, false, 'hostile record must be refused');
  assert.match(r.error, /unsafe mount record/);
  assert.equal(r.removed, 0);

  // 3. The verify script must not interpolate the path into double quotes.
  const src = await readFile(new URL('../lib/mount.js', import.meta.url), 'utf8');
  assert.ok(!/echo "STILL_MOUNTED:/.test(src), 'STILL_MOUNTED must be printf with a quoted argument, not a double-quoted echo');
  assert.ok(!/echo "STILL_LOOP:/.test(src), 'STILL_LOOP must be printf with a quoted argument');
  assert.ok(/printf 'STILL_MOUNTED:%s/.test(src), 'expected printf marker for STILL_MOUNTED');
  assert.ok(/printf 'STILL_LOOP:%s/.test(src), 'expected printf marker for STILL_LOOP');

  console.log('mount record safety OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
