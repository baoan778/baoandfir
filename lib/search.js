/**
 * Cross-tool search: GoldenEyes first, then WSL (mounted image / raw bytes),
 * with a zero-hit report that says what was actually covered.
 *
 * This is deliberately not "grep the evidence and call it done":
 *   - GES keyword search needs index_state=current and index_coverage=covered;
 *     otherwise a zero hit is not a negative finding.
 *   - /evidence_mounts/ supports regex only, not keyword.
 *   - NTFS/VHDX are now readable in WSL (TSK/ntfs-3g/qemu-img), but a failed
 *     mount must be reported as coverage, not silently treated as empty.
 */

import { existsSync } from 'node:fs';
import { runGes } from './ges.js';
import { clip, runWslScript, shQuote, toWslPath } from './wsl.js';

const RAW_EXT = /\.(raw|dd|img|001|mem|dmp|vmem|core|vhd|vhdx|vmdk|qcow2|e01|ex01)$/i;
const E01_EXT = /\.(e01|ex01)$/i;

function isGesPath(p) {
  return /^\/(case|evidence_mounts)(\/|$)/.test(String(p ?? ''));
}

function isWslPath(p) {
  return String(p ?? '').startsWith('/');
}

function parseIndexState(text) {
  const s = String(text ?? '');
  const state = /"?index_state"?\s*[:=]\s*"?([a-z_]+)/i.exec(s)?.[1] ?? '';
  const coverage = /"?index_coverage"?\s*[:=]\s*"?([a-z_]+)/i.exec(s)?.[1] ?? '';
  return { state, coverage, ok: /current/i.test(state) && /covered/i.test(coverage) };
}

async function searchGes({ query, path, mode, glob, maxHits, autoIndex, timeoutMs }) {
  const index = await runGes(['index', 'status', '--json'], { timeoutMs: 15000 });
  const state = parseIndexState(index.stdout || index.stderr);
  const notes = [];
  const syntax = mode === 'regex' || !/^\/case(\/|$)/.test(path) ? 'regex' : 'keyword';
  if (!index.ok) {
    notes.push(`index status 失败：${clip(index.stderr || index.error, 300)}；先 ges case open / status，零命中不能作否定结论。`);
  } else if (syntax === 'keyword' && !state.ok && autoIndex) {
    notes.push(`index ${state.state || 'unknown'}/${state.coverage || 'unknown'}，先 ges index build --wait`);
    const built = await runGes(['index', 'build', '--wait'], { timeoutMs: Math.max(timeoutMs, 180000) });
    if (!built.ok) notes.push(`index build 未成功：${clip(built.stderr || built.error, 300)}`);
  } else if (syntax === 'keyword' && !state.ok) {
    notes.push('keyword 索引未 current/covered：零命中不能作为否定结论；可设 autoIndex=true 或先 ges index build --wait');
  }
  const args = ['grep', query, '--syntax', syntax, '--path', path];
  if (glob) args.push('--glob', glob);
  const r = await runGes(args, { timeoutMs });
  const stdoutLines = String(r.stdout || '').split('\n').filter((l) => l.trim() !== '');
  const hits = stdoutLines.slice(0, maxHits).map((line) => ({ backend: 'ges', text: clip(line, 500) }));
  if (r.stderr) notes.push(`ges stderr：${clip(r.stderr, 300)}`);
  return {
    backend: 'ges',
    syntax,
    indexState: state.state,
    indexCoverage: state.coverage,
    hits,
    totalHits: stdoutLines.length,
    truncated: stdoutLines.length > hits.length,
    notes,
    full: `${r.stdout || ''}${r.stderr ? `\n[stderr]\n${r.stderr}` : ''}`,
    ok: r.ok,
    error: r.ok ? '' : clip(r.stderr || r.error, 500),
  };
}

async function searchWslDir({ query, path, mode, glob, maxHits, context, caseSensitive, timeoutMs }) {
  const src = toWslPath(path);
  const rg = [
    'set -u',
    `if [ ! -e ${shQuote(src)} ]; then echo "ERROR=path_missing"; exit 3; fi`,
    `if command -v rg >/dev/null 2>&1; then`,
    `  rg -H --no-heading --line-number --color never -m ${Math.max(1, maxHits)} ${caseSensitive ? '' : '-i'} ${mode === 'keyword' ? '-F' : ''} ${context > 0 ? `-C ${context}` : ''} ${glob ? `--glob ${shQuote(glob)}` : ''} -- ${shQuote(query)} ${shQuote(src)} 2>&1`,
    'else',
    `  grep -RIn ${caseSensitive ? '' : '-i'} ${mode === 'keyword' ? '-F' : '-E'} ${context > 0 ? `-C ${context}` : ''} -- ${shQuote(query)} ${shQuote(src)} 2>&1 | head -n ${Math.max(1, maxHits)}`,
    'fi',
  ].join('\n');
  const r = await runWslScript(rg.split('\n'), { timeoutMs });
  const stdout = String(r.stdout || '');
  const stderr = String(r.stderr || '');
  const lines = stdout.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('ERROR='));
  const hits = lines.slice(0, maxHits).map((line) => {
    const m = /^(.+?):(\d+):(.*)$/.exec(line);
    return m
      ? { backend: 'wsl', file: m[1], line: Number(m[2]), text: clip(m[3], 500) }
      : { backend: 'wsl', text: clip(line, 500) };
  });
  return {
    backend: 'wsl',
    syntax: mode,
    hits,
    totalHits: hits.length,
    truncated: lines.length > hits.length,
    notes: [
      ...(/ERROR=path_missing/.test(`${stdout}\n${stderr}`) ? [`WSL 路径不存在：${src}`] : []),
      ...(stderr.trim() ? [`WSL stderr：${clip(stderr, 300)}`] : []),
    ],
    full: `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`,
    ok: r.ok && !/ERROR=path_missing/.test(`${stdout}\n${stderr}`),
    error: r.ok ? '' : clip(stderr || r.error, 500),
  };
}

