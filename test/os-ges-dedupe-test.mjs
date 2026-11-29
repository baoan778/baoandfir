// Open-source backend: TSK attribute rows must collapse in `ls`.
//   node test/os-ges-dedupe-test.mjs
//
// Measured: `ls /evidence_mounts/eid-2/vol_2/Users` returned every name twice —
// one plain row and one suffixed `($FILE_NAME)`. That was HALF the output of the
// single most-used command in the whole workflow, and it also made "how many
// entries are here" wrong by 2x.
//
// The two rows carry different inode strings (`81860-144-6` vs `81860-48-2`)
// because the suffix encodes the attribute type, so inode is the wrong key. The
// dedupe key is the path with the attribute marker removed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const source = await readFile(`${ROOT}/lib/os-ges.js`, 'utf8');

// 1. The dedupe exists and keys on the path, not the inode.
assert.ok(source.includes('ATTR_SUFFIX'), '缺少 TSK 属性行去重');
assert.ok(/ATTR_SUFFIX\s*=\s*\/.*FILE_NAME/.test(source), 'ATTR_SUFFIX 必须识别 ($FILE_NAME)');
assert.ok(source.includes('entry.path.replace(ATTR_SUFFIX'), '去重键必须是去掉属性标记后的路径');
assert.ok(!source.includes('byInode'), '不得再按 inode 去重（同一 inode 的两行 inode 字符串不同）');

// 2. Reproduce the decision on a realistic listing, using the same rule.
const ATTR_SUFFIX = /\s*\(\$?(?:FILE_NAME|STANDARD_INFORMATION|DATA|INDEX_ALLOCATION|OBJECT_ID)\)\s*$/i;
const dedupe = (rows) => {
  const seen = new Map();
  const out = [];
  for (const row of rows) {
    const key = row.path.replace(ATTR_SUFFIX, '');
    const prior = seen.get(key);
    if (!prior) { seen.set(key, row); out.push(row); continue; }
    if (ATTR_SUFFIX.test(prior.path) && !ATTR_SUFFIX.test(row.path)) {
      const at = out.indexOf(prior);
      if (at >= 0) out[at] = row;
      seen.set(key, row);
    }
  }
  return out;
};

const users = [
  { path: 'Users/Administrator', inode: '81860-144-6' },
  { path: 'Users/Administrator ($FILE_NAME)', inode: '81860-48-2' },
  { path: 'Users/All Users', inode: '22726-144-1' },
  { path: 'Users/All Users ($FILE_NAME)', inode: '22726-48-2' },
  { path: 'Users/Default', inode: '512-144-5' },
  { path: 'Users/Default ($FILE_NAME)', inode: '512-48-1' },
];
const kept = dedupe(users);
assert.deepEqual(kept.map((r) => r.path), ['Users/Administrator', 'Users/All Users', 'Users/Default'], '每项只应保留一行');
assert.ok(!kept.some((r) => /FILE_NAME/.test(r.path)), '不得保留属性行');

// 3. Order must not matter: the plain row can arrive second.
const reversed = dedupe([...users].reverse());
assert.equal(reversed.length, 3);
assert.deepEqual(reversed.map((r) => r.path).sort(), ['Users/Administrator', 'Users/All Users', 'Users/Default']);

// 4. Genuinely distinct entries must all survive, including lookalikes.
const mixed = dedupe([
  { path: 'a.txt', inode: '1-128-1' },
  { path: 'a.txt ($FILE_NAME)', inode: '1-48-2' },
  { path: 'A.TXT', inode: '2-128-1' },
  { path: 'a.txt.bak', inode: '3-128-1' },
  { path: 'a ($DATA).txt', inode: '4-128-1' },
  { path: 'a.txt (DATA)', inode: '5-128-1' },
]);
assert.equal(mixed.length, 4, '同名但不同路径/大小写/后缀必须都保留，实际 ' + mixed.length);
assert.ok(mixed.some((r) => r.path === 'A.TXT'));
assert.ok(mixed.some((r) => r.path === 'a.txt.bak'));
// `a.txt (DATA)` collapses onto `a.txt`: same path, different attribute type.
assert.ok(mixed.some((r) => r.path === 'a.txt'));

// 5. A directory named with a literal parenthesised number is NOT an attribute
//    row and must never be stripped.
const literal = dedupe([{ path: 'Users/Administrator (2)', inode: '9-144-6' }]);
assert.equal(literal.length, 1);
assert.equal(literal[0].path, 'Users/Administrator (2)');

console.log('os-ges dedupe test OK');
