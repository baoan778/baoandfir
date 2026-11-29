/**
 * 真实检材会话级 e2e 的 CI 入口（默认 SKIP，显式开启才跑）。
 *
 * 真正的驱动在 `test/manual/live-session.mjs`：它要流式哈希 10 GB 检材（约 35 s），
 * 不适合每次回归都跑，所以这里只做前置判定并转交：
 *
 *   DFIR_LIVE_E2E=1 node tools/run-tests.mjs        # 纳入套件并真实执行
 *   DFIR_LIVE_E2E=1 DFIR_LIVE_EVIDENCE=<PC.E01> DFIR_LIVE_QUESTIONS=<题目.txt> \
 *     node test/live-session-e2e.mjs                # 单独跑
 *
 * 不设 DFIR_LIVE_E2E 时打印大写 `SKIP ` 并 exit 0，跑测器把它计成 SKIP 而不是 PASS——
 * 「没跑过」不能冒充「通过」。检材/题单缺失时同样 SKIP。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { skip } from './preconditions.mjs';

const EVIDENCE = process.env.DFIR_LIVE_EVIDENCE || 'E:\\Evidence\\2-计算机检材\\PC.E01';
const QUESTIONS = process.env.DFIR_LIVE_QUESTIONS || 'E:\\Evidence\\题目.txt';

if (process.env.DFIR_LIVE_E2E !== '1') {
  skip('live-session e2e 默认不跑（一次要流式哈希约 10GB）；设 DFIR_LIVE_E2E=1 开启');
}
if (!existsSync(EVIDENCE)) {
  skip(`live evidence 不存在：${EVIDENCE}（用 DFIR_LIVE_EVIDENCE 指定）`);
}
if (!existsSync(QUESTIONS)) {
  skip(`live question sheet 不存在：${QUESTIONS}（用 DFIR_LIVE_QUESTIONS 指定）`);
}

// A sandboxed host shell cannot spawn; the driver needs WSL + child processes.
const probe = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
if (probe.error && /EPERM|EACCES/.test(String(probe.error.code || probe.error.message))) {
  skip(`this shell cannot spawn child processes (${probe.error.code}); run where spawn works`);
}

const driver = fileURLToPath(new URL('./manual/live-session.mjs', import.meta.url));
const run = spawnSync(process.execPath, [driver], { stdio: 'inherit' });
assert.equal(run.error, undefined, `live-session driver failed to start: ${run.error?.message}`);
assert.equal(run.status, 0, `live-session driver exited ${run.status}; see its output above`);
console.log('live-session e2e OK');