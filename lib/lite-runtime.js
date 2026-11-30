/** Lite workflow gates; this is not an OS sandbox or a semantic evidence verifier. */
import { callIdentity } from './lite-loop.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile, realpath, writeFile, readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { readCase, hashFile } from './case-store.js';
import { flowFor, installFlowHooks, durableJson, hashValue,validateNodes } from './lite-flow.js';
import { runGes } from './ges.js';
import { runApp } from './app.js';
import { atomicJson, evidenceFingerprint, planCheckpoints, readJson, saveCheckpoint, checkpointCompletedGroups } from './checkpoint-v4.js';
import { registerArchiveTool } from './lite-archive.js';
import { reviseQuestions, finishQuestionTransition } from './lite-task.js';
import { saveObservation, outputText,toolFailed, recordObservation, readObservations } from './lite-observation.js';
import { GES_CAPABILITIES, cleanGesPath, cleanGesEntries,sourceQueryCoverage, validateFallbackCoverage } from './lite-ges-contract.js';
import { skillRoots, resolveSkill, isBundledContract } from './skill-roots.js';
import { toolRoots } from './tool-paths.js';
import { vetRun } from './exec-guard.js';
import { stripArgBodies, scanPaths } from './shell-scan.js';
import { hardenWslStdin, deNulUtf16 } from './wsl-stdin.js';
import { MAGIC_PROBE_BYTES, detectMagic, extractOutputOptions, planOutput, shouldSniffBinary, sniffExtension } from './output-cap.js';
import { listSections, parseQuestionList, readQuestionList } from './question-list.js';
import { resolveWslDistro, runWslScript, shQuote, toWslPath } from './wsl.js';

/**
 * Where a new case directory goes when the caller did not name one.
 *
 * The workspace of a session can be a *linked git worktree* (`.agents/worktrees/
 * <session>/`), and hosts recycle those together with the session: on 2026-11-27
 * a finished case — 1.7 GB of artifacts, nine answers, the report — was deleted
 * with the worktree it happened to live in, leaving `ENOENT ... case.json`.
 * Case data is not disposable build output, so the default has to land in the
 * main worktree, which survives session churn. `git rev-parse --git-common-dir`
 * answers that in one call for both shapes: `<root>/.git` in the main worktree,
 * `<main>/.git` from a linked one, so `dirname` of it is the durable root.
 */
async function durableWorkspaceRoot(base) {
  try {
    const { stdout } = await execFileP('git', ['-C', base, 'rev-parse', '--git-common-dir'], { windowsHide: true });
    const out = String(stdout || '').trim();
    if (!out) return base;
    const common = resolve(base, out);
    return existsSync(common) ? dirname(common) : base;
  } catch { return base; }
}
const WORKTREE_CASE = /[\\/]\.agents[\\/]worktrees[\\/]/i;

const execFileP = promisify(execFile);

/**
 * Tool results are JSON to the host: a value it cannot round-trip (`undefined`
 * in an object, `NaN`/`Infinity`, `BigInt`, a cycle) is refused with
 * "value is not lossless JSON" even when the action succeeded. That is exactly
 * how `dfir_checkpoint action=resume` looked like a failed recovery three times
 * (ISSUE-002): `resume` returns checkpoint fields older records do not carry,
 * so `staleQuestions`/`scopeChanged` arrived as `undefined`.
 *
 * Normalise once at the tool boundary: drop undefined object fields, turn
 * undefined array slots and non-finite numbers into `null`, stringify BigInt,
 * and mark real cycles instead of throwing.
 */
export function losslessJson(value) {
  const ancestors = new Set();
  const walk = (v) => {
    if (v === null) return null;
    const t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') return Number.isFinite(v) ? v : null;
    if (t === 'bigint') return v.toString();
    if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
    if (t !== 'object') return undefined;
    if (ancestors.has(v)) return '[circular]';
    ancestors.add(v);
    let out;
    if (Array.isArray(v)) {
      out = v.map((x) => {
        const w = walk(x);
        return w === undefined ? null : w;
      });
    } else if (v instanceof Date) out = v.toISOString();
    else if (v instanceof Map) out = Object.fromEntries([...v].map(([k, x]) => [String(k), walk(x)]));
    else if (v instanceof Set) out = [...v].map((x) => walk(x));
    else if (typeof v.toJSON === 'function') out = walk(v.toJSON());
    else {
      out = {};
      for (const [k, x] of Object.entries(v)) {
        const w = walk(x);
        if (w !== undefined) out[k] = w;
      }
    }
    ancestors.delete(v);
    return out;
  };
  return JSON.parse(JSON.stringify(walk(value) ?? null));
}
// Roots are resolved (env override -> commercial install -> bundled contracts) so a host
// without the commercial suite still satisfies the product-Skill gate honestly.
const SKILL_ROOTS = skillRoots();
// Read-only tool roots that exist on THIS host. The guard used to whitelist the
// originating machine's `E:/Tools` and `C:/Software/scoop`, which both silently
// failed here — a legitimate `C:/Program Files/7-Zip/7z.exe` was rejected while a
// nonexistent vendor path was allowed.
let TOOL_ROOTS = toolRoots();
/** Re-resolve after an env change (tests and the boot path both call this). */
export function refreshToolRoots() { TOOL_ROOTS = toolRoots(); return TOOL_ROOTS; }
const CATALOG = new URL('../resources/local-tools.catalog.json', import.meta.url);
// Tools that must stay callable without first inspecting the evidence.
//
// `dfir_board` belongs here: it is the case's RECORD channel, not an analysis
// step. A worker that has just located an artefact must be able to publish it
// immediately — and a worker holding a read-only bind has no inspection state at
// all (that state belongs to the owner's flow), so gating the board on it would
// make the board unusable for exactly the sessions it exists to serve.
// Discovered by the live-case test: dfir_board was refused with
// "先 dfir_source action=inspect evidenceRef=ev-1" on a real 10 GB image.
const ADMIN = new Set(['dfir_open', 'dfir_scope', 'dfir_source', 'dfir_tools', 'dfir_triage', 'dfir_checkpoint', 'dfir_note', 'dfir_board', 'dfir_check', 'dfir_route', 'dfir_kb', 'dfir_report', 'dfir_wiki', 'dfir_verify', 'dfir_writeup', 'dfir_submission']);
const ANALYSIS = new Set(['dfir_search', 'dfir_pcap', 'dfir_memory', 'dfir_sqlite', 'dfir_media', 'dfir_mount', 'dfir_emulate', 'dfir_app', 'dfir_archive']);
/**
 * Read-only enumeration that must stay possible when every question is blocked.
 * You need to look before you can name what would unblock a question, and the
 * old gate refused `dfir_source query` with "No ready question covers this
 * evidence" — a dead end that pushed work into un-gated raw shells (ISSUE-002 /
 * INC-012). Diagnostic calls take no lease and mark no question attempted;
 * `dfir_source:query` writes its own observation, so the run stays citable.
 */
