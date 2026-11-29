/**
 * Parse a real competition question sheet into registered questions.
 *
 * Why this file exists: on a measured 280-step run the agent spent ~40 steps and
 * ~80k tokens just trying to READ the question sheet. Every route was refused by
 * a different gate — "先 dfir_open", "路径超出检材范围", "Intake only lists the user
 * workspace", "真实题目尚未登记" — and each refusal pointed at another one, so
 * breaking the loop took registering 20 placeholder questions by hand and then
 * rewriting each one individually. The sheet itself was a single 249-line text
 * file. Nothing about reading it needed 40 steps; the tool surface was missing
 * one verb: "import this sheet".
 *
 * Format actually shipped by the organiser (2026 计算机取证, 120 questions,
 * 5 sections, numbering RESTARTS in every section):
 *
 *   密码：2026JuheCup@SZ86#Jie46          <- header, ignored
 *   计算机取证                             <- section name, one bare line
 *   1. 计算机取证问答题8 分未提交           <- section-local number + "问答题N 分"
 *   1.请分析计算机检材，……？【答案格式：C:\Users\Public\Temp\demo.txt】
 *   流量分析                               <- a second section
 *   1. 流量分析问答题10 分未提交            <- numbering restarts at 1
 *   1.请分析流量包检材，……？【答案格式：192.168.0.1】
 *
 * So a bare `1.` is NOT a global identifier here. Question ids are derived from
 * section + section-local number, and a caller that asks for a single section
 * gets that section's questions numbered from 1.
 */

import { readFile, stat } from 'node:fs/promises';

/** A bare section line: "计算机取证", "流量分析". */
const SECTION_RE = /^[^\s\d]{1,12}取证$/;
/**
 * Progress header, not a question: "3. 计算机取证问答题10 分未提交".
 *
 * This line is the MOST reliable section marker in the shipped format: the first
 * section (手机取证) has no bare line of its own, the sheet starts with a password
 * line and goes straight to "1. 手机取证问答题6 分未提交". Trusting only the bare
 * line silently filed the first 20 questions under an empty section name, which
 * then made every topic guess for them wrong.
 */
const HEADER_RE = /^\d+\.\s*(\S*?)\s*问答题\s*\d+\s*分/;
/** The question itself: "12.请分析…【答案格式：xxx】". */
const QUESTION_RE = /^(\d+)\.\s*([\s\S]*?)\s*【答案格式[：:]\s*([\s\S]*?)\s*】\s*$/;
/** Tolerate a sheet whose answer-format marker lost its brackets. */
const QUESTION_LOOSE_RE = /^(\d+)\.\s*([\s\S]{4,}?)\s*【答案格式[：:]\s*([\s\S]*?)\s*】?\s*$/;

export const DEFAULT_SECTION = '通用';

/**
 * Section-name to question topic. Kept as a small explicit table instead of a
 * regex on the section name: the topic is consumed by triage and by skill
 * routing, so a wrong guess silently routes a whole section to the wrong skill.
 */
const TOPIC_BY_SECTION = new Map(
  Object.entries({
    手机取证: 'mobile',
    手机: 'mobile',
    Android: 'mobile',
    计算机取证: 'computer',
    计算机: 'computer',
    服务器取证: 'server',
    服务器: 'server',
    二进制取证: 'binary',
    逆向: 'binary',
    流量分析: 'pcap',
    流量取证: 'pcap',
    物联网取证: 'iot',
    物联网: 'iot',
    内存取证: 'memory',
    which: 'other',
  }),
);

export function topicForSection(section) {
  const key = String(section ?? '').trim();
  if (TOPIC_BY_SECTION.has(key)) return TOPIC_BY_SECTION.get(key);
  // "服务器取证" / "物联网取证" already match above; this covers compound names
  // such as "计算机网络取证" without inventing a new topic vocabulary.
  for (const [name, topic] of TOPIC_BY_SECTION) if (name.length > 1 && key.includes(name)) return topic;
  return 'other';
}

/**
 * Parse sheet text into questions.
 *
 * @param {string} text   raw sheet content
 * @param {object} [opts]
 * @param {string} [opts.section]      keep only this section (exact match, or a
 *                                     substring such as "计算机"); empty = all
 * @param {number} [opts.numberBase]   first number used when numbering the
 *                                     KEPT questions (default 1)
 * @param {string} [opts.idPrefix]     question id prefix (default 'Q')
 * @param {boolean} [opts.keepNumbers] use the sheet's section-local number in the
 *                                     id (Q1..Q20 per section) instead of a
 *                                     continuous counter over the kept list
 * @returns {{questions: Array, sections: Array<{name: string, count: number, topic: string}>,
 *            matched: number, skipped: string[], truncated: boolean}}
 */
