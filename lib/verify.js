/**
 * Answer verification ledger.
 *
 * A verdict is bound to the exact answer text it reviewed (answerHash). If a
 * worker later edits the answer, the old verdict is stale and dfir_check says so.
 * This module is pure file logic; the tool wrapper adds workspace/case lookup.
 */

import {
  answerHash,
  appendVerification,
  readAnswers,
  readCase,
  readLatestVerifications,
} from './case-store.js';
import { readObservations } from './lite-observation.js';

const VERDICTS = new Set(['pass', 'fail', 'insufficient']);

/**
 * Independence used to be a self-report: `method` was a string the Checker typed
 * and `crossChecks` was a count, so `method:'wsl-mount'` plus any two strings
 * made a pass "independent" without a second body of evidence existing. Two
 * things remain, and they are checked against the case rather than taken:
 *
 *   1. a *recorded observation* whose tool family differs from the method the
 *      answer was derived with (the strong path — it exists in provenance.jsonl);
 *   2. cross-checks a reviewer could actually re-run: each one must either name
 *      a verification dimension (digest/offset/size/table/row/…) or be literally
 *      traceable to the answer's own basis, its evidence text, or an observation.
 *      Counting length is gone; two invented words no longer pass.
 *
 * `method` is still a declaration — but on its own it proves nothing: without a
 * differing observation, or without re-runnable cross-checks, `independent`
 * stays false and dfir_check reports single-source.
 */
const CHECK_DIMENSION =
  /(?:^|[^a-z0-9])(?:sha-?1|sha-?256|sha-?512|md5|hash|digest|checksum|offset|size|length|table|row|record|column|timestamp|mtime|ctime|line|count|index|signature|header|magic)(?:[^a-z0-9]|$)/i;

