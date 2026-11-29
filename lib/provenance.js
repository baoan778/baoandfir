/**
 * Evidence provenance for answers.
 *
 * The old gate asked one question — "does `basis` contain 24 characters and a
 * word from a long list of generic nouns (文件|表|key|输出|记录…)" — and then let
 * the answer through. Every one of those nouns appears in the *question text*
 * and in any plausible-sounding narrative, so the gate passed wording, not
 * evidence. It also skipped whole evidence classes: `diskType()` only treated
 * disk/computer/mobile/server/app as managed, so memory dumps, packet captures,
 * databases, archives and single files needed nothing at all.
 *
 * This module replaces wording with provenance:
 *
 *   1. Every evidenceRef named in the answer must exist in the case.
 *   2. For every managed evidence the answer leans on, a *recorded observation*
 *      must exist whose output digest and locator were produced by a real tool
 *      run against that evidence.
 *   3. `basis` must cite one of those concrete locators — the path, sha256,
 *      offset, table/row, or artifact file — and quoting the question is not a
 *      citation.
 *   4. `blocked` / `not_determinable` are exempt from 3 but not from 1, and
 *      still require a recorded attempt (see the Lite runtime's own gate).
 *
 * Nothing here judges whether the answer is *correct*: that is the Checker's
 * job. It judges whether the answer is *traceable*, which is what a report has
 * to defend.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

/** Which evidence kinds carry analysis obligations. Everything is managed. */
export function evidenceClass(entry = {}) {
  const kind = String(entry.kind || '').toLowerCase();
  if (/\.apk$/i.test(String(entry.path || '')) || kind === 'app') return 'app';
  if (['disk', 'computer', 'mobile', 'server'].includes(kind)) return kind;
  // The old gate called these "other" and skipped them. They are not lesser
  // evidence: a memory dump or a pcap usually decides the case.
  const path = String(entry.path || '').toLowerCase();
  if (/\.(?:raw|mem|vmem|dmp|lime|bin)$/.test(path) || /memory|内存/i.test(kind)) return 'memory';
  if (/\.(?:pcap|pcapng|cap)$/.test(path) || /pcap|traffic|流量/i.test(kind)) return 'pcap';
  if (/\.(?:sqlite|db|sqlite3)$/.test(path) || /database|数据库/i.test(kind)) return 'database';
  if (/\.(?:zip|7z|rar|tar|gz|tgz|bz2|xz)$/.test(path) || /archive|压缩/i.test(kind)) return 'archive';
  return 'file';
}

/** Every managed class — i.e. all of them. Kept as a function for call sites. */
export function isManagedEvidence(_entry) {
  return true;
}

