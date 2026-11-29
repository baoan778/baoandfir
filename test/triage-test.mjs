// Lite v2 cost-aware triage queue: classification, next ordering, status updates.
//   node test/triage-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  classifyCost,
  classifyRoute,
  initTriage,
  markTriage,
  nextTriage,
  readTriage,
  summarizeTriage,
  triageIssues,
  updateTriage,
} from '../lib/triage.js';

assert.equal(classifyCost('系统版本号是多少'), 'low');
assert.equal(classifyCost('服务名称与 ExecStart 路径'), 'low');
assert.equal(classifyCost('网站服务器上负责查询的 systemd 服务名称'), 'low');
assert.equal(classifyCost('对 353 张面单截图做 OCR'), 'high');
assert.equal(classifyCost('把服务器镜像仿真起来看运行时密钥'), 'high');
assert.equal(classifyCost('跨多个检材做时间线关联'), 'high');
assert.equal(classifyCost('分析这段业务逻辑'), 'medium');
assert.equal(classifyRoute('对截图做 OCR'), 'ocr');
assert.equal(classifyRoute('BootMagix 仿真服务器'), 'emulate');
assert.equal(classifyRoute('读取 systemd 服务配置'), 'static');

const dir = await mkdtemp(join(tmpdir(), 'dfir-triage-'));
try {
  const summary = await initTriage(dir, {
    questions: [
      { id: 'Q1', text: '系统版本号是多少' },
      { id: 'Q2', text: '对截图做 OCR 识别' },
      { id: 'Q3', text: '分析这段业务逻辑' },
    ],
  });
  assert.equal(summary.total, 3);
  assert.equal(summary.byCost.low, 1);
  assert.equal(summary.byCost.medium, 1);
  assert.equal(summary.byCost.high, 1);

  const first = await nextTriage(dir);
  assert.equal(first.next.questionId, 'Q1');
  assert.equal(first.next.cost, 'low');
  assert.ok(first.next.tdi >= 0 && first.next.tdi <= 1);

  const beforeTdi = first.next.tdi;
  await updateTriage(dir, { questionId: 'Q1', confidence: 0.1, attempts: 2, contextLoad: 0.9 });
  const harder = await readTriage(dir);
  assert.ok(harder.items.find((x) => x.questionId === 'Q1').tdi > beforeTdi);
  assert.ok(harder.items.find((x) => x.questionId === 'Q1').attempts === 2);

  await updateTriage(dir, { questionId: 'Q1', status: 'in_progress', cost: 'low' });
  const same = await nextTriage(dir);
  assert.equal(same.next.questionId, 'Q1');

  await markTriage(dir, 'Q1', 'done', 'evidence recorded');
  const second = await nextTriage(dir);
  assert.equal(second.next.questionId, 'Q3');
  assert.equal(second.next.cost, 'medium');

  await markTriage(dir, 'Q3', 'done', 'evidence recorded');
  const highOnly = await nextTriage(dir);
  assert.equal(highOnly.next, null);
  assert.equal(highOnly.reason, 'high-cost-only');
  assert.equal(highOnly.askUser, true);
  assert.deepEqual(highOnly.high, ['Q2']);

  const explicitHigh = await nextTriage(dir, { includeHigh: true });
  assert.equal(explicitHigh.next.questionId, 'Q2');

  await updateTriage(dir, { questionId: 'Q2', status: 'deferred', note: '等用户同意 OCR 353 张' });
  const deferred = await nextTriage(dir, { includeHigh: true });
  assert.equal(deferred.next, null);
  assert.equal(deferred.reason, 'deferred-only');

  const state = await readTriage(dir);
  assert.equal(state.items.length, 3);
  const issues = triageIssues(state);
  assert.ok(issues.some((x) => x.code === 'triage-deferred' && x.ref === 'Q2'));
  assert.equal(summarizeTriage(state).byStatus.done, 2);
  console.log('triage classification/next/update/deferred OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
