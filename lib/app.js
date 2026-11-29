/**
 * Thunder-App-Analysis (APPAnalysis) CLI bridge.
 *
 * The CLI is a thin client over the APPAnalysis master; it returns
 * {"success":true,"data":...} or {"success":false,"error":{...}}. This module
 * preserves that envelope and never invents cid/aid/tid.
 *
 * Mutating actions (case create/open, evidence add, source/unpack/dynamic/
 * capture/frida) require an explicit `confirm: true` from the caller.
 */

import { dirname } from 'node:path';
import { clip, runWindows } from './wsl.js';
import { resolveThunderCli as resolveThunderFromPaths } from './tool-paths.js';
import { apkBackendCovers, runApkBackend } from './apk-backend.js';

/**
 * Dispatch to the open-source APK chain. Mutating actions keep the same
 * confirm gate the vendor path uses: "no vendor CLI" must not become a way to
 * start device work without an explicit confirmation.
 */
async function openSourceBackend(input, { timeoutMs }) {
  const action = String(input.action ?? 'health');
  if (!apkBackendCovers(action)) {
    return {
      ok: false,
      commands: [],
      data: null,
      error: {
        code: 'UNSUPPORTED_WITHOUT_VENDOR',
        message: `开源 APK 链不覆盖 action=${action}；该动作需要 APPAnalysis 后端（案件库/脱壳/动态/抓包/Frida）。`,
        coveredActions: ['health', 'static', 'source', 'unpack', 'result', 'device'],
      },
      output: `开源 APK 链不覆盖 ${action}`,
    };
  }
  if (MUTATING_ACTIONS.has(action) && input.confirm !== true) {
    return {
      ok: false,
      needsConfirm: true,
      commands: [],
      data: null,
      error: `${action} 是状态变更动作；确认案件/证据/设备与授权后传 confirm=true 再执行。`,
    };
  }
  return runApkBackend(input, { timeoutMs });
}

/**
 * The APPAnalysis CLI moved over time: 2026-10-28 ships it at
 * <install>/skills/bin/, older builds at <install>/skills/thunder-app-analysis/.
 * Both layouts stay in the candidate list so a rollback does not need a patch.
 *
 * The candidate walk itself lives in tool-paths.js (shared with dfir_check), so
 * this module must not mint its own copy — that is how `D:/Forensics/...` got
 * pinned into the shipped package in the first place.
 */
/** Candidate paths actually checked, for the honest "why is it missing" report. */
export function thunderSearched() {
  return resolveThunderFromPaths().searched;
}
export const THUNDER_CLI_CANDIDATES = thunderSearched();

/** Absolute CLI path, or '' when the vendor suite is not installed. */
export function resolveThunderCli() {
  return resolveThunderFromPaths().cli || '';
}

/**
 * "CLI not installed" and "CLI installed but the master backend is down" are
 * different answers for the agent. This reports which one it is, plus every
 * path that was checked, so dfir_check never hides a vendor install behind one
 * word.
 */
export function thunderAvailability() {
  // Single source of truth: the shared resolver already walked env + both
  // layouts, so `searched` is the real list and `cli` the real answer.
  const resolved = resolveThunderFromPaths();
  const found = resolved.cli || '';
  return {
    available: Boolean(found),
    cli: found,
    searched: resolved.searched,
    installHint: Object.fromEntries([
      ['THUNDER_APP_CLI', process.env.THUNDER_APP_CLI || null],
      ['APPANALYSIS_HOME', process.env.APPANALYSIS_HOME || null],
    ]),
  };
}

const READ_ACTIONS = new Set([
  'health',
  'case-list',
  'case-current',
  'evidence-list',
  'evidence-detail',
  'static',
  'result',
]);

const MUTATING_ACTIONS = new Set([
  'case-open',
  'case-create',
  'evidence-add',
  'source',
  'unpack',
  'dynamic',
  'capture',
  'frida',
  'raw',
]);

const TOP_VERBS = new Set(['health', 'case', 'evidence', 'analysis', 'source', 'unpack', 'dynamic', 'capture', 'frida', 'device']);