export function isReadOnlyDiagnosis(name, args = {}) {
  return name === 'dfir_source' && args.action === 'query' && ['ls', 'read', 'grep', 'glob'].includes(String(args.command || ''));
}
const PATH_KEYS = new Set(['path', 'file_path', 'filePath', 'paths', 'image', 'imagePath', 'pcap', 'src', 'file', 'root', 'sources', 'imagePaths', 'hive', 'database', 'vmx']);
const PRODUCT_SKILLS = { emulation: 'create-vm', 'app-static': 'thunder-app-static-analysis', 'app-source': 'thunder-app-source-reverse', 'app-unpack': 'thunder-app-unpack', 'app-dynamic': 'thunder-app-dynamic-monitor', 'app-capture': 'thunder-app-network-capture', 'app-frida': 'thunder-app-frida-validation' };
const hash = s => createHash('sha256').update(s).digest('hex');
export function normalizePath(p) {
  let s = String(p || '').replace(/^\/mnt\/([a-z])\//i, (_, d) => `${d.toUpperCase()}:/`);
  // WSL-internal POSIX paths (`/tmp/dsh-mount-*`, `/home/...`) are not Windows
  // paths: resolving them produced `E:\\tmp\\...`, so a path `dfir_mount` itself
  // returned was rejected as "outside the evidence scope" (ISSUE-005). Keep the
  // POSIX spelling and compare it with the recorded derived roots.
  if (s.startsWith('/')) return s.replace(/\/$/, '').toLowerCase();
  s = resolve(s).replaceAll('\\', '/').replace(/\/$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}
export const within = (path, root) => normalizePath(path) === normalizePath(root) || normalizePath(path).startsWith(normalizePath(root) + '/');

/**
 * 判断一个 Windows 绝对路径令牌是否「像真路径」。
 *
 * 命令守卫是从命令原文里正则抓 `X:\...` 令牌再去比对检材范围的，而命令原文是
 * JSON.stringify 出来的：Python 格式串 "%s\n" 反转义后会留下 `f:\n` 这种两字符片段，
 * 旧实现把它当成未登记的绝对路径整条拒掉（2026-11-29 step 26 的 tar 索引脚本）。
 * 真路径在盘符分隔符后至少有两个字符，单字符残根一律视为转义残留。
 */
export function looksLikeAbsolutePath(token) {
  const rest = String(token || '').slice(3);
  return rest.length >= 2 && !/^[A-Za-z]$/.test(rest);
}

/**
 * dfir_answer 的 evidenceRefs 继承策略：题目已映射检材就继承题目映射，
 * 全案只有一个检材就直接用它，仍无法确定时返回 null 让调用方报错。
 * 2026-11-29 step 47 因缺 evidenceRefs 报错，模型把整条答案原样重发了一遍（step 48）。
 */
export function inheritAnswerRefs(question, evidenceIds) {
  const known = new Set(evidenceIds || []);
  const inherited = (question?.evidenceRefs || []).filter(r => known.has(r));
  if (inherited.length) return inherited;
  return known.size === 1 ? [[...known][0]] : null;
}
function diskType(e) {
  if (/\.apk$/i.test(e.path) || e.kind === 'app') return 'app';
  if (['disk', 'computer', 'mobile', 'server'].includes(e.kind)) return e.kind;
  return 'other';
}
function parseJson(text) {
  try { return JSON.parse(text); } catch { throw new Error('CLI returned non-JSON or truncated JSON; inspect its saved result, do not infer success.'); }
}
export function metadataHasExactPath(text, target) {
  const canonical = s => String(s).trim().replaceAll('\\\\', '\\').replaceAll('\\', '/').toLowerCase();
  const wanted = canonical(target), cells = [];
  const collect = x => { if (typeof x === 'string') cells.push(x); else if (x && typeof x === 'object') Object.values(x).forEach(collect); };
  try { collect(JSON.parse(text)); } catch { /* CSV or human CLI envelope */ }
  let value = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') { if (quoted && text[i + 1] === '"') { value += '"'; i++; } else quoted = !quoted; }
    else if (!quoted && /[,\r\n\t|]/.test(ch)) { cells.push(value); value = ''; }
    else value += ch;
  }
  cells.push(value);
  return cells.some(v => {
    const cell = v.trim();
    if (canonical(cell) === wanted) return true;
    // CLI metadata may print a named value, not a CSV cell. Require the
    // complete value, never a path prefix or a similar evidence filename.
    const named = /^(?:originalPath|sourcePath|path|原始路径|检材路径|原始检材路径)\s*[:=：]\s*(.+)$/i.exec(cell);
    return Boolean(named && canonical(named[1]) === wanted);
  });
}
// Shell/script arguments carry the evidence path inside free text, not in a
// `path` key. Before this branch existed, `wsl({command:"mmls /mnt/d/x.E01"})`
// produced zero input refs, so `completeAnalysis` recorded an unattributed
// observation and the answer gate answered `no-recorded-observation` for every
// analysis the agent actually did with a shell. In a case with more than one
// evidence item that made answering impossible, which in turn trained the agent
// to stop using the structured tools at all.
const COMMAND_KEYS = new Set(['command', 'cmd', 'script', 'shell', 'code']);
// Absolute POSIX (/mnt/d/...), Windows drive (D:\... or D:/...), UNC, and
// home-relative evidence-looking tokens. Deliberately conservative: a false
// positive only widens attribution to a real evidence file, while requiring a
// separator keeps bare words like `fls` out.
const COMMAND_PATH_RE = /(?:[A-Za-z]:[\\/][^\s'"`;|&<>()]*|\/mnt\/[a-z]\/[^\s'"`;|&<>()]*|\/home\/[^\s'"`;|&<>()]*|~\/[^\s'"`;|&<>()]*)/g;

function commandPaths(text) {
  const found = String(text || '').match(COMMAND_PATH_RE) || [];
  return found.filter((p) => p.length > 3);
}

function pathsFrom(args) {
  const out = [];
  for (const [key, value] of Object.entries(args || {})) {
    // `dfir_tools run` passes the real target inside argv (e.g.
    // `wsl-icat -o 1187840 E:\Evidence\PC.E01 94460`). Without this branch the run
    // produced an observation with NO evidence ref, so `dfir_answer` refused a
    // genuinely evidence-backed answer ("没有任何一次成功工具运行覆盖它").
    if (key === 'argv' && Array.isArray(value)) {
      for (const token of value) if (typeof token === 'string') out.push(...commandPaths(token));
      continue;
    }
    if (COMMAND_KEYS.has(key)) {
      // A path being WRITTEN (redirect target, output dir) must not be mistaken
      // for evidence being read: `fls ... > /mnt/e/case/artifacts/x.tsv` names
      // two evidence roots, and an extra ref breaks the `refs.length === 1`
      // attribution branch just as badly as zero refs did. Drop shell redirect
      // targets before extracting.
      const body = typeof value === 'string' ? value : Array.isArray(value) ? value.join('\n') : '';
      const withoutRedirects = body.replace(/(?:^|\s)\d*>>?\s*\S+/g, ' ');
      out.push(...commandPaths(withoutRedirects));
      continue;
    }
    if (!PATH_KEYS.has(key)) continue;
    if (typeof value === 'string' && value) out.push(value);
    if (Array.isArray(value)) out.push(...value.filter(v => typeof v === 'string'));
  }
  return out;
}
export async function findLocalTools(query = '') {
  const c = JSON.parse(await readFile(CATALOG, 'utf8'));
  const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  // `present` is decided by the surface that owns the path. A WSL path like
  // /usr/bin/sqlcipher does NOT exist as seen from Windows, so re-testing it
  // here with existsSync() used to flip every WSL tool to present:false and
  // hide the whole WSL toolchain from the agent. The catalog was generated in
  // the WSL distro, so its verdict is the authoritative one for surface 'wsl'.
  const tools = c.tools.map(t => ({ ...t, present: t.surface === 'wsl' ? Boolean(t.present) : existsSync(t.path), score: terms.reduce((s, term) => s + (JSON.stringify([t.name, t.id, t.tags]).toLowerCase().includes(term) ? 1 : 0), 0) }))
    .filter(t => !terms.length || t.score > 0).sort((a, b) => b.score - a.score);
  if (!tools.length && terms.length) {
    const files = JSON.parse(await readFile(new URL('../resources/local-tool-files.json', import.meta.url), 'utf8'));
    for (const f of files) {
      const score = terms.filter(t => f.relative.toLowerCase().includes(t)).length;
      if (score) tools.push({ id: 'unclassified-' + hash(f.relative).slice(0, 8), name: f.relative, path: f.path, present: existsSync(f.path), mode: 'unclassified', verification: 'inventory_path_only', score, usageNote: '未归类文件，不保证是独立工具；先核实文档和参数，不能自动执行安装器。' });
    }
    tools.sort((a, b) => b.score - a.score);
  }
  const environments = /wsl|kali|vmware|环境|流量|traffic|network/i.test(query) ? JSON.parse(await readFile(new URL('../resources/local-environments.json', import.meta.url), 'utf8')) : null;
  return { scannedAt: c.scannedAt, note: c.note, tools, ...(environments ? { environments } : {}) };
}

export function createLiteRuntime(ctx, { workspaceOf, gesRunner = runGes, appRunner = runApp, emulationPreflight,flowOptions = {} } = {}) {
  if (typeof ctx.tools.guard !== 'function') throw new Error('Lite v4 requires the official tools.guard API; refusing prompt-only operation.');
  const calls = new AsyncLocalStorage(), sessions = new Map(), headless = `headless-${randomUUID()}`;
  installFlowHooks(ctx, flowOptions);
  const keyOf = exec => exec?.agent?.session?.id || exec?.agent?.session || exec?.agent?.id || headless;
  const entryOf = exec => {
    const key = keyOf(exec); if (!sessions.has(key)) sessions.set(key, { caseDir: '', scope: null, skills: new Set(), inspected: new Set(), failures: new Map(), busy: false, flow: flowFor(key, flowOptions) });
    const entry=sessions.get(key);
    if(!entry.flow.options.cancelJob && typeof ctx.tools.execute==='function' && exec?.agent)entry.flow.options.cancelJob=async id=>{
      // DSH 0.2.2 took a single call object; 0.2.2+ (and rc.3) take a batch:
      // `{ calls: [{id,name,arguments}], signal, agent }`, arguments as JSON text.
      const result=await ctx.tools.execute({calls:[{id:randomUUID(),name:'job_kill',arguments:JSON.stringify({job_id:id,reason:'本案密钥已验证，取消关联爆破'})}],agent:exec.agent,signal:exec.signal});
      const first=Array.isArray(result?.results)?result.results[0]:result;
      if(first?.isError)throw new Error('Unable to cancel cracking job: '+JSON.stringify(first.content).slice(0,300));
    };
    return entry;
  };
  async function persist(entry) { await atomicJson(join(entry.caseDir, 'scope.json'), entry.scope); }
  async function audit(entry, event) {
    await appendFile(join(entry.caseDir, 'source-attempts.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8');
  }
  async function bind(entry, dir, { takeover = false, readonly = false } = {}) {
    const c = await readCase(dir), fingerprint = evidenceFingerprint(c), prior = await readJson(join(dir, 'scope.json'));
    if (prior && prior.fingerprint !== fingerprint) throw new Error('Evidence manifest drift: original scope no longer matches case.json');
    entry.caseDir = dir;
    entry.scope = prior || { version: 4, caseId: c.caseId, fingerprint, evidence: c.evidence, sources: {}, derived: [] };
    entry.scope.derived = entry.scope.derived.filter(d => !['ges-mount', 'wsl-mount'].includes(d.kind));
    entry.inspected.clear(); // On resume the live service must be checked again.
    entry.flow.options.targetBinding=path=>targetBinding(entry,path);

    // ── P0-2s2: separate "may read the evidence" from "owns the execution state"
    // ────────────────────────────────────────────────────────────────────────
    // Binding a case used to be one indivisible act: to read evidence you had to
    // bind the flow, and binding the flow takes the case's single execution state
    // away from whoever held it (epoch guard in lite-flow.js). A section worker
    // therefore had two bad options — take the lead's state, or stay unable to
    // call `dfir_answer` at all. Real sessions picked the second: one worker did
    // 87 `wsl` calls, 1 `dfir_note` and ZERO `dfir_answer` while the answer was
    // already on screen.
    //
    // A READ-ONLY bind gives the worker the half it actually needs: the evidence
    // manifest (so scope checks, path resolution and targetBinding work) without
    // touching `runtime-state.json`. Its own flow object stays unbound, so it
    // never bumps the owner's epoch. Writes go to the case-level board and to
    // `answers.jsonl`, both of which are append-only and safe for many writers.
    if (!readonly) {
      await persist(entry); await planCheckpoints(dir);
      if (entry.flow.caseDir !== dir) {
        await entry.flow.bind(dir, { takeover });
        // 停滞计数（stepsSinceAnswer）是案件级状态、跨会话累计：上一轮遗留的 98/100 步
        // 会让新会话一开机就被提示「写 HANDOFF.md、建议开新对话」，等于把接手方推向收摊。
        // 接管时按新会话重新计数（2026-11-29 现场：新会话第 54 步就收到「已连续 100 步」）。
        if (takeover && entry.flow.state) { entry.flow.state.stepsSinceAnswer = 0; await entry.flow.flush(); }
      }
    } else {
      entry.readonly = true;
      await persist(entry);
    }
    await finishQuestionTransition(entry);
    return c;
  }
  function requireBound(entry, requested, base) {
    if (!entry.caseDir) throw new Error('Lite 未绑定本会话案件：先 dfir_open，恢复时显式 dfir_scope action=resume caseDir=...；禁止默认最近案件。');
    if (requested && normalizePath(resolve(base, requested)) !== normalizePath(entry.caseDir)) throw new Error('跨案件调用已拒绝；当前会话仅绑定 ' + entry.caseDir);
    return entry.caseDir;
  }
  function resolveCase(base, requested) {
    const store = calls.getStore();
    if (!store) throw new Error('Lite case resolution requires an execution scope');
    return requireBound(store.entry, requested, base);
  }
  function allowed(entry, path) {
    if (path.startsWith('/case/') || path.startsWith('/evidence_mounts/')) {
      return Object.values(entry.scope.sources).some(s => [s.parsedRoot, s.mountRoute].filter(Boolean).some(root => path === root || path.startsWith(root.replace(/\/$/, '') + '/')));
    }
    const roots = [...entry.scope.evidence.map(e => e.path), ...entry.scope.derived.map(e => e.path), ...(entry.scope.outputRoots || []), join(entry.caseDir, 'artifacts'), ...(entry.scope.maintenance?.root ? [entry.scope.maintenance.root] : [])];
    const resolved = realTarget(path);
    return roots.some(root => within(resolved, existsSync(root) ? realpathSync(root) : root));
  }
  function targetBinding(entry,path) {
    if(!path || !entry.scope)return null;
    const e=entry.scope.evidence.filter(e=>within(realTarget(path),realTarget(e.path))).sort((a,b)=>normalizePath(b.path).length-normalizePath(a.path).length)[0];
    if(e)return {space:'evidence',evidenceRef:e.id};
    if(path.startsWith('/case/') || path.startsWith('/evidence_mounts/')){
      if(path.split('/').includes('..'))return null;
      for(const [id,s] of Object.entries(entry.scope.sources))if([s.parsedRoot,s.mountRoute].filter(Boolean).some(root=>path===root || path.startsWith(root.replace(/\/$/,'')+'/')))return {space:'ges',evidenceRef:id};
      return null;
    }
    const d=entry.scope.derived.filter(d=>within(realTarget(path),realTarget(d.path))).sort((a,b)=>normalizePath(b.path).length-normalizePath(a.path).length)[0];
    if(d)return {space:'alias',evidenceRef:d.evidenceRef};
    return null;
  }
  function pendingSources(entry) { return entry.scope.evidence.filter(e => diskType(e) !== 'other' && !entry.inspected.has(e.id)); }
  function localGate(entry, refs = []) {
    const evs = refs.length ? entry.scope.evidence.filter(e => refs.includes(e.id)) : entry.scope.evidence;
    for (const e of evs) {
      if (diskType(e) === 'other') continue;
      if (!entry.inspected.has(e.id)) throw new Error(`${e.id}: 先 dfir_source action=inspect evidenceRef=${e.id}；必须读取商业 Skills 并查看本检材解析/挂载状态。`);
      const action=entry.flow.state.active;
      const liveVm=action?.route==='emulate' && Object.values(entry.flow.state.vmStates || {}).some(vm=>vm.started && vm.evidenceRefs.includes(e.id) && vm.workIds.some(id=>(action.workIds || []).includes(id)));
      if(liveVm)continue; // Guest probing/Hook after actual VM start never requires static fallback.
      // Source identity/skills remain mandatory; local analysis needs no fallback ticket.
    }
  }
  function selectRefs(entry, args) {
    const explicit = args.evidenceRefs || [];
    if (explicit.some(r => !entry.scope.evidence.some(e => e.id === r))) throw new Error('Unknown evidenceRefs');
    const inferred = new Set();
    for (const path of pathsFrom(args)) {
      const p = resolveInput(entry.base, path);
      const binding=targetBinding(entry,p);if(binding)inferred.add(binding.evidenceRef);

    }
    if (explicit.length && [...inferred].some(r => !explicit.includes(r))) throw new Error('Input path belongs to a different evidenceRef');
    // A path that binds to no evidenceRef means the call is opaque about which
    // evidence it touched. Returning every evidence id here used to silently
    // attribute one run to all of them (and so to give "attempted" credit on
    // evidence this call never read). Single-evidence cases keep the old
    // behaviour; multi-evidence cases get no automatic attribution, and the
    // callers below record that as an audit note instead of a success claim.
    if (explicit.length) return explicit;
    if (inferred.size) return [...inferred];
    return entry.scope.evidence.length === 1 ? [entry.scope.evidence[0].id] : [];
  }
  async function attempted(entry, refs, event) {
    // A failed run is still recorded in the audit trail, but it does NOT count
    // as "we actually analysed this evidence": the gate asks for a real attempt
    // and a crash-on-startup is not one. `ok` defaults to true for callers that
    // only report a saved observation.
    //
    const counted = event?.ok !== false;
    for (const ref of refs) { const source=entry.scope.sources[ref];if(source && counted){source.localAttempts=(source.localAttempts || 0)+1;if(source.fallback)source.fallback.actualAttempts+=1;} }
    await persist(entry); await audit(entry, { evidenceRefs: refs, counted, ...event });
  }
  async function ensureAction(entry, tool, args, targets = []) {
    if (!entry.flow.enabled) return;
    // A read-only (section-worker) bind has no leased flow: it must not issue or
    // claim actions, because the action ledger belongs to the owner session.
    //
    // But it MUST still record that it tried. `attempted()` is what the answer
    // gate reads for its anti-laziness rule ("blocked 之前必须实际尝试可行工具"),
    // and the live-case test caught exactly that: a reader ran a real `mmls`
    // against a 10 GB image, then had its `blocked` answer refused because the
    // attempt was never counted. Skipping the lease must not skip the record.
    if (entry.readonly) {
      const refs = [...new Set(targets.map((p) => targetBinding(entry, p)?.evidenceRef).filter(Boolean))];
      if (refs.length) {
        try { await attempted(entry, refs, { tool, ok: true, note: 'readonly worker: evidence read, no lease claimed' }); }
        catch { /* the audit trail is advisory; never block a read */ }
      }
      return;
    }
    const flow=entry.flow;
    const embedded=[];
    // Shell arguments carry input paths in free text, and the old scan missed two
    // shapes that made the structured tools look stricter than a raw shell:
    //   - a RELATIVE name after `cd /evidence && fls IMG.E01` extracted only the
    //     cd target, so the real input was invisible and the call went "unscoped";
    //   - a REDIRECT target (`> /tmp/out.tsv`) was counted as an INPUT, widening
    //     the scope to a path that was only written.
    // Drop redirects first, then scan; keep track of `cd` so relative operands can
    // be resolved against it.
    const stripRedirects = (text) => String(text).replace(/(?:^|\s)\d*>>?\s*\S+/g, ' ');
    let cwdHint = '';
    for(const value of [args.command || '',...(args.argv || [])]) {
      const body = stripRedirects(value);
      for(const cd of body.matchAll(/(?:^|[;&|]\s*)cd\s+("[^"\r\n]+"|'[^'\r\n]+'|[^\s;&|]+)/g)) {
        const raw = cd[1].replace(/^["']|["']$/g, '');
        if(/^(?:[A-Za-z]:[\\/]|\/mnt\/|\/case\/|\/evidence_mounts\/)/.test(raw)) cwdHint = raw;
      }
      for(const match of body.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'|;<>]+)/g)) {
        const path=match[1] || match[2] || match[3];
        if(/^(?:[A-Za-z]:[\\/]|\/mnt\/|\/case\/|\/evidence_mounts\/)/.test(path)) {
          if(targetBinding(entry,path)) embedded.push(path);
        } else if (cwdHint && /^[^\s/\\][^\s]*$/.test(path) && /\.[A-Za-z0-9]{2,5}$/.test(path)) {
          // A bare filename with an extension, resolved against the last `cd`.
          const abs = `${cwdHint.replace(/\/$/,'')}/${path}`;
          if(targetBinding(entry,abs)) embedded.push(abs);
        }
      }
    }
    targets=[...new Set([...targets,...embedded])];
    const refs=[...new Set(targets.map(p=>targetBinding(entry,p)?.evidenceRef).filter(Boolean))];
    if (args.evidenceRefs?.some(id=>!entry.scope.evidence.some(e=>e.id===id))) throw new Error('Unknown evidenceRefs');
    if (args.evidenceRefs?.length && refs.some(id=>!args.evidenceRefs.includes(id))) throw new Error('Input path belongs to a different evidenceRef');
    const requestedRefs=[...new Set([...refs,...(args.evidenceRefs || [])])];
    if (!flow.state.active) {
      const current=flow.plan.nodes.find(n=>n.id===flow.state.currentNode);
      let node=current && !['done','blocked','excluded'].includes(flow.state.nodes[current.id]?.status) ? current : null;
      if(node && requestedRefs.some(id=>!node.evidenceRefs.includes(id))) throw new Error('当前题目不包含该检材；先 dfir_triage next questionId=真实题号 切题，或显式修订题目映射。');
      if(!node && requestedRefs.length){
        const candidates=flow.plan.nodes.filter(n=>!['done','blocked','excluded'].includes(flow.state.nodes[n.id]?.status) && requestedRefs.every(id=>n.evidenceRefs.includes(id)) && n.dependsOn.every(id=>['done','excluded'].includes(flow.state.nodes[id]?.status)));
        if(candidates.length>1)throw new Error('多个题目共享此检材；先 dfir_triage next questionId=真实题号 选择一次，后续工具自动登记。');
        node=candidates[0];
        if(!node)throw new Error('No ready question covers this evidence; check dependencies and question mapping');
      }
      const result=await flow.next({nodeId:node?.id,toolName:tool,methodFamily:tool,target:targets[0] || '',successCondition:'取得与当前问题有关的可定位输出；结果不自动认证为事实'});
      if(!result.action || result.action.status!=='issued')throw new Error(result.reason || result.instruction || 'No ready analysis action');
      result.action.automatic=true;
    }
    const active=flow.state.active;
    if(requestedRefs.some(id=>!active.evidenceRefs.includes(id)))throw new Error('Action target belongs to a different question evidence scope');
    if(active.automatic && active.status==='issued')active.authorizedTargets=targets;
    const error=flow.authorize(tool,targets);if(error)throw new Error(error);
    const sourceVersions=active.evidenceRefs.map(id=>{const source=entry.scope.sources[id];return [id,source?.ready,source?.healthOk,source?.cid,source?.eid,source?.parseStatus,source?.parsedRoot,source?.mountRoute];});
    const identity=await callIdentity(tool,args,{base:entry.base,targets,workIds:active.workIds,evidenceRefs:active.evidenceRefs,sourceVersions});
    await flow.prepareCall(tool,identity);
  }
  async function completeAnalysis(entry,tool,args,value){
    const action={...entry.flow.state.active};
    const observation=await saveObservation(entry,tool,args,value);
    await entry.flow.finish(observation);
    const declared=action.targetBinding?.evidenceRef?[action.targetBinding.evidenceRef]:action.evidenceRefs || [];
    // Only evidence this call actually named may receive an ok:true observation.
    // The previous code wrote one row per declared ref, so a single read of
    // ev-1 left ev-2 and ev-3 marked "successfully analysed" and unlocked the
    // answer gate for evidence nobody had opened. Inputs decide first; the
    // action's declaration is the fallback, and a multi-evidence declaration
    // with no attributable input records one unattributed row instead.
    const inputRefs=[...new Set(pathsFrom(args).map(p=>targetBinding(entry,resolveInput(entry.base,p))?.evidenceRef).filter(Boolean))];
    const refs=inputRefs.length?inputRefs:declared.length===1?declared:[];
    // Provenance is recorded for EVERY analysis, not only for the disk-backed
    // classes the old gate recognised. The answer gate reads these rows, so a
    // memory dump or pcap is now as auditable as a mounted image.
    if(observation.outcome!=='error'){
      const rows=refs.length?refs:[null];
      // Paths that only APPEARED inside a shell command are not citations: the
      // analyst typed them, so quoting one proves nothing about what was read.
      // `citeableTokens` treats `paths` as quotable, and a self-created working
      // directory would then satisfy the concrete-locator gate. Keep them out of
      // the citation set; `artifactPath` and `outputDigest` still carry evidence.
      const readPaths=pathsFrom(args).filter(k=>!COMMAND_KEYS.has(k));
      for(const ref of rows){
        // `keys` is the observation's field/column vocabulary, not the tool's
        // argument names: recording `Object.keys(args)` let any basis that said
        // "path" pass the concrete-locator gate. Output-derived keys are written
        // by the dfir_source:query branch below.
        await recordObservation(entry.caseDir,{evidenceRef:ref ?? '',tool,artifactPath:observation.artifactPath,outputDigest:observation.outputDigest,locator:observation.locator,ok:true,paths:readPaths.map(p=>resolveInput(entry.base,p)).concat([observation.artifactPath]).filter(Boolean)});
      }
    }
    if (tool==='dfir_tools' || !tool.startsWith('dfir_') && !/bash|powershell|pwsh|shell|write|edit|patch|delete|remove|move/i.test(tool)) {
      if(refs.length===1)await attempted(entry,refs,{tool,ok:observation.outcome!=='error',artifactPath:observation.artifactPath,note:'saved observation; answer still requires reproducible evidence'});
    }
    if(observation.outcome!=='error'){
      const relevant=refs.filter(id=>entry.scope.evidence.some(e=>e.id===id));
      await entry.flow.runtimeClue({...observation,evidenceRefs:relevant,workIds:action.workIds});
    }
  }
  async function loadSkills(entry, names) {
    const loaded = [];
    for (const name of names) {
      const path = resolveSkill(name);
      if (!path) throw new Error(`Required product Skill not found: ${name}. Searched: ${SKILL_ROOTS.join(' | ')}. Set BAOANDFIR_SKILL_DIRS (path.delimiter separated) to the directory that holds <name>/SKILL.md, or install the commercial suite. Do not bypass the gate.`);
      const content = await readFile(path, 'utf8');
      loaded.push({ name, path, sha256: hash(content), content, bundled: isBundledContract(path) });
    }
    return loaded;
  }
  /**
   * Inspection is read-only reconnaissance: a host without the commercial suite
   * must still be able to inspect an APK (the open-source backend is the point
   * of this package). Missing product cards are reported, not thrown; the
   * `prepare` gate below stays strict because it is the one that hands product
   * instructions to the model.
   */
  async function tryLoadSkills(entry, names) {
    const skills = [], missing = [];
    for (const name of names) {
      const path = resolveSkill(name);
      if (!path) { missing.push(name); continue; }
      const content = await readFile(path, 'utf8');
      skills.push({ name, path, sha256: hash(content), content, bundled: isBundledContract(path) });
    }
    return { skills, missing };
  }
  async function ges(entry, source, argv, signal) {
    const result = await gesRunner([...(source?.cid && source?.url ? ['--cid', String(source.cid), '--ges-url', source.url] : []), ...argv], { signal, timeoutMs: 20000, maxOutputChars: 512000 });
    if(result.ok && toolFailed(result)){result.ok=false;result.error='GES CLI reported an error envelope; exit=0 is not success';}
    const dir = join(entry.caseDir, 'artifacts', 'source'); await mkdir(dir, { recursive: true });
    const artifact = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}.json`);
    await writeFile(artifact, JSON.stringify({ argv, result }, null, 2), 'utf8');
    return { result, artifact };
  }
  async function exactEvidence(entry, e, source, signal) {
    const probe = await ges(entry, source, ['evidence', 'ls', '--path', e.path, '--json', '--limit', '100'], signal);
    if (!probe.result.ok) return { match: null, artifact: probe.artifact, reason: probe.result.error || probe.result.stderr };
    const data = parseJson(probe.result.stdout), rows = (data.evidences || []).filter(item => normalizePath(item.path) === normalizePath(e.path));
    return { match: rows.length === 1 ? rows[0] : null, artifact: probe.artifact, reason: rows.length ? 'ambiguous exact evidence matches' : 'current GES case does not contain the exact evidence path' };
  }

  const output = { schema: { type: 'object', additionalProperties: true }, render: (_args, v) => [{ type: 'text', text: (v.skills || []).map(s => `Loaded ${s.name} (${s.path}, SHA256=${s.sha256})\n${s.content}`).join('\n\n') + '\n' + JSON.stringify({ ...v, skills: (v.skills || []).map(({ content, ...s }) => s) }, null, 2) }] };
  function registerNew(def) { ctx.tools.register(defineTool({ output, ...def, isConcurrencySafe: () => false, execute: async (args, exec = {}) => {
    const entry = entryOf(exec);
    if (entry.busy) throw new Error('Lite: await the previous action before issuing a dependent tool.');
    entry.busy = true;
    try {
      // run inside the execution scope: dfir_scope/dfir_source/dfir_tools reach
      // the bound case through resolveCase(), which reads calls.getStore() and
      // throws "Lite case resolution requires an execution scope" without it.
      // The wrap() path always ran in this scope; these three tools did not.
      return await calls.run({ entry }, async () => {
      if(args.path && (args.path.startsWith('/case/') || args.path.startsWith('/evidence_mounts/')))args={...args,path:cleanGesPath(args.path)};
      entry.base = workspaceOf(ctx, exec);
      if (!entry.caseDir && entry.flow.caseDir) await bind(entry,entry.flow.caseDir);
      if (entry.caseDir && evidenceFingerprint(await readCase(entry.caseDir)) !== entry.scope.fingerprint) throw new Error('Evidence scope changed');
      if (entry.caseDir && !entry.readonly) { await entry.flow.flush(); const error = entry.flow.gate(); if (error && !recoveryAllowed(def.name,args)) throw new Error(error); }
      const diagnostic = entry.flow.enabled && entry.flow.diagnosticOpen() && isReadOnlyDiagnosis(def.name, args);
      const analysis = !diagnostic && (def.name === 'dfir_source' && args.action === 'query' || def.name === 'dfir_tools' && args.action === 'run');
        if (analysis) { const targets=pathsFrom(args).map(p=>resolveInput(entry.base,p));await ensureAction(entry,def.name,args,targets);entry.flow.begin(def.name,targets);await entry.flow.flush(); }
      let value;
      try { value = await def.execute(args, exec); }
      catch (error) { if (analysis && entry.flow.state.active?.status==='running') await completeAnalysis(entry,def.name,args,{ok:false,error:error.message}); throw error; }
      if (analysis && entry.flow.state.active) await completeAnalysis(entry,def.name,args,value);
      for (const skill of value.skills || []) {
        if(entry.skills.has(skill.name) && entry.flow.state.skills[skill.name]?.sha256===skill.sha256)skill.content='本会话已实际读取此 Skill，当前再次校验 SHA256 未变。需要细节时按路径重读；能力边界见稳定契约及本次 source 结果。';
        entry.skills.add(skill.name); entry.flow.state.skills[skill.name]={path:skill.path,sha256:skill.sha256};
      }
      if(entry.caseDir) { entry.flow.queue('control-result',{tool:def.name,action:args.action || ''});await entry.flow.flush(); }
      return losslessJson(value);
      });
    } finally { entry.busy = false; }
  } })); }
  registerNew({ name: 'dfir_scope', description: 'Lite 案件范围：intake 无需开案即可读题；questions 带 reason 追加真实题单或迁移 Q0，保留答案/claims历史；question 可标用户排除。resume 显式恢复 caseDir；derive 登记父检材。绝不自动选最近案件。',
    parameters: { action: { type: 'string', enum: ['intake','import-questions','status', 'resume', 'derive', 'question', 'questions','add-evidence','alias','artifact-root','maintenance'] }, readonly:{type:'boolean',description:'resume 只读绑定：给 section worker 检材访问权，但不接管本案件执行态（owner 的 runtime-state 不被顶掉）'}, write:{type:'boolean',description:'maintenance：该维护根可写（默认只读）'}, disable:{type:'boolean',description:'maintenance：关闭维护模式'}, kind:{type:'string'}, caseDir: { type: 'string' }, path: { type: 'string' }, evidenceRef: { type: 'string' }, source: { type: 'string' }, questionId: { type: 'string' },text:{type:'string'}, section:{type:'string',description:'import-questions：只导入该板块（如“计算机取证”，或片段“计算机”）；留空导入全部'}, knowledgeBase:{type:'number',description:'import-questions：题号起始序号，默认 1'}, evidenceRefs: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' }, excluded:{type:'boolean'}, excludeReason:{type:'string'}, retireIds:{type:'array',items:{type:'string'}},expectedQuestionIds:{type:'array',items:{type:'string'}},
      questions: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', required: true }, text: { type: 'string', required: true }, topic: { type: 'string' },role:{type:'string',enum:['task','intake']},excluded:{type:'boolean'},excludeReason:{type:'string'}, evidenceRefs: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } } } } } },
    async execute(args, exec) {
      const entry = entryOf(exec), base = workspaceOf(ctx, exec);
      if (args.action === 'intake') {
        const path = resolve(base,args.path || '.');
        // The sheet is usually OUTSIDE the workspace (`E:\Evidence\题目.txt`), and the
        // old rule — "Intake only lists the user workspace; register external
        // evidence explicitly" — closed a loop: registering the sheet required
        // reading it, reading it required registering it. Reading a file the
        // operator just pointed at is not evidence tampering; it is bounded and
        // read-only, so it is allowed, and the response says whether it parsed.
        if (!within(realTarget(path),realTarget(base)) && !within(realTarget(path),realTarget(entry.caseDir || base))) {
          const info0 = await stat(path).catch(() => null);
          if (!info0 || !info0.isFile()) throw new Error(`题单不在工作区，且该路径不存在或不是文件：${path}。若题单确在别处，先 dfir_scope action=add-evidence kind=question path="<题单绝对路径>" reason="题单" source="用户指定" 登记，再 import-questions。`);
        }
        const info = await stat(path);
        if (info.isDirectory()) return { intake:true,workspace:base,entries:(await readdir(path,{withFileTypes:true})).slice(0,100).map(x=>({name:x.name,directory:x.isDirectory()})),next:'选定题目文件后 intake 读取，再 dfir_open 登记具体检材，不要把 workspace 当检材。' };
        if (!/\.(md|txt|json|csv)$/i.test(path) || info.size>131072) throw new Error('Intake reads bounded text question documents only');
        // Parsing on intake closes the loop in ONE step: the same call that reads
        // the sheet reports the section menu and the question count, so the model
        // no longer has to guess a second command to discover the format.
        try {
          const text = await readFile(path,'utf8');
          const parsed = parseQuestionList(text, { section: args.section || '' });
          return { intake:true,path,text, sections:parsed.sections, questionCount:parsed.total, next: parsed.total ? `识别出 ${parsed.total} 题、${parsed.sections.length} 个板块。执行 dfir_scope action=import-questions path="${path}" section="<板块名>" 一次登记该板块，不要手工逐题填。` : '未识别出题目格式；确认题单是「N. <题面>【答案格式：xxx】」排版。' };
        } catch (error) {
          return { intake:true,path,text:await readFile(path,'utf8'),next:'题单已读到，但结构解析失败：'+String(error?.message || error).slice(0,200) };
        }
      }
      if (args.action === 'import-questions') {
        requireBound(entry, args.caseDir, base);
        if (entry.flow.state.active) throw new Error('Finish or cancel the current action before importing questions');
        const path = resolve(base, args.path || '.');
        if (!args.path) throw new Error('import-questions requires path=<题单文件>');
        // The sheet is external, user-supplied text: bounded, read-only, and never
        // treated as evidence bytes. Anything larger is a different problem.
        const parsed = await readQuestionList(path, { section: args.section || '', numberBase: Number(args.knowledgeBase || args.numberBase || 1), idPrefix: args.idPrefix || 'Q' });
        if (!parsed.matched) {
          const menu = parsed.sections.length ? `可用板块：${parsed.sections.map(s=>`${s.name}(${s.count}题)`).join('、')}` : '该文件未解析出任何题目';
          throw new Error(`未从 ${path} 解析到题目（section=${args.section || '(全部)'}）。${menu}。题单格式应为「N. <题面>【答案格式：xxx】」；确认板块名后重试。`);
        }
        // Numbering restarts in EVERY section of the shipped sheet, so importing a
        // second section would reuse Q1..Qn and silently overwrite the first one
        // (reviseQuestions merges by id). Rename the incoming ids when they collide
        // with what the case already has: <sectionSlug>-Q1 instead of a lost question.
        const existing = new Set((await readCase(entry.caseDir)).questions.map((q) => q.id));
        const slugOf = (name) => String(name || "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 6) || "S";
        const questions = parsed.questions.map((q) => {
          const collide = existing.has(q.id);
          const id = collide ? `${slugOf(q.section)}-${q.id}` : q.id;
          return { id, text: q.text, topic: q.topic, section: q.section, answerFormat: q.answerFormat };
        });
        const revision = await reviseQuestions(entry, {
          questions,
          reason: args.reason || `从题单 ${path} 导入${args.section ? ` ${args.section} 板块` : '全部'}共 ${questions.length} 题`,
          source: path,
          expectedQuestionIds: questions.map(q => q.id),
        });
        await audit(entry, { action: 'import-questions', path, section: args.section || '', count: questions.length, questionRevision: revision.questionRevision });
        return {
          caseDir: entry.caseDir,
          imported: questions.length,
          section: args.section || '',
          ids: questions.slice(0, 8).map(q => q.id),
          sections: parsed.sections,
          coverage: revision.coverage,
          questionRevision: revision.questionRevision,
          next: `已登记 ${questions.length} 题；直接 dfir_triage action=next 开始，不要先 dfir_mount（先 dfir_tools run toolId=wsl-mmls 拿分区表）。`,
        };
      }
      if (args.action === 'resume') {
        if (!args.caseDir) throw new Error('resume requires exact caseDir');
        const dir = resolve(base, args.caseDir);
        if (entry.caseDir && normalizePath(dir) !== normalizePath(entry.caseDir)) throw new Error('Already bound to another case; open a new chat for that case.');
        // This is the documented explicit takeover path: a new chat may carry a
        // case forward, but only by naming exact caseDir here.
        //
        // `readonly: true` is the section-worker path (P0-2s2): it grants the
        // evidence manifest without taking the case's execution state, so a
        // worker can read evidence and file answers instead of having to choose
        // between stealing the lead's state and being unable to answer at all.
        await bind(entry, dir, { takeover: !args.readonly, readonly: Boolean(args.readonly) });
      }
      requireBound(entry, args.caseDir, base);
      // Maintenance mode separates "work on this case" from "work on the tool
      // itself". The case sandbox must not open the repository, but an analyst
      // fixing the agent (or writing a handoff) is not tampering with evidence:
      // one explicit root, read-only unless `write=true`, audited, and default
      // off. See INC-013.
      if (args.action === 'maintenance') {
        if (entry.readonly) throw new Error('maintenance roots belong to the owner session; a readonly bind cannot change scope');
        if (String(args.reason || '').trim().length < 8) throw new Error('Maintenance mode needs a concrete reason');
        if (args.disable) {
          const previous = entry.scope.maintenance || null;
          entry.scope.maintenance = null;
          await persist(entry);
          await audit(entry, { action: 'maintenance-disable', root: previous?.root || '', reason: args.reason });
          return { caseDir: entry.caseDir, maintenance: null, disabled: true };
        }
        if (!args.path) throw new Error('maintenance requires path=<维护根目录>');
        const path = realTarget(resolve(base, args.path));
        let info;
        try { info = await stat(path); } catch { throw new Error('Maintenance root must be an existing directory'); }
        if (!info.isDirectory()) throw new Error('Maintenance root must be an existing directory');
        if (entry.scope.evidence.some(e => within(path, e.path) || within(e.path, path))) throw new Error('Maintenance root cannot overlap evidence');
        if (within(path, entry.caseDir)) throw new Error('The case directory is already writable through artifacts/; do not put it under a maintenance root');
        if (within(entry.scope.maintenance?.root || '', entry.caseDir)) throw new Error('Maintenance root cannot contain the case directory');
        if (within(entry.caseDir, path)) throw new Error('Maintenance root cannot contain the case directory');
        entry.scope.maintenance = { root: path, write: args.write === true, reason: args.reason, at: new Date().toISOString() };
        await persist(entry);
        await audit(entry, { action: 'maintenance-root', root: path, write: entry.scope.maintenance.write, reason: args.reason });
        entry.flow.queue('maintenance-root', { root: path, write: entry.scope.maintenance.write, reason: args.reason });
        await entry.flow.flush();
        return {
          caseDir: entry.caseDir,
          maintenance: entry.scope.maintenance,
          note: entry.scope.maintenance.write
            ? '维护根可读写（仍只允许该目录；检材与案件状态文件依旧只读）'
            : '维护根只读；需要改仓库源码时重新登记 write=true 并说明理由',
        };
      }
      if (['add-evidence','alias','artifact-root'].includes(args.action)) {
        if(entry.flow.state.active)throw new Error('Finish or cancel the current action before scope revision');
        if (String(args.reason || args.source || '').trim().length<8) throw new Error('Scope change needs a reproducible reason/source');
        const path=args.action==='artifact-root' ? realTarget(resolve(base,args.path || '')) : await realpath(resolve(base,args.path || ''));
        if (args.action==='artifact-root') {
          if (dirname(path)===path || entry.scope.evidence.some(e=>within(path,e.path)||within(e.path,path))) throw new Error('Artifact root cannot be a volume root or overlap evidence');
          await mkdir(path,{recursive:true});entry.scope.outputRoots=[...new Set([...(entry.scope.outputRoots || []),path])];
        } else if (args.action==='alias') {
          const e=entry.scope.evidence.find(e=>e.id===args.evidenceRef);
          if (!e?.sha256 || await hashFile(path,exec.signal)!==e.sha256) throw new Error('Alias must hash-match the registered original');
          entry.scope.derived.push({path,evidenceRef:e.id,kind:'verified-alias',source:args.source || args.reason});
        } else {
          const info=await stat(path), c=await readCase(entry.caseDir);
          if (!info.isFile() || !['computer','mobile','server','app','memory','pcap','database','archive','file','question'].includes(args.kind)) throw new Error('Register a concrete file with an explicit evidence kind');
          if (c.evidence.some(e=>normalizePath(e.path)===normalizePath(path))) throw new Error('Evidence already registered');
          const oldFingerprint=entry.scope.fingerprint;
          const e={id:`ev-${c.evidence.length+1}`,path,kind:args.kind,sha256:await hashFile(path,exec.signal),size:info.size};
          c.evidence.push(e);await atomicJson(join(entry.caseDir,'case.json'),c);
          entry.scope.history=[...(entry.scope.history || []),{at:new Date().toISOString(),fingerprint:oldFingerprint,reason:args.reason || args.source}];
          entry.scope.evidence=c.evidence;entry.scope.fingerprint=evidenceFingerprint(c);
          const cp=await readJson(join(entry.caseDir,'checkpoint-plan.json'));if(cp){cp.fingerprint=entry.scope.fingerprint;await atomicJson(join(entry.caseDir,'checkpoint-plan.json'),cp);}
          const plan=JSON.parse(JSON.stringify(entry.flow.plan));
          await durableJson(join(entry.caseDir,'plans',`execution-plan-r${plan.revision}.json`),plan);
          plan.fingerprint=entry.scope.fingerprint;plan.revision++;entry.flow.plan=plan;
          entry.flow.state.fingerprint=entry.scope.fingerprint;entry.flow.evidence=c.evidence;entry.flow.state.planRevision=plan.revision;entry.flow.state.planHash=hashValue(plan);
          await durableJson(join(entry.caseDir,'execution-plan.json'),plan);
        }
        await persist(entry);entry.flow.queue('scope-change',{action:args.action,path,evidenceRef:args.evidenceRef || '',reason:args.reason || args.source});await entry.flow.saveBinding();await entry.flow.flush();await entry.flow.snapshot('scope-change');
      }
      if (args.action === 'questions') {
        const revision=await reviseQuestions(entry,args);
        await audit(entry,{action:'question-revision',...revision});
        return {caseDir:entry.caseDir,...revision,next:'按真实题号答题；旧占位题与账本历史已保留，禁止空题号节点替代题单。'};
      }
      if (args.action === 'question') {
        if(entry.flow.state.active)throw new Error('Finish or cancel the current action before question remapping');
        const c = await readCase(entry.caseDir), q = c.questions.find(q => q.id === args.questionId);
        if (!q || String(args.reason || '').trim().length < 8) throw new Error('question mapping requires a known question and a concrete reason');
        if(args.excluded!==undefined)return reviseQuestions(entry,{...args,questions:[{...q,excluded:args.excluded,excludeReason:args.excludeReason || args.reason}]});
        if (args.evidenceRefs) {
          if (!args.evidenceRefs.length || args.evidenceRefs.some(r => !c.evidence.some(e => e.id === r))) throw new Error('Unknown/empty question evidenceRefs');
          q.evidenceRefs = args.evidenceRefs;
        }
        if (args.dependsOn) q.dependsOn = args.dependsOn;
        if(args.text?.trim())q.text=args.text.trim();
        validateDependencies(c.questions.map(q => ({ id: q.id, deps: q.dependsOn || [] })));
        const nodes=JSON.parse(JSON.stringify(entry.flow.plan.nodes));
        const node=nodes.find(n=>n.questionIds.includes(q.id));
        if(node){
          node.title=node.questionIds.map(id=>c.questions.find(q=>q.id===id)?.text || id).join(' / ');
          node.evidenceRefs=[...new Set(node.questionIds.flatMap(id=>c.questions.find(q=>q.id===id)?.evidenceRefs || c.evidence.map(e=>e.id)))];
          node.dependsOn=[...new Set(node.questionIds.flatMap(id=>c.questions.find(q=>q.id===id)?.dependsOn || []).map(id=>nodes.find(n=>n.questionIds.includes(id))?.id).filter(id=>id && id!==node.id))];
          validateNodes(nodes,c);
        }
        await atomicJson(join(entry.caseDir, 'case.json'), c);
        if (args.dependsOn) {
          const triage = await readJson(join(entry.caseDir, 'triage.json'));
          const item = triage?.items.find(x => x.questionId === q.id);
          if (item) { item.dependsOn = args.dependsOn; await atomicJson(join(entry.caseDir, 'triage.json'), triage); }
        }
        const plan = await readJson(join(entry.caseDir, 'checkpoint-plan.json'));
        if (plan) {
          for (const g of plan.groups) g.evidenceRefs = [...new Set(g.questionIds.flatMap(id => c.questions.find(q => q.id === id)?.evidenceRefs || c.evidence.map(e => e.id)))];
          await planCheckpoints(entry.caseDir, { groups: plan.groups });
        }
        await audit(entry, { action: 'question-mapping', questionId: q.id, evidenceRefs: q.evidenceRefs || [], dependsOn: q.dependsOn || [], reason: args.reason });
        if(node)await entry.flow.revise(nodes,args.reason);
      }
      if (args.action === 'derive') {
        if (!entry.scope.evidence.some(e => e.id === args.evidenceRef) || !args.source?.trim()) throw new Error('derive needs a registered parent evidenceRef and a reproducible source');
        const path = await realpath(resolve(base, args.path || ''));
        if (!within(path, join(entry.caseDir, 'artifacts'))) throw new Error('Derived data must be inside this case artifacts directory');
        entry.scope.derived.push({ path, evidenceRef: args.evidenceRef, source: args.source }); await persist(entry);
      }
      return { caseDir: entry.caseDir, ...entry.scope, liveProbeRequired: pendingSources(entry).map(e => e.id) };
    } });
  registerNew({ name: 'dfir_tools', description: '本机工具：find/probe；find 在镜像内按文件名/路径检索（首次建索引并缓存）；run 对目录CLI或 python/node/wsl 以argv运行；startup 列自启动项；clean 清理本案 artifacts 子目录。',
    parameters: { action: { type: 'string', enum: ['find', 'probe','run','extract','startup','clean'] }, query: { type: 'string', description: 'find：文件名/路径片段，支持 * ? 通配' }, toolId: { type: 'string' }, caseDir: { type: 'string' }, argv:{type:'array',items:{type:'string'}},timeoutMs:{type:'number'},path:{type:'string',description:'find/startup/extract：镜像路径（默认本案第一件检材）；clean：artifacts 子目录'},offset:{type:'number',description:'find/startup/extract：分区起始扇区（mmls 第二列）'},inode:{type:'number',description:'extract：文件 inode（find 返回的第一段）'},dest:{type:'string',description:'extract：输出文件名（默认 inode-<n>）'},user:{type:'string',description:'startup：用户目录名，默认 Administrator'},limit:{type:'number',description:'find：最多返回条数，默认 80'} },
    async execute(args, exec) {
      if (args.action === 'extract') {
        const entry = entryOf(exec); requireBound(entry, args.caseDir, workspaceOf(ctx, exec));
        const image = resolve(entry.base, args.path || entry.scope?.evidence?.[0]?.path || '');
        if (!image) throw new Error('extract requires an image path (or a registered evidence)');
        if (!args.offset) throw new Error('extract requires offset=<分区起始扇区>');
        if (!Number.isFinite(Number(args.inode))) throw new Error('extract requires inode=<find 返回的第一段>');
        const off = Math.max(0, Math.floor(Number(args.offset)));
        const inode = Math.max(1, Math.floor(Number(args.inode)));
        const safeName = String(args.dest || `inode-${inode}`).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 120);
        const dir = join(entry.caseDir, 'artifacts', 'extracted');
        await mkdir(dir, { recursive: true });
        const dest = join(dir, safeName);
        // stdout is capped at 8 MB by the run path, so a 100 MB container came back
        // truncated. Write the bytes directly from WSL instead of through the pipe.
        const run = await runWslScript([
          `icat -o ${off} ${shQuote(toWslPath(image))} ${inode} > ${shQuote(toWslPath(dest))} 2>/tmp/dfir-extract.err`,
          `echo "RC=$?"; ls -l ${shQuote(toWslPath(dest))} 2>/dev/null; head -2 /tmp/dfir-extract.err`,
          `true`,
        ], { timeoutMs: 300000, signal: exec.signal });
        const stdout = String(run.stdout || '');
        const rc = Number((/^RC=(\d+)/m.exec(stdout) || [])[1] ?? 1);
        if (rc !== 0) throw new Error(`extract failed: ${stdout.slice(0, 400)}`);
        const st = await stat(dest).catch(() => null);
        const hex = (algo) => createHash(algo).update(readFileSync(dest)).digest('hex');
        let hashes = null;
        if (st && st.size <= 512 * 1024 * 1024) {
          try { hashes = { bytes: st.size, sha256: hex('sha256'), md5: hex('md5') }; } catch { hashes = null; }
        }
        await audit(entry, { tool: 'dfir_tools', action: 'extract', image, offset: off, inode, dest, bytes: st?.size });
        return {
          action: 'extract',
          path: dest,
          bytes: st?.size ?? 0,
          hashes,
          citation: `${dest}${hashes ? `（sha256=${hashes.sha256.slice(0, 16)}…）` : ''}`,
          next: '大文件已完整落盘；VC 卷可接 dfir_archive action=vc-open，文本可接 dfir_source action=text。',
        };
      }
      if (args.action === 'find') {
        const entry = entryOf(exec); requireBound(entry, args.caseDir, workspaceOf(ctx, exec));
        const image = resolve(entry.base, args.path || entry.scope?.evidence?.[0]?.path || '');
        if (!image) throw new Error('find requires an image path (or a registered evidence)');
        if (!args.offset) throw new Error('find requires offset=<分区起始扇区，来自 mmls>');
        const query = String(args.query || '').trim();
        if (!query) throw new Error('find requires query=<文件名/路径片段>');
        const off = Math.max(0, Math.floor(Number(args.offset)));
        const limit = Math.min(200, Math.max(1, Math.floor(Number(args.limit) || 80)));
        const dir = join(entry.caseDir, 'artifacts', 'tsk');
        await mkdir(dir, { recursive: true });
        const index = join(dir, `fls-${off}.txt`);
        let fresh = false;
        if (!existsSync(index)) {
          // One full walk per partition, cached in the case. `fls -r` is ~40 s on
          // 10 GB / 175k entries; every later filename question reads the cache.
          const run = await runWslScript(
            [`fls -r -o ${off} -p ${shQuote(toWslPath(image))} > ${shQuote(toWslPath(index))} 2>/dev/null`],
            { timeoutMs: 240000, signal: exec.signal },
          );
          if (!run.ok) throw new Error(`index build failed: ${run.stderr || run.stdout}`);
          fresh = true;
        }
        const text = await readFile(index, 'utf8');
        const glob = /[*?]/.test(query);
        const re = glob
          ? new RegExp('^' + query.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
          : null;
        const matches = [];
        let scanned = 0;
        for (const line of text.split('\n')) {
          const m = /^\S+\s+(\d+-\d+-\d+):\t(.*)$/.exec(line);
          if (!m) continue;
          scanned += 1;
          const p = m[2];
          const name = p.split('/').pop();
          const hit = re ? (re.test(p) || re.test(name)) : p.toLowerCase().includes(query.toLowerCase());
          if (hit) {
            matches.push({ inode: m[1], path: p });
            if (matches.length >= limit) break;
          }
        }
        return {
          action: 'find',
          offset: off,
          query,
          cache: index,
          indexBuilt: fresh,
          scanned,
          truncated: matches.length >= limit,
          matches,
          next: matches.length
            ? '用 dfir_tools run wsl-icat argv ["-o","<offset>","<镜像>","<inode 的第一段>"] 读取；或 dfir_source action=text（本机路径）'
            : '零命中只说明这份索引里没有；确认 offset 是目标分区，别把“没枚举完”当成“不存在”。',
        };
      }
      if (args.action === 'startup') {
        const entry = entryOf(exec); requireBound(entry, args.caseDir, workspaceOf(ctx, exec));
        const image = resolve(entry.base, args.path || entry.scope?.evidence?.[0]?.path || '');
        if (!image) throw new Error('startup requires an image path (or a registered evidence)');
        if (!args.offset) throw new Error('startup requires offset=<分区起始扇区，来自 mmls>');
        const user = String(args.user || 'Administrator').replace(/[^A-Za-z0-9._-]/g, '');
        const off = Math.max(0, Math.floor(Number(args.offset)));
        const img = shQuote(toWslPath(image));
        // TSK's `ffind` is inode → path; there is no path → inode command. Walk the
        // tree one directory at a time (each listing is milliseconds) instead of a
        // full `fls -r` (40 s on a 10 GB image, 175k entries).
        const walker = [
          `set +u`,
          `OFF=${off}; IMG=${img}`,
          `get_inode() {`,
          `  local rest="$1" entries inode="" p`,
          `  entries=$(fls -o $OFF "$IMG" 2>/dev/null)`,
          `  IFS='/' read -ra parts <<< "$rest"`,
          `  for p in "\${parts[@]}"; do`,
          `    inode=$(printf '%s\\n' "$entries" | sed -n "s/.*[[:space:]]\\\\([0-9]\\\\+\\\\)-[0-9]\\\\+-[0-9]\\\\+:\\t\${p}$/\\\\1/p" | head -1)`,
          `    [ -z "$inode" ] && return 1`,
          `    entries=$(fls -o $OFF "$IMG" "$inode" 2>/dev/null)`,
          `  done`,
          `  echo "$inode"`,
          `}`,
        ];
        const inodeOf = (p) => `INODE=""; INODE=$(get_inode ${shQuote(p)}) || true`;
        const dumpHive = (p, pattern) => [
          inodeOf(p),
          `if [ -n "$INODE" ]; then icat -o ${off} ${img} "$INODE" > /tmp/dfir-startup.hiv 2>/dev/null; ` +
          `reglookup /tmp/dfir-startup.hiv 2>/dev/null | grep -E ${shQuote(pattern)} | head -25; fi`,
        ];
        const listDir = (p) => [
          `echo "-- ${p}"`,
          inodeOf(p),
          `if [ -n "$INODE" ]; then fls -o ${off} ${img} "$INODE" 2>/dev/null | head -40; else echo '   (not found)'; fi`,
        ];
        const script = [
          ...walker,
          `echo '== Run / RunOnce（用户 NTUSER.DAT）=='`,
          ...dumpHive(`Users/${user}/NTUSER.DAT`, '^/Software/Microsoft/Windows/CurrentVersion/(Run|RunOnce|RunOnceEx)(/|,)'),
          `echo '== Run / RunOnce（HKLM SOFTWARE）=='`,
          ...dumpHive('Windows/System32/config/SOFTWARE', '^/Microsoft/Windows/CurrentVersion/(Run|RunOnce|RunOnceEx)(/|,)'),
          `echo '== Startup 目录 =='`,
          ...listDir(`Users/${user}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup`),
          ...listDir('ProgramData/Microsoft/Windows/Start Menu/Programs/Startup'),
          `echo '== 计划任务（顶层；Microsoft/ 子树省略）=='`,
          inodeOf('Windows/System32/Tasks'),
          `if [ -n "$INODE" ]; then fls -o ${off} ${img} "$INODE" 2>/dev/null | head -40; fi`,
          `true`,
        ];
        const run = await runWslScript(script, { timeoutMs: 120000, signal: exec.signal });
        if (!run.ok) throw new Error(`startup failed: ${run.stderr || run.stdout}`);
        await audit(entry, { tool: 'dfir_tools', action: 'startup', offset: off, user });
        return { action: 'startup', offset: off, user, output: String(run.stdout || '').slice(0, 8000), truncated: String(run.stdout || '').length > 8000 };
      }
      if (args.action === 'clean') {
        const entry = entryOf(exec); requireBound(entry, args.caseDir, workspaceOf(ctx, exec));
        if (!args.path) throw new Error('clean requires path=<本案 artifacts 下的子目录>');
        const target = resolve(entry.base, args.path);
        const artifacts = realTarget(join(entry.caseDir, 'artifacts'));
        const real = realTarget(target);
        // Only a proper subdirectory of this case's artifacts: evidence, case.json,
        // answers and the artifacts root itself are never deletable.
        if (real === artifacts || !within(real, artifacts)) {
          throw new Error('clean 只允许本案 artifacts/ 下的子目录；检材、案件状态与 artifacts 根永不删除');
        }
        const st = await stat(target).catch(() => null);
        if (!st) return { action: 'clean', path: target, removed: false, reason: 'not found' };
        const r = await runWslScript([`rm -rf -- ${shQuote(toWslPath(target))}`], { timeoutMs: 60000, signal: exec.signal });
        if (!r.ok) throw new Error(`clean failed: ${r.stderr || r.stdout}`);
        await audit(entry, { tool: 'dfir_tools', action: 'clean', path: target });
        return { action: 'clean', path: target, removed: true };
      }
      const found = await findLocalTools(args.query || '');
      if (args.action==='run') {
        const entry=entryOf(exec);requireBound(entry,args.caseDir,workspaceOf(ctx,exec));const action=entry.flow.state.active;localGate(entry,action?.targetBinding?.evidenceRef?[action.targetBinding.evidenceRef]:action?.evidenceRefs || []);
        const catalog=(await findLocalTools()).tools;
        // argv is model-controlled and this tool is in ADMIN (no generic path
        // whitelist), so the vetting has to happen here: catalog programs only,
        // no shells/interpreters, no root or distro switching, and every
        // embedded path inside the case scope.
        // `--head/--max-bytes/--no-filter` shape OUTPUT only; they are stripped
        // here so the guard vets the real argv and can never be handed a flag it
        // would treat as a path or a program name.
        const shaped=extractOutputOptions(args.argv || []);
        const plan=vetRun({toolId:args.toolId || '',argv:shaped.argv,catalog,isAllowedPath:p=>allowed(entry,resolveInput(entry.base,p))});
        // A Windows path handed to a WSL program must become /mnt/<drive>/...:
        // `icat ... E:\Evidence\PC.E01` reaches the shell as E:检材PC.E01 (backslashes
        // eaten) and fails with "No such file or directory". Convert only
        // drive-absolute tokens; flags/numbers pass through untouched.
        const wslPlanArgs = plan.args.map((a) =>
          typeof a === 'string' && /^[A-Za-z]:[\\/]/.test(a) ? toWslPath(a) : a);
        const wslArgs=plan.surface==='wsl'?['-d',await resolveWslDistro(),'--',plan.program,...wslPlanArgs]:plan.args;
        const program=plan.surface==='wsl'?join(process.env.WINDIR || 'C:/Windows','System32/wsl.exe'):plan.program;
        const argv=wslArgs;
        const folder=join(entry.caseDir,'artifacts','exec');await mkdir(folder,{recursive:true});
        let result;
        // icat can emit a container (SQLite/registry/EVTX/zip) whose bytes must
        // never enter the context; capture it as bytes so the sniff can see the
        // header instead of a UTF-8-mangled string.
        const sniffable=shouldSniffBinary(args.toolId || '',shaped.argv);
        try { const r=await execFileP(program,argv,{cwd:entry.caseDir,signal:exec.signal,timeout:Math.max(1000,Math.min(300000,args.timeoutMs || 30000)),windowsHide:true,maxBuffer:8*1024*1024,encoding:sniffable?'buffer':'utf8',env:{...process.env,MSYS_NO_PATHCONV:'1',MSYS2_ARG_CONV_EXCL:'*'}});result={ok:true,stdout:r.stdout,stderr:r.stderr}; }
        catch(e){result={ok:false,stdout:e.stdout || '',stderr:e.stderr || '',error:String(e.message)};}
        const stamp=`${Date.now()}-${randomUUID().slice(0,8)}`;
        const artifactPath=join(folder,`${stamp}.json`);
        // The full record (including the complete stream) always lands on disk:
        // the context only ever gets the shaped summary, so a 30 MB listing is
        // still fully recoverable without ever having been shown.
        const raw=Buffer.isBuffer(result.stdout)?result.stdout:Buffer.from(String(result.stdout ?? ''),'utf8');
        const savedPath=sniffable && shouldSniffBinary(args.toolId || '',shaped.argv) && detectMagic(raw).kind!=='text' ? join(folder,`${stamp}.${detectMagic(raw).ext}`) : '';
        if(savedPath)await writeFile(savedPath,raw);
        await writeFile(artifactPath,JSON.stringify({program,argv,command:plan.command,...result,stdout:raw.length>262144?`[${raw.length} bytes elided; see ${savedPath||artifactPath}]`:String(result.stdout??'')},null,2),'utf8');
        let shapedSuffix = '';
        // The saved file already uses the REAL extension, which is exactly what a host
        // tool needs: read_image refuses a PNG named .xlsx, and nothing inside this
        // plugin can change that. Point at the correctly-named copy instead of letting
        // the model discover it by renaming files on failed reads.
        if (savedPath && /\.(png|gif|bmp)$/i.test(savedPath)) shapedSuffix = ' 图片已按真实格式落盘：' + savedPath + '；直接 read_image 这个路径，不要改原文件名。';
        const shapedOut=planOutput({toolId:args.toolId || '',argv:shaped.argv,stdout:raw,stderr:result.stderr,artifactPath,savedPath,ok:result.ok,...shaped.outputOptions});
        // Hash questions ("该文件 SHA256/MD5 后六位") are a contest staple. When a
        // binary was saved, hash the exact bytes ONCE here instead of making the
        // model spend another turn on sha256sum. Text output keeps the artifact
        // citation only, so its hash is not mistaken for the hashed FILE.
        if (savedPath) {
          const hex = (algo) => createHash(algo).update(raw).digest('hex');
          shapedOut.hashes = { bytes: raw.length, sha256: hex('sha256'), sha1: hex('sha1'), md5: hex('md5') };
        }
        // One ready-to-cite anchor for dfir_answer's provenance gate: the gate
        // accepts an artifact path or a digest prefix, and every failed retry costs
        // a turn. `citation` is what the protocol tells the model to paste into basis.
        shapedOut.citation = savedPath
          ? `${artifactPath}（二进制产物：${savedPath}，sha256=${shapedOut.hashes.sha256.slice(0, 16)}…）`
          : artifactPath;
        if(shapedSuffix){shapedOut.output+=shapedSuffix;shapedOut.notes=[...(shapedOut.notes||[]),shapedSuffix.trim()];}
        if(result.error)shapedOut.error=String(result.error).slice(0,500);
        return shapedOut;
      }
      if (args.action !== 'probe') return { ...found, tools: found.tools.slice(0, 12) };
      const item = (await findLocalTools()).tools.find(t => t.id === args.toolId); if (!item) throw new Error('Unknown catalog toolId');
      let result = { toolId: item.id, present: item.present, verification: 'file_exists_only', usable: null };
      if (item.mode === 'cli' && item.probeArgs && item.present && !/\.bat$/i.test(item.path)) {
        try { const r = await execFileP(item.path, item.probeArgs, { windowsHide: true, timeout: 10000, signal: exec.signal, maxBuffer: 1024 * 1024 });
          result = { ...result, verification: 'version_or_help_executed', usable: true, output: (r.stdout || r.stderr).slice(0, 1200) };
        } catch (e) { result.usable = false; result.error = String(e.stderr || e.message).slice(0, 800); }
      }
      const entry = entryOf(exec); if (entry.caseDir) await audit(entry, { tool: 'dfir_tools', ...result }); return result;
    } });
  registerNew({ name: 'dfir_source', description: 'Lite 首选取证入口。inspect 自动读真实商业 Skills，按完整检材路径校验火眼并查看解析/只读挂载内容；query 对绑定路径 ls/read/grep/glob/copy；fallback 记录不足并查询本地工具。APP inspect 同步读雷电 Skill 并探测后端。',
    parameters: { action: { type: 'string', enum: ['inspect', 'query', 'text', 'fallback', 'prepare', 'bind-app', 'status'] }, evidenceRef: { type: 'string', required: true }, capability: { type: 'string', enum: Object.keys(PRODUCT_SKILLS) }, cid: { type: 'string' }, aid: { type: 'string' }, command: { type: 'string', enum: ['ls', 'read', 'grep', 'glob', 'copy'] }, path: { type: 'string' }, query: { type: 'string' }, syntax:{type:'string',enum:['keyword','regex']},offset:{type:'number'},limit:{type:'number'}, dest: { type: 'string' }, reason: { type: 'string' }, caseDir: { type: 'string' }, magic:{type:'boolean',description:'ls 时读每个条目前 8 字节，输出真实类型列（扩展名伪装在实测镜像里很常见）'} },
    async execute(args, exec) {
      const entry = entryOf(exec), base = workspaceOf(ctx, exec); requireBound(entry, args.caseDir, base);
      const e = entry.scope.evidence.find(e => e.id === args.evidenceRef); if (!e) throw new Error('Unknown evidenceRef');
      let source = entry.scope.sources[e.id];
      if (args.action === 'status') return { source: source || null, liveProbeRequired: !entry.inspected.has(e.id) };
      if (args.action === 'prepare') {
        if (!entry.inspected.has(e.id)) throw new Error('inspect the evidence first');
        const name = PRODUCT_SKILLS[args.capability]; if (!name) throw new Error('prepare requires capability');
        const loaded = await loadSkills(entry, [name]);
        return { skills: loaded, bundledContract: loaded.some(s => s.bundled), next: loaded.some(s => s.bundled) ? '本次读到的是随包契约卡（本机未安装商业套件）。按卡内降级口径执行，并在结论里写明缺少的组件。' : '按返回 Skill 的前置条件执行；能力存在不等于设备/许可证可用。' };
      }
      if (args.action === 'bind-app') {
        if (!entry.inspected.has(e.id) || diskType(e) !== 'app' || !args.cid || !args.aid) throw new Error('inspect APK and supply explicit cid + aid');
        const r = await appRunner({ action: 'evidence-detail', cid: args.cid, aid: args.aid }, { timeoutMs: 10000 });
        const strings = []; const walk = x => { if (typeof x === 'string') strings.push(x); else if (x && typeof x === 'object') Object.values(x).forEach(walk); }; walk(r.data);
        if (!r.ok || !strings.some(s => normalizePath(s) === normalizePath(e.path))) throw new Error('Thunder metadata did not prove the exact APK path; import this registered APK using evidence-add instead.');
        source.app = { cid: args.cid, aid: args.aid }; await persist(entry); return { ok: true, source };
      }
      if (args.action === 'fallback') {
        if (!entry.inspected.has(e.id) || !source) throw new Error('inspect this evidence first');
        if (String(args.reason || '').trim().length < 12) throw new Error('fallback needs the observed limitation and coverage boundary');
        validateFallbackCoverage(source);
        const catalog = await findLocalTools(args.query || args.reason);
        source.fallback = { reason: args.reason, tools: catalog.tools.slice(0, 8).map(t => t.id), at: new Date().toISOString(), actualAttempts: source.fallback?.actualAttempts || 0 };
        await persist(entry); await audit(entry, { evidenceRef: e.id, action: 'fallback', ...source.fallback });
        return { source, tools: catalog.tools.slice(0, 8), next: '执行适用工具；工具不可用记录真实错误；找到密钥立即 dfir_archive 解密验证。' };
      }
      if (args.action === 'inspect') {
        const type = diskType(e), inspectedSkills = await tryLoadSkills(entry, type === 'app' ? ['thunder-app-analysis', 'thunder-app-static-analysis'] : ['ges-case-management', 'ges-case-analysis']);
        const skills = inspectedSkills.skills, missingSkills = inspectedSkills.missing;
        const previous = source;
        source = { type, inspectedAt: new Date().toISOString(), ready: false, queryCount: 0, localAttempts: previous?.localAttempts || 0, fallback: null }; entry.scope.sources[e.id] = source;
        entry.scope.derived = entry.scope.derived.filter(d => d.kind !== 'ges-mount' || d.evidenceRef !== e.id);
        try { if (type === 'app') {
          const r = await appRunner({ action: 'health' }, { timeoutMs: 10000, signal: exec.signal }); source.reason = r.ok ? 'Thunder backend reachable; use dfir_app with exact APK identity; jadx is complementary.' : 'Thunder backend unavailable; keep jadx static path and report the health failure.';
          source.healthOk = Boolean(r.ok); source.fallback = { reason: source.reason, tools: ['jadx', 'adb'], actualAttempts: 0 };
        } else {
          const c = await readCase(entry.caseDir), explicit = c.goldeneyes || {};
          if (explicit.cid && explicit.gesUrl) { source.cid = explicit.cid; source.url = explicit.gesUrl; }
          const status = await ges(entry, source, ['status', '--json', '--no-discover'], exec.signal);
          source.statusArtifact = status.artifact;
          if (status.result.ok) {
            const context = parseJson(status.result.stdout); source.cid = context.cid; source.url = context.ges_url;
            const exact = await exactEvidence(entry, e, source, exec.signal); source.identityArtifact = exact.artifact;
            if (exact.match) {
              source.eid = String(exact.match.eid);
              const mount = (context.evidence_mounts || []).find(m => String(m.eid) === source.eid);
              source.mountRoute = mount?.route || ''; source.mountPoint = mount?.mount_point || '';
              source.parseStatus = exact.match.status; source.ready = true;
              // Read only this evidence's mount. Never list another evidence's records.
              if (source.mountRoute) {
                const listing = await ges(entry, source, ['ls', source.mountRoute, '--json', '--limit', '30'], exec.signal);
                source.mountArtifact = listing.artifact;
                source.mountSummary = listing.result.ok ? parseJson(listing.result.stdout) : { error: listing.result.error };
              }
              // Parsed root is accepted only when its metadata contains the exact original path.
              const roots = await ges(entry, source, ['ls', '/case/', '--json', '--limit', '200'], exec.signal);
              source.parsedMappingArtifact=roots.artifact;
              if (roots.result.ok) {
                const candidates = (parseJson(roots.result.stdout).entries || []).filter(x => x.is_dir && x.path?.startsWith('/case/')).map(x=>({...x,displayPath:x.path,path:cleanGesPath(x.path)}));
                candidates.sort((a, b) => Number(b.path.split('/').filter(Boolean).at(-1) === source.eid) - Number(a.path.split('/').filter(Boolean).at(-1) === source.eid));
                source.parsedMappingArtifact=roots.artifact;
                source.metadataCoverage = candidates.length > 24 ? 'bounded-first-24; unresolved is not absence' : 'root-metadata-only';
                for (const candidate of candidates.slice(0, 24)) {
                  const meta = await ges(entry, source, ['read', candidate.path.replace(/\/$/, '') + '/检材信息/data.csv', '--limit', '50'], exec.signal);
                  if (meta.result.ok && metadataHasExactPath(meta.result.stdout, e.path)) { source.parsedRoot = candidate.path; source.parsedIdentityArtifact = meta.artifact; break; }
                }
              }
              source.parsedUnavailable=!source.parsedRoot;
              if(source.parsedRoot){const catalog=await ges(entry,source,['ls',source.parsedRoot,'--json','--limit','100'],exec.signal);source.parsedCatalogArtifact=catalog.artifact;source.parsedCatalog=catalog.result.ok ? cleanGesEntries(parseJson(catalog.result.stdout)) : {error:catalog.result.error};}
              source.reason = 'Exact original path matched; only this eid mount and metadata-verified parsed root are admitted.';
              if (source.mountPoint && normalizePath(source.mountPoint).split('/').length > 2 && !(context.evidence_mounts || []).some(m => String(m.eid) !== source.eid && m.mount_point && normalizePath(m.mount_point) === normalizePath(source.mountPoint))) {
                entry.scope.derived = entry.scope.derived.filter(d => d.kind !== 'ges-mount' || d.evidenceRef !== e.id);
                entry.scope.derived.push({ path: source.mountPoint, evidenceRef: e.id, kind: 'ges-mount', source: source.identityArtifact });
              }
            } else source.reason = exact.reason;
          } else source.reason = status.result.error || status.result.stderr || 'GES unavailable; no automatic discovery of other cases';
        } } catch (error) { source.ready = false; source.reason = String(error.message || error); source.inspectError = true; }
        entry.inspected.add(e.id); await persist(entry); await audit(entry, { evidenceRef: e.id, action: 'inspect', ready: source.ready, ...(source.inspectError ? { inspectError: true } : {}), reason: source.reason });
        const bundledContract = skills.some(s => s.bundled);
        const missingProduct = missingSkills.length > 0;
        const productHint = type === 'app'
          ? (missingProduct
            ? `本机未安装雷电 APPAnalysis（缺 Skill: ${missingSkills.join(', ')}）：APP 路线可用开源链（jadx/apktool/adb），prepare 会拒绝产品能力；不要声称读过产品卡。`
            : 'dfir_app 静态能力 + jadx；动态需设备/隔离环境')
          : (source.ready ? '先按 parsedCatalog 查看实际分类并 query 相关数据；挂载根列表不代表解析层覆盖。不能直接据此 fallback。' : bundledContract ? `本机未安装 GoldenEyes V4（读到的是随包契约卡）：不要断言"无解析数据"。按 ges-case-management 的降级口径，用 dfir_search/dfir_mount/dfir_sqlite 对已绑定检材做定向查询，并在结论中写明未覆盖项与题号。` : '完整路径未匹配/服务不可用；按管理 Skill 恢复精确案件，或直接使用已绑定检材的本地工具。若走本地路线，先 dfir_source action=fallback 登记实际使用的工具与限制——答题门禁要求这个降级是显式记录过的，不是口头声明。禁止读取其他检材。');
        return { evidenceRef: e.id, source, skills, missingSkills, bundledContract, capabilities:type==='app'?'雷电静态+jadx，其他能力先 prepare':GES_CAPABILITIES, next: productHint };
      }
      // P1-7：Office/PDF 文本提取。实测 PC 段里 .docx/.xlsx 很常见，旧路径只能
      // 导图或报 read_image 不支持，单题多花 5–15 分钟。OOXML 用 python3 标准库
      // （zipfile + ElementTree）解析，不依赖 python-docx/openpyxl。
      if (args.action === 'text') {
        if (!entry.inspected.has(e.id)) throw new Error('inspect the evidence first');
        const target = resolve(base, args.path || e.path);
        if (!allowed(entry, target)) throw new Error('Text extraction path is outside this case evidence scope');
        const ext = (/\.([a-z0-9]+)$/i.exec(String(target)) || [])[1]?.toLowerCase() || '';
        const wslPath = toWslPath(target);
        const budget = Math.min(12000, Math.max(500, Number(args.limit) * 200 || 12000));
        let stdout = '';
        if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(ext)) {
          const script = [
            `python3 - ${shQuote(wslPath)} <<'PY'`,
            'import sys, zipfile, re, xml.etree.ElementTree as ET',
            'p = sys.argv[1]',
            'try:',
            '    z = zipfile.ZipFile(p)',
            'except Exception as e:',
            '    print("NOT_OOXML:" + str(e)); sys.exit(3)',
            'def text_of(xml):',
            '    try:',
            '        root = ET.fromstring(xml)',
            '    except Exception:',
            '        return ""',
            '    return " ".join((n.text or "").strip() for n in root.iter() if n.tag.endswith("}t") and (n.text or "").strip())',
            'out = []',
            'names = z.namelist()',
            'if "word/document.xml" in names: out.append(text_of(z.read("word/document.xml")))',
            'if "xl/sharedStrings.xml" in names: out.append(text_of(z.read("xl/sharedStrings.xml")))',
            'for n in sorted(x for x in names if re.match(r"ppt/slides/slide\\d+\\.xml$", x)):',
            '    out.append(text_of(z.read(n)))',
            'print("\\n".join(x for x in out if x.strip()))',
            'PY',
          ];
          const r = await runWslScript(script, { timeoutMs: 60000, signal: exec.signal });
          if (!r.ok) throw new Error(`text extraction failed: ${r.stderr || r.stdout}`);
          stdout = r.stdout;
          if (/^NOT_OOXML:/.test(stdout.trim())) throw new Error(`not a readable OOXML package: ${stdout.trim().slice(0, 160)}`);
        } else if (ext === 'pdf') {
          const r = await runWslScript(
            [`pdftotext -layout ${shQuote(wslPath)} - 2>/dev/null || echo "PDFTOTEXT_MISSING"`],
            { timeoutMs: 60000, signal: exec.signal },
          );
          if (!r.ok) throw new Error(`pdf text extraction failed: ${r.stderr || r.stdout}`);
          if (/PDFTOTEXT_MISSING/.test(r.stdout)) throw new Error('pdftotext not installed in WSL；装 poppler-utils，或用 dfir_tools run 走别的工具');
          stdout = r.stdout;
        } else {
          const r = await runWslScript(
            [`head -c ${Math.min(200000, budget * 8)} ${shQuote(wslPath)}`],
            { timeoutMs: 30000, signal: exec.signal },
          );
          if (!r.ok) throw new Error(`text read failed: ${r.stderr || r.stdout}`);
          stdout = r.stdout;
        }
        const text = String(stdout || '').slice(0, budget);
        await recordObservation(entry.caseDir, {
          evidenceRef: e.id,
          tool: 'dfir_source:text',
          locator: String(target),
          ok: true,
          paths: [String(target)],
          outputDigest: createHash('sha256').update(String(stdout || '')).digest('hex'),
        });
        await audit(entry, { evidenceRef: e.id, action: 'text', path: String(target), ok: true, chars: text.length });
        return {
          ok: true,
          action: 'text',
          path: String(target),
          kind: ext || 'text',
          chars: text.length,
          truncated: String(stdout || '').length > text.length,
          text,
        };
      }
      if (!entry.inspected.has(e.id) || !source?.ready) throw new Error('inspect and match this exact evidence before query');      if (!args.path || ![source.parsedRoot, source.mountRoute].filter(Boolean).some(root => args.path === root || args.path.startsWith(root.replace(/\/$/, '') + '/'))) throw new Error('Query path is outside this evidence GES roots');
      if (args.path.split('/').includes('..')) throw new Error('Virtual path traversal rejected');
      const exact = await exactEvidence(entry, e, source, exec.signal); if (!exact.match || String(exact.match.eid) !== source.eid) throw new Error('GES identity changed; inspect again');
      const command = args.command || 'ls'; let argv;
      const offset=Math.max(0,Math.floor(args.offset || 0)),limit=Math.max(1,Math.min(200,Math.floor(args.limit || 100)));
      if (command === 'ls') argv = ['ls', args.path, '--json', '--offset',String(offset),'--limit',String(limit)];
      if (command === 'read') argv = ['read', args.path, '--offset',String(offset),'--limit',String(limit)];
      if (command === 'grep') argv = ['grep', args.query || '', '--syntax', args.syntax || (args.path.startsWith('/case/')?'keyword':'regex'), '--path', args.path, '--json','--offset',String(offset),'--limit',String(limit)];
      if(command==='grep' && args.path.startsWith('/evidence_mounts/') && args.syntax==='keyword')throw new Error('Mount view only supports bounded regex; keyword is for parsed /case/ data');
      if (command === 'glob') argv = ['glob', '-p', args.query || '*', '--path', args.path, '--json','--offset',String(offset),'--limit',String(limit)];
      if (command === 'copy') {
        // `dest` used to be taken literally, so copying into an EXISTING directory
        // replaced that directory with a file of the same name. Not theoretical:
        // a real session turned `artifacts/vol3/` into a 904 KB PNG and spent 6
        // steps recovering it. Directory semantics now follow `cp`: an existing
        // directory receives the source under its own basename.
        const requested = resolve(base, args.dest || join(entry.caseDir, 'artifacts', `ges-${Date.now()}`));
        let dest = requested;
        const existing = await stat(requested).catch(() => null);
        const inArtifacts = (candidate) => within(realTarget(candidate), realTarget(join(entry.caseDir, 'artifacts'))) ||
          (entry.scope.outputRoots || []).some((root) => within(realTarget(candidate), realTarget(root)));
        if (existing && existing.isDirectory()) {
          const leaf = String(args.path || '').split('/').filter(Boolean).pop() || (`ges-${Date.now()}`);
          dest = join(requested, leaf);
          if (!inArtifacts(dest)) throw new Error('Copy destination must be in this case artifacts or a registered artifact root');
          if (await stat(dest).catch(() => null)) throw new Error(`Copy 目标已存在，拒绝覆盖：${dest}。换一个 dest，或先删除/改名。`);
        } else if (existing) {
          // An existing FILE is not silently overwritten either: clobbering a previous
          // export destroys the earlier evidence copy.
          throw new Error(`Copy 目标已存在且是文件，拒绝覆盖：${requested}。换一个 dest，或先删除/改名。`);
        } else if (!inArtifacts(requested)) {
          throw new Error('Copy destination must be in this case artifacts or a registered artifact root');
        }
        argv = ['copy', args.path, '--dest', dest];
      }
      const r = await ges(entry, source, argv, exec.signal); if (r.result.ok) source.queryCount += 1;sourceQueryCoverage(source,command,args.path,r.result,r.artifact);await persist(entry);
      await audit(entry, { evidenceRef: e.id, action: command, path: args.path, ok: r.result.ok, artifactPath: r.artifact });
      if (r.result.ok) {
        const text = String(r.result.stdout || '');
        const path = String(args.path || '');
        await recordObservation(entry.caseDir, {
          evidenceRef: e.id,
          tool: 'dfir_source:query',
          artifactPath: r.artifact,
          outputDigest: createHash('sha256').update(text).digest('hex'),
          locator: path || 'result',
          ok: true,
          paths: [path].filter(Boolean),
          // SQLite/tabular answers cite rows and columns; pull them out so a
          // report can name the exact row instead of "the database".
          tables: [...new Set([...text.matchAll(/\b(?:CREATE\s+TABLE|FROM|INTO|UPDATE)\s+["`[]?([A-Za-z_][\w$]*)["`\]]?/gi)].map((m) => m[1]))].slice(0, 20),
          keys: [...new Set([...text.matchAll(/"([A-Za-z_][\w.]{2,60})"\s*:/g)].map((m) => m[1]))].slice(0, 20),
          offsets: [...new Set([...text.matchAll(/\b(?:offset|sector|inode|lba|0x[0-9a-f]{4,})\s*[:=]?\s*((?:0x)?[0-9a-f]{2,})/gi)].map((m) => m[1]))].slice(0, 10),
        });
      }
      let text=r.result.stdout || r.result.stderr;
      if(r.result.ok && ['ls','glob','grep'].includes(command))text=JSON.stringify(cleanGesEntries(parseJson(text)));
      // --magic: an extension lie is the norm on a seized Windows volume (files named
      // .xlsx/.jpg/.docx/.rar under Program Files were ALL PNGs in the measured case).
      // When the caller asks, probe the first bytes of every listed entry that maps to
      // a real local path and report the true type next to the claimed extension, so
      // the model does not discover it one failed read at a time.
      if (args.magic && r.result.ok && command === "ls") {
        try {
          const data = parseJson(text);
          const rows = data.entries || [];
          const probed = [];
          for (const row of rows.slice(0, 50)) {
            const local = resolve(base, String(row.path || ""));
            if (!within(local, entry.caseDir) && !allowed(entry, local)) continue;
            const header = await readFile(local).catch(() => null);
            if (!header) continue;
            const sniff = sniffExtension(row.name || row.path, header.subarray(0, MAGIC_PROBE_BYTES));
            probed.push({ path: row.path, claimed: sniff.claimed, actual: sniff.actual, mismatch: sniff.mismatch });
          }
          if (probed.length) text = JSON.stringify({ ...data, magic: probed, magicMismatches: probed.filter((x) => x.mismatch).length });
        } catch { /* magic is best-effort; never fail a listing over it */ }
      }
      // A TSK volume-enumeration failure on the mount view is NOT "the directory
      // is empty": the same E01 opens through dfir_mount with `fls -o<offset>`,
      // which is what the measured session had to do by hand. Return a sanctioned
      // fallback instead of an error that invites "no data" conclusions
      // (ISSUE-003 / INC-016).
      const failureText = [r.result.error, r.result.stderr, r.result.stdout].filter(Boolean).join('\n');
      const tskVolumeEnumerationFailed = !r.result.ok && /could not enumerate volume\s*\d+/i.test(failureText);
      if (tskVolumeEnumerationFailed) {
        return {
          ok: false,
          artifactPath: r.artifact,
          output: text.slice(0, 6000),
          truncated: text.length > 6000,
          tskVolumeEnumerationFailed: true,
          fallback: {
            reason: 'GES 侧 TSK 无法枚举该卷；这不是该目录为空，也不是检材里没有数据',
            evidenceRef: e.id,
            imagePath: e.path,
            steps: [
              `dfir_mount action=mount imagePath="${e.path}" evidenceRefs=["${e.id}"]`,
              'dfir_search action=content path=<mounts[].mountPoint>/<子目录> query=<关键词>',
            ],
            note: '挂载后每个分区各有 mountPoint；先在挂载点里检索，再判定数据是否存在。',
          },
          next: '不要据此记录"零命中/不存在"；先按 fallback.steps 换挂载通道。',
        };
      }
      return { ok: r.result.ok, artifactPath: r.artifact, output:text.slice(0,6000),truncated:text.length>6000 };
    } });

  function wrap(def) {
    return { ...def, isConcurrencySafe: () => false, async execute(args, exec = {}) {
      const entry = entryOf(exec), base = workspaceOf(ctx, exec);
      entry.base = base;
      if (!entry.caseDir && entry.flow.caseDir) await bind(entry,entry.flow.caseDir);
      if (entry.busy) throw new Error('Lite uses one dependent action at a time; await the previous result.');
      entry.busy = true;
      try { const value = await calls.run({ entry }, async () => {
        if (def.name === 'dfir_open') {
          if (entry.caseDir) throw new Error('This chat is already bound; use dfir_scope status or a new chat for a different case.');
          const qids = new Set();
          for (const q of args.questions || []) {
            if (qids.has(q.id)) throw new Error('Duplicate question id'); qids.add(q.id);
            if ((q.evidenceRefs || []).some(r => !/^ev-[1-9]\d*$/.test(r) || Number(r.slice(3)) > args.evidence.length)) throw new Error('Question refers to unknown evidence');
          }
          validateDependencies((args.questions || []).map(q => ({ id: q.id, deps: q.dependsOn || [] })));
          if(entry.flow.enabled) for(const e of args.evidence || []) {
            const info=await stat(resolve(base,e.path));
            if(info.isDirectory() && (!e.kind || ['file','directory'].includes(e.kind)))throw new Error('Workspace is not evidence: use dfir_scope intake, then register concrete files or an explicitly typed mounted computer/mobile/server');
            if(/\.(e01|ex01|vmdk|vhdx|qcow2)$/i.test(e.path) && ['file','directory','question'].includes(e.kind))throw new Error('Disk image needs an actual evidence kind, not file/directory');
          }
          if (args.caseDir && WORKTREE_CASE.test(resolve(base, args.caseDir))) {
            throw new Error(`案件目录不能放在会话工作树里：${args.caseDir}\n会话结束/重开时宿主会连同 .agents/worktrees/ 一起删除，案件（答案、artifact、报告）会整体丢失（2026-11-27 已发生一次）。请改用工作区之外的持久路径，例如 ${join(dirname(resolve(base, '..')), 'cases')} 之下；不确定时省略 caseDir，让默认值落在主工作树的 cases/。`);
          }
          args = { ...args, caseDir: args.caseDir || join(await durableWorkspaceRoot(base), 'cases', `lite-${Date.now()}-${randomUUID().slice(0, 8)}`) };
        } else {
          requireBound(entry, args.caseDir, base);
          await entry.flow.flush();
          const flowError=entry.readonly?'':entry.flow.gate();if(flowError && !recoveryAllowed(def.name,args))throw new Error(flowError);
          if(def.name==='dfir_checkpoint' && ['resume','status'].includes(args.action)) return {action:args.action,recovery:args.action==='resume' ? await entry.flow.resume(args.epoch,{reanchor:args.confirmReanchor===true}) : entry.flow.card()};
          if(def.name==='dfir_triage' && entry.flow.enabled && ['plan','next','finish','key','status','reconcile','route-review','reopen'].includes(args.action || 'next')) {
            let result;
            if(args.action==='plan')result=await entry.flow.revise(args.nodes,args.reason);
            else if(args.action==='finish')result=await entry.flow.finish(args);
            else if(args.action==='reopen')result=await entry.flow.reopen(args.nodeId,args.reason);
            else if(args.action==='key') { if(args.artifactPath && !allowed(entry,args.artifactPath))throw new Error('Key receipt outside this case');result=await entry.flow.keyStatus({target:args.target,status:args.keyStatus,artifactPath:args.artifactPath,evidenceRef:args.evidenceRef}); }
            else if(args.action==='reconcile')result=await entry.flow.reconcile(args);
            else if(args.action==='route-review')result=await entry.flow.reviewRoute(args);
            else if(args.action==='status')result=entry.flow.card();
            else {
              if(args.toolName && args.target){
                const ev=/^(ev-[1-9]\d*)(?:\s+(.+))?$/.exec(args.target);
                if(ev){const item=entry.scope.evidence.find(e=>e.id===ev[1]);if(!item || ev[2] && normalizePath(item.path).split('/').at(-1)!==ev[2].toLowerCase())throw new Error('Target ev-N/name must exactly match registered evidence');args={...args,target:item.path};}
                else args={...args,target:resolveInput(base,args.target)};
                if(!allowed(entry,args.target) && !within(args.target,entry.caseDir))throw new Error('Action target outside case: use an exact registered ev-N or absolute input path');
                const node=entry.flow.plan.nodes.find(n=>n.id===args.nodeId || n.questionIds.includes(args.questionId));
                const ownerRef=targetBinding(entry,args.target)?.evidenceRef;
                const owner=entry.scope.evidence.find(e=>e.id===ownerRef);
                if(node && owner && !node.evidenceRefs.includes(owner.id))throw new Error('Action target belongs to a different question evidence scope');
              }
              result=await entry.flow.next(args);
            }
            return {action:args.action || 'next',flow:result};
          }
          // P1-1: `list`/`update` read triage.json while `status` reads the flow.
          // Project first so the two projections have the same question set, and
          // make a blocked→pending update go through the flow (writing triage.json
          // alone was overwritten by the next projection).
          if(def.name==='dfir_triage' && entry.flow.enabled && ['update','list'].includes(args.action || '')) {
            await entry.flow.project();
            if(args.action==='update') {
              const node=entry.flow.plan.nodes.find(n=>n.id===args.questionId || n.id===args.nodeId || n.questionIds.includes(args.questionId));
              if(['blocked','done'].includes(args.status)) throw new Error('题目状态由答案决定：要标记 blocked/done 请用 dfir_answer（status=blocked 或 answered），只改 triage 状态会在下一次投影被覆盖');
              if(args.status==='pending' && node) {
                const reason=String(args.note || args.reason || '').trim();
                if(!reason) throw new Error('把 blocked 题组改回 pending 需要 note 说明新线索/新动作');
                const card=await entry.flow.reopen(node.id, reason);
                return {action:'update', item:{questionId:args.questionId || node.questionIds[0], nodeId:node.id, status:'pending'}, flow:card};
              }
            }
          }
          const c = await readCase(entry.caseDir);
          if (evidenceFingerprint(c) !== entry.scope.fingerprint) throw new Error('Evidence scope changed; refusing stale session');
          if (def.name === 'dfir_emulate' && ['create', 'preflight'].includes(args.action)) args = { ...args, savePath: args.savePath || join(entry.caseDir, 'artifacts', 'vms') };
          if (def.name === 'dfir_emulate' && args.action === 'convert') args = { ...args, dest: args.dest || join(entry.caseDir, 'artifacts', 'converted') };
          if (!ADMIN.has(def.name)) {
            for (const path of pathsFrom(args)) if (!allowed(entry, resolveInput(base, path))) throw new Error(`检材范围外路径已拒绝：${path}`);
            if (def.name !== 'dfir_answer' && def.name!=='dfir_emulate' && !['stop','unmount'].includes(args.action)) localGate(entry, selectRefs(entry, args));
            for (const key of ['dest', 'savePath']) if (args[key] && ![join(entry.caseDir,'artifacts'),...(entry.scope.outputRoots || [])].some(root=>within(realTarget(resolve(base,args[key])),realTarget(root)))) throw new Error('Output destination must be inside this case artifacts or a registered artifact root');
          }
          if (def.name === 'dfir_answer') {
            const known = new Set(c.evidence.map(e => e.id));
            const question = c.questions.find(q => q.id === args.questionId);
            const refs = [...(args.evidenceRefs || [])];
            if (refs.some(r => !known.has(r))) throw new Error('Unknown evidenceRefs; claims must refer to this case evidence');
            if (!refs.length) {
              // 缺省不报错：题目已映射检材就继承；全案只有一个检材也直接继承。
              // 2026-11-29 step 47→48 就是这条报错让模型把整条 dfir_answer 原样重发了一遍。
              const auto = inheritAnswerRefs(question, c.evidence.map(e => e.id));
              if (!auto) throw new Error('Lite answers require explicit registered evidenceRefs（本题映射了多个检材、无法继承，请显式指定）');
              refs.push(...auto);
              args = { ...args, evidenceRefs: [...refs] };
            }
            if(question?.excluded)throw new Error('This question is explicitly excluded by the user; change scope question excluded=false with reason before answering');
            if (question?.evidenceRefs?.length && refs.some(r => !question.evidenceRefs.includes(r))) throw new Error('Answer references evidence outside this question scope; correct its mapping explicitly before correlation.');
            // Suite classes keep the commercial-Skill identity check. The other
            // classes (memory, pcap, database, archive, plain file) have no suite
            // identity to check; for them the provenance index below is the gate,
            // which is stricter than the old "kind === other → skip everything".
            const observations = await readObservations(entry.caseDir);
            const blocked = ['blocked', 'not_determinable'].includes(String(args.status));
            for (const e of c.evidence.filter(e => refs.includes(e.id))) {
              const kind = diskType(e), suite = kind !== 'other';
              if (suite && !entry.inspected.has(e.id)) throw new Error(`${e.id}: commercial Skill/source inspection is mandatory before answering`);
              // `inspected` means "the agent opened this source" — it stays set even
              // when the inspect itself errored, because the fallback route needs it
              // (GES down is a legitimate reason to go local). What must NOT be
              // enough is an inspect that produced no usable state: then the
              // mandatory source review never happened, so the degradation has to be
              // recorded explicitly before any answer leans on that evidence.
              const source = entry.scope.sources[e.id];
              if (suite && source && source.ready !== true && !source.fallback) throw new Error(`${e.id}: inspect 没有得到可用解析/挂载结果（${String(source.reason || '未就绪').slice(0, 200)}）；先 dfir_source action=fallback 记录实际可用的本地路径与限制，再答题。`);
              const attempted = (entry.scope.sources[e.id]?.localAttempts || 0) + (entry.scope.sources[e.id]?.fallback?.actualAttempts || 0) > 0;
              const observed = observations.some(o => o.evidenceRef === e.id && o.ok !== false && (o.outputDigest || o.artifactPath));
              if (!blocked && !observed) throw new Error(`${e.id}: 没有任何一次成功工具运行覆盖它；先 query/run/mount 读它（内存、流量、数据库、压缩包、单文件同样要读），再答题。`);
              if (blocked && !attempted && !observed) throw new Error('blocked 之前必须检索本地工具并实际尝试可行工具；记录真实失败及解锁条件');
            }
          }
          if (def.name === 'dfir_wiki' && !['status', 'ingest'].includes(args.action || 'status')) throw new Error('Lite inference does not read/write Wiki patterns or evolve Skills during a case; run a separate post-case review.');
          if (def.name === 'dfir_triage' && args.dependsOn) {
            const triage = await readJson(join(entry.caseDir, 'triage.json'));
            validateDependencies((triage?.items || []).map(x => ({ id: x.questionId, deps: x.questionId === args.questionId ? args.dependsOn : x.dependsOn || [] })));
          }
          if (def.name === 'dfir_emulate' && !['probe', 'preflight', 'network', 'get-ip','stop'].includes(args.action || 'probe') && !entry.skills.has('create-vm')) throw new Error('先 dfir_source prepare capability=emulation 读取 BootMagix Skill');
          if(def.name==='dfir_emulate' && ['preflight','create','start'].includes(args.action)){
            const refs=selectRefs(entry,args);
            if(refs.some(id=>!entry.inspected.has(id)))throw new Error('Emulation needs source inspect for the exact input; static fallback is not a prerequisite');
            if(!entry.skills.has('create-vm'))throw new Error('先 dfir_source prepare capability=emulation 读取实际 create-vm Skill');
            if(['create','start'].includes(args.action) && refs.some(id=>!entry.flow.state.preflights[id]?.ready || Date.now()-Date.parse(entry.flow.state.preflights[id].at)>600000))throw new Error('先执行本检材 dfir_emulate preflight，并处理具体阻塞/过期回执；不得用静态破解成功代替动态预检');
          }
          if (def.name === 'dfir_app') {
            const action = args.action || 'health';
            if (action === 'raw') throw new Error('Lite 禁止不透明 APP raw；用已声明 action 保留案件/检材约束。');
            const skill = { static: 'app-static', result: 'app-static', source: 'app-source', unpack: 'app-unpack', dynamic: 'app-dynamic', capture: 'app-capture', frida: 'app-frida' }[action];
            if (skill && !entry.skills.has(PRODUCT_SKILLS[skill])) throw new Error(`先 dfir_source prepare capability=${skill} 读取产品 Skill`);
            if (skill && !selectRefs(entry, args).some(id => { const app = entry.scope.sources[id]?.app; return app?.cid === args.cid && app?.aid === args.aid; })) throw new Error('先精确导入本案 APK，或 dfir_source bind-app 校验 cid/aid 与路径；不能猜 ID。');
            if (skill && (args.argv || []).some((v, i, a) => ['--cid', '--aid'].includes(a[i - 1]) && v !== (a[i - 1] === '--cid' ? args.cid : args.aid))) throw new Error('APP argv identity differs from bound cid/aid');
            if (args.casePath && !within(realTarget(args.casePath), realTarget(join(entry.caseDir, 'artifacts')))) throw new Error('APP casePath must be inside this case artifacts');
          }
          if (['dfir_emulate', 'dfir_mount', 'dfir_archive'].includes(def.name) && !['probe', 'list', 'status'].includes(args.action)) await saveCheckpoint(entry.caseDir, { label: `before-${def.name}`, summary: '切换证据访问方式前保留当前状态；所有输出归当前案件。' });
        }
        const attemptKey = def.name + ':' + JSON.stringify(Object.entries(args).filter(([k]) => !['caseDir', 'timeoutMs', 'evidenceRefs'].includes(k)).sort(([a], [b]) => a.localeCompare(b)));
        // Repeated results are checked centrally using the actual input version.
        let result;
        const flowAnalysis=needsLease(def.name,args);
        if(flowAnalysis){const targets=pathsFrom(args).map(p=>resolveInput(base,p));await ensureAction(entry,def.name,args,targets);entry.flow.begin(def.name,targets);await entry.flow.flush();}
        try { result = def.name==='dfir_emulate' && args.action==='preflight' && emulationPreflight ? await emulationPreflight(args,exec) : await def.execute(args, exec); }
        catch (error) {
          if(flowAnalysis && entry.flow.state.active?.status==='running')await completeAnalysis(entry,def.name,args,{ok:false,error:error.message});
          if (ANALYSIS.has(def.name) && error.code !== 'INVALID_ARGS') {
            entry.failures.set(attemptKey, (entry.failures.get(attemptKey) || 0) + 1);
            await attempted(entry, selectRefs(entry, args), { tool: def.name, ok: false, error: String(error.message || error).slice(0, 500) });
          }
          throw error;
        }
        if (ANALYSIS.has(def.name)) {
          if (result.ok === false) entry.failures.set(attemptKey, (entry.failures.get(attemptKey) || 0) + 1);
          else entry.failures.delete(attemptKey);
        }
        if(flowAnalysis && entry.flow.state.active)await completeAnalysis(entry,def.name,args,result);
        if (def.name === 'dfir_open') {
          const c=await readCase(result.caseDir);
          const expected=args.expectedQuestionIds || c.questions.filter(q=>q.role!=='intake' && q.topic!=='intake' && !(/^Q0$/i.test(q.id) && /读取.*题|登记.*题|前置.?intake/i.test(q.text))).map(q=>q.id);
          c.taskManifest={expectedQuestionIds:expected,source:args.questionSource || '',updatedAt:new Date().toISOString()};
          await atomicJson(join(result.caseDir,'case.json'),c);
          await bind(entry, result.caseDir);
          result.warnings = [...(result.warnings || []), 'Lite v4.2 已绑定；先用 scope intake 读取题单，不需要占位题。题单非空仍可 scope questions 带 reason 追加/迁移；直接调用实际可用工具，运行层自动登记；切题用 triage next questionId。computer/mobile/server/app 先 source inspect。'];
        } else {
          if(def.name==='dfir_emulate' && args.action==='preflight'){
            const observation=await saveObservation(entry,def.name,args,result);
            const refs=selectRefs(entry,args);await entry.flow.preflightResult(refs,{ready:result.ready ?? (result.ok===true),ok:result.ok===true,artifactPath:observation.artifactPath,reason:result.error || (result.warnings || []).join(';')});
          }
          if(def.name==='dfir_emulate' && ['create','start'].includes(args.action))await entry.flow.vmResult(selectRefs(entry,args),result);
          if (ANALYSIS.has(def.name) && !['probe', 'plan', 'list', 'health', 'case-list', 'case-current', 'evidence-list'].includes(args.action)) {
            await attempted(entry, selectRefs(entry, args), { tool: def.name, ok: result.ok !== false, artifactPath: result.artifactPath || '', summary: String(result.error || '').slice(0, 400) });
          }
          if (def.name === 'dfir_app' && args.action === 'evidence-add' && result.ok && result.data?.aid !== undefined) {
            const e = entry.scope.evidence.find(e => normalizePath(e.path) === normalizePath(resolve(base, args.file)));
            if (e) { entry.scope.sources[e.id].app = { cid: String(args.cid), aid: String(result.data.aid) }; await persist(entry); }
          }
          if (def.name === 'dfir_mount' && result.ok && result.mountPoint) {
            const refs = selectRefs(entry, args); if (refs.length === 1) {
              // Only WSL mount points become derived roots. The Windows spelling
              // (`\\wsl.localhost\...`) is a display aid, not an authorizable path:
              // it is a UNC root, so adding it to scope would let the path guard
              // compare against a root that no case file lives under.
              //
              // EVERY mount point is registered, not only the first: dfir_mount
              // now mounts all mountable partitions, and the volume that carries
              // the evidence (vol_2 in the measured case) is routinely NOT the
              // first one. Recording only result.mountPoint left every partition
              // but one unreadable, which is the failure that cost ~150 steps.
              const points=[...(result.mounts || []).filter(m=>m && m.ok !== false && m.mountPoint).map(m=>m.mountPoint),result.mountPoint];
              for(const mountPoint of [...new Set(points)]) entry.scope.derived.push({ path: mountPoint, evidenceRef: refs[0], kind: 'wsl-mount', source: result.artifactPath || 'dfir_mount' });
              await persist(entry);
            }
          }
          if (def.name === 'dfir_answer') {await checkpointCompletedGroups(entry.caseDir);await entry.flow.project();}
          if(def.name==='dfir_archive' && result.verified && result.receiptPath)await entry.flow.keyStatus({target:resolveInput(base,args.path),status:result.ok && result.status==='extracted' ? 'decrypted':'verified',artifactPath:result.receiptPath,evidenceRef:args.evidenceRefs?.[0]});
          entry.flow.queue('tool-result',{tool:def.name,action:args.action || '',ok:result.ok!==false});await entry.flow.flush();
        }
        return result;
      }); return losslessJson(value); } finally { entry.busy = false; }
    } };
  }
  const guardRejects=new WeakMap();
  function guardOnce(exec) {
    if (exec.name?.startsWith('dfir_') || /^(?:skill|load_skill|ask_user|ask_user_question|todo_read|set_goal|update_goal|get_goal|list_jobs|get_job_output|stop_job|current_time|get_current_time)$/.test(exec.name || '')) return;
    const entry = entryOf(exec);
    if(exec.name==='todo_write')return 'Lite execution-plan.json is authoritative; use dfir_triage action=plan with reason. todo-projection.json is generated from the current plan and live answers.';
    if(['job_list','job_output'].includes(exec.name))return;
    if(exec.name==='job_kill')return entry.flow.state.resources[exec.arguments?.job_id] ? undefined : 'Only jobs registered to this bound case may be cancelled';
    const flowError=entry.readonly?'':entry.flow.gate();if(flowError && !recoveryAllowed(exec.name,exec.arguments || {}))return flowError;
    if (!entry.caseDir) return 'Lite：先 dfir_open 或显式 dfir_scope resume；不允许全盘发现检材。开案一行即可：dfir_open(caseName="<名称>", evidence=[{path:"<检材绝对路径>", kind:"computer"}])；题单在开案后 dfir_scope action=import-questions 一次导入。';
    // Heredoc/here-string BODIES are file content, not executed paths: strip
    // them before extracting paths so a script being authored does not trip the
    // cross-case path checks (2026-11-29 #10). The command line + redirect
    // target are still fully vetted.
    const paths = pathsFrom(stripArgBodies(exec.arguments)).map(p=>resolveInput(workspaceOf(ctx,exec),p));
    if(paths.some(p=>p.startsWith('/case/') || p.startsWith('/evidence_mounts/')))return 'GES 虚拟路径必须用 dfir_source query；本机 read/cat/WSL 不能直接打开虚拟路径';
    const skillRead = paths.length && paths.every(p => SKILL_ROOTS.some(root => within(p, root)) && /\.(md|json)$/i.test(p));
    if (skillRead) return;
    const questionRead = /^(?:read|read_file|read_files|file_read|ops_read_files)$/.test(exec.name || '') && paths.length && paths.every(p => entry.scope.evidence.some(e => e.kind === 'question' && normalizePath(resolveInput(workspaceOf(ctx, exec), p)) === normalizePath(e.path)));
    if (questionRead) { // Explicit intake reads also consume an already-issued matching read lease.
      if(entry.flow.state.active?.toolName===exec.name){try{entry.flow.begin(exec.name,paths);}catch(error){return error.message;}}
      return;
    }
    const writing=/write|edit|patch|delete|remove|move/i.test(exec.name || '');
    const writeRoots=[join(entry.caseDir,'artifacts'),...(entry.scope.outputRoots || []),...(entry.scope.maintenance?.write ? [entry.scope.maintenance.root] : [])];
    const caseHandoff=join(entry.caseDir,'HANDOFF.md');
    const writeTarget=p=>resolveInput(workspaceOf(ctx,exec),p);
    if(writing && paths.some(p=>within(writeTarget(p),entry.caseDir) && normalizePath(p)!==normalizePath(caseHandoff) && !writeRoots.some(root=>within(writeTarget(p),root))))return 'Case state files are versioned; use dfir APIs, native edits may only write artifacts or the handoff document';
    if(writing && (!paths.length || paths.some(p=>!writeRoots.some(root=>within(realTarget(p),realTarget(root))) && normalizePath(p)!==normalizePath(caseHandoff))))return '原始检材只读；原生写入仅允许本案 artifacts、登记的输出目录、案卷根 HANDOFF.md，或 dfir_scope action=maintenance write=true 登记的可写维护根。';
    const targetRefs=[...new Set(paths.map(p=>targetBinding(entry,p)?.evidenceRef).filter(Boolean))];
    if (pendingSources(entry).some(e=>targetRefs.includes(e.id))) return 'Lite：先 dfir_source inspect 校验当前目标检材；其他检材不阻塞本题。';
    for (const p of paths) if (!allowed(entry, resolveInput(workspaceOf(ctx, exec), p)) && !within(p, entry.caseDir)) return 'Lite：文件路径超出当前检材与本案产物范围。';
    if (paths.some(p => !within(resolveInput(workspaceOf(ctx, exec), p), entry.caseDir))) {
      try { localGate(entry, selectRefs(entry, exec.arguments || {})); } catch (e) { return e.message; }
    }
    if (/bash|powershell|pwsh|shell|exec|run_code/i.test(exec.name || '')) {
      try { const a=entry.flow.state.active;localGate(entry,a?.targetBinding?.evidenceRef?[a.targetBinding.evidenceRef]:a?.evidenceRefs || entry.flow.plan?.nodes.find(n=>n.id===entry.flow.state.currentNode)?.evidenceRefs || []); } catch (e) { return e.message; }
      const scan = scanPaths(exec.arguments);
      const virtual = scan.virtual;
      if(virtual.some(p=>!allowed(entry,cleanGesPath(p))))return 'GES 命令包含未绑定的虚拟路径；使用 dfir_source query 访问返回的 parsedRoot/mountRoute，不能跨检材检索';
      // Catch ordinary accidental cross-case paths. Opaque scripts still need OS sandboxing.
      // 只认「像路径」的令牌：Python 格式串里的 "%s\n" 经 JSON 反转义会产出 f:\n 这类
      // 单字符逃逸残留，旧实现把它当绝对路径拒掉（2026-11-29 step 26 就是这么被拦的）。
      const absolute = scan.absolute.filter(looksLikeAbsolutePath);
      for (const p of absolute) if (!allowed(entry, p) && !within(p, entry.caseDir) && !TOOL_ROOTS.some(root => within(p, root)) && !SKILL_ROOTS.some(root => within(p, root))) return 'Lite：命令出现未登记的绝对路径；先核对检材范围。';
    }
    if(!/^(?:job_output|job_stop|stop_job|list_jobs|get_job_output)$/.test(exec.name || '')) {
      if(entry.flow.state.active){const denied=entry.flow.authorize(exec.name,paths);if(denied)return denied;}
    }
  }
  // 同一条命令被同一规则连续拒绝时追加换路指令：守卫的原生文案在 2026-11-29 那轮里
  // 被模型当成「再跑一次就好」，4 个 step（7/8/11/15）都消耗在同一个拒绝上。
  function guard(exec){
    const verdict=guardOnce(exec);
    if(!verdict)return;
    const entry=entryOf(exec);if(!entry)return verdict;
    const shape=String(exec.arguments?.command||JSON.stringify(exec.arguments||{})).slice(0,300);
    const key=(exec.name||'')+'|'+shape+'|'+String(verdict).slice(0,60);
    let bucket=guardRejects.get(entry);
    if(!bucket){if(guardRejects.size>64)guardRejects.clear();bucket=new Map();guardRejects.set(entry,bucket);}
    if(bucket.size>64)bucket.clear();
    const count=(bucket.get(key)||0)+1;bucket.set(key,count);
    if(count<2)return verdict;
    return verdict+`\n\n[重复拦截 ${count} 次] 这条命令已被同一规则连续拒绝，原样重试不会改变结果。换做法：①先执行上面要求的那一个单步动作；②或换成不同形态的命令（dfir_* 工具 / 只读 read / 换路径写法 / 先开案登记检材）。`;
  }
  ctx.tools.guard(guard);
  // tools/result is a fire-and-forget immutable observer in rc.3. State writes
  // belong in the awaited execute/post-execute waterfalls, before next dispatch.
  if(typeof ctx.on==='function')ctx.on('tools/execute',async(exec,next)=>{
    const entry=entryOf(exec);
    if(exec.name==='ask_user_question' && entry.caseDir){entry.flow.chargeWallTime();entry.flow.state.activeWork=null;await entry.flow.flush();}
    if(/bash/i.test(exec.name || '') && typeof exec.arguments?.command==='string' && /\/case\/|\/evidence_mounts\/|\bges(?:\.exe|\.cmd)?\b/i.test(exec.arguments.command)){
      exec.arguments={...exec.arguments,command:'export MSYS_NO_PATHCONV=1\nexport MSYS2_ARG_CONV_EXCL="*"\n'+exec.arguments.command};
    }
    if(/^(?:pwsh|powershell)$/i.test(exec.name || '') && typeof exec.arguments?.command==='string' && /[^\x00-\x7F]/.test(exec.arguments.command) && !exec.arguments.command.includes('__dshUtf8')){
      // PowerShell 5.1 按系统代码页（zh-CN = cp936）写 stdout/stderr，框架按 UTF-8 解码，
      // 中文与报错信息全变乱码（2026-11-29 step 54 的 stderr 就是一片 ����），模型据此误判。
      // 只在命令确实含非 ASCII 时前置编码切换，纯 ASCII 命令保持零改动。
      // 编码器用「无 BOM 的 UTF8」保证中文按 UTF-8 写出。注意：它并不能移除
      // PS 5.1 给原生命令 stdin 加的前导 BOM（那把 BOM 由控制台代码页 65001 决定，
      // 与 $OutputEncoding 无关，见 lib/wsl-stdin.js 的实测表）；真正剥 BOM 在 bash 侧做。
      const boot='try{[Console]::OutputEncoding=(New-Object System.Text.UTF8Encoding $false);$OutputEncoding=(New-Object System.Text.UTF8Encoding $false)}catch{} # __dshUtf8';
      exec.arguments={...exec.arguments,command:boot+'\n'+exec.arguments.command};
    }
    if(/^(?:pwsh|powershell)$/i.test(exec.name || '') && typeof exec.arguments?.command==='string'){
      // here-string 喂 `wsl -e bash -s` 会带前导 BOM 与行尾 CR：首行变成 `﻿set`，
      // 重定向目标变成 `out.tsv\r`，命令却回 success（2026-11-30 一场里发生 20 次）。
      // 根因是 PS 5.1 在 UTF-8 控制台代码页下给原生命令 stdin 加 BOM（与 $OutputEncoding
      // 无关，改编码器只能把两个 BOM 变一个），所以把 `bash -s` 换成 `bash -c 'sed 剥 BOM/CR | bash -s'`，
      // 在字节真正落地的 bash 侧剥掉；注入文本不含双引号，能安全穿过 PowerShell 的原生参数转义。
      const hardened=hardenWslStdin(exec.arguments.command);
      if(hardened!==exec.arguments.command)exec.arguments={...exec.arguments,command:hardened};
    }
    const nativeAnalysis=!exec.name?.startsWith('dfir_') && !/^(?:skill|load_skill|ask_user|ask_user_question|todo_read|todo_write|set_goal|update_goal|get_goal|job_list|job_output|job_kill|list_jobs|get_job_output|stop_job|current_time|get_current_time)$/.test(exec.name || '');
    if(nativeAnalysis && entry.caseDir){
      entry.base=workspaceOf(ctx,exec);
      const targets=pathsFrom(exec.arguments).map(p=>resolveInput(entry.base,p));
      const referenceRead=targets.length && targets.every(p=>SKILL_ROOTS.some(root=>within(p,root)) && /\.(md|json)$/i.test(p));
      const intakeRead=/^(?:read|read_file|read_files|file_read|ops_read_files)$/.test(exec.name || '') && targets.length && targets.every(p=>entry.scope.evidence.some(e=>e.kind==='question' && normalizePath(p)===normalizePath(e.path)));
      if(!referenceRead && !intakeRead){
        if(entry.busy)throw new Error('Lite: await the previous action before issuing a dependent tool.');
        entry.busy=true;
        try {
          if(evidenceFingerprint(await readCase(entry.caseDir))!==entry.scope.fingerprint)throw new Error('Evidence scope changed');
          await ensureAction(entry,exec.name,exec.arguments,targets);
          entry.flow.begin(exec.name,targets);await entry.flow.flush();
          return await next();
        } catch(error) {
          if(entry.flow.state.active?.status==='running')await completeAnalysis(entry,exec.name,exec.arguments,{isError:true,error:String(error.message)});
          throw error;
        } finally {entry.busy=false;}
      }
    }
    if(!exec.name?.startsWith('dfir_') && entry.flow.state.active?.status==='running' && entry.flow.state.active.toolName===exec.name)await entry.flow.flush();
    return next();
  });
  if (typeof ctx.on === 'function') ctx.on('tools/post-execute', async (exec, result, next) => {
    let decision=await next();
    if (exec.name?.startsWith('dfir_')) return decision;
    const entry = entryOf(exec); if (!entry.caseDir) return decision;
    if(/bash|pwsh|powershell|shell/i.test(exec.name || '') && /\bges(?:\.exe|\.cmd)?\b|pygesclient/i.test(exec.arguments?.command || '') && toolFailed(result) && !result.isError)decision={kind:'block',feedback:[{type:'text',text:'GES CLI reported an error despite shell exit=0; 原始结果已保存，先核对路径/JSON错误再继续。'}]};
    if(/^(?:pwsh|powershell)$/i.test(exec.name || '') && /ParserError|MissingExpressionAfterToken|ParentContainsErrorRecordException|UnexpectedToken/i.test(JSON.stringify(result))){
      // 嵌套引号在 -Command 层被二次转义（wsl -e bash -lc "..." 里再写 \"），PowerShell 解析阶段就失败。
      // 原样重试同一串命令必然再失败，所以直接给出换路指令（2026-11-29 step 54）。
      decision={kind:'block',feedback:[{type:'text',text:'PowerShell 解析失败（ParserError）：命令里的中文/嵌套引号在 -Command 层被二次转义。不要原样重试同一条命令。把这段逻辑用 write 工具写成 .sh 或 .ps1 文件后执行文件；bash 内容整体用单引号包裹，避免在 pwsh 里再嵌 \\" 。'}]};
    }
    // `wsl -l -v` 的 UTF-16 输出被按字节解码 → 满屏 NUL。2026-11-30 模型把它读成
    // "WSL 不可用"，差点放弃唯一装了工具的环境。这里把解码后的正文直接回给它。
    if(/^(?:pwsh|powershell|bash|sh)$/i.test(exec.name || '') && /\bwsl(?:\.exe)?\s+(?:-l|--list)\b/i.test(exec.arguments?.command || '')){
      const raw=outputText(result);const fixed=deNulUtf16(raw);
      if(fixed!==raw && fixed.trim())decision={kind:'block',feedback:[{type:'text',text:`[输出原为 UTF-16，已按字节解码修正]\n${fixed.slice(0,4000)}`}]};
    }
    if(exec.name==='ask_user_question' && !result.isError){
      entry.flow.recordHumanAnswers(exec.callId,outputText(result));await entry.flow.flush();
      const c=await readCase(entry.caseDir),exclusions=c.questions.filter(q=>(entry.flow.state.pendingExclusions || []).includes(q.id) && !q.excluded),restorations=c.questions.filter(q=>(entry.flow.state.pendingRestorations || []).includes(q.id) && q.excluded);
      if((exclusions.length || restorations.length) && !entry.flow.state.active)await reviseQuestions(entry,{questions:[...exclusions.map(q=>({...q,excluded:true,excludeReason:'用户通过 ask_user_question 明确要求跳过；回执见 progress.jsonl human-steer'})),...restorations.map(q=>({...q,excluded:false,excludeReason:'用户通过 ask_user_question 明确恢复此题；回执见 progress.jsonl human-steer'}))],reason:'同步用户明确排除或恢复的题号，保持题单、执行图、报告分母一致'});
    }
    if(entry.flow.state.active?.toolName===exec.name && entry.flow.state.active.status==='running')await completeAnalysis(entry,exec.name,exec.arguments,decision.kind==='block'?{...result,isError:true}:result);
    if (!/bash|pwsh|powershell|shell/i.test(exec.name || '')) return decision;
    if (/denied|cancelled|TOOL_DENIED/i.test(JSON.stringify(result.error || {}))) return decision;
    const refs = selectRefs(entry, exec.arguments || {});
    if (refs.length === 1) await attempted(entry, refs, { tool: exec.name, ok: !result.isError, note: 'native shell observed; semantic success still requires artifact verification' });
    else await audit(entry, { tool: exec.name, note: 'multi-evidence opaque command: no automatic attribution or success claim' });
    return decision;
  });
  const register = def => ctx.tools.register(wrap(def));
  registerArchiveTool({ register, entryOf, requireBound, workspaceOf: (_unused, exec) => workspaceOf(ctx, exec), allowed, audit });
  return { register, resolveCase, entryOf, bind, guard, allowed };
}
function needsLease(name,args={}) { return ANALYSIS.has(name) && !['probe','plan','list','status','health','case-list','case-current','evidence-list','preflight','get-ip','network','stop','unmount'].includes(args.action); }
function recoveryAllowed(name,args={}) {
 return name==='dfir_checkpoint' && ['resume','status','list'].includes(args.action) || name==='dfir_scope' && ['resume','status','intake'].includes(args.action) || ['job_output','job_kill','job_list','job_stop','stop_job','get_job_output','list_jobs','ask_user','ask_user_question','current_time'].includes(name) || ['dfir_emulate','dfir_mount'].includes(name) && ['stop','unmount','list','status','probe'].includes(args.action);
}
function resolveInput(base, path) { return path.startsWith('/case/') || path.startsWith('/evidence_mounts/') ? cleanGesPath(path) : path.startsWith('/') ? path : resolve(base, path); }
function realTarget(path) {
  if (path.startsWith('/')) return path;
  let p = resolve(path), suffix = [];
  while (!existsSync(p) && dirname(p) !== p) { suffix.unshift(p.slice(dirname(p).length + 1)); p = dirname(p); }
  return resolve(existsSync(p) ? realpathSync(p) : p, ...suffix);
}
function validateDependencies(items) {
  const byId = new Map(items.map(x => [x.id, x.deps])), active = new Set(), done = new Set();
  const visit = id => {
    if (!byId.has(id)) throw new Error('Unknown question dependency: ' + id);
    if (active.has(id)) throw new Error('Cyclic question dependency: ' + id);
    if (done.has(id)) return; active.add(id);
    for (const dep of byId.get(id)) visit(dep);
    active.delete(id); done.add(id);
  };
  for (const item of items) visit(item.id);
}