async function searchRaw({ query, path, mode, maxHits, encoding, timeoutMs }) {
  const src = toWslPath(path);
  if (E01_EXT.test(src)) {
    return {
      backend: 'raw',
      hits: [],
      totalHits: 0,
      truncated: false,
      notes: ['E01 是压缩容器，不能直接 grep；先 dfir_mount 挂载，或 ges copy/read。'],
      full: '',
      ok: false,
      error: 'E01 requires mount',
    };
  }
  const enc = String(encoding || 'utf8').toLowerCase();
  const pattern = shQuote(query);
  const body = [
    'set -u',
    `if [ ! -e ${shQuote(src)} ]; then echo "ERROR=path_missing"; exit 3; fi`,
    enc === 'utf16le'
      ? `strings -el -t d -n 4 ${shQuote(src)} 2>/dev/null | ${mode === 'keyword' ? `grep -i -F -- ${pattern}` : `grep -i -E -- ${pattern}`} | head -n ${Math.max(1, maxHits)}`
      : enc === 'gbk'
        ? `iconv -f gbk -t utf-8 ${shQuote(src)} 2>/dev/null | ${mode === 'keyword' ? `grep -n -i -F -- ${pattern}` : `grep -n -i -E -- ${pattern}`} | head -n ${Math.max(1, maxHits)}`
        : `grep -aob ${mode === 'keyword' ? '-F' : '-E'} -i -- ${pattern} ${shQuote(src)} 2>/dev/null | head -n ${Math.max(1, maxHits)}`,
  ].join('\n');
  const r = await runWslScript(body.split('\n'), { timeoutMs });
  const lines = `${r.stdout || ''}`.split('\n').filter((l) => l.trim() !== '');
  return {
    backend: 'raw',
    encoding: enc,
    hits: lines.slice(0, maxHits).map((line) => ({ backend: 'raw', text: clip(line, 500) })),
    totalHits: lines.length,
    truncated: lines.length > maxHits,
    notes: lines.length === 0 ? [`raw scan 零命中（编码=${enc}）；检查编码/压缩/加密，不要直接写“不存在”。`] : [],
    full: `${r.stdout || ''}${r.stderr ? `\n[stderr]\n${r.stderr}` : ''}`,
    ok: r.ok,
    error: r.ok ? '' : clip(r.stderr || r.error, 500),
  };
}

export async function searchEvidence({
  query,
  path,
  backend = 'auto',
  mode = 'keyword',
  glob = '',
  maxHits = 20,
  context = 0,
  caseSensitive = false,
  encoding = 'utf8',
  autoIndex = true,
  timeoutMs = 120000,
  action = 'content',
} = {}) {
  if (!query || !String(query).trim()) throw new Error('dfir_search requires query');
  if (!path || !String(path).trim()) throw new Error('dfir_search requires path');
  const q = String(query);
  const p = String(path);
  if (q.startsWith('-')) throw new Error('dfir_search query must not start with "-" (escape it as "\\-")');
  let chosen = backend;
  if (!chosen || chosen === 'auto') {
    if (isGesPath(p)) chosen = 'ges';
    else if (RAW_EXT.test(p) && !isWslPath(p)) chosen = 'raw';
    else chosen = 'wsl';
  }
  // `action=find` answers "where is this file", not "what does it say". It matters
  // because the alternative the agent reaches for is a raw `fls -r`, which on a
  // real 9.5 GB image enumerates 175,955 entries in 44.6 s and cannot fit in a
  // context window — so the file is found but the answer never is.
  if (action === 'find') return findEvidence({ query: q, path: p, backend: chosen, maxHits, timeoutMs });
  if (chosen === 'ges') {
    if (!isGesPath(p)) return { backend: 'ges', hits: [], totalHits: 0, ok: false, error: 'ges backend requires /case/ or /evidence_mounts/ path', notes: [], full: '' };
    return searchGes({ query: q, path: p, mode, glob, maxHits, autoIndex, timeoutMs });
  }
  if (chosen === 'raw') return searchRaw({ query: q, path: p, mode, maxHits, encoding, timeoutMs });
  return searchWslDir({ query: q, path: p, mode, glob, maxHits, context, caseSensitive, timeoutMs });
}

