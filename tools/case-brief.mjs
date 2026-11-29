#!/usr/bin/env node
/**
 * Case brief: one screen a new session can read before touching a case.
 *
 * The preset already keeps state in `cases/<案>/case.json` etc., but a fresh
 * session does not automatically know which cases exist, what is blocked, or
 * where the evidence lives. A common design writes a marked block into
 * `AGENTS.md` at index time. We keep the *content* but reject that automatic
 * injection:
 *   - `cases/` is gitignored, `AGENTS.md` at the repo root is not; a brief there
 *     would put case data into the repository (SECURITY.md trust model);
 *   - several sessions share one `AGENTS.md`, so a case summary becomes an
 *     instruction injected into unrelated work.
 * Default write target is therefore `<caseDir>/CASE-BRIEF.md`; any other path
 * needs an explicit `--out`, and the CLI warns when it leaves the case dir.
 *
 * Usage:
 *   node tools/case-brief.mjs --case cases/my-case                    # stdout
 *   node tools/case-brief.mjs --case cases/my-case --write            # <case>/CASE-BRIEF.md
 *   node tools/case-brief.mjs --case cases/my-case --out D:/share/brief.md
 *   node tools/case-brief.mjs --json
 *
 * Exit codes: 0 brief produced · 2 case directory missing/unreadable.
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readAnswers, readCase, readMounts, readNotes } from '../lib/case-store.js';

export const BRIEF_START = '<!-- baoandfir-case-brief -->';
export const BRIEF_END = '<!-- /baoandfir-case-brief -->';

function shortHash(value) {
  const text = String(value ?? '');
  return text ? text.slice(0, 12) : '(无)';
}

function fmtSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/** Timeline range from case notes (only entries with a parseable time). */
export function timeRange(notes = []) {
  const times = notes
    .filter((note) => note?.kind === 'timeline')
    .map((note) => Date.parse(note.occurredAt ?? note.time ?? note.timestamp ?? ''))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (!times.length) return { from: null, to: null, count: 0 };
  return { from: new Date(times[0]).toISOString(), to: new Date(times[times.length - 1]).toISOString(), count: times.length };
}

/** Pure: everything the brief needs, derived from already-read case state. */
export function buildBrief({ caseObj = {}, answers = new Map(), notes = [], mounts = [], generatedAt = new Date().toISOString() } = {}) {
  const questions = Array.isArray(caseObj.questions) ? caseObj.questions : [];
  const answerRows = answers instanceof Map ? [...answers.values()] : [];
  const blocked = answerRows.filter((row) => row.status === 'blocked' || row.status === 'not_determinable');
  const answered = answerRows.filter((row) => !['blocked', 'not_determinable'].includes(row.status));
  const partial = answered.filter((row) => row.status === 'partial');
  return {
    generatedAt,
    caseId: caseObj.caseId ?? '',
    caseName: caseObj.caseName ?? '',
    scenario: caseObj.scenario ?? '',
    caseDir: caseObj.caseDir ?? '',
    timezone: caseObj.timezone ?? '',
    evidence: Array.isArray(caseObj.evidence) ? caseObj.evidence : [],
    questions: questions.length,
    answered: answered.length,
    partial: partial.length,
    blocked: blocked.length,
    unanswered: questions.filter((q) => !answers.has?.(q.id)).length,
    blockedRows: blocked.map((row) => ({
      questionId: row.questionId,
      answer: String(row.answer ?? '').slice(0, 160),
      unblockCondition: String(row.unblockCondition ?? ''),
    })),
    mounts: (Array.isArray(mounts) ? mounts : []).map((mount) => ({
      mountPoint: mount?.mountPoint ?? mount?.point ?? '',
      image: String(mount?.imagePath ?? mount?.image ?? '').split(/[\\/]/).pop(),
      mode: mount?.mode ?? '',
    })),
    timeline: timeRange(notes),
  };
}

