/**
 * 「后台任务已结束但未回读」提示的回归测试。
 *
 * 现场（2026-11-30）：一次实战里 40 分钟内发了 4 个后台扫描任务，一个结果都没读；
 * 它们服务的那道题烧了 11 个动作、最后仍然没答出来。job/settled 事件只写进
 * resources，模型在下一步完全看不见，于是只能"再发一个"碰运气。
 *
 * 这里钉住四件事：
 *   1. settled 且有 settledSeq 的任务会出现在状态里，并点名要求先读；
 *   2. 节点已经 done/blocked 的不再提示（避免收尾时变成噪音）；
 *   3. 调用 job_output 一类工具后提示消失（ackJobs）；
 *   4. 从未 settled 的 in-flight 任务不提示（那时该等，不该催）。
 */
import assert from 'node:assert/strict';
import { renderState } from '../lib/lite-flow.js';

const fakeFlow = (resources, nodeStatus = 'in_progress') => ({
  state: {
    phase: 'ready', active: null, lastAction: null, steers: [], runtimeHints: {},
    nodes: { Q8: { status: nodeStatus } },
    resources,
    taskCoverage: { required: 1, answered: 0, pending: ['Q8'], blocked: [] },
  },
  plan: { nodes: [{ id: 'Q8', title: '勒索 APK', questionIds: ['Q8'], evidenceRefs: [] }] },
});

const settled = { kind: 'job', status: 'settled', settledSeq: 42, nodeId: 'Q8' };
const inflight = { kind: 'job', status: 'in-flight', sourceSeq: 40, nodeId: 'Q8' };

const withSettled = renderState(fakeFlow({ 'job-abc': settled }), {});
assert.match(withSettled, /后台任务已结束但未回读：job-abc/, 'settled 任务必须被点名');
assert.match(withSettled, /job_output/, '必须给出回读动作');

const withInflight = renderState(fakeFlow({ 'job-abc': inflight }), {});
assert.ok(!/未回读/.test(withInflight), 'in-flight 任务不得提示回读');

const closed = renderState(fakeFlow({ 'job-abc': settled }, 'done'), {});
assert.ok(!/未回读/.test(closed), '节点已关闭时不得再提示');

const acked = renderState(fakeFlow({ 'job-abc': { ...settled, readSeq: 42 } }), {});
assert.ok(!/未回读/.test(acked), '已 ack（readSeq>=settledSeq）后必须消失');

// 最多点名两个，避免一屏全是 id
const many = renderState(fakeFlow({
  'job-1': settled, 'job-2': { ...settled, settledSeq: 43 }, 'job-3': { ...settled, settledSeq: 44 },
}), {});
assert.equal((many.match(/job-\d/g) || []).length, 2, '最多点名 2 个任务');

console.log('settled-job-hint OK — 4 个分支：点名/忽略 in-flight/关闭即消/ack 即消');
