import { createHash } from 'node:crypto';
import { stat, readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;

// Only execution bookkeeping is omitted; offsets, filters, commands and secrets
// remain part of the one-way identity. Raw arguments are never stored here.
export async function callIdentity(tool, args, { base, targets = [], workIds = [], evidenceRefs = [], sourceVersions = [] } = {}) {
  const input = Object.fromEntries(Object.entries(args || {}).filter(([key]) => !['caseDir', 'timeoutMs'].includes(key)));
  const candidates = new Set(targets);
  const command = args?.command || '';
  for (const match of command.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'|;<>]+)/g)) {
    const value = match[1] || match[2] || match[3];
    if (/\.(?:py|js|mjs|cjs|ps1|sh|sql)$/i.test(value)) candidates.add(value);
  }
  for (const value of args?.argv || []) if (/\.(?:py|js|mjs|cjs|ps1|sh|sql)$/i.test(value)) candidates.add(value);
  const versions = [];
  for (const name of [...candidates].sort()) {
    if (/^\/(?:case|evidence_mounts)\//.test(name)) continue;
    const path = resolve(args?.cwd || base || '.', name);
    try {
      const info = await stat(path);
      const code = info.isFile() && info.size <= 2 * 1024 * 1024 && /\.(py|js|mjs|cjs|ps1|sh|sql)$/i.test(extname(path));
      versions.push([path, info.size, info.mtimeMs, code ? digest(await readFile(path, 'utf8')) : null]);
    } catch (error) { versions.push([path, error.code || 'unavailable']); }
  }
  return digest(stable({ tool, input, versions, sourceVersions, workIds: [...workIds].sort(), evidenceRefs: [...evidenceRefs].sort() }));
}

export function repeatGate(state, identity) {
  const prior = state.callRepeats?.[identity];
  if (prior?.streak >= 3) return '相同工具、参数及输入版本已连续返回相同结果 3 次；请读取已保存结果、修正参数/脚本或核实外部状态后继续。此限制不阻止不同目标、分页、查询或已修改脚本。';
}

export function recordCallResult(state, action, outputDigest, outcome) {
  if (!action.callIdentity || !outputDigest || outcome === 'cancelled') return;
  const records = state.callRepeats ||= {};
  const previous = records[action.callIdentity];
  records[action.callIdentity] = {
    digest: outputDigest, streak: previous?.digest === outputDigest ? previous.streak + 1 : 1,
    outcome, artifactPath: action.artifactPath, at: Date.now(),
  };
  const keys = Object.keys(records).sort((a, b) => records[a].at - records[b].at);
  for (const key of keys.slice(0, Math.max(0, keys.length - 256))) delete records[key];
}
