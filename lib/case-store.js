/**
 * File-based case store for the forensics mode.
 *
 * Why files instead of SQLite:
 *   - a local model can `read` the state directly, without another tool;
 *   - a crash or an interrupted session loses nothing that was already written;
 *   - no storage-domain / sqlite backend is needed in the bundle.
 *
 * Layout:
 *   <caseDir>/case.json          case metadata + evidence table (sha256)
 *   <caseDir>/answers.jsonl      append-only answers (last record per questionId wins)
 *   <caseDir>/verifications.jsonl  Checker verdicts (bound to answerHash)
 *   <caseDir>/notes.jsonl        timeline / clues / artifacts / hypotheses / ledger notes
 *   <caseDir>/mounts.json        WSL read-only mounts (dfir_mount)
 *   <caseDir>/vms.json           BootMagix VMs (dfir_emulate)
 *   <caseDir>/artifacts/         derived files (pcap streams, copied DBs, scripts)
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile, rename, appendFile } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';

// ── small helpers ──────────────────────────────────────────────────────────

export function slug(text) {
  const s = String(text ?? '')
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || 'case';
}

export function timestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    String(date.getFullYear()) +
    p(date.getMonth() + 1) +
    p(date.getDate()) +
    '-' +
    p(date.getHours()) +
    p(date.getMinutes()) +
    p(date.getSeconds())
  );
}

export function inferKind(p) {
  const lower = String(p).toLowerCase();
  if (/\.(raw|mem|dmp|vmem|core)$/.test(lower)) return 'memory';
  if (/\.(e01|ex01|dd|img|001|vhd|vhdx|vmdk|qcow2)$/.test(lower)) return 'disk';
  if (/\.(pcap|pcapng|cap)$/.test(lower)) return 'pcap';
  if (/\.(evtx|evt)$/.test(lower)) return 'evtx';
  if (/\.(hive|dat|reg)$/.test(lower)) return 'registry';
  if (/\.(sqlite|sqlite3|db|ibd|frm|myd|myi)$/.test(lower)) return 'database';
  if (/\.(zip|7z|rar|tar|gz|tgz)$/.test(lower)) return 'archive';
  if (/\.(eml|msg|pst|ost)$/.test(lower)) return 'mail';
  if (/\.(apk|ipa|zip)$/.test(lower)) return 'mobile';
  if (/\.(png|jpg|jpeg|gif|bmp|webp|tif|tiff)$/.test(lower)) return 'image';
  return 'file';
}

/** Streaming SHA-256 so a multi-GB image never enters memory. */
export async function hashFile(path, signal) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(path);
    const onAbort = () => {
      stream.destroy(new Error('aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        stream.destroy(new Error('aborted'));
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    stream.on('end', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolvePromise(undefined);
    });
  });
  return hash.digest('hex');
}

/** Bounded recursive stats for a mounted directory: total files + bytes.
 *  A mounted rootfs can hold hundreds of thousands of files, so the scan stops
 *  at a file/time cap and reports `truncated` instead of stalling the tool.
 */
export async function dirStats(root, { maxEntries = 50000, maxMs = 10000 } = {}) {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  const started = Date.now();
  const stack = [root];
  while (stack.length > 0) {
    if (files >= maxEntries || Date.now() - started > maxMs) {
      truncated = true;
      break;
    }
    const dir = stack.pop();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(p);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += (await stat(p)).size;
        } catch {
          // raced deletion / permission — count the file, not the size
        }
      }
    }
  }
  return { files, bytes, truncated };
}

/**
 * Atomically replace a JSON file.
 *
 * The old version used `${path}.tmp-${pid}`, one shared temp name per process,
 * then deleted the target before renaming. Two concurrent writers (the flow
 * persister and a tool both write state) staged into the same temp file, and a
 * crash between `rm` and `rename` left no file at all — the case lost its
 * state.json with the transaction half-applied. A per-call UUID temp plus
 * rename-over-target keeps the old file intact until the new bytes are durable.
 */
export async function writeJson(path, value) {
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    // On Windows a rename over an open file fails; retry briefly before falling
    // back to the unlink-and-rename path that the old code always took.
    try {
      await rename(tmp, path);
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error?.code)) throw error;
      await rm(path, { force: true });
      await rename(tmp, path);
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function appendJsonl(path, value) {
  await appendFile(path, `${JSON.stringify(value)}\n`, 'utf8');
}

export async function readJsonl(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // keep going: a hand-edited bad line must not hide every other record
    }
  }
  return out;
}

// ── case operations ────────────────────────────────────────────────────────