/**
 * Locate files by name/path pattern inside a volume.
 *
 * The backend exposes two relevant verbs: `glob -p <pattern> --path <vpath>`
 * (name/path pattern inside one volume) and `ls <vpath>` (one directory). Both
 * already index the volume; the old tool surface simply never called them, so
 * "find me the NTUSER.DAT" had no structured path and the agent fell back to
 * enumerating everything.
 */
export async function findEvidence({ query, path, backend = 'ges', maxHits = 50, timeoutMs = 120000 } = {}) {
  const pattern = String(query ?? '').trim();
  const vpath = String(path ?? '').trim();
  if (!pattern) throw new Error('dfir_search action=find requires query (a name or path pattern)');
  const NOTES = [
    'find 只返回“哪里”，不返回“内容”；拿到路径后用 dfir_sqlite / dfir_tools run（icat、fls）去读。',
    '零命中不等于不存在：先确认 path 指到 /vol_<n>/ 且卷枚举已完成（coverage=partial 时尤其如此）。',
  ];
  const limit = Math.max(1, Math.min(500, Number(maxHits) || 50));

  if (isGesPath(vpath)) {
    const r = await runGes(['glob', '-p', pattern, '--path', vpath, '--json', '--limit', String(limit)], { timeoutMs });
    if (!r.ok) {
      return { ok: false, backend: 'ges', action: 'find', hits: [], totalHits: 0, notes: [...NOTES, `glob 失败：${clip(r.stderr || r.error, 300)}`], full: '' };
    }
    let data = null;
    try { data = JSON.parse(r.stdout); } catch { /* fall back to text rows below */ }
    const entries = (data?.entries ?? []).map((e) => ({
      path: e.path, name: e.name ?? '', isDir: Boolean(e.is_dir), size: e.size ?? 0, inode: e.inode ?? null,
    }));
    const total = data?.total ?? entries.length;
    const coverage = data?.coverage;
    return {
      ok: true,
      backend: 'ges',
      action: 'find',
      hits: entries,
      totalHits: total,
      truncated: entries.length < total,
      ...(coverage ? { indexCoverage: coverage } : {}),
      notes: [
        ...NOTES,
        ...(entries.length < total ? [`只回了前 ${entries.length}/${total} 条；用更具体的 pattern 缩小范围。`] : []),
        ...(coverage === 'partial' ? ['卷枚举未跑完（partial）：现在“没找到”不能当“不存在”。'] : []),
      ],
      full: data ? JSON.stringify(data) : String(r.stdout ?? ''),
    };
  }

  // WSL / mounted directory: `find` is the honest equivalent, and it is bounded.
  const wslPath = toWslPath(vpath);
  const script = [
    'set -o pipefail',
    `[ -e ${shQuote(wslPath)} ] || { echo "__MISSING__"; exit 0; }`,
    `find ${shQuote(wslPath)} -iname ${shQuote(pattern.replace(/\*/g, '*'))} -printf '%s\\t%p\\n' 2>/dev/null | head -n ${limit}`,
  ].join('\n');
  const r = await runWslScript(script, { timeoutMs });
  const lines = String(r.stdout ?? '').split('\n').filter((l) => l.trim());
  if (lines.length === 1 && lines[0] === '__MISSING__') {
    return { ok: false, backend: 'wsl', action: 'find', hits: [], totalHits: 0, notes: [...NOTES, `路径不存在：${vpath}`], full: '' };
  }
  const hits = lines.map((line) => {
    const cut = line.indexOf('\t');
    const size = cut > 0 ? Number(line.slice(0, cut)) || 0 : 0;
    const p2 = cut > 0 ? line.slice(cut + 1) : line;
    return { path: p2, name: p2.split('/').filter(Boolean).pop() ?? '', isDir: false, size, inode: null };
  });
  return {
    ok: true,
    backend: 'wsl',
    action: 'find',
    hits,
    totalHits: hits.length,
    truncated: hits.length >= limit,
    notes: [...NOTES, ...(hits.length >= limit ? [`结果达到上限 ${limit}；用更具体的 pattern 或缩小 path。`] : [])],
    full: String(r.stdout ?? ''),
  };
}

export async function searchWindowsPath({ query, path, mode = 'keyword', maxHits = 20, timeoutMs = 120000 }) {
  // Use WSL /mnt for ordinary Windows paths; a 9p EIO falls back to PowerShell.
  const wslPath = toWslPath(path);
  if (!existsSync(path)) return { ok: false, error: `path missing: ${path}`, hits: [], totalHits: 0 };
  const r = await searchWslDir({ query, path: wslPath, mode, glob: '', maxHits, context: 0, caseSensitive: false, timeoutMs });
  if (r.ok || !/Input\/output error|EIO|path_missing/i.test(r.error || '')) return r;
  return { ...r, notes: [...r.notes, 'WSL 9p 读取失败；用 Windows Select-String 或火眼 copy 后本地搜。'] };
}
