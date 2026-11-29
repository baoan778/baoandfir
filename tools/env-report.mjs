#!/usr/bin/env node
/**
 * One pasteable environment report.
 *
 * `tools/doctor.mjs` answers "is this machine OK?" on the terminal; support
 * requests and handoffs need the same facts as a single block that can be
 * pasted into an issue without re-running five commands. This CLI aggregates:
 * doctor's JSON checks, the boot-log tail, case-level mount lists, optional
 * gateway self-test results, and the paths that matter. It is read-only and
 * prints Markdown by default.
 *
 * Two honesty rules, learned the hard way:
 *   - mounts live in `<caseDir>/mounts.json` (an array), not in `DSH_HOME`;
 *     when the case directory cannot be located the report says "未采集" and
 *     never renders a fake `0`.
 *   - a missing/broken gateway self-test is "not executed", which is different
 *     from "gateway unreachable". Conflating them would report our own defect
 *     as the user's network problem.
 *
 * Usage:
 *   node tools/env-report.mjs                 # Markdown to stdout
 *   node tools/env-report.mjs --out env.md    # write a file
 *   node tools/env-report.mjs --cases D:\work\cases
 *   node tools/env-report.mjs --gateway http://127.0.0.1:8000/v1 --key k
 *   node tools/env-report.mjs --json          # raw aggregate (for tooling)
 *
 * Exit codes: 0 report produced · 2 could not produce a report at all.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export function dshHome(env = process.env) {
  return env.DSH_HOME || join(homedir(), '.dsh');
}

/** One `mounts.json`. `dfir_mount` writes an array; accept the wrapped shape too. */
export function summarizeMounts(raw) {
  if (raw === undefined || raw === null || raw === '') return { count: 0, points: [], updatedAt: null, note: '', error: null };
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const mounts = Array.isArray(obj) ? obj : (Array.isArray(obj?.mounts) ? obj.mounts : []);
    return {
      count: mounts.length,
      points: mounts.map((m) => m?.mountPoint).filter(Boolean),
      updatedAt: (!Array.isArray(obj) && obj?.updatedAt) || null,
      note: (!Array.isArray(obj) && obj?.note) || '',
      error: null,
    };
  } catch (error) {
    return { count: 0, points: [], updatedAt: null, note: '', error: `解析失败：${error.message}` };
  }
}

/** Aggregate per-case mount summaries. Pure, so missing/empty/broken are testable. */
export function summarizeMountsForCases({ dir, cases = [] } = {}) {
  const rows = cases.map((entry) => ({
    id: entry.id,
    count: entry.summary?.count ?? 0,
    points: entry.summary?.points ?? [],
    error: entry.summary?.error ?? null,
  }));
  return { collected: true, dir: dir ?? null, total: rows.reduce((n, row) => n + row.count, 0), cases: rows };
}

export function tailLines(text, n = 20) {
  if (!text) return [];
  return String(text).split(/\r?\n/).filter((line) => line.trim()).slice(-n);
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/).find((line) => line.trim()) ?? '';
}