export async function createCase({
  baseDir,
  caseName,
  scenario = 'competition',
  timezone = 'Asia/Shanghai',
  caseDir,
  evidence,
  questions = [],
  goldeneyes = null,
  signal,
}) {
  if (!Array.isArray(evidence) || evidence.length === 0) {
    throw new Error('dfir_open requires at least one evidence path');
  }
  const dir = caseDir ? resolve(baseDir, caseDir) : join(baseDir, 'cases', `${slug(caseName)}-${timestamp()}`);
  if (caseDir) {
    try {
      await stat(join(dir, 'case.json'));
      throw new Error(`案件目录已存在 case.json，拒绝覆盖：${dir}`);
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
  }
  await mkdir(join(dir, 'artifacts'), { recursive: true });

  const list = [];
  for (let i = 0; i < evidence.length; i++) {
    const item = evidence[i];
    const p = resolve(baseDir, item.path);
    const st = await stat(p);
    const id = `ev-${i + 1}`;
    if (st.isFile()) {
      // 比赛/委托方常随检材给出官方哈希（如 sha256sum 清单）。重算一遍大镜像
      // 动辄几分钟且不增加任何证据价值，所以允许调用方直接给；但来源必须标出来，
      // 不能让"抄来的哈希"看起来像"本机验过的哈希"。
      const provided = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
      if (provided && !/^[0-9a-f]{64}$/.test(provided)) {
        throw new Error(`${id} 的 sha256 不是 64 位十六进制：${item.sha256}`);
      }
      const sha256 = provided || (await hashFile(p, signal));
      list.push({
        id,
        path: p,
        kind: item.kind || inferKind(p),
        sha256,
        sha256Source: provided ? 'provided' : 'computed',
        size: st.size,
      });
    } else if (st.isDirectory()) {
      const stats = await dirStats(p);
      list.push({
        id,
        path: p,
        kind: item.kind || 'directory',
        sha256: null,
        size: stats.bytes,
        fileCount: stats.files,
        ...(stats.truncated ? { scanTruncated: true } : {}),
      });
    } else {
      throw new Error(`evidence is neither a regular file nor a directory: ${p}`);
    }
  }

  const caseObj = {
    version: 1,
    caseId: basename(dir),
    caseDir: dir,
    caseName,
    scenario,
    timezone,
    createdAt: new Date().toISOString(),
    evidence: list,
    questions,
    goldeneyes,
  };
  await writeJson(join(dir, 'case.json'), caseObj);
  return caseObj;
}

export async function readCase(caseDir) {
  const text = await readFile(join(caseDir, 'case.json'), 'utf8');
  return JSON.parse(text);
}

export async function appendAnswer(caseDir, record) {
  await appendJsonl(join(caseDir, 'answers.jsonl'), { ...record, at: record.at ?? new Date().toISOString() });
}

export async function readAnswers(caseDir) {
  const rows = await readJsonl(join(caseDir, 'answers.jsonl'));
  const latest = new Map();
  for (const row of rows) {
    if (row && typeof row.questionId === 'string') latest.set(row.questionId, row);
  }
  return latest;
}

export async function readAnswerHistory(caseDir) {
  return readJsonl(join(caseDir, 'answers.jsonl'));
}

/**
 * Stable hash of an answer, used to bind a verdict to exactly what it reviewed.
 *
 * The hash used to cover only answer/basis/status/answerFormat/submitValue, so
 * editing `evidenceRefs`, `inference` or `confidence` left the hash unchanged
 * and a Checker verdict stayed "current" after the evidence it reviewed was
 * swapped out (verify.js/check.js compare this hash to detect staleness). Every
 * field a reviewer can act on is now inside it; refs are sorted so a reordered
 * list is not a false change.
 */
export function answerHash(answer) {
  if (typeof answer === 'string') return createHash('sha256').update(answer, 'utf8').digest('hex');
  const refs = [...new Set((Array.isArray(answer?.evidenceRefs) ? answer.evidenceRefs : []).map((r) => String(r ?? '').trim()).filter(Boolean))].sort();
  const text = [
    answer?.answer ?? '',
    answer?.basis ?? '',
    answer?.status ?? '',
    answer?.answerFormat ?? '',
    answer?.submitValue ?? '',
    refs.join(','),
    answer?.inference ? 'inference' : 'fact',
    answer?.confidence ?? '',
    answer?.unblockCondition ?? '',
  ].join('\u0000');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function appendVerification(caseDir, record) {
  await appendJsonl(join(caseDir, 'verifications.jsonl'), {
    ...record,
    at: record.at ?? new Date().toISOString(),
  });
}

export async function readVerifications(caseDir) {
  return readJsonl(join(caseDir, 'verifications.jsonl'));
}

/** Latest verdict per questionId. */
export async function readLatestVerifications(caseDir) {
  const rows = await readVerifications(caseDir);
  const latest = new Map();
  for (const row of rows) {
    if (row && typeof row.questionId === 'string') latest.set(row.questionId, row);
  }
  return latest;
}

export async function readMounts(caseDir) {
  try {
    return JSON.parse(await readFile(join(caseDir, 'mounts.json'), 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function writeMounts(caseDir, mounts) {
  await writeJson(join(caseDir, 'mounts.json'), mounts);
}

export async function readVms(caseDir) {
  try {
    return JSON.parse(await readFile(join(caseDir, 'vms.json'), 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function writeVms(caseDir, vms) {
  await writeJson(join(caseDir, 'vms.json'), vms);
}

export async function appendNote(caseDir, record) {
  await appendJsonl(join(caseDir, 'notes.jsonl'), { ...record, recordedAt: new Date().toISOString() });
}

export async function readNotes(caseDir) {
  return readJsonl(join(caseDir, 'notes.jsonl'));
}
