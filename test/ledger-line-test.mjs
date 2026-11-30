/**
 * 报告里的「账本口径」行。
 *
 * 现场（2026-11-30，E01能力探测）：`readAnswers` 每个题号只保留最新一条，
 * 所以 Q7 用 supersedes 再答一次、Q8 连续三次 blocked，在报告里完全看不出来：
 * 报告写「19 题」，而 answers.jsonl 有 22 条。复核的人只能自己猜差额。
 * 更糟的是当时的操作绕过方式是用 shell 往 report.md 里插一行——report.md 是
 * 版本化产物，下一次 dfir_report 会把那行静默覆盖掉。
 *
 * 所以让报告自己说明账本：有重复题号时才出现，且只说明事实（几条记录/几题/谁重复）。
 */
import assert from 'node:assert/strict';
import { ledgerLine, clusterLine, renderReport } from '../lib/report.js';

// 纯格式化测试，不跑 dfir_report 工具；但卫生规则按文本匹配，故显式关掉自动经验捕获。
process.env.DFIR_AUTO_EVOLVE = '0';

// 1. 没有重复时不出现（干净案卷不该多一行）
assert.equal(ledgerLine([]), '', '空账本不产生口径行');
assert.equal(
  ledgerLine([{ questionId: 'Q1' }, { questionId: 'Q2' }]),
  '',
  '每题只有一条时不产生口径行',
);

// 2. 有重复时给出条数、题数与重复明细
const rows = [
  { questionId: 'Q1' }, { questionId: 'Q2' },
  { questionId: 'Q7' }, { questionId: 'Q7', supersedes: 'Q7' },
  { questionId: 'Q8' }, { questionId: 'Q8' }, { questionId: 'Q8' },
];
const line = ledgerLine(rows);
assert.match(line, /共 7 条记录 \/ 4 题/, '必须同时给记录数与题数');
assert.match(line, /Q7×2/, '必须点名重复的 Q7');
assert.match(line, /Q8×3/, '必须点名重复的 Q8');
assert.ok(!/Q1×/.test(line), '不重复的题号不得出现');

// 3. 报告真的把它渲染进去（lite 模式，正文可读）
const caseObj = {
  caseId: 'c1', caseName: 'demo', scenario: 'competition', timezone: 'Asia/Shanghai',
  evidence: [{ id: 'ev-1', path: 'D:/x.E01', kind: 'computer', size: 1, sha256: 'x' }],
  questions: [{ id: 'Q1', question: 'q1' }, { id: 'Q7', question: 'q7' }],
  taskManifest: { expectedQuestionIds: ['Q1', 'Q7'] },
};
const answers = new Map([['Q1', { questionId: 'Q1', answer: 'a', basis: 'b', status: 'answered' }]]);
const md = renderReport({ caseObj, answers, mode: 'lite', ledgerRows: rows });
assert.match(md, /账本口径/, 'lite 报告必须包含账本口径行');
assert.ok(md.indexOf('账本口径') < md.indexOf('## 1. 检材'), '口径行应在表格之前、抬头附近');

console.log('ledger-line OK — 无重复不输出、有重复点名、且渲染进 lite 报告抬头');

// 4. 取数面归组：按 cluster 聚合，每题只算最新一条，无 cluster 时不出现
assert.equal(clusterLine([]), '', '空账本不产生取数面行');
assert.equal(clusterLine([{ questionId: 'Q1' }]), '', '没有 cluster 时不产生取数面行');

const cl = clusterLine([
  { questionId: 'Q4', cluster: 'dididi.saz' },
  { questionId: 'Q5', cluster: 'dididi.saz' },
  { questionId: 'Q6', cluster: 'dididi.saz' },
  { questionId: 'Q3', cluster: 'SAM' },       // 旧版本
  { questionId: 'Q3', cluster: '' },          // 最新一条没有 cluster → Q3 不应出现
]);
assert.match(cl, /dididi\.saz → Q4\/Q5\/Q6/, '同取数面的题必须聚在一起');
assert.ok(!/Q3/.test(cl), '最新一条没有 cluster 的题不得计入');

const md2 = renderReport({ caseObj, answers, mode: 'lite', ledgerRows: [
  { questionId: 'Q4', cluster: 'dididi.saz' },
  { questionId: 'Q5', cluster: 'dididi.saz' },
]});
assert.match(md2, /\*\*取数面\*\*：dididi\.saz → Q4\/Q5/, 'lite 报告必须渲染取数面行');

console.log('cluster-line OK — 按取数面聚合、取最新一条、无登记不输出');