/** Pure renderer; the test feeds fixtures instead of touching the machine. */
export function renderEnvReport({ doctor, bootTail = [], mounts = { collected: false }, gateway = null, env = {} } = {}) {
  const lines = [];
  lines.push('# 运行环境报告（可粘贴给排障者）');
  lines.push('');
  lines.push('> 由 `node tools/env-report.mjs` 生成；只读采集，不含检材内容与凭据。');
  lines.push('');
  lines.push('## 结论');
  if (!doctor || doctor.error) {
    lines.push(`- doctor 未产出结构化结果：${firstLine(doctor?.error) || '未知原因'}`);
  } else {
    const warnings = Array.isArray(doctor.warnings) ? doctor.warnings : [];
    lines.push(`- 版本：${doctor.version ?? '(未知)'}；宿主支持：${doctor.supports ?? '(未知)'}`);
    lines.push(`- 检查项：${(doctor.checks ?? []).length} 项，警告 ${warnings.length} 条`);
    for (const warning of warnings.slice(0, 8)) lines.push(`  - ⚠ ${warning}`);
  }
  if (!gateway) {
    lines.push('- 网关：未探测（加 `--gateway <baseURL>` 可探测 5 项能力）');
  } else if (gateway.error && !(gateway.items ?? []).length) {
    lines.push(`- 网关：自检未执行（${firstLine(gateway.error)}）`);
  } else if (!gateway.reachable) {
    lines.push('- 网关：不可达，未验证任何能力');
  } else if (gateway.ok) {
    lines.push('- 网关：5 项可用（可当取证 agent 用）');
  } else {
    const failed = (gateway.items ?? []).filter((item) => !item.ok && !item.optional);
    lines.push(`- 网关：存在失败项 ${failed.map((x) => x.id).join('/') || '(未记录)'}`);
  }
  if (mounts.collected) {
    lines.push(`- 镜像挂载：${mounts.total} 个（${(mounts.cases ?? []).length} 个案件有 mounts.json）`);
  } else {
    lines.push(`- 镜像挂载：未采集（${mounts.reason ?? '未找到案件目录'}）`);
  }
  lines.push('');

  if (doctor && !doctor.error) {
    lines.push('## 检查项');
    lines.push('');
    lines.push('| 状态 | 项 | 值 |');
    lines.push('|---|---|---|');
    for (const item of doctor.checks ?? []) {
      lines.push(`| ${item.warn ? '⚠' : '✓'} | ${String(item.name ?? '').replace(/\|/g, '\\|')} | ${String(item.value ?? '').replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }

  if (gateway) {
    lines.push('## 网关能力自检');
    lines.push('');
    if (gateway.error) lines.push(`自检未执行：${firstLine(gateway.error)}`, '');
    lines.push(`地址：${gateway.baseURL ?? '(未记录)'}；模型：${gateway.model ?? '(未取到)'}`);
    lines.push('');
    lines.push('| 状态 | 项 | 细节 | 耗时 |');
    lines.push('|---|---|---|---|');
    for (const item of gateway.items ?? []) {
      const mark = item.ok ? '✓' : (item.optional ? '○' : '×');
      lines.push(`| ${mark} | ${item.label ?? item.id} | ${String(item.detail ?? '').replace(/\|/g, '\\|')} | ${item.ms ?? ''} ms |`);
    }
    if (!(gateway.items ?? []).length) lines.push('| — | (无结果) | 未拿到自检结果 | — |');
    lines.push('');
  }

  lines.push('## 镜像挂载（案件级）');
  lines.push('');
  if (!mounts.collected) {
    lines.push(`未采集：${mounts.reason ?? '未找到案件目录'}。挂载记录在「<案件目录>/mounts.json」，不是 DSH_HOME。`);
  } else if (!(mounts.cases ?? []).length) {
    lines.push(`已扫描 ${mounts.dir ?? '(未知目录)'}：没有案件目录，或案件里没有 mounts.json。`);
  } else if (!mounts.total) {
    lines.push(`已扫描 ${mounts.dir ?? '(未知目录)'}：${(mounts.cases ?? []).length} 个案件，当前无活动挂载。`);
  } else {
    lines.push('| 案件 | 挂载数 | 盘符 |');
    lines.push('|---|---|---|');
    for (const row of mounts.cases) {
      lines.push(`| ${row.id}${row.error ? `（${row.error}）` : ''} | ${row.count} | ${(row.points ?? []).join(', ') || '—'} |`);
    }
    lines.push('');
    lines.push(`合计：${mounts.total} 个。`);
  }
  lines.push('');

  lines.push('## 启动日志（最后 20 行）');
  lines.push('');
  if (!bootTail.length) lines.push('（没有启动日志：未启动过，或 `DFIR_BOOT_LOG=off`）');
  else {
    lines.push('```text');
    lines.push(...bootTail);
    lines.push('```');
  }
  lines.push('');

  lines.push('## 路径');
  lines.push('');
  lines.push(`- 插件根：${env.root ?? '(未知)'}`);
  lines.push(`- DSH_HOME：${env.dshHome ?? '(未知)'}`);
  lines.push(`- profile：${env.profile ?? '(未知)'}`);
  lines.push(`- 工作目录：${env.cwd ?? '(未知)'}`);
  lines.push(`- 案件目录：${env.casesDir ?? mounts.dir ?? '(未知)'}`);
  lines.push('');
  return lines.join('\n');
}

function collectDoctor() {
  try {
    const out = execFileSync(process.execPath, [join(ROOT, 'tools/doctor.mjs'), '--json'], { encoding: 'utf8', cwd: ROOT, timeout: 120000 });
    return JSON.parse(out);
  } catch (error) {
    const detail = String(error?.stdout || error?.stderr || error?.message || error);
    try { return JSON.parse(detail); } catch { return { error: detail.trim() || 'doctor 执行失败' }; }
  }
}

function collectBootTail(home) {
  const file = join(home, 'baoandfir-boot.log');
  if (!existsSync(file)) return { file, tail: [] };
  try { return { file, tail: tailLines(readFileSync(file, 'utf8'), 20) }; }
  catch (error) { return { file, tail: [`（读取失败：${error.message}）`] }; }
}

/** Mounts are per case; a missing cases directory is "not collected", not "zero". */
export function collectCaseMounts(casesDir) {
  if (!casesDir || !existsSync(casesDir)) {
    return { collected: false, reason: `未找到案件目录：${casesDir || '(未指定)'}`, dir: casesDir ?? null, total: 0, cases: [] };
  }
  let entries;
  try { entries = readdirSync(casesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()); }
  catch (error) { return { collected: false, reason: `案件目录不可读：${error.message}`, dir: casesDir, total: 0, cases: [] }; }
  const cases = [];
  for (const entry of entries) {
    const file = join(casesDir, entry.name, 'mounts.json');
    if (!existsSync(file)) continue;
    try { cases.push({ id: entry.name, summary: summarizeMounts(readFileSync(file, 'utf8')) }); }
    catch (error) { cases.push({ id: entry.name, summary: { count: 0, points: [], error: `读取失败：${error.message}` } }); }
  }
  return summarizeMountsForCases({ dir: casesDir, cases });
}

function collectGateway(argv) {
  const idx = argv.indexOf('--gateway');
  if (idx < 0) return null;
  const baseURL = argv[idx + 1];
  if (!baseURL || baseURL.startsWith('--')) throw new Error('--gateway 需要一个 baseURL');
  const args = [join(ROOT, 'tools/gateway-selftest.mjs'), '--base', baseURL, '--json'];
  const keyIdx = argv.indexOf('--key');
  if (keyIdx >= 0 && argv[keyIdx + 1]) args.push('--key', argv[keyIdx + 1]);
  const modelIdx = argv.indexOf('--model');
  if (modelIdx >= 0 && argv[modelIdx + 1]) args.push('--model', argv[modelIdx + 1]);
  try {
    return JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', cwd: ROOT, timeout: 180000 }));
  } catch (error) {
    const stdout = String(error?.stdout || '');
    try { return JSON.parse(stdout); }
    catch {
      return {
        ok: false, reachable: false, baseURL, items: [],
        error: `自检脚本未产出结果：${firstLine(error?.stderr || error?.message || error) || '未知原因'}`,
      };
    }
  }
}

function argValue(argv, name) {
  const idx = argv.indexOf(name);
  if (idx < 0) return null;
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个值`);
  return value;
}

function main() {
  const argv = process.argv.slice(2);
  const home = dshHome();
  const casesDir = argValue(argv, '--cases') || join(process.cwd(), 'cases');
  const gateway = collectGateway(argv);
  const boot = collectBootTail(home);
  const report = {
    doctor: collectDoctor(),
    bootTail: boot.tail,
    bootLog: boot.file,
    mounts: collectCaseMounts(casesDir),
    gateway,
    env: {
      root: ROOT,
      dshHome: home,
      profile: process.env.DSH_PROFILE || '(未设置)',
      cwd: process.cwd(),
      casesDir,
    },
  };

  if (argv.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return; }

  const markdown = renderEnvReport(report);
  const out = argValue(argv, '--out');
  if (out) {
    writeFileSync(out, markdown + '\n', 'utf8');
    console.log(`已写入 ${out}`);
  } else {
    console.log(markdown);
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try { main(); }
  catch (error) { console.error(error?.stack || String(error)); process.exit(2); }
}