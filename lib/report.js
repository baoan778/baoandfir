/**
 * Markdown report generation. Pure formatting; the caller supplies the case,
 * the latest answer per question, the notes, and (Pro) verification records.
 *
 * Lite is deliberately terse: answer / basis / confidence / blocked reason.
 * Pro keeps the full answer table, verification column, blocked/unblock,
 * timeline, findings and appendix.
 */

import { answerHash } from './case-store.js';
import {questionCoverage,isIntakeQuestion} from './lite-task.js';

function cell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function answerStatus(a) {
  if (!a) return '未答';
  return a.status ?? 'answered';
}

/**
 * One-line accounting for a ledger that carries superseded rows.
 *
 * `readAnswers` keeps only the latest row per question, which is right for the
 * answer table but hides two facts a reviewer needs: how many physical rows the
 * ledger holds, and which questions were answered more than once. On 2026-11-30
 * a case had 19 questions / 22 rows (Q7 re-answered with supersedes, Q8 blocked
 * three times); the report said 19 while the file said 22, and the operator
 * "fixed" it by editing report.md with a shell command — an edit the next
 * dfir_report would silently revert. Emitting the line here removes the reason
 * to hand-edit a versioned artefact.
 */
export function ledgerLine(rows) {
  if (!Array.isArray(rows) || !rows.length) return '';
  const counts = new Map();
  for (const r of rows) if (r && typeof r.questionId === 'string') counts.set(r.questionId, (counts.get(r.questionId) ?? 0) + 1);
  const dups = [...counts].filter(([, n]) => n > 1).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  if (!dups.length) return '';
  return `> **账本口径**：answers.jsonl 共 ${rows.length} 条记录 / ${counts.size} 题；重复题号 ${dups.map(([id, n]) => `${id}×${n}`).join('、')}（本报告按最新一条统计，历史版本保留在 answers.jsonl）。`;
}

/**
 * 按取数面归组的一行。只在账本里确实登记过 `cluster` 时出现。
 *
 * 复盘时最有用的不是"答了几题"，而是"几个文件答出了这些题"——2026-11-30 那场
 * `dididi.saz` 一个文件出 4 题、`base.apk` 一个文件出 4 题，这两句比答案表更能
 * 说明下一轮该往哪儿投人。每题只取最新一条，避免历史版本把同一题算两遍。
 */
export function clusterLine(rows) {
  if (!Array.isArray(rows) || !rows.length) return '';
  const latest = new Map();
  for (const r of rows) if (r && typeof r.questionId === 'string') latest.set(r.questionId, r);
  const by = new Map();
  for (const r of latest.values()) {
    const c = String(r.cluster ?? '').trim();
    if (!c) continue;
    if (!by.has(c)) by.set(c, []);
    by.get(c).push(r.questionId);
  }
  if (!by.size) return '';
  const parts = [...by.entries()].sort((a, b) => b[1].length - a[1].length).map(([c, ids]) => `${c} → ${ids.sort().join('/')}`);
  return `> **取数面**：${parts.join('；')}`;
}

