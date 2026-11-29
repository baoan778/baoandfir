/** Observation is saved tool output, not an automatically verified fact. */
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Append-only index of which observation covered which evidence, with its digest. */
export const PROVENANCE_INDEX = 'provenance.jsonl';

export function outputText(result) {
  const blocks = result?.content?.filter(b => b.type === 'text').map(b => b.text).join('\n');
  return blocks || result?.stdout || result?.output || result?.summary || result?.text || JSON.stringify(result || {});
}
export function runtimeSignals(text) {
  const signals=[];
  if(/DQ_RUNTIME_FIFO|runtime\.keys\.fifo|(?:secret|key)[\w./-]*\.fifo/i.test(text))signals.push('runtime-key-fifo');
  if(/tmpfs[^\n]{0,160}(?:secret|key|密钥)|(?:密钥|key)[^\n]{0,100}tmpfs/i.test(text))signals.push('volatile-key-tmpfs');
  if(/\/run\/[\w./-]*(?:runtime|secret)[\w./-]*/i.test(text) && /runtime|profiles|挂载|清理|No such file|not found|rm -rf/i.test(text))signals.push('volatile-runtime-path');
  return signals;
}
export function toolFailed(result) {
  if(result?.isError || result?.ok===false || typeof result?.exitCode==='number' && result.exitCode!==0 || typeof result?.exit==='number' && result.exit!==0)return true;
  const text=outputText(result);
  // Specific live CLI error envelope, not arbitrary "error" strings in evidence logs.
  if(/^ERROR \((?:ls|read|grep|glob|copy)\):/m.test(text.replaceAll('\\r\\n','\n')))return true;
  try {const parsed=JSON.parse(text);return parsed.ok===false || Boolean(parsed.code && parsed.operation && parsed.message && !parsed.entries && !parsed.matches) || typeof parsed.output==='string' && /^ERROR \((?:ls|read|grep|glob|copy)\):/m.test(parsed.output) || typeof parsed.stdout==='string' && /^ERROR \((?:ls|read|grep|glob|copy)\):/m.test(parsed.stdout);}catch{return false;}
}
export async function saveObservation(entry, tool, args, result) {
  const text=outputText(result);
  const digest=createHash('sha256').update(text).digest('hex');
  const folder=join(entry.caseDir,'artifacts','observations');await mkdir(folder,{recursive:true});
  const path=join(folder,`${Date.now()}-${randomUUID().slice(0,8)}.json`);
  // Authentication values and raw supplied passwords are not copied into receipts.
  const scrub=value=>Array.isArray(value)?value.map(scrub):value && typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,/^(?:password|sshPassword|token|apiKey|api_key)$/i.test(k)?'[redacted]':scrub(v)])):value;
  await writeFile(path,JSON.stringify({tool,arguments:scrub(args),result:scrub(result),outputSha256:digest},null,2),'utf8');
  const repeated=entry.flow.state.callRepeats?.[entry.flow.state.active?.callIdentity]?.digest === digest;
  entry.flow.state.outputHashes ||= [];
  entry.flow.state.outputHashes.push(digest);entry.flow.state.outputHashes=entry.flow.state.outputHashes.slice(-100);
  return {artifactPath:path,locator:'result',outcome:toolFailed(result)?'error':repeated || !text.trim()?'no_gain':'observed',signals:runtimeSignals(text),outputDigest:digest,tool,paths:[],observedAt:new Date().toISOString()};
}

/**
 * Record that `evidenceRef` was really examined, and under which digest.
 *
 * This is what lets `dfir_answer` demand provenance instead of vocabulary: an
 * answer can only cite a digest, artifact path or locator that a *tool run*
 * produced. A prose paragraph cannot manufacture one. Rows are append-only so a
 * partial failure never erases earlier evidence.
 */
export async function recordObservation(caseDir, row) {
  if (!caseDir) return null;
  const line = {
    at: new Date().toISOString(),
    evidenceRef: String(row?.evidenceRef ?? ''),
    tool: String(row?.tool ?? ''),
    artifactPath: String(row?.artifactPath ?? ''),
    outputDigest: String(row?.outputDigest ?? ''),
    locator: String(row?.locator ?? 'result'),
    ok: row?.ok !== false,
    paths: Array.isArray(row?.paths) ? row.paths.filter((p) => typeof p === 'string' && p).slice(0, 20) : [],
    tables: Array.isArray(row?.tables) ? row.tables.filter(Boolean).slice(0, 20) : [],
    keys: Array.isArray(row?.keys) ? row.keys.filter(Boolean).slice(0, 20) : [],
    offsets: Array.isArray(row?.offsets) ? row.offsets.filter(Boolean).slice(0, 20) : [],
  };
  const path = join(caseDir, PROVENANCE_INDEX);
  await mkdir(join(caseDir), { recursive: true });
  await appendFile(path, JSON.stringify(line) + '\n', 'utf8');
  return line;
}

export async function readObservations(caseDir) {
  if (!caseDir) return [];
  let text = '';
  try {
    text = await readFile(join(caseDir, PROVENANCE_INDEX), 'utf8');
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
