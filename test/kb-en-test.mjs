// English DFIR retrieval check against the expanded corpus.
//   node test/kb-en-test.mjs
//
// The corpus and its index are local-only assets (docs/OPEN-SOURCE.md): a clean
// clone has no kb/index.json until `node tools/kb-fetch.mjs && node tools/kb-build.mjs`.
// Skip with a reason instead of failing on a missing local asset.
import assert from 'node:assert/strict';

import { kbStatus, searchKb } from '../lib/kb.js';
import { skip } from './preconditions.mjs';

const status = await kbStatus();
if (!status.available) {
  skip('kb index not built (run: node tools/kb-fetch.mjs && node tools/kb-build.mjs)');
}

const queries = ['registry hive', 'event log', 'volatility memory', 'pcap wireshark', 'prefetch amcache'];
for (const query of queries) {
  const result = await searchKb(query, { topK: 2 });
  assert.equal(result.available, true, 'kb unavailable');
  assert.ok(result.items.length > 0, `no results: ${query}`);
  console.log(query, '→', result.items.map((i) => `${i.event}|${i.title}`).join(' ; '));
}
console.log('kb-en test OK');
