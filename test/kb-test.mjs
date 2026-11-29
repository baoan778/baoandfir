// KB smoke test: tokenizer + BM25 query against kb/index.json (if built).
//   node test/kb-test.mjs
import assert from 'node:assert/strict';

import { kbStatus, searchKb, tokenize } from '../lib/kb.js';

const status = await kbStatus();
console.log('kb status:', JSON.stringify(status));

const tokens = tokenize('iOS 备份密码');
assert.ok(tokens.includes('ios'), 'english token');
assert.ok(tokens.includes('备份'), 'cjk bigram');

const memory = tokenize('内存取证');
assert.ok(memory.includes('内存') && memory.includes('存取') && memory.includes('取证'), 'cjk bigrams');

if (status.available) {
  const r = await searchKb('时间线 分析', { topK: 2 });
  assert.equal(r.available, true);
  assert.ok(Array.isArray(r.items));
  assert.ok(r.items.length > 0, 'a common query should match at least one chunk');
  console.log('query 时间线 →', r.items.map((i) => `${i.event}|${i.title}|${i.score}`).join(' ; '));

  const filtered = await searchKb('手机', { topK: 2, artifact: 'mobile' });
  console.log('query 手机(mobile) →', filtered.items.map((i) => `${i.event}|${i.title}`).join(' ; '));

  const empty = await searchKb('', { topK: 2 });
  assert.equal(empty.items.length, 0, 'empty query returns no items');
}

console.log('kb test OK');
