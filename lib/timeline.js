/**
 * Timeline merge helpers.
 *
 * Sources:
 *   - case notes (`notes.jsonl`, kind = "timeline")
 *   - external CSV files (header row: time/event/source, Chinese names accepted)
 *   - external JSONL files (one object per line)
 *
 * Every entry keeps its original value plus a parsed ISO timestamp, so the
 * report can show both "what the source said" and a normalized ordering.
 */

import { readFile } from 'node:fs/promises';

const TIME_KEYS = ['occurredAt', 'occurred_at', 'time', 'timestamp', 'datetime', 'date', '事件时间', '时间'];
const TEXT_KEYS = ['text', 'event', 'description', 'desc', 'message', '事件', '内容', '描述'];
const SOURCE_KEYS = ['source', 'from', 'file', '来源'];

function pickKey(header, candidates) {
  const lower = header.map((h) => String(h).trim().toLowerCase());
  for (const candidate of candidates) {
    const index = lower.indexOf(candidate.toLowerCase());
    if (index !== -1) return header[index];
  }
  return null;
}

/** RFC4180-ish CSV parser: quoted fields, escaped quotes, embedded newlines. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }
  return rows;
}

export function parseTimestamp(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return epochToDate(value);
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d{10}$/.test(s)) return new Date(Number(s) * 1000);
  if (/^\d{13}$/.test(s)) return new Date(Number(s));
  if (/^\d{16}$/.test(s)) return new Date(Number(s) / 1000);
  const iso = Date.parse(s);
  if (!Number.isNaN(iso)) return new Date(iso);
  const m = /^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s);
  if (m) {
    return new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
    );
  }
  return null;
}

function epochToDate(value) {
  if (value > 1e14) return new Date(value / 1000); // microseconds
  if (value > 1e11) return new Date(value); // milliseconds
  return new Date(value * 1000); // seconds
}

function normalizeEntry(raw, origin) {
  const occurredAt = raw.occurredAt ?? raw.time ?? raw.timestamp ?? raw.date ?? null;
  const text = raw.text ?? raw.event ?? raw.message ?? raw.description ?? raw.desc ?? '';
  const source = raw.source ?? raw.from ?? raw.file ?? '';
  const parsed = parseTimestamp(occurredAt);
  return {
    occurredAt: occurredAt == null ? '' : String(occurredAt),
    iso: parsed ? parsed.toISOString() : null,
    sortKey: parsed ? parsed.getTime() : Number.POSITIVE_INFINITY,
    text: String(text).trim(),
    source: String(source).trim(),
    ...(raw.evidenceRef ? { evidenceRef: String(raw.evidenceRef) } : {}),
    origin,
  };
}

/** Parse one external file into normalized entries. */
export async function readTimelineFile(path) {
  const text = await readFile(path, 'utf8');
  const lower = path.toLowerCase();
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) {
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(normalizeEntry(JSON.parse(trimmed), path));
      } catch {
        // skip malformed line
      }
    }
    return entries;
  }
  if (lower.endsWith('.json')) {
    const data = JSON.parse(text);
    const list = Array.isArray(data) ? data : Array.isArray(data.entries) ? data.entries : [];
    return list.map((item) => normalizeEntry(item, path));
  }
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  const timeKey = pickKey(header, TIME_KEYS);
  const textKey = pickKey(header, TEXT_KEYS);
  const sourceKey = pickKey(header, SOURCE_KEYS);
  const out = [];
  for (const row of rows.slice(1)) {
    const record = {};
    header.forEach((key, i) => {
      record[key] = row[i] ?? '';
    });
    // Column-position fallback when headers are not recognized.
    const time = timeKey ? record[timeKey] : row[0];
    const event = textKey ? record[textKey] : row[1];
    const source = sourceKey ? record[sourceKey] : row[2] ?? '';
    out.push(normalizeEntry({ occurredAt: time, text: event, source }, path));
  }
  return out;
}

/** Merge case timeline notes with external sources, sorted by time. */
export async function mergeTimeline({ notes = [], sourceFiles = [] } = {}) {
  const entries = [];
  const warnings = [];
  for (const note of notes) {
    if (note.kind !== 'timeline') continue;
    entries.push(normalizeEntry(note, 'case'));
  }
  for (const file of sourceFiles) {
    try {
      entries.push(...(await readTimelineFile(file)));
    } catch (error) {
      warnings.push(`${file}: ${error.message}`);
    }
  }
  const seen = new Set();
  const unique = [];
  for (const entry of entries) {
    const key = `${entry.iso ?? entry.occurredAt}|${entry.text}|${entry.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  unique.sort((a, b) => {
    if (a.sortKey !== b.sortKey) return a.sortKey - b.sortKey;
    return String(a.text).localeCompare(String(b.text));
  });
  return {
    entries: unique,
    valid: unique.filter((e) => e.iso).length,
    unparsed: unique.filter((e) => !e.iso).length,
    ...(warnings.length ? { warnings } : {}),
  };
}

export function renderTimeline(entries, { limit = 200 } = {}) {
  const lines = [
    '| 事件时间（原值） | 归一化 ISO | 事件 | 来源 | 证据 |',
    '|---|---|---|---|---|',
  ];
  for (const entry of entries.slice(0, limit)) {
    const esc = (v) => String(v ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
    lines.push(
      `| ${esc(entry.occurredAt)} | ${esc(entry.iso ?? '(无法解析)')} | ${esc(entry.text)} | ${esc(entry.source)} | ${esc(entry.evidenceRef ?? '')} |`,
    );
  }
  return lines.join('\n');
}

/**
 * Group normalized entries into UTC buckets. The ISO value is already UTC
 * (normalizeEntry stores `toISOString()`), so bucket keys are UTC too; callers
 * must say so rather than imply local time.
 *
 * Entries without a parsed time are ignored (they are already counted as
 * `unparsed` by mergeTimeline), so the bucket total can be smaller than
 * `entries`.
 */
export function bucketize(entries, unit = 'day') {
  const width = { hour: 13, day: 10, month: 7 };
  if (!width[unit]) throw new Error(`unsupported bucket unit: ${unit}`);
  const counts = new Map();
  for (const entry of entries) {
    if (!entry?.iso) continue;
    const key = entry.iso.slice(0, width[unit]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    unit,
    buckets: [...counts.entries()]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  };
}
