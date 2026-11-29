/**
 * Deterministic case self-check. Pure file logic: no DSH context, so it can be
 * unit-tested with `node test/smoke.mjs` and reused by the dfir_check tool.
 */

import { stat } from 'node:fs/promises';
import {
  answerHash,
  hashFile,
  readAnswers,
  readAnswerHistory,
  readCase,
  readLatestVerifications,
  readNotes,
} from './case-store.js';

const GOLDENEYES_REF = /^Goldeneyes:\/\/[^/\s]+\/\d+#\d+$/i;

export async function inspectCase(caseDir, { rehash = false, mode = 'pro' } = {}) {
  const caseObj = await readCase(caseDir);
  const answers = await readAnswers(caseDir);
  const history = await readAnswerHistory(caseDir);
  const notes = await readNotes(caseDir);
  // Lite reads the ledger too: a recorded fail/stale/insufficient used to be
  // swallowed there, so the user saw an all-green check while dfir_verify said
  // otherwise. Lite still does not *require* a verdict (see the loop below).
  const latestVerifications = await readLatestVerifications(caseDir);
  const issues = [];

  const evidenceIds = new Set((caseObj.evidence ?? []).map((e) => e.id));
  const questions = Array.isArray(caseObj.questions) ? caseObj.questions : [];
  const questionIds = new Set(questions.map((q) => q.id));
  let answeredCount = 0;
  let blockedCount = 0;
  let verifiedCount = 0;

  // 1. per-question coverage + verification
  for (const q of questions) {
    const a = answers.get(q.id);
    if (!a) {
      issues.push({ code: 'unanswered', ref: q.id, message: `${q.id} 未回答：${q.text ?? ''}`.trim() });
      continue;
    }
    // Blocked answers are recorded, but they are not "answered": the report
    // already splits 正式回答 / 阻塞, and dfir_check must use the same words
    // (P2-3 / INC-018). Counting them here produced the 20/20-vs-8/20 mismatch.
    if (a.status === 'blocked' || a.status === 'not_determinable') blockedCount += 1;
    else answeredCount += 1;
    if (!a.basis || String(a.basis).trim() === '') {
      issues.push({ code: 'missing-basis', ref: q.id, message: `${q.id} 已作答但缺少依据（basis）` });
    } else if (String(a.basis).trim().length < 24) {
      issues.push({ code: 'weak-basis', ref: q.id, message: `${q.id} 的 basis 偏短，缺少可复核定位` });
    }
    if (a.status === 'blocked' || a.status === 'not_determinable') {
      issues.push({
        code: a.status === 'blocked' ? 'blocked' : 'not-determinable',
        ref: q.id,
        message: `${q.id} 被标记为 ${a.status}（未拿到可判定证据）`,
      });
      if (!a.unblockCondition) {
        issues.push({ code: 'blocked-no-unblock', ref: q.id, message: `${q.id} ${a.status} 但没有 unblockCondition` });
      }
    }
    if (a.inference && a.confidence === 'high') {
      issues.push({ code: 'inference-high-confidence', ref: q.id, message: `${q.id} 是推断答案却标了 high` });
    }
    if (a.status !== 'blocked' && a.status !== 'not_determinable') {
      const v = latestVerifications.get(q.id);
      if (!v) {
        // Lite does not *demand* a verdict (human review is the sanctioned path),
        // so a missing one stays silent there. Pro requires one.
        if (mode !== 'lite') {
          issues.push({ code: 'unverified', ref: q.id, message: `${q.id} 还没有 Checker verdict` });
        }
      } else if (v.answerHash !== answerHash(a)) {
        // A stale verdict is a real contradiction in both modes: someone changed
        // the answer after it was reviewed, and the green pass no longer applies.
        issues.push({ code: 'verification-stale', ref: q.id, message: `${q.id} 的 verdict 绑定的是旧答案` });
      } else if (v.verdict === 'fail') {
        issues.push({ code: 'verification-failed', ref: q.id, message: `${q.id} Checker 判 fail：${String(v.basis ?? '').slice(0, 80)}` });
      } else if (v.verdict === 'insufficient') {
        // `dfir_verify` is in the Lite ADMIN set, so a recorded "证据不足" must be
        // reported in Lite too — otherwise the user only ever sees green.
        issues.push({ code: 'verification-insufficient', ref: q.id, message: `${q.id} Checker 认为证据不足` });
      } else if (mode !== 'lite' && v.independent === false) {
        // single-source / self-check-only stay Pro-only: Lite's selfCheck is an
        // explicitly allowed path (see submission.js `mode === 'lite' && selfCheck`).
        issues.push({ code: 'single-source', ref: q.id, message: `${q.id} pass 但没有第二来源：本案无其他方法族的真实观测，且不足 2 条可核对 crossCheck` });
      } else if (mode !== 'lite' && v.selfCheck === true) {
        issues.push({ code: 'self-check-only', ref: q.id, message: `${q.id} 只有自查 pass；Pro 需要独立 Checker` });
      } else {
        verifiedCount += 1;
      }
    }
  }

  // 2. answer history conflicts (same question, different answer text)
  const byQuestion = new Map();
  for (const row of history) {
    if (!row || typeof row.questionId !== 'string') continue;
    const set = byQuestion.get(row.questionId) ?? new Set();
    set.add(String(row.answer ?? ''));
    byQuestion.set(row.questionId, set);
  }
  for (const [id, set] of byQuestion) {
    if (set.size > 1) {
      issues.push({ code: 'answer-conflict', ref: id, message: `${id} 有 ${set.size} 个不同版本的答案（保留历史，最新生效）` });
    }
  }

  // 2. answers that do not belong to the declared question list
  for (const [id, a] of answers) {
    if (questionIds.size > 0 && !questionIds.has(id)) {
      issues.push({ code: 'unknown-question', ref: id, message: `${id} 不在问题清单中` });
    }
    for (const ref of Array.isArray(a.evidenceRefs) ? a.evidenceRefs : []) {
      if (evidenceIds.has(ref)) continue;
      if (GOLDENEYES_REF.test(String(ref))) continue;
      issues.push({ code: 'unknown-evidence-ref', ref: id, message: `${id} 引用了未知证据：${ref}` });
    }
  }

  // 3. evidence still where we recorded it
  for (const e of caseObj.evidence ?? []) {
    try {
      await stat(e.path);
    } catch {
      issues.push({ code: 'evidence-missing', ref: e.id, message: `${e.id} 证据路径已不可访问：${e.path}` });
    }
  }

  // 4. optional hash re-verification (slow on multi-GB images, so opt-in)
  if (rehash) {
    for (const e of caseObj.evidence ?? []) {
      if (!e.sha256) continue;
      try {
        const actual = await hashFile(e.path);
        if (actual !== e.sha256) {
          issues.push({
            code: 'hash-drift',
            ref: e.id,
            message: `${e.id} 哈希漂移：记录 ${e.sha256.slice(0, 12)}…，现在 ${actual.slice(0, 12)}…`,
          });
        }
      } catch {
        // covered by evidence-missing above
      }
    }
  }

  // 5. timeline entries need an event time
  for (const note of notes) {
    if (note.kind === 'timeline' && !note.occurredAt) {
      issues.push({ code: 'timeline-missing-time', message: `时间线条目缺少 occurredAt：${String(note.text ?? '').slice(0, 60)}` });
    }
    if (note.kind === 'absence') {
      const text = `${note.text ?? ''} ${note.source ?? ''}`;
      if (!/(覆盖|coverage|索引|index|搜索|查了|范围|遍历|全盘|glob|grep|tool)/i.test(text)) {
        issues.push({ code: 'absence-without-coverage', message: `absence 笔记缺覆盖边界：${String(note.text ?? '').slice(0, 60)}` });
      }
    }
  }

  // 6. negative answers must say what was covered
  for (const q of questions) {
    const a = answers.get(q.id);
    if (!a || a.status === 'blocked' || a.status === 'not_determinable') continue;
    const negative = /^(无|没有|未发现|不存在|未找到|0|none|no)\b/i.test(String(a.answer ?? '').trim());
    if (!negative) continue;
    const text = `${a.basis ?? ''} ${a.answer ?? ''}`;
    if (!/(覆盖|coverage|索引|index|搜索|查了|范围|遍历|全盘|glob|grep|raw|挂载)/i.test(text)) {
      issues.push({ code: 'negative-without-coverage', ref: q.id, message: `${q.id} 是否定答案但 basis 没写检索覆盖范围` });
    }
  }

  const next = buildNext(stepsFrom(issues));
  return {
    caseId: caseObj.caseId,
    counts: {
      questions: questions.length,
      answered: answeredCount,
      blocked: blockedCount,
      verified: verifiedCount,
      notes: notes.length,
      issues: issues.length,
    },
    issues,
    next,
  };
}

