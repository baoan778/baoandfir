// Backend default: the open-source parse layer is the DEFAULT, not a fallback.
//   node test/ges-backend-test.mjs
//
// Why this exists: `auto` used to prefer the commercial GoldenEyes CLI whenever
// one happened to be installed, and fall back to TSK only when it was absent.
// That made a licensed suite the "normal" path and the TSK path a degraded one,
// even though TSK + libewf + qemu-img answer the same argv surface, need no
// licence, and were verified end-to-end on a real 10 GB E01
// (`ls /evidence_mounts/eid-2/vol_2/Users` returns actual directory entries).
//
// A host without the suite therefore looked like a missing capability instead of
// a different route to the same bytes — and that is exactly what sent a real
// session hunting for a commercial install it did not need.
import assert from 'node:assert/strict';

import { gesBackend } from '../lib/ges.js';

const withEnv = (value, fn) => {
  const old = process.env.DFIR_GES_BACKEND;
  if (value === undefined) delete process.env.DFIR_GES_BACKEND;
  else process.env.DFIR_GES_BACKEND = value;
  try { return fn(); } finally {
    if (old === undefined) delete process.env.DFIR_GES_BACKEND;
    else process.env.DFIR_GES_BACKEND = old;
  }
};

// Default / auto / anything unrecognised: open source. Never the vendor CLI,
// regardless of whether a `ges` binary happens to be on this host.
for (const value of [undefined, '', 'auto', 'AUTO', '  auto  ', 'nonsense', 'OpenSource']) {
  assert.equal(withEnv(value, gesBackend), 'opensource', `DFIR_GES_BACKEND=${String(value)} 应走开源后端`);
}

// Explicit pins still work, and the vendor pin must NOT silently fall back.
assert.equal(withEnv('vendor', gesBackend), 'vendor', '显式 vendor 必须真的走 vendor');
assert.equal(withEnv('VENDOR', gesBackend), 'vendor');
assert.equal(withEnv('opensource', gesBackend), 'opensource');
assert.equal(withEnv('  opensource  ', gesBackend), 'opensource');

// The contract the open-source path must keep answering (README 开源解析后端).
const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../lib/os-ges.js', import.meta.url), 'utf8'));
for (const verb of ['status', 'evidence', 'ls', 'read', 'grep', 'glob', 'copy', 'index', 'case']) {
  assert.ok(new RegExp(`verb === '${verb}'|'${verb}'`).test(source), `开源后端缺少 verb: ${verb}`);
}
// Virtual paths must stay identical to the vendor spelling, or every scope check
// and every prompt that names /evidence_mounts/ breaks when the backend changes.
assert.ok(source.includes('/evidence_mounts/'), '必须沿用 /evidence_mounts/ 虚拟路径');
assert.ok(source.includes('检材信息'), '检材信息 元数据目录必须保留');

console.log('ges backend test OK');
