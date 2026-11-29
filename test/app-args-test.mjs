import assert from 'node:assert/strict';

import { buildArgs } from '../lib/app.js';

const result = buildArgs({ action: 'result', cid: '1', aid: '2' });
assert.deepEqual(result.slice(0, 4), ['analysis', 'detail', '--cid', '1']);
assert.ok(result.includes('--aid'));

const caseOpenByPath = buildArgs({ action: 'case-open', casePath: 'D:/cases/x.taac' });
assert.deepEqual(caseOpenByPath.slice(0, 3), ['case', 'open', '--case-path']);

const caseOpenByCid = buildArgs({ action: 'case-open', cid: '7' });
assert.deepEqual(caseOpenByCid.slice(0, 4), ['case', 'open', '--cid', '7']);

const withTid = buildArgs({ action: 'source', tid: 't-9', argv: ['decompile', '--cid', '1'] });
assert.ok(withTid.includes('--task-id'));
assert.ok(!withTid.includes('--tid'));

const raw = buildArgs({ action: 'raw', argv: ['case', 'list'] });
assert.deepEqual(raw, ['case', 'list']);

console.log('app args test OK');
