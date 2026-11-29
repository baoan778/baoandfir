/**
 * board.js — the case-level blackboard.
 *
 * WHY THIS EXISTS
 * ---------------
 * `runtime-state.json` is an EXECUTION state: one owner session, guarded by a
 * monotonically increasing epoch, and deliberately hostile to a second writer
 * (see `lite-flow.js` bind/guardDiskEpoch). That is correct for "where am I in
 * my plan", but it is the wrong shape for "what has this case established" —
 * and conflating the two is why a worker can neither read another agent's
 * confirmed facts nor (because `dfir_answer` needs a bound flow) write an
 * answer at all. A real session shows the cost: 87 `wsl` calls, 1 `dfir_note`,
 * and 0 `dfir_answer` while the answer sat in the shell output.
 *
 * The board is the second channel:
 *
 *   execution state  → per session, single writer, epoch-guarded   (unchanged)
 *   board            → per CASE,   many writers, append-only       (this file)
 *
 * DESIGN (ported from a champion multi-agent system, adapted for forensics)
 * -----------------------------------------------------------------------
 * - one node per file (`entries/f00NN.json`) so the case stays `git diff`-able
 *   and a single corrupt record cannot take down the whole board;
 * - atomic writes via `durableJson` (open 'wx' + fsync + rename). NOT
 *   `writeJson`: its Windows fallback unlinks the target before renaming, which
 *   leaves a window where a concurrent reader sees ENOENT instead of the old
 *   value. The board is multi-writer by design, so that window matters here.
 * - `mkdir` as the lock primitive: Node has no flock, and `mkdir` is atomic on
 *   both POSIX and NTFS. A lock WITHOUT a timeout is a deadlock waiting to
 *   happen, so every acquisition is bounded and released in `finally`.
 * - facts are SUPERSEDED, never deleted. Forensics conclusions get overturned
 *   (new evidence, a parse bug, a timezone mistake) and "we previously believed
 *   A" is part of the investigation record. `status: 'retracted'` may only be
 *   produced by a newer entry that supersedes it, so no conclusion can vanish
 *   without a replacement.
 * - three documentation layers: `title` (2-10 chars) and `description` (one
 *   sentence) go into the per-step injection; `doc` (the full chain of custody)
 *   is NEVER injected and is read on demand. This is what keeps the injection
 *   budget bounded while the evidence chain stays complete.
 */

import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { durableJson } from './lite-flow.js';

/** Confirmed-state of one entry. `retracted` is only reachable via supersedes. */
export const BOARD_STATUSES = ['confirmed', 'probable', 'unconfirmed', 'disputed', 'retracted'];

/**
 * What kind of thing was established.
 *
 * `method` is deliberately included: it is the carrier for "this class of
 * question is answered this way", which is the highest-leverage idea in the
 * reference system and something this plugin previously had nowhere to store.
 */
export const BOARD_KINDS = [
  'artifact',   // a located artefact (path, table, key, offset)
  'timeline',   // a timestamped event
  'cred',       // a credential / key / password
  'conclusion', // an answer-grade conclusion, must carry an anchor
  'method',     // a reusable playbook ("this question class → this query")
  'clue',       // a lead that is not yet confirmed
  'absence',    // a checked-and-absent fact (proving a negative)
  'limitation', // an environment/tool limitation that blocked work
];

const ID_PREFIX = { artifact: 'a', timeline: 't', cred: 'c', conclusion: 'n', method: 'm', clue: 'u', absence: 'x', limitation: 'l' };

