/**
 * 题组预算护栏（一次性拦截）的回归。
 *
 * 现场（2026-11-30，E01能力探测）：计划一直带着 maxStaticActions=12，但没有任何
 * 东西执行它。Q2 跑到 20 个静态动作、Q3 跑到 28 个，而 Q2 的答案只是一个目录名。
 * 从 75% 起就在状态行里打印「9/12」，模型照样视而不见。所以把「超过上限后的第一个
 * 重动作」变成一次明确的拒绝，并给出两条出路；只拦一次，重发同一条命令即放行，
 * 避免把一段确实必要的长分析锁死。
 *
 * 钉住五件事：到上限才拦 / 只拦重动作 / 不拦 dfir_* 簿记工具 / 只拦一次 / 无上限不拦。
 */
import assert from 'node:assert/strict';
import { budgetWallMessage } from '../lib/lite-flow.js';

// 纯函数测试，不跑任何 dfir_* 工具；卫生规则按文本匹配到工具名，故显式关掉自动经验捕获。
process.env.DFIR_AUTO_EVOLVE = '0';

const base = { used: 12, cap: 12, toolName: 'pwsh', warned: false };

// 1. 未到上限不拦
assert.equal(budgetWallMessage({ ...base, used: 11 }), '', '未到上限不得拦');
// 2. 到上限、重动作 → 拦，并给出两条出路
const msg = budgetWallMessage(base);
assert.match(msg, /已用 12\/12/, '必须报出用量');
assert.match(msg, /dfir_answer/, '出路①必须是落库');
assert.match(msg, /dfir_triage/, '出路②必须是换路');
assert.match(msg, /只触发一次/, '必须说明只拦一次');
// 3. 已经拦过 → 放行
assert.equal(budgetWallMessage({ ...base, warned: true }), '', '第二次必须放行');
// 4. 簿记类 dfir_* 永不拦（它们正是出路本身）
for (const t of ['dfir_answer', 'dfir_triage', 'dfir_checkpoint', 'dfir_report', 'read', 'grep', 'job_output']) {
  assert.equal(budgetWallMessage({ ...base, toolName: t }), '', `${t} 不得被拦`);
}
// 5. 取数类重动作同样要拦
for (const t of ['bash', 'dfir_search', 'dfir_tools', 'run_code']) {
  assert.match(budgetWallMessage({ ...base, toolName: t }), /已用 12\/12/, `${t} 必须被拦`);
}
// 6. 没有配置上限（0）→ 不拦，避免误伤未配置预算的案件
assert.equal(budgetWallMessage({ used: 99, cap: 0, toolName: 'pwsh', warned: false }), '', 'cap=0 不得拦');

console.log('budget-wall OK — 到上限拦一次、只拦重动作、簿记永不拦、无上限不拦');