export function buildArgs({
  action,
  cid = '',
  aid = '',
  tid = '',
  file = '',
  name = '',
  caseNo = '',
  casePath = '',
  server = '',
  auditDir = '',
  taskId = '',
  argv = [],
}) {
  const args = [];
  const add = (...xs) => args.push(...xs);
  switch (action) {
    case 'health': add('health'); break;
    case 'case-list': add('case', 'list'); break;
    case 'case-current': add('case', 'current'); break;
    case 'case-open':
      if (casePath && !cid) add('case', 'open', '--case-path', casePath);
      else add('case', 'open', '--cid', String(cid));
      break;
    case 'case-create': add('case', 'create', '--name', name, '--case-no', caseNo, '--case-path', casePath); break;
    case 'evidence-list': add('evidence', 'list', '--cid', String(cid)); break;
    case 'evidence-add': add('evidence', 'add', '--cid', String(cid), '--file', file); break;
    case 'evidence-detail': add('evidence', 'detail', '--cid', String(cid), '--aid', String(aid)); break;
    case 'static': add('analysis', 'basic', '--cid', String(cid), '--aid', String(aid)); break;
    case 'source': add('source', ...argv); break;
    case 'unpack': add('unpack', ...argv); break;
    case 'dynamic': add('dynamic', ...argv); break;
    case 'capture': add('capture', ...argv); break;
    case 'frida': add('frida', ...argv); break;
    case 'result': add('analysis', 'detail', '--cid', String(cid), '--aid', String(aid)); break;
    case 'raw': {
      const verb = String(argv[0] ?? '');
      if (!TOP_VERBS.has(verb)) throw new Error(`raw verb not allowed: ${verb}`);
      add(...argv.map(String));
      break;
    }
    default: throw new Error(`unknown app action: ${action}`);
  }
  if (server) add('--server', String(server));
  if (auditDir) {
    add('--audit-dir', String(auditDir));
    if (taskId) add('--task-id', String(taskId));
  }
  if (tid && !auditDir) add('--task-id', String(tid));
  return args;
}

export async function runApp(input = {}, { timeoutMs = 120000 } = {}) {
  const cli = resolveThunderCli();
  const action = String(input.action ?? 'health');
  if (!cli) {
    // No vendor suite: do NOT stop here. The vendor CLI is one way to answer
    // "what is this APK", not the only one — aapt2 / apksigner / jadx / apktool
    // / adb cover static, signature, source, unpack and device questions. The
    // vendor gap stays visible in `vendorGap` so a report can still say the
    // commercial backend was absent, while the answer itself is produced.
    const backend = await openSourceBackend(input, { timeoutMs });
    return {
      ...backend,
      action,
      cli: backend.cli || '',
      backend: 'opensource',
      vendorGap: {
        code: 'THUNDER_CLI_MISSING',
        message: 'thunder-app-cli 未找到；设置 THUNDER_APP_CLI（或 APPANALYSIS_HOME）指向 APPAnalysis 安装目录，或安装 APPAnalysis。',
        searched: thunderAvailability().searched,
        note: '已改用开源 APK 链（aapt2 / apksigner / jadx / apktool / adb）；厂商案件库与脱壳/动态/Frida 后端仍需要 APPAnalysis。',
      },
    };
  }
  if (MUTATING_ACTIONS.has(action) && input.confirm !== true) {
    return {
      ok: false,
      needsConfirm: true,
      action,
      error: `${action} 是状态变更动作；确认案件/证据/设备与授权后传 confirm=true 再执行。`,
      cli,
    };
  }
  const args = buildArgs({ ...input, action });
  const r = await runWindows(cli, args, { timeoutMs, cwd: dirname(cli) });
  const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
  let envelope = null;
  try {
    envelope = JSON.parse(r.stdout || '');
  } catch {
    // Some commands print human text; keep it for the model.
  }
  const success = envelope ? envelope.success === true : r.ok;
  return {
    ok: Boolean(success),
    action,
    cli,
    commands: [cli, ...args],
    data: envelope?.data ?? null,
    error: envelope?.error ?? (r.ok ? null : { code: 'CLI_ERROR', message: clip(r.stderr || text, 800) }),
    output: clip(text, 2000),
    rawJson: envelope ? '' : undefined,
  };
}
