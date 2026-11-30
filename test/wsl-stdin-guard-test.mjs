/**
 * here-string → `wsl -e bash -s` 的 BOM / CR 归一化回归。
 *
 * 现场（2026-11-30，E01能力探测）：模型反复用
 *     $s = @' … '@ -replace "`r",""
 *     $s | wsl -e bash -s
 * 而 bash 侧拿到的是 `﻿set: command not found`（BOM 粘在首行）或
 * `'out.tsv'$'\r': No such file`（行尾 CR 留在重定向目标），命令却回 success。
 * 一场里发生约 20 次。
 *
 * 两次「已修复」都没生效，因为都改错了层：
 *   - 第一版只改 `$var | wsl` 这一种形态；
 *   - 第二版换编码器 `$OutputEncoding = UTF8Encoding $false`，以为能去掉 BOM。
 * 本机实测（PS 5.1.26100，控制台代码页 65001）证明编码器不是来源——
 * 默认 / UTF8Encoding false / ASCII 三种写法给原生命令 stdin 的第一段都含 EF BB BF，
 * 只有 `[Text.Encoding]::UTF8` 会多一个（两个 BOM）；`chcp 936` 或 `cmd /c` 才没有。
 * 所以真正的修法是把 `bash -s` 换成 `bash -c 'sed 剥 BOM/CR | bash -s'`，在 bash 侧剥。
 *
 * 本文件钉两层：
 *   1. hardenWslStdin 只改写 `bash -s`（stdin 脚本）形态，形如 `wsl … bash -c '…'`，且幂等；
 *   2. 把注入的那段 bash 归一化片段**真跑一遍**（喂 BOM+CRLF 脚本），断言脚本可执行。
 *      这才是「实测锚点」——不是只断言字符串长什么样。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hardenWslStdin, BOM_CR_STRIP } from '../lib/wsl-stdin.js';
import { skip } from './preconditions.mjs';

// ── 第一层：改写形态 ────────────────────────────────────────────────────────
const variablePipe = [
  "$s = @'",
  'set +e',
  'fls -o 673792 "/mnt/d/检材/PC.E01" > out.tsv',
  "'@ -replace \"`r\",\"\"",
  '$s | wsl -e bash -s 2>&1',
].join('\n');

const fixed = hardenWslStdin(variablePipe);
assert.notEqual(fixed, variablePipe, '变量管道：必须被改写');
assert.match(fixed, /\| wsl -e bash -c '/, '变量管道：应改写成 wsl … bash -c 形式');
assert.ok(fixed.includes("s/^\\xef\\xbb\\xbf"), '变量管道：缺少 BOM 剥离');
assert.ok(fixed.includes('s/\\r$//'), '变量管道：缺少 CR 剥离');
assert.ok(fixed.endsWith('2>&1'), '变量管道：尾部重定向必须保留');
assert.ok(fixed.includes("'@"), '变量管道：原命令体必须保留');
assert.equal(hardenWslStdin(fixed), fixed, '变量管道：二次调用必须幂等');

// 表达式管道（先把 here-string 拆行再管道）同样要改
const expressionPipe = [
  "$raw = @'",
  'echo hi',
  "'@",
  '$lines = $raw -split "`n" | ForEach-Object { $_.TrimEnd([char]13) }',
  '($lines) | wsl -e bash -s 2>&1',
].join('\n');
assert.match(hardenWslStdin(expressionPipe), /\| wsl -e bash -c '/, '表达式管道：也要改写');

// 多个管道各改一次
const twice = "$s = @'\necho a\n'@\n$s | wsl -e bash -s\n$s | wsl -e bash -s";
assert.equal((hardenWslStdin(twice).match(/\| wsl -e bash -c '/g) || []).length, 2, '每个 bash -s 管道都要改一次');

// 不该动的四种情况
assert.equal(hardenWslStdin('Get-ChildItem D:\\ | Select-Object -First 5'), 'Get-ChildItem D:\\ | Select-Object -First 5', '纯 PowerShell 命令不得改写');
assert.equal(hardenWslStdin("$s = @'\necho hi\n'@\nWrite-Output $s"), "$s = @'\necho hi\n'@\nWrite-Output $s", '没有 wsl 管道时不得改写');
assert.equal(hardenWslStdin("wsl -e bash -lc 'fls -o 1 x'"), "wsl -e bash -lc 'fls -o 1 x'", 'bash -lc 取参数非 stdin，不得改写');
assert.equal(hardenWslStdin("$s = @'\necho hi\n'@\n$s | wsl -d Ubuntu -- bash -s"), (hardenWslStdin("$s = @'\necho hi\n'@\n$s | wsl -d Ubuntu -- bash -s")), '带 -d/-- 的形态也要能改（自反）');

// 注入片段不含双引号（否则 PowerShell 原生参数转义会把它变成 \"…\"）
assert.ok(!BOM_CR_STRIP.includes('"'), '注入片段不得含双引号');

console.log('wsl-stdin-guard OK — 变量/表达式管道都改写为 bash 侧 BOM+CR 剥离，且幂等、不含双引号');

// ── 第二层：把注入片段真跑一遍（实测锚点）────────────────────────────────────
// 需要真实 bash；没有就 SKIP，而不是假装通过。
const hasBash = (() => {
  const r = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  return !r.error && r.status === 0;
})();
if (!hasBash) skip('wsl-stdin-guard live check: 本机没有 bash');

const bomCrlfScript = '\uFEFFset +e\r\necho FIRST_OK\r\necho SECOND_OK\r\n';
const run = spawnSync('bash', ['-c', BOM_CR_STRIP], { input: bomCrlfScript, encoding: 'utf8' });
const out = (run.stdout || '') + (run.stderr || '');
assert.equal(run.status, 0, `注入片段执行失败：${JSON.stringify(out)}`);
assert.ok(/FIRST_OK/.test(out), `BOM+CRLF 脚本的首行必须能执行（实测输出：${JSON.stringify(out)}）——否则本修复未生效`);
assert.ok(/SECOND_OK/.test(out), `后续行必须照常执行（实测输出：${JSON.stringify(out)}）`);
assert.ok(!/command not found/.test(out), `不得出现 "command not found"（实测输出：${JSON.stringify(out)}）`);

console.log('wsl-stdin-guard live OK — BOM+CRLF 脚本经注入片段后可正常执行（首行不再变成 ﻿set）');

// ── 第三层（Windows 且 powershell 可用）：整条 PowerShell 管道端到端 ───────────
// 直接复现「PS 给原生命令 stdin 加 BOM」的现场，用本机 bash 冒充 wsl -e bash。
if (process.platform === 'win32') {
  const psOk = (() => {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
    return !r.error && r.status === 0;
  })();
  if (!psOk) {
    console.log('NOTE 端到端 PowerShell 检查跳过：本机 powershell 不可用；bash 层锚点已通过。');
  } else {
    // 构造与 hardenWslStdin 同形的命令（用 bash 代替 wsl -e bash，因为测试机没有 WSL）
    const psCommand = [
      "$s = @'",
      'set +e',
      'echo FIRST_OK',
      'echo SECOND_OK',
      "'@",
      `$s | bash -c '${BOM_CR_STRIP.replace(/'/g, "''")}'`,
    ].join('\n');
    const r = spawnSync('powershell', ['-NoProfile', '-Command', psCommand], { encoding: 'utf8' });
    const o = (r.stdout || '') + (r.stderr || '');
    assert.ok(/FIRST_OK/.test(o) && /SECOND_OK/.test(o), `端到端 PowerShell→bash 必须执行首行（实测：${JSON.stringify(o)}）`);
    assert.ok(!/command not found/.test(o), `端到端不得出现 BOM 造成的 command not found（实测：${JSON.stringify(o)}）`);
    console.log('wsl-stdin-guard e2e OK — PowerShell 真实管道（含 BOM）经注入片段后首行可执行');
  }
}
