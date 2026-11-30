/**
 * 「同簇取数面」提示：答完一题登记 cluster，下一题把它摆回眼前。
 *
 * 现场（2026-11-30，E01能力探测）：`dididi.saz` 一个文件连着出 Q4–Q7 四题、
 * `base.apk` 一个文件连着出 Q13–Q16 四题，每题 30–60 秒；换到下一题时运行层
 * 没有任何提示说"和上一题同源"，模型就得重新走一遍"去哪儿取数"。
 * 计划阶段预判不了这件事（Q8 的 APK 根本不在盘里就是反例），所以改成答完登记。
 *
 * 这里钉住：有 cluster 且还有待办才出现；答完（无待办）即消失；最多两组。
 */
import assert from 'node:assert/strict';
import { renderState } from '../lib/lite-flow.js';

const flow = (clusters, nodeStatus = 'in_progress') => ({
  state: {
    phase: 'ready', active: null, lastAction: null, steers: [], runtimeHints: {}, resources: {},
    clusters,
    nodes: { Q5: { status: nodeStatus } },
    taskCoverage: { required: 4, answered: 1, pending: ['Q5', 'Q6', 'Q7'], blocked: [] },
  },
  plan: { nodes: [{ id: 'Q5', title: '模拟器型号', questionIds: ['Q5'], evidenceRefs: [] }] },
});

const text = renderState(flow({ Q4: 'dididi.saz' }), {});
assert.match(text, /同簇取数面：dididi\.saz（已答 Q4）/, '必须点名取数面与已答题号');
assert.match(text, /连答/, '必须给出"直接连答"的动作建议');

// 多题同源时合并成一条，不重复刷屏
const many = renderState(flow({ Q4: 'dididi.saz', Q13: 'base.apk' }), {});
assert.match(many, /dididi\.saz（已答 Q4）/);
assert.match(many, /base\.apk（已答 Q13）/);
assert.equal((many.match(/同簇取数面/g) || []).length, 1, '两组同源只占一行');

// 没有登记过 cluster 时不出现
assert.ok(!/同簇取数面/.test(renderState(flow({}), {})), '没有 cluster 时不得凭空提示');

// 全部答完（没有待办）时消失，避免收尾噪音
const doneFlow = flow({ Q4: 'dididi.saz' });
doneFlow.state.taskCoverage.pending = [];
doneFlow.plan.nodes = [{ id: 'Q4', title: '虚拟身份密码', questionIds: ['Q4'], evidenceRefs: [] }];
doneFlow.state.nodes = { Q4: { status: 'done' } };
assert.ok(!/同簇取数面/.test(renderState(doneFlow, {})), '没有待办时不得提示');

console.log('cluster-hint OK — 点名取数面/合并同源/无登记不提示/答完即消');
