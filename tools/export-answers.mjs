#!/usr/bin/env node
/**
 * Export answers (and optionally the timeline) as CSV for handover/reporting.
 *
 * Why a CLI and not a `dfir_*` tool: the model already has `dfir_report`; the
 * missing piece is a file an analyst can open in Excel and attach to a handover.
 * Adding another model-visible tool would cost schema on every turn for a task
 * the agent can do with one command. See `docs/tool-cost.md` for that tradeoff.
 *
 * Format choices (deliberate):
 *   - UTF-8 BOM + CRLF: Excel on Chinese Windows opens it without mangling.
 *   - one row per question (latest answer wins), blocked rows included so the
 *     reader sees gaps instead of a silently shorter table.
 *   - no case data is printed to stdout by default; `--out` writes a file.
 *
 * Usage:
 *   node tools/export-answers.mjs --case cases/my-case
 *   node tools/export-answers.mjs --case cases/my-case --out handover.csv --timeline
 *   node tools/export-answers.mjs --case cases/my-case --json
 * Exit codes: 0 exported · 2 case missing/unreadable.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readAnswers, readCase, readNotes } from '../lib/case-store.js';

export const ANSWER_COLUMNS = [
  'questionId', 'status', 'confidence', 'answer', 'submitValue', 'basis',
  'evidenceRefs', 'unblockCondition', 'inference', 'method', 'at',
];
export const TIMELINE_COLUMNS = ['time', 'event', 'source', 'evidenceRef'];

/** RFC4180 escaping: quote when the value contains a delimiter, quote or newline. */
export function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** UTF-8 BOM + CRLF, because the consumers are Excel on Chinese Windows. */
export function toCsv(columns, rows) {
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((column) => csvEscape(row?.[column])).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** Latest answer per question, sorted by question id, as CSV-ready rows. */
export async function collectAnswerRows(caseDir) {
  const caseObj = await readCase(caseDir);
  const answers = await readAnswers(caseDir);
  const order = new Map((caseObj.questions ?? []).map((q, index) => [q.id, index]));
  return [...answers.values()]
    .map((row) => ({
      questionId: String(row.questionId ?? ''),
      status: String(row.status ?? 'answered'),
      confidence: String(row.confidence ?? ''),
      answer: String(row.answer ?? ''),
      submitValue: String(row.submitValue ?? ''),
      basis: String(row.basis ?? ''),
      evidenceRefs: (Array.isArray(row.evidenceRefs) ? row.evidenceRefs : []).join(';'),
      unblockCondition: String(row.unblockCondition ?? ''),
      inference: row.inference ? 'true' : 'false',
      method: String(row.method ?? ''),
      at: String(row.at ?? ''),
    }))
    .sort((a, b) => {
      const ai = order.has(a.questionId) ? order.get(a.questionId) : Number.MAX_SAFE_INTEGER;
      const bi = order.has(b.questionId) ? order.get(b.questionId) : Number.MAX_SAFE_INTEGER;
      return ai - bi || a.questionId.localeCompare(b.questionId);
    });
}

/** Timeline notes as CSV-ready rows (only entries with a stored time). */
export async function collectTimelineRows(caseDir) {
  const notes = await readNotes(caseDir);
  return notes
    .filter((note) => note?.kind === 'timeline')
    .map((note) => ({
      time: String(note.occurredAt ?? note.time ?? note.timestamp ?? ''),
      event: String(note.text ?? note.event ?? ''),
      source: String(note.source ?? ''),
      evidenceRef: String(note.evidenceRef ?? ''),
    }));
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
  const caseDir = argValue(argv, '--case') || join(process.cwd(), 'cases');
  if (!existsSync(join(caseDir, 'case.json'))) {
    console.error(`找不到案件：${caseDir}（需要 case.json；用 --case 指定案件目录）`);
    process.exit(2);
  }

  let rows;
  try { rows = await collectAnswerRows(caseDir); }
  catch (error) { console.error(`读取案件失败：${error.message}`); process.exit(2); }

  const out = argValue(argv, '--out') || join(caseDir, 'answers.csv');
  const withTimeline = argv.includes('--timeline');
  const timeline = withTimeline ? await collectTimelineRows(caseDir) : [];

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ caseDir, out, rows, timeline }, null, 2));
    return;
  }

  writeFileSync(out, toCsv(ANSWER_COLUMNS, rows), 'utf8');
  if (withTimeline) {
    const timelineOut = out.replace(/\.csv$/i, '') + '.timeline.csv';
    writeFileSync(timelineOut, toCsv(TIMELINE_COLUMNS, timeline), 'utf8');
    console.log(`已导出 ${rows.length} 题 → ${out}；时间线 ${timeline.length} 条 → ${timelineOut}`);
    return;
  }
  console.log(`已导出 ${rows.length} 题 → ${out}（UTF-8 BOM + CRLF）`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => { console.error(error?.stack || String(error)); process.exit(2); });
}