function squash(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** `dfir_source:query` and `ges` are different families; `wsl` and `wsl-mount` are not. */
function toolFamily(value) {
  const head = squash(value).split(/[:/|]/, 1)[0];
  // Access variants are one family: reading a disk through `wsl` and mounting it
  // with `wsl-mount` is the same route to the same bytes, so the pair must not
  // count as a second method by itself.
  return head.replace(/-mount$/, '').replace(/[^a-z0-9]+/g, '');
}

function observationText(row = {}) {
  const parts = [row.locator, row.artifactPath, ...(row.paths ?? []), ...(row.tables ?? []), ...(row.keys ?? []), ...(row.offsets ?? [])];
  return squash(parts.filter(Boolean).join(' '));
}

/** The texts a cross-check may be traced to: the answer's own evidence, never the verdict's. */
function crossCheckCorpus(answer = {}, observations = []) {
  const parts = [squash(answer.basis), squash(answer.answer)];
  for (const row of observations) parts.push(observationText(row));
  return parts.filter(Boolean);
}

function reRunnable(checks, corpus) {
  const kept = [];
  for (const raw of checks) {
    const s = squash(raw);
    if (s.length < 4) continue;
    const traceable = corpus.some((c) => c.includes(s));
    const dimension = CHECK_DIMENSION.test(s);
    if (traceable || dimension) kept.push({ raw: String(raw).trim(), traceable, dimension });
  }
  return kept;
}

/**
 * Rows written by a real tool run against this case, from a method other than the
 * one that produced the answer. Only these can carry a second body of evidence.
 */
function otherMethodObservations(rows, answerMethod) {
  const mine = toolFamily(answerMethod);
  return (rows ?? []).filter((row) => {
    if (!row || row.ok === false) return false;
    if (!row.outputDigest && !row.artifactPath) return false;
    const family = toolFamily(row.tool);
    if (!family) return false;
    return family !== mine;
  });
}

export async function verifyAnswer(caseDir, {
  questionId,
  verdict,
  basis,
  method,
  crossChecks = [],
  notes = '',
  selfCheck = false,
  actor = 'checker',
} = {}) {
  if (!questionId) throw new Error('dfir_verify requires questionId');
  if (!VERDICTS.has(verdict)) throw new Error(`dfir_verify verdict must be one of ${[...VERDICTS].join(', ')}`);
  if (!basis || !String(basis).trim()) throw new Error('dfir_verify requires basis (independent evidence)');
  if (verdict === 'fail' && !String(basis).trim()) throw new Error('fail verdict needs counter-evidence');
  if (verdict === 'insufficient' && !String(notes || basis).trim()) {
    throw new Error('insufficient verdict needs notes/basis describing the gap');
  }

  const caseObj = await readCase(caseDir);
  const answers = await readAnswers(caseDir);
  const answer = answers.get(questionId);
  if (!answer) throw new Error(`${questionId} 还没有答案，先 dfir_answer 再复核`);

  const hash = answerHash(answer);
  const answerMethod = answer.method ?? '';
  const checks = Array.isArray(crossChecks) ? crossChecks.filter(Boolean) : [];
  const observations = await readObservations(caseDir);
  const declaredDistinct = Boolean(toolFamily(method)) && toolFamily(method) !== toolFamily(answerMethod);
  const others = otherMethodObservations(observations, answerMethod);
  const verifiedChecks = reRunnable(checks, crossCheckCorpus(answer, observations));
  // Two independent paths, neither of them a bare assertion:
  //   - a second method actually ran on this case (declared AND observed);
  //   - or at least two cross-checks a reviewer could re-run.
  const hasOtherMethod = declaredDistinct && others.length > 0;
  const independent = Boolean(hasOtherMethod || verifiedChecks.length >= 2);

  const record = {
    questionId,
    answerHash: hash,
    answer: String(answer.answer ?? ''),
    verdict,
    basis: String(basis),
    method: method ?? '',
    crossChecks: checks,
    independent,
    // Why it counts as independent, so a later review can audit the decision
    // instead of re-deriving it from the Checker's own wording.
    independence: {
      declaredDistinct,
      otherMethodObservations: others.length,
      verifiedCrossChecks: verifiedChecks.map((c) => c.raw),
    },
    selfCheck: Boolean(selfCheck),
    notes: notes ? String(notes) : '',
    actor,
  };
  await appendVerification(caseDir, record);

  const latest = await readLatestVerifications(caseDir);
  const answersNow = await readAnswers(caseDir);
  let verified = 0;
  for (const q of caseObj.questions ?? []) {
    const a = answersNow.get(q.id);
    const v = latest.get(q.id);
    if (a && v && v.verdict === 'pass' && v.answerHash === answerHash(a)) verified += 1;
  }
  return {
    questionId,
    verdict,
    answerHash: hash,
    independent,
    selfCheck: Boolean(selfCheck),
    verified,
    total: (caseObj.questions ?? []).length,
  };
}

/** Current, non-stale pass count for a case. */
export async function verificationSummary(caseDir) {
  const caseObj = await readCase(caseDir);
  const answers = await readAnswers(caseDir);
  const latest = await readLatestVerifications(caseDir);
  let pass = 0;
  let singleSource = 0;
  let selfCheck = 0;
  let fail = 0;
  let insufficient = 0;
  let unverified = 0;
  let stale = 0;
  for (const q of caseObj.questions ?? []) {
    const a = answers.get(q.id);
    if (!a) continue;
    if (a.status === 'blocked' || a.status === 'not_determinable') {
      // blocked is a legitimate disposition; it does not need a verdict.
      continue;
    }
    const v = latest.get(q.id);
    if (!v) {
      unverified += 1;
      continue;
    }
    if (v.answerHash !== answerHash(a)) {
      stale += 1;
      continue;
    }
    if (v.verdict === 'pass') {
      if (v.selfCheck === true) selfCheck += 1;
      else if (v.independent === true) pass += 1;
      else singleSource += 1;
    } else if (v.verdict === 'fail') fail += 1;
    else insufficient += 1;
  }
  return { pass, singleSource, selfCheck, fail, insufficient, unverified, stale };
}
