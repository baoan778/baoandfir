/**
 * Answer ledger / WP / submission gate for competition platforms.
 *
 * The point is to make the expensive failure mode impossible:
 * a Worker can find evidence, but nothing reaches a platform `submit_answer`
 * until a Checker pass, a ready writeup, an exact submit value, and an attempt
 * budget all agree. The gate lives beside the case, not in a chat summary.
 *
 * Files:
 *   writeups/index.json       — per-question metadata
 *   writeups/<qid>.md         — WP body (front matter + prose)
 *   submissions.jsonl         — every platform attempt (correct/wrong/cooldown/error)
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import {
  answerHash,
  appendJsonl,
  readAnswers,
  readCase,
  readJsonl,
  readLatestVerifications,
  slug,
  timestamp,
} from './case-store.js';

const WRITEUP_DIR = 'writeups';
const WRITEUP_INDEX = 'index.json';
const SUBMISSIONS = 'submissions.jsonl';

function writeupDir(caseDir) {
  return join(caseDir, WRITEUP_DIR);
}

export function writeupPath(caseDir, questionId) {
  return join(writeupDir(caseDir), `${slug(String(questionId))}.md`);
}

/** Windows compares paths case-insensitively; keep one canonical form. */
function canon(path) {
  const value = String(path);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** Whether `child` resolves inside `parent` (path-segment aware). */
function isInside(parent, child) {
  const base = canon(resolve(parent));
  const target = canon(resolve(child));
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

async function readWriteupIndex(caseDir) {
  try {
    return JSON.parse(await readFile(join(writeupDir(caseDir), WRITEUP_INDEX), 'utf8'));
  } catch {
    return {};
  }
}

async function writeWriteupIndex(caseDir, index) {
  await mkdir(writeupDir(caseDir), { recursive: true });
  await writeFile(join(writeupDir(caseDir), WRITEUP_INDEX), JSON.stringify(index, null, 2), 'utf8');
}

export async function readWriteup(caseDir, questionId) {
  const index = await readWriteupIndex(caseDir);
  const meta = index[questionId];
  if (!meta) return null;
  // index.json stores a path that a human (or an earlier version) may have
  // written absolute. Never read exactly what it names: keep the stored path
  // only when it resolves inside this case's writeups/, otherwise fall back to
  // the derived path. Otherwise a tampered index turns `dfir_writeup show` into
  // a file-read primitive for the rest of the machine.
  const root = writeupDir(caseDir);
  const expected = writeupPath(caseDir, questionId);
  const storedRaw = typeof meta.path === 'string' && meta.path.trim() !== '' ? resolve(meta.path) : expected;
  const inside = isInside(root, storedRaw);
  const file = inside ? storedRaw : expected;
  const content = existsSync(file) ? await readFile(file, 'utf8') : '';
  return { ...meta, path: file, pathRejected: inside ? undefined : storedRaw, content };
}

export async function listWriteups(caseDir) {
  const index = await readWriteupIndex(caseDir);
  return Object.values(index).sort((a, b) => String(a.questionId).localeCompare(String(b.questionId)));
}

function validateContent({ content, submitValue, answerFormat = '', answer, checker, allowSelfCheck = false }) {
  const errors = [];
  const warnings = [];
  if (!answerFormat) errors.push('缺少 answerFormat（平台逐字格式；先读 get_question 的 answer_format）');
  if (content.length < 100) errors.push(`writeup 只有 ${content.length} 字，平台通常要求 ≥100 字`);
  if (!submitValue) errors.push('缺少 submitValue（平台逐字提交值）');
  else if (!content.includes(submitValue)) warnings.push(`WP 正文没有逐字出现 submitValue：${submitValue}`);
  if (!checker || checker.verdict !== 'pass') errors.push('没有 Checker pass；不能把 WP 标成 ready');
  if (checker && checker.independent !== true && !(allowSelfCheck && checker.selfCheck === true)) {
    errors.push('Checker pass 不是独立复核（single-source）');
  }
  if (checker && checker.selfCheck === true && !allowSelfCheck) errors.push('selfCheck 不能作为 Pro 的 ready 依据');
  if (checker && checker.selfCheck === true && allowSelfCheck) warnings.push('Lite 人工复核模式：selfCheck 仅作记录，不冒充独立 Checker');
  if (!answer) errors.push('本地 answers.jsonl 没有这道题');
  if (answer && answer.status !== 'answered') errors.push(`answer.status=${answer.status}，只有 answered 才能 ready`);
  return { errors, warnings };
}

export async function saveWriteup(caseDir, {
  questionId,
  content,
  answerFormat = '',
  submitValue = '',
  checkerVerdict = 'auto',
  notes = '',
  mode = 'pro',
} = {}) {
  const caseObj = await readCase(caseDir);
  const answers = await readAnswers(caseDir);
  const answer = answers.get(questionId);
  if (!answer) throw new Error(`${questionId} 没有 dfir_answer 记录；先把候选答案写入本地台账`);
  const latest = await readLatestVerifications(caseDir);
  const checker = latest.get(questionId) || null;
  const exact = String(submitValue || answer.submitValue || answer.answer || '');
  const format = String(answerFormat || answer.answerFormat || '');
  const body = String(content ?? '').trim();
  const { errors, warnings } = validateContent({ content: body, submitValue: exact, answerFormat: format, answer, checker, allowSelfCheck: mode === 'lite' });
  if (checkerVerdict !== 'auto' && checkerVerdict !== 'pass' && checker?.verdict !== 'pass') {
    errors.push(`writeup 传来的 checkerVerdict=${checkerVerdict}，但账本没有 pass`);
  }
  const status = errors.length === 0 ? 'ready' : 'draft';
  const path = writeupPath(caseDir, questionId);
  await mkdir(writeupDir(caseDir), { recursive: true });
  const front = [
    '---',
    `questionId: ${questionId}`,
    `answer: ${JSON.stringify(String(answer.answer ?? ''))}`,
    `submitValue: ${JSON.stringify(exact)}`,
    `answerFormat: ${JSON.stringify(format)}`,
    `checker: ${checker?.verdict ?? 'none'}`,
    `answerHash: ${answerHash(answer)}`,
    `status: ${status}`,
    '---',
    '',
  ].join('\n');
  await writeFile(path, `${front}${body}\n`, 'utf8');
  const index = await readWriteupIndex(caseDir);
  index[questionId] = {
    questionId,
    path,
    status,
    chars: body.length,
    submitValue: exact,
    answerFormat: format,
    checker: checker?.verdict ?? 'none',
    checkerIndependent: checker?.independent === true,
    answerHash: answerHash(answer),
    questions: (caseObj.questions ?? []).filter((q) => q.id === questionId).map((q) => q.text),
    updatedAt: timestamp(),
    notes: String(notes ?? ''),
  };
  await writeWriteupIndex(caseDir, index);
  return { questionId, path, status, chars: body.length, submitValue: exact, answerFormat: format, errors, warnings };
}

export async function validateWriteup(caseDir, { questionId, submitValue = '', answerFormat = '', mode = 'pro' } = {}) {
  const meta = await readWriteup(caseDir, questionId);
  if (!meta) return { questionId, ok: false, status: 'missing', errors: ['没有 WP 文件'] };
  const answers = await readAnswers(caseDir);
  const answer = answers.get(questionId);
  const latest = await readLatestVerifications(caseDir);
  const checker = latest.get(questionId) || null;
  const exact = String(submitValue || meta.submitValue || answer?.submitValue || answer?.answer || '');
  const format = String(answerFormat || meta.answerFormat || answer?.answerFormat || '');
  const { errors, warnings } = validateContent({ content: meta.content, submitValue: exact, answerFormat: format, answer, checker, allowSelfCheck: mode === 'lite' });
  return {
    questionId,
    ok: errors.length === 0,
    status: errors.length === 0 ? 'ready' : 'draft',
    path: meta.path,
    chars: meta.content.length,
    submitValue: exact,
    answerFormat: format,
    errors,
    warnings,
  };
}

function attemptCounts(records, questionId) {
  const rows = records.filter((r) => r.questionId === questionId);
  return {
    correct: rows.filter((r) => r.result === 'correct').length,
    wrong: rows.filter((r) => r.result === 'wrong').length,
    cooldown: rows.filter((r) => r.result === 'cooldown').length,
    error: rows.filter((r) => r.result === 'error').length,
    last: rows.length ? rows[rows.length - 1] : null,
  };
}

export async function readSubmissions(caseDir) {
  return readJsonl(join(caseDir, SUBMISSIONS));
}

export async function precheckSubmission(caseDir, {
  questionId,
  submitValue = '',
  answerFormat = '',
  newEvidence = '',
  formatRechecked = false,
  mode = 'pro',
} = {}) {
  const caseObj = await readCase(caseDir);
  const answers = await readAnswers(caseDir);
  const answer = answers.get(questionId);
  const latest = await readLatestVerifications(caseDir);
  const checker = latest.get(questionId) || null;
  const writeup = await validateWriteup(caseDir, { questionId, submitValue, answerFormat, mode });
  const exact = String(submitValue || answer?.submitValue || answer?.answer || '');
  const format = String(answerFormat || answer?.answerFormat || '');
  const records = await readSubmissions(caseDir);
  const attempts = attemptCounts(records, questionId);
  const reasons = [];
  if (!answer) reasons.push('本地台账没有这道题的 dfir_answer');
  else if (answer.status !== 'answered') reasons.push(`answer.status=${answer.status}，不是 answered`);
  if (!checker) reasons.push('没有 Checker 记录');
  else {
    if (checker.verdict !== 'pass') reasons.push(`Checker verdict=${checker.verdict}`);
    if (checker.selfCheck === true && mode !== 'lite') reasons.push('selfCheck 不能作为提交依据');
    if (checker.independent !== true && !(mode === 'lite' && checker.selfCheck === true)) reasons.push('Checker pass 不是独立复核');
    if (answer && checker.answerHash !== answerHash(answer)) reasons.push('Checker verdict 已 stale：答案/依据变了');
  }
  if (!exact) reasons.push('缺少 submitValue');
  if (answer?.submitValue && exact !== answer.submitValue) reasons.push(`submitValue 与台账 ${answer.submitValue} 不一致`);
  if (!format) reasons.push('缺少 answerFormat（逐字格式）');
  if (!writeup.ok) reasons.push(...writeup.errors.map((e) => `WP: ${e}`));
  if (attempts.correct > 0) reasons.push('这道题已经 correct；不要重复提交，直接补/覆写 writeup');
  if (attempts.wrong >= 2) reasons.push(`同题已错 ${attempts.wrong} 次；按模式规则 park，不再提交`);
  else if (attempts.wrong === 1 && (!newEvidence.trim() || !formatRechecked)) {
    reasons.push('同题已错 1 次；第二次提交必须同时给 newEvidence 和 formatRechecked=true');
  }
  return {
    questionId,
    allowed: reasons.length === 0,
    reasons,
    submitValue: exact,
    answerFormat: format,
    attempts,
    checker: checker ? { verdict: checker.verdict, independent: checker.independent, method: checker.method } : null,
    writeup,
    questions: (caseObj.questions ?? []).filter((q) => q.id === questionId).map((q) => q.text),
    warnings: writeup.warnings ?? [],
  };
}

export async function recordSubmission(caseDir, {
  questionId,
  result,
  submitValue = '',
  answerFormat = '',
  platform = '',
  note = '',
  mode = 'pro',
} = {}) {
  const allowed = ['correct', 'wrong', 'cooldown', 'error'];
  if (!allowed.includes(result)) throw new Error(`submission result must be one of ${allowed.join('/')}`);
  const pre = await precheckSubmission(caseDir, { questionId, submitValue, answerFormat, mode });
  await appendJsonl(join(caseDir, SUBMISSIONS), {
    questionId,
    result,
    submitValue: String(submitValue || pre.submitValue || ''),
    answerFormat: String(answerFormat || pre.answerFormat || ''),
    platform: String(platform || ''),
    note: String(note || ''),
    at: timestamp(),
    allowedBefore: pre.allowed,
    wrongBefore: pre.attempts.wrong,
  });
  const records = await readSubmissions(caseDir);
  const attempts = attemptCounts(records, questionId);
  const next = result === 'correct'
    ? 'writeup'
    : result === 'wrong'
      ? (attempts.wrong >= 2 ? 'park' : 'new-evidence-required')
      : 'retry-after-cooldown';
  return { questionId, result, attempts, next, gateWasAllowed: pre.allowed, reasons: pre.allowed ? [] : pre.reasons };
}

export async function submissionSummary(caseDir, questionId) {
  const records = await readSubmissions(caseDir);
  const attempts = attemptCounts(records, questionId);
  const writeup = await validateWriteup(caseDir, { questionId });
  return { questionId, attempts, writeup };
}