export function renderReport({ caseObj, answers, notes = [], verifications = new Map(), mode = 'pro', ledgerRows = null }) {
  const lines = [];
  const answerRows = answers instanceof Map ? [...answers.values()] : [];
  const questionIds = new Set((caseObj.questions ?? []).map((q) => q.id));
  const lite = mode === 'lite';

  lines.push(`# ${caseObj.caseName ?? caseObj.caseId} — 取证${lite ? '答案' : '分析'}报告`, '');
  if(lite){const coverage=questionCoverage(caseObj,answers);lines.push(`真实题目：登记 ${coverage.registered}/${coverage.expected}；用户排除 ${coverage.excluded.length}；正式回答 ${coverage.answered}/${coverage.required}；阻塞 ${coverage.blocked.length}；未答 ${coverage.pending.length}。`,coverage.intakeComplete?'':'题单尚未完整登记，占位题不计任务完成。',`任务完成：${coverage.complete?'是':'否'}。`,'');
    // `readAnswers` collapses to one row per question, so a re-answer (supersede)
    // or a repeated blocked row is invisible in the report while the ledger keeps
    // every version. State the accounting here instead (see ledgerLine).
    const led = ledgerLine(ledgerRows);
    if (led) lines.push(led, '');
    const clu = clusterLine(ledgerRows);
    if (clu) lines.push(clu, '');
  }
  if (!lite) {
    lines.push('## 1. 基本信息', '');
    lines.push(`- 案件编号：${caseObj.caseId}`);
    lines.push(`- 场景：${caseObj.scenario ?? 'competition'}`);
    lines.push(`- 时区：${caseObj.timezone ?? 'Asia/Shanghai'}`);
    lines.push(`- 开案时间：${caseObj.createdAt ?? ''}`);
    if (caseObj.goldeneyes && caseObj.goldeneyes.available) {
      lines.push(`- 火眼案件：${caseObj.goldeneyes.caseNumber ?? caseObj.goldeneyes.cid ?? '(未命名)'}`);
    }
    lines.push('');
  }

  lines.push(lite ? '## 1. 检材' : '## 2. 检材清单', '');
  lines.push('| ID | 路径 | 类型 | 大小(bytes) | SHA-256 |');
  lines.push('|---|---|---|---:|---|');
  for (const e of caseObj.evidence ?? []) {
    lines.push(
      `| ${cell(e.id)} | ${cell(e.path)} | ${cell(e.kind)} | ${e.size ?? ''} | ${cell(e.sha256 ?? '(目录，未逐文件哈希)')} |`,
    );
  }
  lines.push('');

  lines.push(lite ? '## 2. 答案' : '## 3. 问题与答案', '');
  if (lite) {
    lines.push('| 题号 | 答案 | 依据（证据） | 置信度 | 状态 |');
    lines.push('|---|---|---|---|---|');
  } else {
    lines.push('| 题号 | 问题 | 答案 | 状态 | 验证 | 依据 | 证据 | 置信度 |');
    lines.push('|---|---|---|---|---|---|---|---|');
  }
  const ordered = [];
  for (const q of caseObj.questions ?? []) {
    if(lite && isIntakeQuestion(q))continue;
    if(lite && q.excluded){ordered.push({id:q.id,text:q.text,a:{answer:'用户明确跳过',basis:q.excludeReason || '',status:'user_excluded'}});continue;}
    ordered.push({ id: q.id, text: q.text ?? '', a: answers instanceof Map ? answers.get(q.id) : undefined });
  }
  for (const a of answerRows) {
    if (!questionIds.has(a.questionId) && !(caseObj.retiredQuestions || []).some(q=>q.id===a.questionId)) ordered.push({ id: a.questionId, text: '(未在问题清单)', a });
  }
  for (const row of ordered) {
    const a = row.a;
    if (lite) {
      lines.push(
        `| ${cell(row.id)} | ${cell(a?.answer ?? '')} | ${cell(a?.basis ?? '')} | ${cell(a?.confidence ?? '')} | ${cell(
          answerStatus(a),
        )} |`,
      );
    } else {
      const v = verifications instanceof Map ? verifications.get(row.id) : undefined;
      const vText = v
        ? v.answerHash === answerHash(a ?? '')
          ? v.verdict === 'pass' && v.independent !== true
            ? 'single-source'
            : v.verdict
          : 'stale'
        : a
          ? 'unverified'
          : '';
      lines.push(
        `| ${cell(row.id)} | ${cell(row.text)} | ${cell(a?.answer ?? '')} | ${cell(answerStatus(a))} | ${cell(
          vText,
        )} | ${cell(a?.basis ?? '')} | ${cell(
          Array.isArray(a?.evidenceRefs) ? a.evidenceRefs.join(', ') : '',
        )} | ${cell(a?.confidence ?? '')} |`,
      );
    }
  }
  lines.push('');

  const blocked = ordered.filter((r) => r.a && (r.a.status === 'blocked' || r.a.status === 'not_determinable'));
  if (blocked.length > 0) {
    lines.push(lite ? '## 3. Blocked' : '## 4. Blocked / 未决', '');
    for (const r of blocked) {
      const cond = r.a?.unblockCondition ? `；解锁条件：${r.a.unblockCondition}` : '';
      lines.push(`- ${r.id}：${cell(r.a?.answer ?? '')}${cond}`);
    }
    lines.push('');
  }

  if (!lite) {
    lines.push('## 5. 时间线', '');
    const timeline = notes.filter((n) => n.kind === 'timeline');
    if (timeline.length === 0) {
      lines.push('（无）');
    } else {
      lines.push('| 事件时间 | 描述 | 来源 | 证据 |');
      lines.push('|---|---|---|---|');
      for (const n of timeline) {
        lines.push(
          `| ${cell(n.occurredAt ?? '')} | ${cell(n.text)} | ${cell(n.source ?? '')} | ${cell(n.evidenceRef ?? '')} |`,
        );
      }
    }
    lines.push('');

    lines.push('## 6. 关键发现与假设', '');
    for (const n of notes.filter((x) => x.kind !== 'timeline')) {
      lines.push(`- [${n.kind}] ${n.text}${n.source ? `（来源：${n.source}）` : ''}`);
    }
    if (notes.filter((x) => x.kind !== 'timeline').length === 0) lines.push('（无）');
    lines.push('');

    lines.push('## 7. 附录', '');
    lines.push('- 工具版本与采集命令：见 case 目录下 notes.jsonl 的 source 字段。');
    lines.push('- 中间产物：artifacts/。');
    lines.push('- 验证记录：verifications.jsonl；答案以 answers.jsonl 为准。');
    if (answerRows.some((a) => a.answerFormat || a.submitValue)) {
      lines.push('- 竞技轨答案/WP：writeups/index.json + writeups/<qid>.md；逐字提交值见 WP front matter。');
      lines.push('- 平台提交账本：submissions.jsonl（correct/wrong/cooldown/error）。');
    }
    lines.push('');
  } else {
    lines.push('> 本报告为 Lite 模式产物：答案/依据/置信度三项；复核由人工完成，报告不声称已独立验证。', '');
  }

  return lines.join('\n');
}