const BLOCKED_STATUS = new Set(['blocked', 'not_determinable']);
const TASK_NOISE = /^\s*(?:请|问[:：]?|题目[:：]?|要求[:：]?|【|\(|（|根据|结合|分析|判断|请判断|请分析|以下)/;

function normalizeText(value) {
  return String(value ?? '').replaceAll('\r\n', '\n').replace(/\s+/g, ' ').trim();
}

/**
 * Locator words that describe *the shape of a tool result*, not a place in the
 * evidence. `saveObservation` fills `locator: 'result'` when a tool reports no
 * address at all, and `dfir_source:query` fills the same when it was given no
 * path — so accepting them as citations let `basis: '... result ...'` satisfy
 * `no-concrete-locator`. They are vocabulary, exactly like the generic nouns
 * this module was written to replace.
 */
const GENERIC_LOCATORS = new Set([
  'result', 'results', 'stdout', 'stderr', 'output', 'outputs', 'ok', 'success',
  'data', 'done', 'none', 'null', 'text', 'log', 'logs', 'info', 'value', 'values',
  'artifact', 'attachment', 'response', 'reply',
]);

/** A locator is a citation only if it names something a narrative cannot invent. */
function isConcreteLocator(value) {
  const s = String(value ?? '').trim();
  // Stricter than the other token classes (>=4): a real locator carries a path,
  // a key, a table, an offset or a line number, so it is never this short.
  if (s.length < 8) return false;
  if (GENERIC_LOCATORS.has(s.toLowerCase())) return false;
  return true;
}

/**
 * The same file is recorded by different tools in different spellings:
 * `E:\case\artifacts\a.txt`, `/mnt/e/case/artifacts/a.txt`, and the
 * `artifacts/a.txt` an analyst actually writes in `basis`. Matching only the
 * exact recorded string rejected real citations (ISSUE-001: 12 questions could
 * only be recorded as blocked). These aliases add the shape the report uses.
 */
function artifactAliases(value) {
  const aliases = new Set();
  const raw = String(value ?? '').trim();
  if (raw.length < 8) return aliases;
  const posix = raw.replaceAll('\\', '/');
  aliases.add(posix);
  const rel = /(?:^|\/)((?:artifacts|artefacts)\/.*)$/i.exec(posix);
  if (rel) aliases.add(rel[1]);
  return aliases;
}

/** A digest is a citation: it cannot be produced by narrating the question. */
function citeableTokens(observation = {}) {
  const tokens = new Set();
  const add = (v) => {
    const s = String(v ?? '').trim();
    if (s.length >= 4) tokens.add(s);
  };
  const addPath = (v) => {
    for (const alias of artifactAliases(v)) tokens.add(alias);
  };
  add(observation.outputDigest);
  // Analysts quote the head of a digest, never the whole 64 hex characters, so
  // the short prefixes count as the same citation. Eight characters of SHA-256
  // are already far beyond what narration can guess.
  const digest = String(observation.outputDigest ?? '');
  if (/^[0-9a-f]{32,}$/i.test(digest)) for (const n of [8, 12, 16]) add(digest.slice(0, n));
  add(observation.artifactPath);
  addPath(observation.artifactPath);
  if (isConcreteLocator(observation.locator)) add(observation.locator);
  for (const value of observation.paths ?? []) {
    add(value);
    addPath(value);
  }
  for (const value of observation.keys ?? []) add(value);
  for (const value of observation.tables ?? []) add(value);
  for (const value of observation.offsets ?? []) add(value);
  return tokens;
}

/**
 * Digests quoted from a tool's *output* are citations too, but they are not
 * fields on the observation row: a `sha1sum` run puts `806e27d8…` inside the
 * saved receipt while `outputDigest` hashes the whole stdout. Each observation
 * records the receipt it wrote, so a locator-shaped token found in that receipt
 * was produced by a real run. Small, capped and cached: the point is proof, not
 * full-text search.
 */
const RECEIPT_CACHE = new Map();
const RECEIPT_MAX_BYTES = 512 * 1024;
const RECEIPT_MAX_FILES = 400;
const RECEIPT_BUDGET_BYTES = 8 * 1024 * 1024;
// A digest inside a `write` receipt is text the model itself supplied, not
// something a tool observed. Scanning those receipts would let an answer cite
// its own prose back as evidence.
const AUTHORING_TOOL = /^(?:write|edit|patch|delete|remove|move|todo)/i;

function receiptText(path) {
  const p = String(path ?? '');
  if (!/\.json$/i.test(p)) return '';
  let stat;
  try {
    stat = statSync(p);
  } catch {
    return '';
  }
  if (!stat.isFile() || stat.size > RECEIPT_MAX_BYTES) return '';
  const key = `${p}:${stat.size}:${stat.mtimeMs}`;
  const cached = RECEIPT_CACHE.get(key);
  if (cached !== undefined) return cached;
  let text = '';
  try {
    text = readFileSync(p, 'utf8');
  } catch {
    text = '';
  }
  if (RECEIPT_CACHE.size > 512) RECEIPT_CACHE.clear();
  RECEIPT_CACHE.set(key, text);
  return text;
}

/** Locator-shaped tokens in `text` (digests, artifact-relative paths). */
function locatorCandidates(text) {
  const candidates = new Set();
  for (const m of String(text).matchAll(/(?:sha1|sha256|md5)\s*[:=]\s*([0-9a-f]{6,64})/gi)) {
    candidates.add(m[1].toLowerCase());
  }
  for (const m of String(text).matchAll(/(?:^|[^0-9a-z])([0-9a-f]{8,64})(?![0-9a-z])/gi)) {
    candidates.add(m[1].toLowerCase());
  }
  for (const m of String(text).matchAll(/(?:^|[\s（(【：:,，;；])((?:artifacts|artefacts)\/[^\s，,。;；)）】]+)/gi)) {
    candidates.add(m[1]);
  }
  // Device/mapper identifiers minted by a tool run (`vc_58c35269a5`,
  // `dm-0`-style names): an underscore followed by a hex run is not prose.
  for (const m of String(text).matchAll(/(?:^|[^0-9a-z])([a-z][a-z0-9_.-]{0,30}_[0-9a-f]{6,})(?![0-9a-z])/gi)) {
    candidates.add(m[1]);
  }
  return candidates;
}

/** Which of those candidates actually appear in a recorded run's receipt. */
function citationsFromOutputs(pool = [], text = '') {
  const candidates = locatorCandidates(text);
  if (!candidates.size) return [];
  const found = new Set();
  let scanned = 0;
  let budget = RECEIPT_BUDGET_BYTES;
  for (const o of pool) {
    if (scanned >= RECEIPT_MAX_FILES || budget <= 0) break;
    if (AUTHORING_TOOL.test(String(o?.tool ?? ''))) continue;
    const receipt = receiptText(o?.artifactPath);
    if (!receipt || receipt.length > budget) continue;
    budget -= receipt.length;
    scanned += 1;
    const lower = receipt.toLowerCase();
    for (const token of candidates) {
      if (found.has(token)) continue;
      if (lower.includes(token.toLowerCase())) found.add(token);
    }
    if (found.size === candidates.size) break;
  }
  return [...found];
}

/**
 * @param {object} input
 * @param {string} input.status           answer status
 * @param {string} input.basis            the analyst's reasoning text
 * @param {string[]} input.evidenceRefs   ev-N ids the answer leans on
 * @param {Array}  input.evidence         case evidence entries ({id,path,kind,...})
 * @param {Array}  input.observations     recorded tool observations, each
 *                                        {evidenceRef, artifactPath, outputDigest, locator, tool, ok}
 * @param {string} [input.questionText]   used to reject "citations" copied from the prompt
 * @returns {{ok:boolean, reason:string, cited:string[], missing:string[], weak:string[]}}
 */
export function evaluateProvenance({
  status = 'answered',
  basis = '',
  evidenceRefs = [],
  evidence = [],
  observations = [],
  questionText = '',
} = {}) {
  const text = normalizeText(basis);
  const refs = [...new Set((Array.isArray(evidenceRefs) ? evidenceRefs : []).map((r) => String(r ?? '').trim()).filter(Boolean))];
  const byId = new Map((evidence || []).map((e) => [String(e.id), e]));
  const result = { ok: false, reason: '', cited: [], missing: [], weak: [] };

  if (!refs.length) {
    result.reason = 'missing-evidence-refs';
    return result;
  }
  result.missing = refs.filter((id) => !byId.has(id));
  if (result.missing.length) {
    result.reason = 'unknown-evidence-refs';
    return result;
  }

  // Observations belonging to the cited evidence, successful ones only.
  const usable = (observations || []).filter(
    (o) => o && o.ok !== false && refs.includes(String(o.evidenceRef ?? '')) && (o.outputDigest || o.artifactPath),
  );
  for (const id of refs) {
    if (!usable.some((o) => String(o.evidenceRef) === id)) result.weak.push(id);
  }
  // Two different failures were collapsed into one before:
  //   (a) the analyst ran nothing at all  -> fabricating, must stay blocked;
  //   (b) the analyst ran real tools but the run could not be attributed to this
  //       ev-N (a shell command whose path was relative, a shared mount, ...).
  // (b) was the single most frequent gate rejection in the field (139 recorded
  // `no-recorded-observation` across the forensics sessions) even though the
  // work was real. Keep (a) blocking; let (b) fall through to the citation
  // check below so it still has to point at a concrete locator from a real run,
  // just not necessarily a correctly-attributed one.
  let attributed = usable.length > 0;
  // Every real run in the case is citable, not only the ones a tool attributed
  // to this exact ev-N. Attribution is checked separately (`weak`), and the
  // field failure that motivated this (ISSUE-001) was 12 answers rejected
  // because the cited artifact came from an ad-hoc `pwsh`/`write` run recorded
  // with an empty evidenceRef while the ev-2-attributed `dfir_source` rows
  // stayed in `usable`. The citation still has to match something a tool run
  // produced; it just does not have to be the run that carried the ev-N link.
  const realRuns = (observations || []).filter(
    (o) => o && o.ok !== false && (o.outputDigest || o.artifactPath),
  );
  let pool = realRuns;
  if (!attributed) {
    if (!pool.length) {
      // A blocked answer still has to say what it tried; name that reason
      // specifically so the report can tell "never ran anything" from
      // "ran but could not attribute".
      result.reason = BLOCKED_STATUS.has(String(status))
        ? 'blocked-without-attempt'
        : 'no-recorded-observation';
      return result;
    }
    result.weakUnattributed = true;
  }

  // A citation must be a concrete locator from an actual run, not vocabulary.
  const tokens = new Set();
  for (const o of pool) for (const t of citeableTokens(o)) tokens.add(t);
  const prompt = normalizeText(questionText);
  const quotable = (t) => !(prompt && prompt.includes(t) && t.length < 24);
  const citations = [...tokens].filter((t) => text.includes(t) && quotable(t));
  // Digests and artifact paths quoted from a tool's saved output are citations
  // even though they are not fields on the observation row (ISSUE-001: a
  // `sha1sum` result or a redirect target only exists inside the receipt).
  for (const t of citationsFromOutputs(pool, text)) {
    if (!citations.includes(t) && quotable(t)) citations.push(t);
  }
  result.cited = citations;

  if (BLOCKED_STATUS.has(String(status))) {
    // Blocked answers still have to be anchored: say what was tried.
    // An unattributed-but-real run counts as "what was tried"; a fabricated
    // attempt with no run at all does not (handled by the early return above).
    result.ok = pool.length > 0 && (attributed ? result.weak.length === 0 : citations.length > 0);
    result.reason = result.ok ? 'blocked-with-attempt' : 'blocked-without-attempt';
    return result;
  }

  if (!text) {
    result.reason = 'missing-basis';
    return result;
  }
  if (text.length < 24) {
    result.reason = 'weak-basis';
    return result;
  }
  if (TASK_NOISE.test(text) && !citations.length) {
    result.reason = 'basis-restates-question';
    return result;
  }
  if (!citations.length) {
    result.reason = 'no-concrete-locator';
    return result;
  }
  // Only a correctly-attributed run can prove WHICH evidence was read. When the
  // run is real but unattributed, the answer still passes with a locator, but the
  // caller is told the attribution is missing so the report can carry it.
  if (attributed && result.weak.length) {
    result.reason = 'unobserved-evidence';
    return result;
  }
  result.ok = true;
  result.reason = attributed ? 'provenance-present' : 'provenance-unattributed';
  return result;
}

export function provenanceDigest(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);
}