export function renderBrief(brief) {
  const lines = [];
  lines.push(BRIEF_START);
  lines.push(`# 案件简报：${brief.caseName || brief.caseId || '(未命名案件)'}`);
  lines.push('');
  lines.push(`- 案号/ID：${brief.caseId || '(未知)'}${brief.scenario ? `；场景：${brief.scenario}` : ''}`);
  lines.push(`- 案件目录：${brief.caseDir || '(未知)'}`);
  lines.push(`- 时区：${brief.timezone || '(未记录)'}`);
  lines.push(`- 生成时间：${brief.generatedAt}`);
  if (brief.timeline?.count) lines.push(`- 数据时间范围：${brief.timeline.from} ~ ${brief.timeline.to}（${brief.timeline.count} 条时间线条目）`);
  lines.push('');
  lines.push('## 进度');
  lines.push('');
  lines.push(`- 题数 ${brief.questions}；已答 ${brief.answered}（其中 partial ${brief.partial}）；阻塞 ${brief.blocked}；未答 ${brief.unanswered}`);
  lines.push('');
  lines.push('## 检材');
  lines.push('');
  if (!brief.evidence.length) lines.push('（未登记检材）');
  else {
    lines.push('| eid | 类型 | 大小 | SHA-256（前 12） | 路径 |');
    lines.push('|---|---|---|---|---|');
    for (const item of brief.evidence) {
      lines.push(`| ${item.id ?? ''} | ${item.kind ?? ''} | ${fmtSize(item.size)} | ${shortHash(item.sha256)} | ${String(item.path ?? '').replace(/\|/g, '\\|')} |`);
    }
  }
  lines.push('');
  if (brief.blockedRows.length) {
    lines.push('## 阻塞（需要什么才能解锁）');
    lines.push('');
    for (const row of brief.blockedRows) {
      lines.push(`- ${row.questionId}：${row.answer || '(无答案文本)'}${row.unblockCondition ? `；解锁条件：${row.unblockCondition}` : '；**缺 unblockCondition**'}`);
    }
    lines.push('');
  }
  if (brief.mounts.length) {
    lines.push('## 挂载');
    lines.push('');
    for (const mount of brief.mounts) lines.push(`- ${mount.mountPoint} ← ${mount.image}${mount.mode ? `（${mount.mode}）` : ''}`);
    lines.push('');
  }
  lines.push('## 下一步');
  lines.push('');
  if (brief.unanswered) lines.push(`- 还有 ${brief.unanswered} 题未答：先 dfir_triage action=next，再按题取证。`);
  if (brief.blockedRows.some((row) => !row.unblockCondition)) lines.push('- 有 blocked 题没写 unblockCondition：dfir_answer 补上，否则报告无法说明卡点。');
  if (brief.blockedRows.length) lines.push(`- ${brief.blockedRows.length} 题阻塞：能补检材就补，补不了在报告里单列。`);
  if (!brief.unanswered && !brief.blockedRows.length) lines.push('- 题目已全部有结论：运行 dfir_check 复核后出 dfir_report。');
  lines.push('');
  lines.push('规则：本简报是索引，不是证据；答案必须回到 `dfir_source` / `dfir_tools` 的真实观测。');
  lines.push(BRIEF_END);
  return lines.join('\n');
}

/** Replace our marked block; never touch user text outside it. */
export function mergeBrief(existing, block) {
  const text = String(existing ?? '');
  const start = text.indexOf(BRIEF_START);
  const end = text.indexOf(BRIEF_END);
  if (start !== -1 && end > start) {
    const after = end + BRIEF_END.length;
    return `${text.slice(0, start)}${block}${text.slice(after)}`.replace(/\n{3,}/g, '\n\n');
  }
  if (!text.trim()) return `${block}\n`;
  return `${block}\n\n${text}`;
}

async function collect(caseDir) {
  const caseObj = await readCase(caseDir);
  const [answers, notes, mounts] = await Promise.all([readAnswers(caseDir), readNotes(caseDir), readMounts(caseDir)]);
  return buildBrief({ caseObj, answers, notes, mounts });
}

function latestCase(casesRoot) {
  if (!existsSync(casesRoot)) return null;
  const dirs = readdirSync(casesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(casesRoot, entry.name))
    .filter((dir) => existsSync(join(dir, 'case.json')))
    .map((dir) => ({ dir, mtime: statSync(dir).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return dirs[0]?.dir ?? null;
}

function argValue(argv, name) {
  const idx = argv.indexOf(name);
  if (idx < 0) return null;
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个值`);
  return value;
}

async function main() {
  const argv = process.argv.slice(2);
  const caseDir = argValue(argv, '--case') || latestCase(join(process.cwd(), 'cases'));
  if (!caseDir) {
    console.error('找不到案件目录：用 --case <dir> 指定，或先 dfir_open 建案（默认在 ./cases 下找最新）。');
    process.exit(2);
  }
  let brief;
  try { brief = await collect(caseDir); }
  catch (error) { console.error(`读取案件失败：${error.message}`); process.exit(2); }

  if (argv.includes('--json')) { console.log(JSON.stringify(brief, null, 2)); return; }

  const block = renderBrief(brief);
  const out = argValue(argv, '--out');
  const target = out || (argv.includes('--write') ? join(caseDir, 'CASE-BRIEF.md') : null);
  if (!target) { console.log(block); return; }
  const existing = existsSync(target) ? readFileSync(target, 'utf8') : '';
  writeFileSync(target, mergeBrief(existing, block), 'utf8');
  if (!target.startsWith(caseDir)) {
    console.log(`注意：${target} 在案件目录之外；把案件摘要写进仓库或共享目录前，确认不含检材细节/凭据。`);
  }
  console.log(`已写入 ${target}（只替换 ${BRIEF_START} … ${BRIEF_END} 之间的块）`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => { console.error(error?.stack || String(error)); process.exit(2); });
}