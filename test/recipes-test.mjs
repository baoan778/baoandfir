/**
 * 工具语法模板：表必须可验证，注入必须按题面命中。
 *
 * 现场（2026-11-30）：Q2 的 20 个动作里约 12 个在试 regipy / hivexsh -c / reglookup
 * 的写法；其中 `hivexsh -c` 还是监控侧给的、本机根本不支持。所以这张表的硬约束是
 * 「每条都必须带 verifiedOn（哪台机器、哪天、哪条观测证明）」，并且不许出现已知
 * 不支持的写法。本文件既测表的合法性，也测注入的命中与不命中。
 */
import assert from 'node:assert/strict';
import { RECIPES, pickRecipe, assertRecipesVerifiable } from '../lib/recipes.js';
import { renderState } from '../lib/lite-flow.js';

process.env.DFIR_AUTO_EVOLVE = '0';

// 1. 表本身合法
assert.equal(assertRecipesVerifiable(), true, '随包的表必须通过可验证性检查');

// 2. 缺 verifiedOn / 过期 / 含不支持写法 / 含案件路径 → 必须构建失败
const bad = (patch) => { try { assertRecipesVerifiable([{ ...RECIPES[0], ...patch }]); return false; } catch { return true; } };
assert.ok(bad({ verifiedOn: undefined }), '缺 verifiedOn 必须失败');
assert.ok(bad({ verifiedOn: { at: '2024-01-01', host: 'x', evidence: 'y' } }), '超过 180 天的验证记录必须失败');
assert.ok(bad({ cmd: 'hivexsh -c "cd /x; lsval"' }), 'hivexsh -c 必须失败（本机不支持）');
assert.ok(bad({ cmd: 'icat -o 1 D:\\检材\\PC.E01 5' }), '模板不得嵌入案件路径');

// 3. 用今天的真实题面回放：每条都应命中正确的模板
const cases = [
  ['该镜像的系统内部版本号是多少？', 'os-build'],
  ['网卡 MAC 地址是多少', 'mac-wmi'],
  ['APK 的包名是什么？', 'apk-meta'],
  ['分析流量包，黑客的登录密码', 'saz'],
  ['夜神模拟器的手机型号', 'saz'],   // 本场 Q5 的答案来自 SAZ 里的 UA，不是模拟器磁盘
  ['curl_version_info 函数地址', 'pe'],
  ['计算机的开机密码是多少', 'ntlm-crack'],
  ['Navicat 中 root 用户的密码', 'navicat'],
  ['取证环境是否具备分析 E01 的能力', 'capability'],
  ['全盘查找 apk 文件在哪', 'file-index'],
];
for (const [text, id] of cases) assert.equal(pickRecipe(text)?.id, id, `题面「${text}」应命中 ${id}，实际 ${pickRecipe(text)?.id}`);
assert.equal(pickRecipe('黑客看视频的时间是几月份'), null, '没有对应模板的题不得硬套');

// 4. 注入进状态行，且只注入一条
const flow = {
  state: { phase: 'ready', active: null, lastAction: null, steers: [], runtimeHints: {}, resources: {}, clusters: {},
    currentNode: 'Q2', nodes: { Q2: { status: 'in_progress' } } },
  plan: { nodes: [{ id: 'Q2', title: '该镜像的系统内部版本号是多少？', questionIds: ['Q2'], evidenceRefs: [] }] },
};
const text = renderState(flow, {});
assert.match(text, /语法（2026-11-30 本机验证）：/, '命中的模板必须带验证日期');
assert.match(text, /WinSxS/, '系统版本题应注入 WinSxS 目录名路线');
assert.equal((text.match(/语法（/g) || []).length, 1, '每步只注入一条');

// 5. 题面不命中时不注入
flow.plan.nodes[0].title = '黑客看视频的时间是几月份';
assert.ok(!/语法（/.test(renderState(flow, {})), '不命中不得注入');

console.log('recipes OK — 表可验证、10 条真实题面各命中正确模板、注入一条且不硬套');