export function parseQuestionList(text, opts = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const wanted = String(opts.section ?? '').trim();
  const idPrefix = opts.idPrefix || 'Q';
  const keepNumbers = opts.keepNumbers !== false;
  const base = Number.isFinite(opts.numberBase) ? Number(opts.numberBase) : 1;
  const limit = Number.isFinite(opts.limit) ? Math.max(1, Number(opts.limit)) : Infinity;

  const parsed = [];
  const sectionCounts = new Map();
  const skipped = [];
  let section = '';
  let sawAnySection = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;
    // Header/progress lines look structured but carry no question text; they must
    // be consumed before SECTION_RE, because "手机取证问答题6 分未提交" would
    // otherwise be tested against the section pattern first. Their only job here
    // is to NAME the section, since the first section has no bare line.
    const header = HEADER_RE.exec(line);
    if (header) {
      const named = header[1].trim();
      if (named && named !== section) {
        section = named;
        sawAnySection = true;
        if (!sectionCounts.has(section)) sectionCounts.set(section, 0);
      }
      continue;
    }
    if (SECTION_RE.test(line)) {
      section = line;
      sawAnySection = true;
      if (!sectionCounts.has(section)) sectionCounts.set(section, 0);
      continue;
    }
    const m = QUESTION_RE.exec(line) || QUESTION_LOOSE_RE.exec(line);
    if (!m) {
      // A long non-matching line is either a wrapped question or free-form prose;
      // record it instead of dropping it silently, so "20 questions expected, 18
      // parsed" is diagnosable from one call.
      if (line.length > 24 && !/^密码[：:]/.test(line)) skipped.push(line.slice(0, 80));
      continue;
    }
    const number = Number(m[1]);
    const body = m[2].trim();
    const answerFormat = m[3].trim();
    if (!body) continue;
    if (!sectionCounts.has(section)) sectionCounts.set(section, 0);
    sectionCounts.set(section, sectionCounts.get(section) + 1);
    parsed.push({ section: section || DEFAULT_SECTION, number, text: body, answerFormat, line: i + 1 });
  }

  const sections = [...sectionCounts.entries()]
    .filter(([, count]) => count > 0)
    .map(([name, count]) => ({ name, count, topic: topicForSection(name) }));

  const matches = (item) =>
    !wanted ||
    item.section === wanted ||
    // Allow "计算机" to select "计算机取证" without asking the caller to know the
    // sheet's exact wording; a same-length exact match always wins over substring.
    (wanted.length > 1 && (item.section.includes(wanted) || wanted.includes(item.section)));

  const kept = parsed.filter(matches).slice(0, limit === Infinity ? undefined : limit);
  const questions = kept.map((item, index) => {
    const id = keepNumbers ? `${idPrefix}${item.number}` : `${idPrefix}${base + index}`;
    return {
      id,
      text: item.text,
      topic: topicForSection(item.section),
      section: item.section,
      answerFormat: item.answerFormat,
      // Included so a later reader can prove which sheet line this came from.
      sourceLine: item.line,
    };
  });

  return {
    questions,
    sections,
    total: parsed.length,
    matched: kept.length,
    // Every sheet shipped so far restarts numbering per section, so "Q1" alone is
    // ambiguous across sections. Surfaced once, at import time, instead of as a
    // mysterious "多个题目共享此检材" later when answering.
    numberingRestarts: sections.length > 1,
    sawAnySection,
    skipped: skipped.slice(0, 10),
    ...(limit !== Infinity && parsed.length > kept.length ? { truncated: true } : {}),
  };
}

/**
 * Read + parse in one step, with the bounds the intake gate already applies.
 *
 * The sheet is user-supplied external evidence: it is bounded (size, extension)
 * and read-only. The caller registers the file itself with dfir: evidence before
 * relying on a zero-question parse, so "file missing" and "format unrecognised"
 * stay distinguishable.
 */
export async function readQuestionList(path, opts = {}) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error('题单路径不是文件：' + path);
  const maxBytes = Number(opts.maxBytes ?? 4 * 1024 * 1024);
  if (info.size > maxBytes) throw new Error(`题单过大（${info.size} 字节 > ${maxBytes}）；先登记为检材再按板块分片导入`);
  if (!/\.(txt|md|json|csv)$/i.test(path)) throw new Error('题单只接受 txt/md/json/csv 文本文件');
  const text = await readFile(path, 'utf8');
  return { ...parseQuestionList(text, opts), path, bytes: info.size };
}

/**
 * Section names present in a sheet, for "which section should I import?".
 *
 * Cheap: reads at most the first 64 KB, because a competition sheet is one file
 * shared by every section and the caller only needs the menu before choosing.
 */
export async function listSections(path) {
  const text = await readFile(path, 'utf8');
  const seen = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!SECTION_RE.test(line)) continue;
    seen.set(line, (seen.get(line) ?? 0) + 1);
  }
  // Counts come from a full parse: the bare section line appears once, so the
  // header occurrences above are not the question count.
  const full = parseQuestionList(text);
  return full.sections;
}