function stepsFrom(issues) {
  const steps = [];
  const codes = new Set(issues.map((i) => i.code));
  if (codes.has('unanswered')) steps.push('先回答未完成的题；拿不到证据就记录 blocked，并说明卡点');
  if (codes.has('missing-basis')) steps.push('为已作答的题补 basis（文件/键值/命令与输出片段）');
  if (codes.has('weak-basis')) steps.push('basis 要有可复核定位：文件/键/偏移/事件 id/命令与输出片段');
  if (codes.has('blocked-no-unblock')) steps.push('给 blocked 题补 unblockCondition（什么证据/操作能解锁）');
  if (codes.has('inference-high-confidence')) steps.push('推断答案不要标 high；降 medium/low 或补直接证据');
  if (codes.has('answer-conflict')) steps.push('同一题有多个不同答案：由 Lead/人工确认最新一版并写 supersedes');
  if (codes.has('unverified')) steps.push('Pro 下把答案交给 checker 复核并 dfir_verify；Lite 由人工复核');
  if (codes.has('verification-stale')) steps.push('答案改过，旧 verdict 已 stale；重新复核');
  if (codes.has('verification-failed')) steps.push('Checker 判 fail：修答案或补反证，不要直接提交');
  if (codes.has('verification-insufficient')) steps.push('Checker 认为证据不足：补检材/换路径，或保持 blocked');
  if (codes.has('single-source')) steps.push('pass 但只有同路径证据：换一个工具/来源再复核');
  if (codes.has('self-check-only')) steps.push('自查 pass 不算独立复核；派 Checker 或人工复核');
  if (codes.has('hash-drift')) steps.push('停止分析：检材哈希漂移，重新核对原始检材并重新开案');
  if (codes.has('evidence-missing')) steps.push('确认检材挂载/路径是否变化，再继续，不要用替代文件冒充原检材');
  if (codes.has('timeline-missing-time')) steps.push('给时间线条目补 occurredAt（统一 UTC 或注明时区）');
  if (codes.has('absence-without-coverage')) steps.push('absence 笔记补覆盖边界：查了哪些路径/时间窗/工具、索引是否 covered');
  if (codes.has('negative-without-coverage')) steps.push('否定答案补 coverage：搜索范围/工具/索引状态；零命中不等于不存在');
  if (codes.has('unknown-evidence-ref')) steps.push('修正答案里的证据引用，或先补登记该证据');
  return steps;
}

function buildNext(steps) {
  return steps.slice(0, 3);
}