/** Board lives beside the other case state, never inside the evidence. */
export function boardDir(caseDir) {
  return join(caseDir, 'board');
}
function entriesDir(caseDir) {
  return join(boardDir(caseDir), 'entries');
}
function countersPath(caseDir) {
  return join(boardDir(caseDir), 'counters.json');
}
function indexPath(caseDir) {
  return join(boardDir(caseDir), 'index.jsonl');
}
function lockPath(caseDir) {
  return join(boardDir(caseDir), '.lock');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Serialise writers with a `mkdir` lock.
 *
 * Bounded on purpose: the reference implementation shipped an flock with no
 * timeout and no re-entrancy, so one crashed holder froze a work item forever.
 * A forensic run has no "just re-run it" luxury, so a stuck lock must surface
 * as an error the model can act on, not as a silent hang.
 */
async function withLock(caseDir, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const dir = boardDir(caseDir);
  await mkdir(dir, { recursive: true });
  const lp = lockPath(caseDir);
  const deadline = Date.now() + timeoutMs;
  let held = false;
  while (Date.now() < deadline) {
    try {
      await mkdir(lp);
      held = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // A holder that died mid-write must not block the case forever.
      try {
        const st = await stat(lp);
        if (Date.now() - st.mtimeMs > staleMs) await rm(lp, { recursive: true, force: true });
      } catch { /* raced with the holder releasing it */ }
      await sleep(20);
    }
  }
  if (!held) throw new Error(`board lock timeout after ${timeoutMs}ms: ${lp}`);
  try {
    return await fn();
  } finally {
    await rm(lp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Bounded id allocation: a counter that skipped ahead after a manual restore must not reuse ids. */
async function nextId(caseDir, kind) {
  const prefix = ID_PREFIX[kind] || 'f';
  let counters = {};
  try {
    counters = JSON.parse(await readFile(countersPath(caseDir), 'utf8'));
  } catch { /* first write, or unreadable: start from 0 and let collision detection catch it */ }
  let n = Number(counters[prefix] || 0);
  // Skip ids already on disk (a restored board can have entries but a stale counter).
  const taken = new Set((await listIds(caseDir)));
  do { n += 1; } while (taken.has(`${prefix}${String(n).padStart(4, '0')}`));
  counters[prefix] = n;
  await durableJson(countersPath(caseDir), counters);
  return `${prefix}${String(n).padStart(4, '0')}`;
}

async function listIds(caseDir) {
  try {
    const files = await readdir(entriesDir(caseDir));
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

export async function readEntry(caseDir, id) {
  if (!/^[a-z]\d{4}$/.test(String(id || ''))) throw new Error(`Invalid board id: ${id}`);
  const path = join(entriesDir(caseDir), `${id}.json`);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Every entry, oldest first.
 *
 * A single unreadable record is skipped rather than thrown: one corrupt file
 * must not make the whole case unreadable (the reference system learned this
 * the same way).
 */
export async function readBoard(caseDir) {
  const ids = await listIds(caseDir);
  const out = [];
  for (const id of ids) {
    try {
      const e = await readEntry(caseDir, id);
      if (e) out.push(e);
    } catch { /* skip the bad record, keep the rest */ }
  }
  out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return out;
}

/** Entries not superseded by a newer one. Ready/derived logic reads this. */
export function activeEntries(entries) {
  const superseded = new Set();
  for (const e of entries) for (const id of e.supersedes || []) superseded.add(id);
  return entries.filter((e) => !superseded.has(e.id) && e.status !== 'retracted');
}

function requireText(value, field, { max = 2000 } = {}) {
  const s = String(value ?? '').trim();
  if (!s) throw new Error(`board: ${field} is required`);
  if (s.length > max) throw new Error(`board: ${field} exceeds ${max} chars (${s.length})`);
  return s;
}

/**
 * Append one established fact.
 *
 * `anchor` is what makes an entry auditable: the artefact path, the locator
 * inside it, and the command that produced it. A `conclusion` without an anchor
 * is rejected — that is the same bar `dfir_answer` holds answers to.
 */
export async function writeEntry(caseDir, input = {}) {
  const kind = String(input.kind || '');
  if (!BOARD_KINDS.includes(kind)) {
    throw new Error(`board: kind must be one of ${BOARD_KINDS.join('/')} (got ${kind || '(empty)'})`);
  }
  const title = requireText(input.title, 'title', { max: 60 });
  const description = requireText(input.description ?? input.text, 'description', { max: 500 });
  const status = String(input.status || (kind === 'clue' ? 'unconfirmed' : 'confirmed'));
  if (!BOARD_STATUSES.includes(status)) {
    throw new Error(`board: status must be one of ${BOARD_STATUSES.join('/')} (got ${status})`);
  }
  if (status === 'retracted') {
    throw new Error('board: status=retracted cannot be set directly; write a newer entry that supersedes it');
  }

  const anchor = input.anchor && typeof input.anchor === 'object' ? {
    artifactPath: String(input.anchor.artifactPath || ''),
    locator: String(input.anchor.locator || ''),
    command: String(input.anchor.command || ''),
  } : null;
  if (kind === 'conclusion' && (!anchor?.artifactPath || !anchor?.locator)) {
    throw new Error('board: a conclusion needs anchor.artifactPath + anchor.locator (an unanchored conclusion is an opinion)');
  }

  const supersedes = (Array.isArray(input.supersedes) ? input.supersedes : [])
    .map((s) => String(s).trim()).filter(Boolean);

  return withLock(caseDir, async () => {
    // Every superseded id must exist, and none may already be superseded: a
    // chain that forks would let two live "current" conclusions exist at once.
    const all = await readBoard(caseDir);
    const byId = new Map(all.map((e) => [e.id, e]));
    for (const sid of supersedes) {
      const old = byId.get(sid);
      if (!old) throw new Error(`board: supersedes unknown entry ${sid}`);
      const already = all.find((e) => (e.supersedes || []).includes(sid));
      if (already) throw new Error(`board: ${sid} is already superseded by ${already.id}`);
    }

    const id = await nextId(caseDir, kind);
    const entry = {
      id,
      kind,
      title,
      description,
      doc: String(input.doc || ''),
      status,
      supersedes,
      supersededBy: null,
      evidenceRefs: (Array.isArray(input.evidenceRefs) ? input.evidenceRefs : [])
        .map((r) => String(r).trim()).filter((r) => /^ev-\d+$/i.test(r)),
      anchor,
      by: String(input.by || 'agent'),
      at: new Date().toISOString(),
      importance: Number.isFinite(Number(input.importance)) ? Math.max(0, Math.min(1, Number(input.importance))) : 0.5,
      ...(input.importedFrom ? { importedFrom: String(input.importedFrom) } : {}),
    };
    await durableJson(join(entriesDir(caseDir), `${id}.json`), entry);

    // Retire the superseded entries: mark them, never delete them. The
    // replacement must exist on disk first, which it now does.
    for (const sid of supersedes) {
      const old = byId.get(sid);
      await durableJson(join(entriesDir(caseDir), `${sid}.json`), {
        ...old,
        status: 'retracted',
        supersededBy: id,
        retractedAt: entry.at,
      });
    }
    return entry;
  });
}

/**
 * Render the injection block.
 *
 * Bounded by `budget` characters and ordered by recency then importance. When
 * the board does not fit, the tail is dropped AND the model is told how many
 * entries it is not seeing plus how to read them — a silent truncation would
 * read as "that is everything", which is exactly the failure this board exists
 * to prevent.
 */
export function renderBoard(entries, { budget = 1200, max = 12 } = {}) {
  const active = activeEntries(entries);
  if (!active.length) return '';
  const ranked = [...active].sort((a, b) => {
    const byTime = String(b.at).localeCompare(String(a.at));
    if (byTime !== 0) return byTime;
    return (b.importance || 0) - (a.importance || 0);
  });
  const shown = ranked.slice(0, max);
  const lines = shown.map((e) => `- ${e.id} [${e.kind}] ${e.title} — ${e.description}`);
  let text = lines.join('\n');
  const hidden = ranked.length - shown.length;
  if (text.length > budget) {
    // Drop whole lines until it fits; never cut mid-entry.
    const kept = [];
    let used = 0;
    for (const line of lines) {
      if (used + line.length + 1 > budget) break;
      kept.push(line);
      used += line.length + 1;
    }
    const dropped = ranked.length - kept.length;
    text = `${kept.join('\n')}\n…（还有 ${dropped} 条未显示，用 dfir_board list 查看，dfir_board show <id> 读完整证据链）`;
  } else if (hidden > 0) {
    text = `${text}\n…（还有 ${hidden} 条未显示，用 dfir_board list 查看）`;
  }
  return text;
}

/** Compact list for the `list` action: id + kind + title only. */
export function renderList(entries) {
  const active = activeEntries(entries);
  const retired = entries.length - active.length;
  const lines = active.map((e) => `${e.id} [${e.kind}/${e.status}] ${e.title}`);
  if (retired > 0) lines.push(`（另有 ${retired} 条已被取代，用 dfir_board show <id> 查取代链）`);
  return lines.join('\n');
}

/** Full chain of custody for one entry, including who superseded it. */
export function renderEntry(entry, entries) {
  const lines = [
    `${entry.id} [${entry.kind}] ${entry.title}`,
    `状态：${entry.status}${entry.supersededBy ? `（被 ${entry.supersededBy} 取代）` : ''}`,
    `描述：${entry.description}`,
    `记录：${entry.by} @ ${entry.at}`,
  ];
  if (entry.evidenceRefs?.length) lines.push(`检材引用：${entry.evidenceRefs.join(', ')}`);
  if (entry.anchor) {
    if (entry.anchor.artifactPath) lines.push(`产物：${entry.anchor.artifactPath}`);
    if (entry.anchor.locator) lines.push(`定位：${entry.anchor.locator}`);
    if (entry.anchor.command) lines.push(`命令：${entry.anchor.command}`);
  }
  if (entry.supersedes?.length) lines.push(`取代了：${entry.supersedes.join(', ')}`);
  if (entry.doc) lines.push('', '── 完整证据链 ──', entry.doc);
  const chain = entries.filter((e) => e.id === entry.supersededBy);
  if (chain.length) lines.push('', `后继：${chain.map((e) => `${e.id} ${e.title}`).join('；')}`);
  return lines.join('\n');
}
