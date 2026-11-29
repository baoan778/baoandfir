/**
 * Evidence-first claim ledger.
 *
 * One JSONL row per dfir_answer call. It is deliberately append-only and
 * independent of answers.jsonl: the answer is the committed value, the claim is
 * the audit trail of what evidence supported it and whether it was inference.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const CLAIMS_FILE = 'claims.jsonl';

const BLOCKED = new Set(['blocked', 'not_determinable']);
const EVIDENCE_SIGNAL = new RegExp(
  [
    'ev-\\d+',
    '[/\\\\][A-Za-z0-9_. -]+',
    '[A-Za-z]:\\\\',
    '@0x[0-9a-f]+',
    '0x[0-9a-f]+',
    'offset|偏移|文件|路径|目录|表|table|字段|键|key|hive|注册表|日志|命令|输出|服务|service|systemd|配置|进程|账号|用户|事件|event|名称|值|端口|PID|ExecStart|命令行',
    'SELECT|PRAGMA|grep|strings|tshark|volatility|sqlite|sha256|md5|hash',
    '行号|时间戳|timestamp|event|记录|artifact|证据',
  ].join('|'),
  'i',
);

export function evidenceSignals({ basis = '', evidenceRefs = [] } = {}) {
  const refs = (Array.isArray(evidenceRefs) ? evidenceRefs : []).filter((x) => /^ev-\d+$/i.test(String(x)));
  const text = String(basis ?? '');
  const signal = EVIDENCE_SIGNAL.test(text);
  return { refs: refs.length, signal, chars: text.trim().length };
}

/**
 * Lite/Pro answer gate. Returns a decision rather than throwing so callers can
 * add a warning or turn it into a tool error.
 */
export function evaluateClaim({ status = 'answered', basis = '', evidenceRefs = [] } = {}) {
  if (BLOCKED.has(status)) return { ok: true, reason: 'blocked-exempt', ...evidenceSignals({ basis, evidenceRefs }) };
  const sig = evidenceSignals({ basis, evidenceRefs });
  if (!sig.chars) return { ok: false, reason: 'missing-basis', ...sig };
  if (sig.chars < 24) return { ok: false, reason: 'weak-basis', ...sig };
  if (!sig.signal && !sig.refs) return { ok: false, reason: 'no-evidence-signal', ...sig };
  return { ok: true, reason: 'evidence-present', ...sig };
}

export async function appendClaim(caseDir, claim) {
  const path = join(caseDir, CLAIMS_FILE);
  await mkdir(dirname(path), { recursive: true });
  const row = {
    at: new Date().toISOString(),
    ...claim,
  };
  await appendFile(path, JSON.stringify(row) + '\n', 'utf8');
  return row;
}

export async function readClaims(caseDir) {
  let text;
  try {
    text = await readFile(join(caseDir, CLAIMS_FILE), 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export async function claimSummary(caseDir) {
  const claims = await readClaims(caseDir);
  const latest = new Map();
  for (const claim of claims) {
    if (claim?.questionId) latest.set(String(claim.questionId), claim);
  }
  return {
    total: claims.length,
    questions: latest.size,
    inference: [...latest.values()].filter((x) => x.inference).length,
    evidenceRefs: [...latest.values()].filter((x) => Array.isArray(x.evidenceRefs) && x.evidenceRefs.length).length,
  };
}
