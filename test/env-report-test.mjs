/**
 * env-report-test.mjs — the pasteable report must stay readable and truthful
 * when parts are missing or broken.
 *
 * Two regressions are locked here: mounts are per case (`<caseDir>/mounts.json`,
 * an array), so a missing case directory must render "未采集", never "0 个";
 * and a self-test that could not run must not be reported as "gateway
 * unreachable".
 */
import assert from 'node:assert/strict';

import { renderEnvReport, summarizeMounts, summarizeMountsForCases, tailLines } from '../tools/env-report.mjs';

let passed = 0;
function ok(name, fn) {
  try { fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}: ${error.message}`); throw error; }
}

ok('mounts: the real case file is a bare array', () => {
  const m = summarizeMounts(JSON.stringify([{ mountPoint: 'X:' }, { mountPoint: 'Y:' }]));
  assert.equal(m.count, 2);
  assert.deepEqual(m.points, ['X:', 'Y:']);
  assert.equal(m.error, null);
});

ok('mounts: the wrapped shape still works', () => {
  const m = summarizeMounts(JSON.stringify({ updatedAt: 't', note: 'n', mounts: [{ mountPoint: 'X:' }] }));
  assert.equal(m.count, 1);
  assert.equal(m.updatedAt, 't');
});

ok('mounts: a broken file is reported, not thrown', () => {
  const m = summarizeMounts('{not json');
  assert.equal(m.count, 0);
  assert.match(m.error, /解析失败/);
});

ok('mounts: per-case aggregation sums and keeps rows', () => {
  const agg = summarizeMountsForCases({ dir: 'C:/cases', cases: [
    { id: 'a', summary: { count: 2, points: ['X:', 'Y:'] } },
    { id: 'b', summary: { count: 1, points: ['Z:'] } },
  ] });
  assert.equal(agg.collected, true);
  assert.equal(agg.total, 3);
  assert.equal(agg.cases.length, 2);
});

ok('boot tail keeps the last N non-empty lines in order', () => {
  assert.deepEqual(tailLines('a\n\nb\nc\n', 2), ['b', 'c']);
});

ok('report includes doctor checks, warning mark and gateway verdict', () => {
  const md = renderEnvReport({
    doctor: {
      version: '0.25.0', supports: '^0.2.2-rc.5',
      checks: [{ name: 'node', value: '24', warn: false }, { name: 'host', value: 'old', warn: true }],
      warnings: ['host: old'],
    },
    gateway: { ok: false, reachable: true, baseURL: 'http://x', model: 'm', items: [{ id: 'tool', label: '工具调用', ok: false, detail: '未返回 tool_calls', ms: 12 }] },
    mounts: { collected: true, dir: 'C:/cases', total: 1, cases: [{ id: 'a', count: 1, points: ['X:'] }] },
    bootTail: ['preset:module-load'],
    env: { root: '/repo', dshHome: '/home/.dsh', profile: 'desktop', cwd: '/repo' },
  });
  assert.match(md, /^# 运行环境报告/m);
  assert.match(md, /检查项：2 项，警告 1 条/);
  assert.match(md, /\| ⚠ \| host \| old \|/);
  assert.match(md, /网关：存在失败项 tool/);
  assert.match(md, /\| a \| 1 \| X: \|/);
  assert.match(md, /preset:module-load/);
});

ok('mounts: a missing case directory says 未采集, not 0 个', () => {
  const md = renderEnvReport({ doctor: { version: '0.25.0', supports: 'x', checks: [], warnings: [] }, mounts: { collected: false, reason: '未找到案件目录：D:/nope' } });
  assert.match(md, /镜像挂载：未采集（未找到案件目录：D:\/nope）/);
  assert.match(md, /未采集：未找到案件目录/);
  assert.doesNotMatch(md, /镜像挂载：0 个/);
});

ok('gateway: a self-test that could not run is not "unreachable"', () => {
  const md = renderEnvReport({
    doctor: { version: '0.25.0', supports: 'x', checks: [], warnings: [] },
    gateway: { ok: false, reachable: false, items: [], error: '自检脚本未产出结果：ENOENT selftest' },
    mounts: { collected: true, dir: 'C:/cases', total: 0, cases: [] },
  });
  assert.match(md, /网关：自检未执行（自检脚本未产出结果：ENOENT selftest）/);
  assert.doesNotMatch(md, /网关：不可达/);
  assert.match(md, /自检未执行：自检脚本未产出结果/);
});

ok('gateway: unreachable still says unreachable', () => {
  const md = renderEnvReport({
    doctor: { version: '0.25.0', supports: 'x', checks: [], warnings: [] },
    gateway: { ok: false, reachable: false, baseURL: 'http://127.0.0.1:1/v1', items: [{ id: 'models', ok: false, label: '模型列表', detail: 'fetch failed', ms: 1 }] },
    mounts: { collected: true, dir: 'C:/cases', total: 0, cases: [] },
  });
  assert.match(md, /网关：不可达/);
});

ok('report degrades honestly when doctor produced nothing', () => {
  const md = renderEnvReport({ doctor: { error: 'spawn failed' }, mounts: { collected: false, reason: '未找到案件目录' }, bootTail: [] });
  assert.match(md, /doctor 未产出结构化结果：spawn failed/);
  assert.match(md, /没有启动日志/);
  assert.match(md, /网关：未探测/);
});

console.log(`\nenv-report: ${passed} checks OK`);