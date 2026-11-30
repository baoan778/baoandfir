/**
 * baoandfir — model-facing tools (v0.21.0).
 *
 * Twenty-three shared tools, all prefixed dfir_:
 *   open / answer / note / board / triage / checkpoint / media / check / report /
 *   pcap / memory / sqlite / timeline / kb / route / mount / search / emulate /
 *   app / verify / writeup / submission / wiki.
 *
 * Lite adds four more (dfir_scope / dfir_source / dfir_tools / dfir_archive),
 * registered by lite-runtime.js / lite-archive.js rather than this module, for a
 * total of 27. test/apply-test.mjs asserts the count; keep this list in step.
 *
 * All state lives in the case directory (see case-store.js). Tools never write
 * into the evidence itself, and every returned string is capped so a local
 * model's context does not fill up with raw output.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { defineTool as defineToolBase } from '@deepseek-ai/dsh-tools';
import { createLiteRuntime } from './lite-runtime.js';
import * as cp4 from './checkpoint-v4.js';
import { initLiteTriage, nextLiteTriage } from './lite-scheduler.js';
import { captureLiteExperience } from './lite-experience.js';
import { questionCoverage } from './lite-task.js';

import {
  appendClaim,
  claimSummary,
  evaluateClaim,
} from './claims.js';
import { readObservations } from './lite-observation.js';
import { evaluateProvenance } from './provenance.js';
import { checkAnswerShape } from './answer-shape.js';
import { indexMedia, ocrMedia, planMedia } from './media.js';

import {
  COST_LEVELS,
  ROUTE_KINDS,
  TRIAGE_STATUSES,
  markTriage,
  readTriage,
  summarizeTriage,
  triageIssues,
  updateTriage,
} from './triage.js';

import {
  answerHash,
  appendAnswer,
  appendNote,
  createCase,
  readAnswers,
  readAnswerHistory,
  readCase,
  readLatestVerifications,
  readNotes,
  readVms,
  slug,
  timestamp,
  writeJson,
  writeVms,
} from './case-store.js';
import { inspectCase } from './check.js';
import { gesAvailability, gesBackend, gesCaseOpen, gesInit, gesStatus } from './ges.js';
import { searchKb } from './kb.js';
import { classifyProblem, guideCard, listNotes, renderGuideCard, resolveDirection, searchNotes } from './notes.js';
import { probeVol, runVol, saveVolArtifact, summarizeVol } from './memory.js';
import { pcapDns, pcapExtract, pcapFlows, pcapHttp, pcapSalience, pcapStream, pcapSummary, probeTshark, probeCapinfos } from './pcap.js';
import { renderReport } from './report.js';
import { mountImage, mountProbe, unmountImage, listMounts } from './mount.js';
import { probeEmulation, preflightEmulation, createVm, startVm,getVmIp, checkNetwork, stopVm, convertClonezilla } from './emulate.js';
import { searchEvidence } from './search.js';
import { resolveThunderCli, runApp } from './app.js';
import { optionalToolReport, resolveSevenZip, resolveSqlcipher, toolRoots } from './tool-paths.js';
import { apkToolchain, apkCapabilities, apkBackendReady } from './apk-backend.js';
import { skillRootReport } from './skill-roots.js';
import { routeQuestion } from './route.js';
import { saveWriteup, validateWriteup, listWriteups, precheckSubmission, recordSubmission, readSubmissions } from './submission.js';
import { addPattern, gateProposal, listPatterns, listProposals, proposeSkill, wikiStatus } from './wiki.js';
import { verifyAnswer, verificationSummary } from './verify.js';
import { sqliteInfo, sqliteQuery, sqliteSchema, sqliteTables } from './sqlite.js';
import { bucketize, mergeTimeline, renderTimeline } from './timeline.js';
import { probeWslTools, runWslScript, shQuote, toWslPath, resolveWslDistro, wslDistro, wslHostPath } from './wsl.js';

const execFileP = promisify(execFile);

let MAX_TEXT = 1200;

function clip(text, max = MAX_TEXT) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 开案时探测检材在工具面（WSL）里是否可见。
 *
 * 2026-11-22 实战：A: 是 WSL 启动后才挂上的 NTFS 卷，drvfs 不会补挂，`/mnt/a`
 * 不存在。六路 worker 各自花 3–6 步独立发现这件事，才改用 Windows 侧拷贝绕
 * （22.8 GB 的 tar 就是几十分钟）。这里一次 `test -e` 把结论和恢复命令直接给出来。
 *
 * 返回 null 表示 WSL 不可用/探测失败——那不是“不可见”，不能误报。
 */
async function wslEvidenceVisibility(paths) {
  const list = [...new Set((paths || []).filter(Boolean))];
  if (!list.length) return null;
  const distro = await resolveWslDistro().catch(() => null);
  if (!distro) return null;
  const pairs = list.map((p) => ({ win: p, wsl: toWslPath(p) }));
  const lines = pairs.map(({ win, wsl }) =>
    `if [ -e ${shQuote(wsl)} ]; then echo "V=${win}"; else echo "M=${win}"; fi`);
  const run = await runWslScript(lines, { timeoutMs: 20000, distro }).catch(() => null);
  if (!run || run.ok === false) return null;
  const visible = [];
  const missing = [];
  for (const line of String(run.stdout || '').split('\n')) {
    const text = line.trim();
    if (text.startsWith('V=')) visible.push(text.slice(2));
    else if (text.startsWith('M=')) missing.push(text.slice(2));
  }
  const drives = [...new Set(missing
    .map((p) => (/^([A-Za-z]):/.exec(p) || [])[1])
    .filter(Boolean)
    .map((d) => d.toUpperCase()))];
  const hint = drives.map((d) => {
    const mnt = `/mnt/${d.toLowerCase()}`;
    return `wsl -d ${distro} -u root -- mkdir -p ${mnt} && `
      + `wsl -d ${distro} -u root -- mount -t drvfs '${d}:' ${mnt} -o ro`;
  }).join(' ; ');
  return { distro, checked: pairs.length, visible, missing, hint };
}

function workspaceOf(ctx, exec) {
  try {
    const wd = ctx.get('workingDirectory');
    if (wd && exec && exec.agent && exec.agent.session) return wd.get(exec.agent.session);
  } catch {
    // fall through to process.cwd()
  }
  return process.cwd();
}

async function latestCaseDir(base) {
  const root = join(base, 'cases');
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  let bestTime = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    try {
      const st = await stat(join(dir, 'case.json'));
      if (st.mtimeMs > bestTime) {
        best = dir;
        bestTime = st.mtimeMs;
      }
    } catch {
      // not a case dir
    }
  }
  return best;
}

async function resolveCaseDirLegacy(base, requested) {
  if (requested) return resolve(base, requested);
  const latest = await latestCaseDir(base);
  if (!latest) {
    throw new Error('没有找到案件。先调用 dfir_open 开案，或显式传入 caseDir。');
  }
  return latest;
}

function countAnswered(caseObj, answers) {
  return (caseObj.questions ?? []).filter((q) => answers.has(q.id)).length;
}

async function commandExists(command) {
  try {
    await execFileP(process.platform === 'win32' ? 'where' : 'which', [command], {
      timeout: 4000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Capability probe for dfir_check / dfir_tools.
 *
 * Every entry here used to be either a hardcoded `E:/`/`D:/` path from the
 * originating machine or a bare PATH lookup. Both were migration bugs:
 *   - `commandExists('tshark')` returns false when Wireshark is installed under
 *     Program Files but not on PATH, so the tool read as missing while it worked;
 *   - the commercial suites (GoldenEyes / BootMagix / APPAnalysis) were pinned
 *     to `D:/Forensics/...`, so any other install was invisible.
 * The resolvers in tool-paths.js / pcap.js / memory.js already walk a candidate
 * list, so probeTools just reuses them and also reports `searched` so a caller
 * can say WHY a capability is absent.
 */
async function probeTools() {
  const ges = gesAvailability();
  const optional = optionalToolReport();
  const [tsharkProbe, capinfosProbe, volProbe, wslTools] = await Promise.all([
    probeTshark().catch(() => ({ available: false })),
    probeCapinfos().catch(() => ({ available: false })),
    probeVol().catch(() => ({ available: false })),
    probeWslTools().catch(() => ({})),
  ]);
  const sevenZip = resolveSevenZip();
  // The ges surface has two backends. Reporting only "火眼 缺失" hid a working
  // parse layer: on this host every ges call is served by WSL TSK, and the user
  // read the missing commercial suite as "disk evidence cannot be read at all".
  const osGesReady = ['fls', 'icat', 'fsstat', 'mmls'].every((t) => wslTools[t] && wslTools[t].available);
  const backend = gesBackend();
  // Same shape of problem for the two other commercial suites: a host without
  // BootMagix or 雷电 can still emulate and still parse an APK, so report which
  // engine actually answers instead of printing a bare 缺失.
  const apkTools = apkToolchain();
  const apkCaps = apkCapabilities(apkTools);
  const apkReady = apkBackendReady(apkTools);
  const osEmuMissing = [
    ...(optional.vmrun.path ? [] : ['vmrun']),
    ...(wslTools['qemu-img'] && wslTools['qemu-img'].available ? [] : ['qemu-img']),
  ];
  return {
    ges: ges.available
      ? { available: true, backend: 'vendor', home: ges.home, cmd: ges.cmd }
      : {
          available: false,
          backend: 'opensource',
          reason: ges.reason,
          openSource: {
            ready: osGesReady,
            // probeWslTools() has just resolved and cached the distro that answered.
            distro: wslDistro() || null,
            missing: ['fls', 'icat', 'fsstat', 'mmls'].filter((t) => !(wslTools[t] && wslTools[t].available)),
          },
        },
    gesBackend: backend,
    // vol is either a Windows install (anaconda/vendor) or a WSL one; keep the
    // boolean for existing callers and expose the backend for the honest report.
    vol: Boolean(volProbe.available),
    volDetail: volProbe,
    tshark: Boolean(tsharkProbe.available),
    // probeTshark()/probeCapinfos() report the resolved executable as `command`
    // (their own field name), not `path`; reading `path` always yielded null.
    tsharkPath: tsharkProbe.command ?? tsharkProbe.path ?? null,
    capinfos: Boolean(capinfosProbe.available),
    capinfosPath: capinfosProbe.command ?? capinfosProbe.path ?? null,
    memprocfs: optional.memprocfs.path,
    bootmagixCreate: optional.bootmagixCreate.path,
    bootmagixClonezilla: optional.bootmagixClonezilla.path,
    // The substitute chain for the two commercial suites, so a caller can say
    // "answered by the open-source backend" instead of inferring it from a
    // missing vendor path.
    emulateOpenSource: {
      ready: Boolean(optional.vmrun.path) && Boolean(wslTools['qemu-img'] && wslTools['qemu-img'].available),
      vmrun: optional.vmrun.path,
      qemuImg: wslTools['qemu-img']?.path || '',
      distro: wslDistro() || null,
      missing: osEmuMissing,
    },
    apkBackend: {
      available: apkReady,
      capabilities: apkCaps,
      tools: {
        aapt2: apkTools.aapt2 || '',
        java: apkTools.java || '',
        jadxJar: apkTools.jadxJar || '',
        apktoolJar: apkTools.apktoolJar || '',
        apksigner: apkTools.apksigner || '',
        adb: apkTools.adb || '',
        frida: apkTools.frida || '',
        androguard: apkTools.androguard || '',
      },
    },
    thunder: optional.thunder.path || resolveThunderCli() || null,
    sqlcipher: optional.sqlcipher.path,
    vmrun: optional.vmrun.path,
    sevenZip,
    toolRoots: toolRoots(),
    searched: {
      memprocfs: optional.memprocfs.searched,
      sqlcipher: optional.sqlcipher.searched,
      vmrun: optional.vmrun.searched,
      bootmagixCreate: optional.bootmagixCreate.searched,
      thunder: optional.thunder.searched,
      gesHomes: optional.gesHomes,
    },
    skills: skillRootReport(),
    wsl: wslTools,
  };
}

async function attachGoldeneyes(input, signal) {
  const availability = gesAvailability();
  const backend = gesBackend();
  // With the open-source backend the ges surface still answers, so refusing to
  // bind a case here would disable a path that actually works on this host.
  if (!availability.available && backend !== 'opensource') {
    return { available: false, caseNumber: input.caseNumber ?? null, error: availability.reason };
  }
  const out = {
    available: true,
    backend,
    caseNumber: input.caseNumber ?? null,
    cid: input.cid ?? null,
    gesUrl: input.gesUrl ?? null,
    openOk: null,
    initOk: null,
  };
  if (input.caseNumber) {
    const opened = await gesCaseOpen(input.caseNumber, { timeoutMs: 120000, signal });
    out.openOk = opened.ok;
    if (!opened.ok) out.openError = clip(opened.stderr || opened.error, 400);
  } else if (input.cid && input.gesUrl) {
    const init = await gesInit({ cid: input.cid, gesUrl: input.gesUrl, signal });
    out.initOk = init.ok;
    if (!init.ok) out.initError = clip(init.stderr || init.error, 400);
  }
  const status = await gesStatus({ timeoutMs: 15000, signal });
  out.statusOk = status.ok;
  out.status = status.statusText;
  return out;
}

// ── tool registration ──────────────────────────────────────────────────────

/**
 * Register the tool surface for the single `baoandfir` preset.
 *
 * History: this used to receive `mode: 'pro' | 'lite'` and branch on it in ~30
 * places, because the two presets exposed genuinely different machinery (legacy
 * triage/checkpoint vs. the Lite runtime with automatic action registration,
 * provenance recording and CP4 recovery).
 *
 * With ONE preset there is no mode to branch on. Rather than delete half the
 * options, the richer runtime is kept and the weaker paths are retired:
 *
 *   - `createLiteRuntime` (automatic action registration, provenance recording,
 *     CP4 checkpoint/recovery, evidence-scope gates) is ALWAYS on. It is what
 *     makes "I analysed the image with a shell" turn into a citable answer —
 *     the single most valuable fix of the whole review.
 *   - The legacy triage/checkpoint pair is gone from this path.
 *   - `MAX_TEXT` follows the MODEL, not a mode: a local model gets a tighter
 *     clip, an online one the fuller 4000.
 *
 * `modelClass` is therefore the only thing that varies, and it only moves text
 * budgets — never which code runs.
 */
export function registerTools(ctx, { modelClass = 'unknown', budget = null, liteOptions = {} } = {}) {
  const textBudget = budget || { output: modelClass === 'online' ? 4000 : 1600 };
  // Downstream helpers (report/check/submission/writeup/auto-evolve) still take a
  // `mode` string for their own branching. There is only one runtime now, and it
  // is the Lite-semantics one, so they are always told 'lite'.
  const RUNTIME_MODE = 'lite';
  // The per-step execution-state injection must follow the SAME model class as
  // the tool-output cap. It used to be a hardcoded 7000 chars regardless of the
  // model, so a `local` model read 4.4x more scaffolding than evidence.
  const flowOptions = { ...(liteOptions.flowOptions || {}), modelClass, stateBudget: textBudget.state };
  const lite = createLiteRuntime(ctx, {
    workspaceOf,
    ...liteOptions,
    flowOptions,
  });
  // Tool surface follows the model class: a local model gets the core spine
  // only (28.9k chars of schema is a real share of a small context); online and
  // unknown keep all 27. Tools are never deleted — skipped ones stay in
  // `registrations` and are mounted if the live model turns out to be online.
  // DFIR_FULL_TOOLSET=1 forces the full surface.
  const CORE_TOOL_NAMES = new Set([
    'dfir_open', 'dfir_search', 'dfir_triage', 'dfir_answer', 'dfir_verify',
    'dfir_check', 'dfir_report', 'dfir_checkpoint', 'dfir_note',
  ]);
  let toolsetFull = process.env.DFIR_FULL_TOOLSET === '1' || modelClass !== 'local';
  const registrations = new Map();
  const register = (definition) => {
    const entry = { definition, dispose: null };
    registrations.set(definition.name, entry);
    if (toolsetFull || CORE_TOOL_NAMES.has(definition.name)) entry.dispose = lite.register(definition);
    return () => {
      const current = registrations.get(definition.name);
      if (current?.dispose) {
        current.dispose();
        current.dispose = null;
      }
    };
  };
  const resolveCaseDir = (base, requested) => lite.resolveCase(base, requested);
  const initTriage = initLiteTriage;
  const nextTriage = nextLiteTriage;
  const checkpointApi = cp4;
  const refTools = new Set(['dfir_search', 'dfir_pcap', 'dfir_memory', 'dfir_sqlite', 'dfir_media', 'dfir_mount', 'dfir_emulate', 'dfir_app', 'dfir_timeline']);
  const defineTool = spec => {
    const parameters = { ...spec.parameters };
    let output = spec.output;
    if (refTools.has(spec.name)) parameters.evidenceRefs = { type: 'array', items: { type: 'string' }, description: '当前操作已登记 ev-N' };
    if(spec.name==='dfir_open'){
      parameters.expectedQuestionIds={type:'array',items:{type:'string'},description:'用户选择范围的完整真实题号，含明确跳过的题；不得使用 Q0 替代'};
      parameters.questionSource={type:'string',description:'题单路径与所选板块'};
      Object.assign(parameters.questions.items.properties,{role:{type:'string',enum:['task','intake']},excluded:{type:'boolean'},excludeReason:{type:'string'}});
    }
    if(spec.name==='dfir_report'){
      output={...output,schema:{...output.schema,properties:{...output.schema.properties,coverage:{type:'object',additionalProperties:true}}},render:(_a,v)=>[{type:'text',text:`报告已生成：${v.path}\n${v.coverage?.intakeComplete ? `真实题目：登记 ${v.coverage.registered}/${v.coverage.expected}，用户排除 ${v.coverage.excluded.length}，正式回答 ${v.coverage.answered}/${v.coverage.required}，阻塞 ${v.coverage.blocked.length}，未答 ${v.coverage.pending.length}`:'正式题单尚未完整登记；占位题不计任务完成，请 scope questions 补录/迁移。'}\n任务完成：${v.coverage?.complete?'是':'否'}；${v.bytes} bytes`}]};
    }
    if(spec.name==='dfir_emulate')output={...output,schema:{...output.schema,properties:{...output.schema.properties,ready:{type:'boolean'}}}};
    if (spec.name === 'dfir_checkpoint') {
      parameters.action = { type: 'string', enum: ['plan','save','list','load','search','resume','status'] };
      parameters.epoch = { type: 'number', description: '恢复当前压缩代次，省略时读取当前值' };
      output = { ...output, schema: { ...output.schema, properties: { ...output.schema.properties, recovery: { type: 'object', additionalProperties: true } } } };
    }
    if (spec.name === 'dfir_triage') {
      parameters.action = { type: 'string', enum: ['init','list','update','next','plan','finish','key','status','reconcile','route-review','reopen'] };
      for (const key of ['nodeId','toolName','methodFamily','target','successCondition','reason','outcome','artifactPath','locator','actionId','keyStatus','evidenceRef','resourceId','resourceStatus','unblockCondition']) parameters[key] = { type: 'string' };
      parameters.outcome = { type:'string', enum:['observed','evidence','hypothesis_excluded','no_gain','error','in_flight','cancelled'], description:'observed=已留原始结果待归纳，不能当成 verified；evidence 须实际执行及定位依据。' };
      parameters.keyStatus = {type:'string',enum:['found','verified','decrypted']};
      parameters.resourceStatus = {type:'string',enum:['settled','cancelled','in-flight']};
      parameters.route={type:'string',enum:['static','emulate','decrypt','verify','ocr','network']};
      parameters.target.description='具体输入的绝对路径，或本题已登记的 ev-N；不得写自然语言描述。';
      parameters.elapsedMs = { type: 'number' };
      parameters.nodeComplete={type:'boolean',description:'共享前置执行成功后，finish outcome=evidence + artifactPath/locator + nodeComplete=true 解锁依赖；真实问题仍用 answer'};
      parameters.nodes = { type: 'array', items: { type: 'object', additionalProperties: true } };
      const originalOutput = output;
      output = { ...output, schema: { ...output.schema, properties: { ...output.schema.properties, flow: { type: 'object', additionalProperties: true } } }, render: (args, v) => v.flow ? [{ type:'text', text: JSON.stringify(v).slice(0,14000) }] : originalOutput.render(args,v) };
    }
    const description=spec.name==='dfir_triage'?'Lite 执行图：next questionId选择题组，后续直接调用工具自动登记；显式动作仍支持。plan带reason修改，finish标注证据，route-review依真实预检决定动态路线；旧预算仅诊断。':spec.name==='dfir_emulate'?'BootMagix：先 source prepare emulation，再 preflight 检查真实 master/VMware/网络；运行时线索不要求静态解密成功。create/stop/convert传confirm=true，沿用用户已授权的本案动作；产物仅落本案派生目录。':spec.description;
    return defineToolBase({ ...spec, description,parameters, output });
  };
  // Delivery shape is chosen per conversation by the agent. Keep the report
  // tag as "auto"; no preset/config gate decides writeup or submission.
  const workMode = 'auto';
  // Keep the cap per registration: Pro and Lite presets can be active in the
  // same DSH process, so a module-level mutable cap would race between them.
  // Text clip follows the MODEL, not a mode: a local model needs a tighter clip.
  let MAX_TEXT = Math.max(600, Number(textBudget.output) || 1600);
  const clip = (text, max = MAX_TEXT) => {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, max)}…` : s;
  };
  register(
    defineTool({
      name: 'dfir_open',
      description:
        '开立取证案件：建立 case 目录、对检材流式计算 SHA-256、登记问题清单，并可选绑定已打开的火眼案件。' +
        '开案后所有答案与笔记都写在该目录。检材只读，不写回。',
      parameters: {
        caseName: { type: 'string', required: true, description: '案件/赛事名称，例如“2026 美亚杯个人赛”' },
        scenario: {
          type: 'string',
          enum: ['competition', 'ir'],
          description: '场景：competition（比赛，默认）或 ir（真实应急响应）',
        },
        timezone: { type: 'string', description: '检材时区，默认 Asia/Shanghai' },
        caseDir: { type: 'string', description: '可选：相对工作区的案件目录；默认 cases/<名称>-<时间>' },
        evidence: {
          type: 'array',
          required: true,
          description: '检材列表（文件或已挂载目录）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true, description: '检材路径（相对工作区或绝对路径）' },
              kind: {
                type: 'string',
                description: '可选类型：computer/mobile/server/app/memory/disk/pcap/registry/database/file/directory；默认按扩展名推断',
              },
              sha256: {
                type: 'string',
                description:
                  '可选：委托方/主办方给出的 SHA-256（64 位十六进制，如哈希清单里的值）。' +
                  '给了就不再本机重算——大镜像重算要几分钟且不增加证据价值；case.json 会标 sha256Source=provided。' +
                  '没给才现算，标 computed。',
              },
            },
          },
        },
        questions: {
          type: 'array',
          description: '题目/待回答的问题清单',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: '题号，如 Q1' },
              text: { type: 'string', required: true, description: '问题原文' },
              topic: { type: 'string', description: '题组主题，如 system/remote/spreadsheet' },
              evidenceRefs: { type: 'array', items: { type: 'string' }, description: '本题限定 ev-N，关联题可多个' },
              dependsOn: { type: 'array', items: { type: 'string' }, description: '依赖的前置题号' },
            },
          },
        },
        goldeneyes: {
          type: 'object',
          additionalProperties: false,
          description: '可选：绑定本地火眼案件（三者至少给一个）',
          properties: {
            caseNumber: { type: 'string', description: '火眼案件编号' },
            cid: { type: 'string', description: '平台/调试用 cid' },
            gesUrl: { type: 'string', description: 'GES 服务地址；与 cid 一起使用' },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            caseDir: { type: 'string', required: true },
            caseId: { type: 'string', required: true },
            questionCount: { type: 'number', required: true },
            evidence: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  path: { type: 'string', required: true },
                  kind: { type: 'string', required: true },
                  sha256: { type: 'string' },
                  sha256Source: { type: 'string' },
                  size: { type: 'number' },
                  fileCount: { type: 'number' },
                  scanTruncated: { type: 'boolean' },
                },
              },
            },
            goldeneyes: {
              oneOf: [
                { type: 'object', additionalProperties: true },
                { type: 'null' },
              ],
            },
            triage: { type: 'object', additionalProperties: true },
            wsl: {
              oneOf: [
                { type: 'object', additionalProperties: true },
                { type: 'null' },
              ],
            },
            warnings: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => {
          const rows = value.evidence
            .map((e) => `  ${e.id} ${e.kind} ${e.sha256 ? e.sha256.slice(0, 16) + '…' : '(目录)'} ${e.path}`)
            .join('\n');
          const ges = value.goldeneyes && value.goldeneyes.available
            ? `火眼：已绑定 ${value.goldeneyes.caseNumber ?? value.goldeneyes.cid ?? ''}（status ${value.goldeneyes.statusOk ? 'OK' : 'FAIL'}）`
            : value.goldeneyes
              ? `火眼：未绑定（${clip(value.goldeneyes.error, 200)}）`
              : '火眼：未绑定';
          // Scale-aware gate. The old text demanded a team for ANY case with ≥2
          // questions, which contradicted `baoandfir:protocol`'s S-tier rule
          // (Q ≤ 3 and one evidence domain → work alone). Two statements of the
          // same gate must not disagree, so this one defers to the protocol's
          // thresholds and only points at the tool names.
          const q = Number(value.questionCount || 0);
          const domains = new Set((value.evidence || []).map((e) => e.kind || 'file')).size;
          const tier = q <= 3 && domains <= 1 ? 'S' : (q <= 9 && domains <= 3 ? 'M' : 'L');
          const gate = tier === 'S'
            ? '\n分队判定：S 档（Q ≤ 3 且证据域 ≤ 1）——单 agent 直接做，不要 team_task_create / subagent。'
            : `\n分队判定：${tier} 档（Q=${q}, 证据域=${domains}）——先 team_task_create 建 section 工单，再派 ${tier === 'L' ? '3–5 个 worker + 1 个 Checker' : '2–3 个 worker'}；没有 worker 不进题目分析。`;
          const triage = value.triage
            ? `\nTRIAGE：${value.triage.total ?? 0} 题，low=${value.triage.byCost?.low ?? 0} / medium=${
                value.triage.byCost?.medium ?? 0
              } / high=${value.triage.byCost?.high ?? 0}；先做 low，再用 dfir_triage action=next。`
            : '';
          const warn = value.warnings && value.warnings.length ? `\n注意：${value.warnings.join('；')}` : '';
          const wslLine = value.wsl && value.wsl.missing && value.wsl.missing.length
            ? `\nWSL 不可见（工具面读不到检材）：${value.wsl.missing.join('、')}\n`
              + `先执行：${value.wsl.hint}\n（不修这一步，dfir_mount / tshark / TSK 全部会失败）`
            : '';
          return [{ type: 'text', text: `案件 ${value.caseId} 已开立：${value.caseDir}\n${rows}\n${ges}${gate}${triage}${wslLine}${warn}` }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const warnings = [];
        let goldeneyes = null;
        if (args.goldeneyes) {
          goldeneyes = await attachGoldeneyes(args.goldeneyes, exec.signal);
          if (!goldeneyes.available) warnings.push('火眼不可用，案件仍已建立；稍后可用 dfir_check 复查');
          else if (goldeneyes.statusOk === false) warnings.push('火眼已安装但 ges status 失败：先确认火眼已打开案件');
        }
        const caseObj = await createCase({
          baseDir: base,
          caseName: args.caseName,
          scenario: args.scenario ?? 'competition',
          timezone: args.timezone ?? 'Asia/Shanghai',
          caseDir: args.caseDir,
          evidence: args.evidence,
          questions: args.questions ?? [],
          goldeneyes,
          signal: exec.signal,
        });
        // team_task_create 的 write_scopes 只接受工作区相对 POSIX 路径，而 dfir_* 工具接受
        // 任意绝对路径。案卷落到工作区外时，派工就会集体失败（2026-11-22 实战：6 条全拒）。
        // 这里在开案当场提示，让调用方要么改到工作区内，要么事先知道要写相对路径。
        const rel = relative(base, caseObj.caseDir);
        if (caseObj.caseDir !== base && (rel.startsWith('..') || isAbsolute(rel))) {
          warnings.push(
            `案件目录在工作区外（${caseObj.caseDir}）。dfir_* 工具可用绝对路径，` +
              `但 team_task_create 的 write_scopes 只收工作区相对 POSIX 路径；派工前请把写范围写成相对路径，` +
              `或把 caseDir 改到工作区内（如 cases/<名称>）`,
          );
        }
        const supplied = caseObj.evidence.filter((e) => e.sha256Source === 'provided');
        if (supplied.length) {
          warnings.push(
            `${supplied.length} 件检材的 SHA-256 由委托方提供、本机未重算（sha256Source=provided）：` +
              `${supplied.map((e) => e.id).join('/')}。需要自证时对单件重算并与 case.json 比对`,
          );
        }
        let triage = null;
        try {
          triage = await initTriage(caseObj.caseDir, caseObj);
        } catch (error) {
          warnings.push(`triage 初始化失败：${String(error?.message ?? error)}`);
        }
        // F0（2026-11-22 实战）：盘符在 WSL 启动后才挂上时 drvfs 不会补挂，
        // 六路 worker 各撞一遍。开案当场探测并把恢复命令写进结果与 warnings。
        let wsl = null;
        try {
          wsl = await wslEvidenceVisibility(caseObj.evidence.map((e) => e.path));
        } catch {
          wsl = null;
        }
        if (wsl && wsl.missing && wsl.missing.length) {
          warnings.push(`检材在 WSL 内不可见：${wsl.missing.join('、')}；先执行：${wsl.hint}`);
        }
        return {
          caseDir: caseObj.caseDir,
          caseId: caseObj.caseId,
          questionCount: caseObj.questions.length,
          evidence: caseObj.evidence.map((e) => {
            const out = { id: e.id, path: e.path, kind: e.kind, size: e.size };
            if (e.sha256) out.sha256 = e.sha256;
            if (e.sha256Source) out.sha256Source = e.sha256Source;
            if (typeof e.fileCount === 'number') out.fileCount = e.fileCount;
            if (e.scanTruncated) out.scanTruncated = true;
            return out;
          }),
          goldeneyes,
          triage,
          wsl,
          warnings,
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_answer',
      description:
        '记录一道题的答案与依据（basis 必填）。同题号重复调用保留历史并以最后一次为准；' +
        'blocked 必须写 unblockCondition。evidenceRefs 只收 ev-N；Goldeneyes:// 引用请写进 basis。',
      parameters: {
        questionId: { type: 'string', required: true, description: '题号，如 Q12' },
        answer: { type: 'string', required: true, description: '答案文本' },
        basis: {
          type: 'string',
          required: true,
          description: '可复核依据：文件/键值/偏移/命令与关键输出片段；没有依据就写 blocked 原因',
        },
        evidenceRefs: {
          type: 'array',
          description: '证据引用：只放已登记的 ev-N；Goldeneyes:// 等溯源引用会自动迁到 basis',
          items: { type: 'string' },
        },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: '置信度，默认 medium' },
        answerFormat: {
          type: 'string',
          description: '平台逐字格式：short/single/multiple 的选项原文、大小写、分隔符、时间格式；从 get_question 的 answer_format 抄',
        },
        submitValue: {
          type: 'string',
          description: '将提交给平台的逐字字符串；与 answer 可不同（如哈希全大写），但必须精确',
        },
        status: {
          type: 'string',
          enum: ['answered', 'partial', 'blocked', 'not_determinable'],
          description: '默认 answered；拿不到证据用 blocked；证据面无法判定用 not_determinable',
        },
        method: { type: 'string', description: '可选：取证方法，如 ges/wsl-mount/sqlcipher/vol/tshark/bootmagix' },
        actor: { type: 'string', description: '可选：谁写的（lead/worker-section/checker/challenger）' },
        section: { type: 'string', description: '可选：板块，如 server/mobile/pcap' },
        inference: { type: 'boolean', description: '是否由格式/邻近题推断（true 时 high 会降 medium）' },
        unblockCondition: { type: 'string', description: 'status=blocked 时必填：什么证据/操作能解锁' },
        supersedes: { type: 'string', description: '可选：为什么覆盖上一版' },
        cluster: {
          type: 'string',
          description: '可选：这道题的取数面（产物路径/inode/容器名，如 dididi.saz、inode:256）。同簇的题可连答，不必重新取证',
        },
        caseDir: { type: 'string', description: '可选：案件目录；默认最近一次开立的案件' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            questionId: { type: 'string', required: true },
            status: { type: 'string', required: true },
            answered: { type: 'number', required: true },
            total: { type: 'number', required: true },
            missing: { type: 'array', items: { type: 'string' } },
            replaced: { type: 'boolean' },
            previousAnswer: { type: 'string' },
            claim: { type: 'object', additionalProperties: true },
            warnings: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, v) => {
          const lines = [`${v.questionId} → ${v.status}（进度 ${v.answered}/${v.total}）`];
          if (v.replaced) lines.push(`已覆盖上一版答案${v.previousAnswer ? `：${clip(v.previousAnswer, 120)}` : ''}`);
          if (v.warnings?.length) lines.push(...v.warnings.map((w) => `注意：${w}`));
          if (v.missing.length) lines.push(`未答：${v.missing.slice(0, 8).join(', ')}`);
          return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const caseObj = await readCase(caseDir);
        // Question list: an answer to a question the case does not have is not
        // an answer. An empty list used to mean "anything goes", which let a
        // mistyped id silently create a free-floating answer.
        const warnings = [];
        const known = new Set((caseObj.questions ?? []).map((q) => q.id));
        if (!known.has(args.questionId)) {
          // An empty list is a bookkeeping gap, not a wrong answer: rejecting the
          // call silently throws away the only scoreable output of the turn.
          // Register the id and warn. When a list DOES exist an unknown id is
          // most likely a typo, so the strict error stays (that was the original
          // bug: a mistyped id used to become a free-floating answer).
          if (known.size) {
            throw new Error(
              `${args.questionId} 不在本案问题清单中。先核对题号，或用 dfir_note questions=[...] 补登记；已登记：${[...known].slice(0, 12).join(', ')}`,
            );
          }
          caseObj.questions = [
            ...(caseObj.questions ?? []),
            { id: args.questionId, text: '', topic: String(args.section ?? ''), autoRegistered: true },
          ];
          await writeJson(join(caseDir, 'case.json'), caseObj);
          warnings.push(`本案未导入题单：已自动登记题号 ${args.questionId}（建议开案时用 dfir_open questions 导入）`);
        }
        let basis = String(args.basis ?? '');
        const refs = [];
        for (const ref of Array.isArray(args.evidenceRefs) ? args.evidenceRefs : []) {
          const s = String(ref ?? '').trim();
          if (!s) continue;
          if (/^ev-\d+$/i.test(s)) refs.push(s);
          else {
            basis += `${basis ? '\n' : ''}引用：${s}`;
            warnings.push(`evidenceRefs 只收 ev-N；已把 ${s} 迁到 basis`);
          }
        }
        if ((args.status === 'blocked' || args.status === 'not_determinable') && !String(args.unblockCondition ?? '').trim()) {
          throw new Error('status=blocked/not_determinable 必须提供 unblockCondition（什么证据/操作能解锁）');
        }
        // Two different questions, and the old code only asked the weaker one:
        // "does the wording look evidentiary?" (evaluateClaim) versus "is there a
        // recorded tool run this answer can cite?" (evaluateProvenance). Only the
        // second can be audited, so it is the gate; the first stays a hint.
        const claimEval = evaluateClaim({
          status: args.status ?? 'answered',
          basis,
          evidenceRefs: refs,
        });
        const question = (caseObj.questions ?? []).find((q) => q.id === args.questionId);
        const provEval = evaluateProvenance({
          status: args.status ?? 'answered',
          basis,
          evidenceRefs: refs,
          evidence: caseObj.evidence ?? [],
          observations: await readObservations(caseDir),
          questionText: String(question?.text ?? question?.question ?? ''),
        });
        if (!provEval.ok) {
          throw new Error(
            `证据溯源门禁：${provEval.reason}。答案必须引用一次真实工具运行留下的锚点` +
              `（摘要前 8/12/16 位、artifact 路径、观测到的路径/表/键/行号/偏移），` +
              `先 dfir_source query、dfir_tools run 或 dfir_mount 读检材，再引用其产物；` +
              `拿不到就 status=blocked + unblockCondition。措辞合理不等于有证据。` +
              (provEval.weak.length ? ` 未观测的检材：${provEval.weak.join(', ')}` : ''),
          );
        }
        // A passing-but-unattributed run is recorded so the report and the next
        // turn can ask for the missing ev-N link. Silence here would make the
        // relaxation invisible and the same gap would just move into the report.
        if (provEval.ok && provEval.weakUnattributed) {
          warnings.push(
            '证据已引用但未能归属到具体检材（本次运行未记录 evidenceRef）：' +
              '答案已入账，建议下次把检材的绝对路径直接写进命令或显式传 evidenceRefs，' +
              '报告里也要说明这条证据来自哪一份检材。',
          );
        }
        if (claimEval.ok === false && provEval.ok) {
          warnings.push(`basis 表述偏弱（${claimEval.reason}），但已有可溯源锚点`);
        }
        if (String(basis).trim().length < 24) {
          warnings.push('basis 偏短：最好包含文件/键/偏移/命令与输出片段');
        }
        // Answer-shape check (OPT-12): the question already carries 【答案格式：…】
        // and nothing consumed it, so answers lost attempts on unit/case/width
        // mismatches unrelated to whether the forensics was right. Advisory only —
        // it never blocks, and stays silent when the hint is free text.
        const shapeCheck = checkAnswerShape({
          answer: args.answer,
          answerFormat: args.answerFormat ?? '',
          submitValue: args.submitValue ?? '',
        });
        for (const note of shapeCheck.notes) warnings.push(note);
        let confidence = args.confidence ?? 'medium';
        if (args.inference && confidence === 'high') {
          confidence = 'medium';
          warnings.push('inference=true 时 high 已降为 medium');
        }
        const history = await readAnswerHistory(caseDir);
        const previous = [...history].reverse().find((a) => a.questionId === args.questionId);
        await appendAnswer(caseDir, {
          questionId: args.questionId,
          answer: args.answer,
          basis,
          evidenceRefs: refs,
          confidence,
          status: args.status ?? 'answered',
          answerFormat: args.answerFormat ?? '',
          submitValue: args.submitValue ?? '',
          method: args.method ?? '',
          actor: args.actor ?? 'agent',
          section: args.section ?? '',
          inference: Boolean(args.inference),
          unblockCondition: args.unblockCondition ?? '',
          supersedes: args.supersedes ?? '',
          cluster: String(args.cluster ?? ''),
        });
        const answers = await readAnswers(caseDir);
        const missing = (caseObj.questions ?? [])
          .filter((q) => !answers.has(q.id))
          .map((q) => q.id);
        const claim = await appendClaim(caseDir, {
          questionId: args.questionId,
          answer: args.answer,
          basis,
          evidenceRefs: refs,
          status: args.status ?? 'answered',
          confidence,
          inference: Boolean(args.inference),
          gate: claimEval,
          provenance: provEval,
        });
        try {
          const triageStatus = args.status === 'blocked' || args.status === 'not_determinable' ? 'blocked' : 'done';
          await markTriage(caseDir, args.questionId, triageStatus, String(args.basis ?? '').slice(0, 200));
        } catch {
          // Triage is advisory; an answer must never be lost because the queue file is missing.
        }
        return {
          questionId: args.questionId,
          status: args.status ?? 'answered',
          answered: questionCoverage(caseObj, answers).answered,
          total: questionCoverage(caseObj, answers).required,
          missing: questionCoverage(caseObj, answers).pending,
          replaced: Boolean(previous),
          claim,
          ...(previous ? { previousAnswer: String(previous.answer ?? '') } : {}),
          ...(warnings.length ? { warnings } : {}),
        };
      },
    }),
  );

  // `dfir_answer` succeeded. Mirror the answered question id into the flow state
  // so the per-step injection can compute "which questions can I bank right
  // now" SYNCHRONOUSLY. The prompt-context callback cannot await (DSH resolves
  // `text(context)` without awaiting), so it must not read the ledger from disk
  // at inject time; this is the write side of that contract.
  //
  // Owner: whoever writes the answer (a worker included via its own flow), not
  // just the lead. Best-effort on purpose: a missing flow only means the
  // injection shows no candidates, and must never turn a recorded answer into a
  // failed call.
  try {
    const flow = lite.entryOf(exec)?.flow;
    if (flow) {
      flow.state.answeredIds = [...new Set([...(flow.state.answeredIds || []), args.questionId])];
      // Remember which取数面 this answer came from, so the next steps can say
      // "Q5/Q6/Q7 与已答的 Q4 同源，可连答" instead of re-deriving the container.
      // Measured 2026-11-30: one .saz answered 4 questions in minutes once it was
      // open, but nothing told the runtime those four shared a source, so every
      // question re-visited the decision.
      if (args.cluster) (flow.state.clusters ||= {})[args.questionId] = String(args.cluster).slice(0, 120);
      // Banking an answer restarts the "no answers for N steps" clock that the
      // handoff skill turns into a new-conversation suggestion.
      flow.state.stepsSinceAnswer = 0;
      flow.state.lastAnswerAt = new Date().toISOString();
    }
  } catch { /* degrade to "no candidates"; never break an answer */ }

  register(
    defineTool({
      name: 'dfir_triage',
      description:
        'Lite 成本分级题队列：init 从 case 问题初始化；next 返回下一道低成本题；update 修正 cost/route/status。' +
        '默认先做 low/medium；high（OCR/图片、内存、仿真、加密爆破、多检材关联）必须先 defer 或由用户明确同意。',
      parameters: {
        action: { type: 'string', enum: ['init', 'list', 'update', 'next'], description: '默认 next' },
        caseDir: { type: 'string' },
        questionId: { type: 'string', description: 'update 必填' },
        cost: { type: 'string', enum: COST_LEVELS },
        route: { type: 'string', enum: ROUTE_KINDS },
        status: { type: 'string', enum: TRIAGE_STATUSES },
        note: { type: 'string' },
        horizon: { type: 'number', description: '预计剩余步数/工具调用数' },
        confidence: { type: 'number', description: '当前证据置信度 0..1' },
        attempts: { type: 'number', description: '同一路径失败次数' },
        contextLoad: { type: 'number', description: '预计上下文占用 0..1' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: '依赖的题号/证据' },
        includeHigh: { type: 'boolean', description: 'next 时是否允许返回 high（默认 false）' },
        includeDeferred: { type: 'boolean', description: 'next 时是否允许返回 deferred（默认 false）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            item: { type: 'object', additionalProperties: true },
            items: { type: 'array', items: { type: 'object', additionalProperties: true } },
            summary: { type: 'object', additionalProperties: true },
            next: { type: 'object', additionalProperties: true },
            done: { type: 'boolean' },
            reason: { type: 'string' },
            askUser: { type: 'boolean' },
            high: { type: 'array', items: { type: 'string' } },
            deferred: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, v) => {
          const s = v.summary ?? {};
          const counts = `triage ${s.total ?? 0} 题：pending=${s.byStatus?.pending ?? 0} / deferred=${
            s.byStatus?.deferred ?? 0
          } / done=${s.byStatus?.done ?? 0} / blocked=${s.byStatus?.blocked ?? 0}；low=${s.byCost?.low ?? 0} / medium=${
            s.byCost?.medium ?? 0
          } / high=${s.byCost?.high ?? 0}；avgTDI=${s.avgTdi ?? 0} / highTDI=${s.highTdi ?? 0}`;
          if (v.action === 'next') {
            if (v.next) return [{ type: 'text', text: `${counts}\n下一题：${v.next.questionId} [${v.next.cost}/${v.next.route}/${v.next.status}] TDI=${v.next.tdi} ${v.next.text ?? ''}` }];
            const ask = v.askUser ? `\n只剩高成本/延迟项：${[...(v.high ?? []), ...(v.deferred ?? [])].join(', ')}；先问用户是否继续。` : '';
            return [{ type: 'text', text: `${counts}\n${v.reason || '没有就绪项'}。` }];
          }
          const rows = (v.items ?? []).slice(0, 20).map((x) => `${x.questionId}\t${x.cost}\t${x.route}\t${x.status}\tTDI=${x.tdi ?? ''}\t${x.text ?? ''}`);
          return [{ type: 'text', text: `${counts}${rows.length ? `\n${rows.join('\n')}` : ''}` }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const action = args.action ?? 'next';
        if (action === 'init') {
          const caseObj = await readCase(caseDir);
          const triage = await initTriage(caseDir, caseObj);
          return { action, items: triage.items, summary: triage };
        }
        if (action === 'list') {
          const state = (await readTriage(caseDir)) ?? { items: [] };
          return { action, items: state.items, summary: summarizeTriage(state) };
        }
        if (action === 'update') {
          if (!args.questionId) throw new Error('dfir_triage update requires questionId');
          const r = await updateTriage(caseDir, args);
          return { action, item: r.item, summary: r.summary };
        }
        const n = await nextTriage(caseDir, { includeHigh: args.includeHigh ?? true, includeDeferred: Boolean(args.includeDeferred) });
        return { action: 'next', ...n };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_checkpoint',
      description: '案件外部记忆。Lite v4: plan 提前分组；save 保存；search 按题号/ev-N/标签/实体检索；list/load 恢复摘要不回滚答案。跨阶段前保存；分组收口自动保存。resume 是压缩后的强制恢复入口；锚点缺失或损坏时按提示加 confirmReanchor=true 重建锚点（记审计行）。',
      parameters: {
        action: { type: 'string', enum: ['plan', 'save', 'list', 'load', 'search'] }, caseDir: { type: 'string' },
        label: { type: 'string' }, summary: { type: 'string' }, checkpoint: { type: 'string' }, groupId: { type: 'string' },
        query: { type: 'string' }, questionId: { type: 'string' }, evidenceRef: { type: 'string' },
        confirmReanchor: { type: 'boolean', description: 'resume 时锚点缺失/损坏，确认按磁盘现状重建锚点（记 recovery-reanchor 审计行）；不传则失败关闭' },
        tags: { type: 'array', items: { type: 'string' } }, entities: { type: 'array', items: { type: 'string' } },
        groups: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
          id: { type: 'string', required: true }, title: { type: 'string' }, questionIds: { type: 'array', items: { type: 'string' }, required: true },
          evidenceRefs: { type: 'array', items: { type: 'string' } }, tags: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } },
        } } },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        action: { type: 'string', required: true }, checkpoint: { type: 'object', additionalProperties: true },
        checkpoints: { type: 'array', items: { type: 'object', additionalProperties: true } },
        loaded: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
        plan: { type: 'object', additionalProperties: true }, matches: { type: 'array', items: { type: 'object', additionalProperties: true } },
      } }, render: (_args, v) => [{ type: 'text', text: JSON.stringify(v, null, 2).slice(0, MAX_TEXT >= 4000 ? 14000 : 4000) }] },
      async execute(args, exec) {
        const caseDir = await resolveCaseDir(workspaceOf(ctx, exec), args.caseDir), action = args.action || 'save';
                if (action === 'plan') return { action, plan: await cp4.planCheckpoints(caseDir, { groups: args.groups }) };
        if (action === 'search') return { action, matches: await cp4.searchCheckpoints(caseDir, args) };
        if (action === 'list') return { action, checkpoints: await checkpointApi.listCheckpoints(caseDir) };
        if (action === 'load') return { action, loaded: await checkpointApi.loadCheckpoint(caseDir, args.checkpoint) };
        return { action: 'save', checkpoint: await checkpointApi.saveCheckpoint(caseDir, args) };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_media',
      description:
        'Lite 图片/OCR 队列：index 只读索引图片；plan 估算成本并提示是否先问用户；ocr 单次最多 20 张、结果写 artifacts/ocr。' +
        '索引会嗅探文件头，因此改名的图片（.xlsx/.docx 其实是 PNG）也能找到并标出真实类型；ocr 对这类文件先按真实扩展名暂存副本再识别。' +
        '先过滤文件名/已有 OCR，再抽样；>20 张先问用户，不要逐张 read_image 硬啃。',
      parameters: {
        action: { type: 'string', enum: ['index', 'plan', 'ocr'], description: '默认 plan' },
        path: { type: 'string', required: true, description: '图片目录或文件路径' },
        caseDir: { type: 'string', description: '可选：案件目录；OCR 输出写这里' },
        limit: { type: 'number', description: 'OCR 本次张数，默认 10，最大 20' },
        threshold: { type: 'number', description: 'plan 的询问阈值，默认 20' },
        lang: { type: 'string', description: 'tesseract 语言，默认 chi_sim+eng' },
        autoInstall: { type: 'boolean', description: 'OCR 依赖缺失时用 WSL root 安装 tesseract（显式授权；默认关闭，安装需要网络与 root）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            root: { type: 'string' },
            total: { type: 'number' },
            bytes: { type: 'number' },
            truncated: { type: 'boolean' },
            sample: { type: 'array', items: { type: 'object', additionalProperties: true } },
            disguised: { type: 'number' },
            disguiseSample: { type: 'array', items: { type: 'object', additionalProperties: true } },
            probes: { type: 'number' },
            probeTruncated: { type: 'boolean' },
            plan: { type: 'object', additionalProperties: true },
            ok: { type: 'boolean' },
            error: { type: 'string' },
            packed: { type: 'number' },
            picked: { type: 'number' },
            remaining: { type: 'number' },
            results: { type: 'array', items: { type: 'object', additionalProperties: true } },
            outDir: { type: 'string' },
            approvalRequired: { type: 'boolean' },
            engine: { type: 'string' },
            autoInstalled: { type: 'boolean' },
            autoInstallAttempted: { type: 'boolean' },
          },
        },
        render: (_args, v) => {
          if (v.action === 'index') return [{ type: 'text', text: `图片索引：${v.total ?? 0} 张 / ${v.bytes ?? 0} bytes${v.truncated ? '（截断）' : ''}` }];
          if (v.action === 'plan') {
            const p = v.plan ?? {};
            return [{ type: 'text', text: `图片 ${p.images ?? 0} 张，预计 ${p.calls ?? 0} 批；${p.askUser ? '超过阈值，先问用户' : '可分批 OCR'}。${p.note ?? ''}` }];
          }
          if (!v.ok) return [{ type: 'text', text: `OCR 未执行：${v.error ?? '无可用结果'}` }];
          return [{ type: 'text', text: `OCR 完成 ${v.results?.filter((x) => x.ok).length ?? 0}/${v.packed ?? 0} 张；结果：${v.outDir ?? ''}` }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        // `dfir_mount` returns WSL mount points (`/tmp/dsh-mount-*`); the host
        // tools need the UNC spelling to open them (ISSUE-005).
        const target = /^\/(?!case\/|evidence_mounts\/)/.test(String(args.path ?? '')) ? await wslHostPath(String(args.path)) : resolve(base, args.path);
        const action = args.action ?? 'plan';
        const index = await indexMedia(target, { maxFiles: 5000 });
        if (action === 'index') {
          let caseDir = null;
          try { caseDir = await resolveCaseDir(base, args.caseDir); } catch { /* optional */ }
          if (caseDir) {
            const out = join(caseDir, 'artifacts', 'media-index.json');
            await mkdir(join(caseDir, 'artifacts'), { recursive: true });
            await writeFile(out, JSON.stringify(index, null, 2), 'utf8');
          }
          return { action, root: target, total: index.total, bytes: index.bytes, truncated: index.truncated, sample: index.files.slice(0, 20) };
        }
        if (action === 'plan') {
          const plan = planMedia(index, { threshold: args.threshold ?? 20 });
          return { action, root: target, total: index.total, bytes: index.bytes, truncated: index.truncated, sample: index.files.slice(0, 10), plan };
        }
        if (action === 'ocr') {
          if (!args.caseDir) throw new Error('dfir_media ocr 需要 caseDir');
          const caseDir = await resolveCaseDir(base, args.caseDir);
          const limit = Math.max(1, Math.min(20, Number(args.limit) || 10));
          const r = await ocrMedia(target, { lang: args.lang ?? 'chi_sim+eng', limit, caseDir, autoInstall: args.autoInstall === true });
          return { action, root: target, total: index.total, truncated: index.truncated, ...r, packed: r.picked ?? 0 };
        }
        throw new Error(`unknown dfir_media action: ${action}`);
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_note',
      description:
        '记录一条时间线/线索/伪影/假设。时间线必须给 occurredAt（事件发生时间，带时区或 UTC），' +
        'source 写来源文件与行号/偏移。' +
        'Pro 没有单独的题单工具：用 questions=[{id,text}] 补登记题号（只增不改，已有题号跳过）。',
      parameters: {
        kind: {
          type: 'string',
          required: true,
          enum: ['timeline', 'clue', 'artifact', 'hypothesis', 'workorder', 'challenge', 'disposition', 'absence', 'limitation'],
        },
        text: { type: 'string', required: true, description: '一句话描述；workorder/challenge/disposition 可放紧凑 JSON' },
        questions: {
          type: 'array',
          description: '可选：补登记题号清单（Pro 开案时漏导入题单时用）；只追加不存在的题号',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: '题号，如 3699' },
              text: { type: 'string', description: '题面' },
              topic: { type: 'string', description: '板块，如 mobile/server' },
            },
          },
        },
        occurredAt: { type: 'string', description: '事件时间（ISO 8601，带时区），时间线必填' },
        source: { type: 'string', description: '来源：文件 + 行号/偏移 + 命令' },
        evidenceRef: { type: 'string', description: '关联检材 id（ev-N）或溯源引用写进 source' },
        caseDir: { type: 'string', description: '可选：案件目录；默认最近一次开立的案件' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            noteCount: { type: 'number', required: true },
            kind: { type: 'string', required: true },
            questionCount: { type: 'number' },
            questionsAdded: { type: 'number' },
          },
        },
        render: (_args, v) => {
          const extra = v.questionsAdded ? `；补登记 ${v.questionsAdded} 道题（共 ${v.questionCount}）` : '';
          return [{ type: 'text', text: `已记录 ${v.kind}（共 ${v.noteCount} 条笔记）${extra}` }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const out = {};
        if (Array.isArray(args.questions) && args.questions.length) {
          const caseObj = await readCase(caseDir);
          const known = new Set((caseObj.questions ?? []).map((q) => q.id));
          const added = [];
          for (const q of args.questions) {
            const id = String(q?.id ?? '').trim();
            if (!id || known.has(id)) continue;
            known.add(id);
            added.push({ id, text: String(q.text ?? ''), topic: String(q.topic ?? '') });
          }
          if (added.length) {
            caseObj.questions = [...(caseObj.questions ?? []), ...added];
            await writeJson(join(caseDir, 'case.json'), caseObj);
          }
          out.questionCount = caseObj.questions.length;
          out.questionsAdded = added.length;
        }
        await appendNote(caseDir, {
          kind: args.kind,
          text: args.text,
          occurredAt: args.occurredAt,
          source: args.source,
          evidenceRef: args.evidenceRef,
        });
        const notes = await readNotes(caseDir);
        return { noteCount: notes.length, kind: args.kind, ...out };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_check',
      description:
        '自检：未答题、缺依据的答案、失效的证据引用、时间线缺时间、检材路径/哈希漂移；' +
        '同时探测火眼、vol、tshark、MemProcFS 是否可用。每阶段结束调用一次。',
      parameters: {
        caseDir: { type: 'string', description: '可选：案件目录；默认最近一次开立的案件' },
        rehash: { type: 'boolean', description: '是否重算检材哈希（大镜像较慢，默认 false）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            caseId: { type: 'string', required: true },
            counts: { type: 'object', additionalProperties: true, required: true },
            issues: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            next: { type: 'array', items: { type: 'string' } },
            tools: { type: 'object', additionalProperties: true, required: true },
          },
        },
        render: (_args, v) => {
          const lines = [
            `案件 ${v.caseId}：正式回答 ${v.counts.answered}/${v.counts.questions}，阻塞 ${v.counts.blocked ?? 0}，${v.counts.verified ?? 0} 已验证，${v.counts.notes} 条笔记`,
          ];
          if (v.counts.triage) {
            const t = v.counts.triage;
            lines.push(`TRIAGE：low=${t.byCost?.low ?? 0} / medium=${t.byCost?.medium ?? 0} / high=${t.byCost?.high ?? 0}；pending=${t.byStatus?.pending ?? 0} / deferred=${t.byStatus?.deferred ?? 0} / done=${t.byStatus?.done ?? 0} / blocked=${t.byStatus?.blocked ?? 0}`);
          }
          if (v.issues.length === 0) lines.push('自检通过。');
          else {
            lines.push(`发现 ${v.issues.length} 个问题：`);
            for (const i of v.issues.slice(0, 10)) lines.push(`- [${i.code}] ${i.message}`);
          }
          if (v.next.length) lines.push(`下一步：${v.next.join('；')}`);
          const t = v.tools;
          const wsl = t.wsl ?? {};
          const ok = (x) => (x && x.available ? 'OK' : '缺失');
          // Report capabilities with their real backend, not a bare boolean:
          // "vol 缺失" was misleading on a host where only the WSL backend has it,
          // and "tshark 缺失" was wrong whenever Wireshark was installed off-PATH.
          const volBackend = t.volDetail?.backend ? `(${t.volDetail.backend})` : '';
          const wslVol = t.volDetail?.backend === 'wsl' ? `(${t.volDetail.distro ?? 'wsl'})` : '';
          lines.push(
            `工具：火眼 ${t.ges.available ? 'OK' : `缺失(用开源后端${t.ges.openSource?.ready ? '' : '，但不可用'})`} / vol ${t.vol ? `OK${volBackend || wslVol}` : '缺失'} / tshark ${
              t.tshark ? 'OK' : '缺失'
            } / MemProcFS ${t.memprocfs ? 'OK' : '缺失'} / BootMagix ${ok(t.bootmagixCreate ? { available: true } : null)}${
              t.bootmagixCreate ? '' : `(开源链 ${t.emulateOpenSource?.ready ? 'OK' : '缺失'})`
            } / Thunder ${ok(t.thunder ? { available: true } : null)}${t.thunder ? '' : `(开源链 ${t.apkBackend?.available ? 'OK' : '缺失'})`} / SQLCipher ${
              t.sqlcipher ? 'OK' : wsl.sqlcipher?.available ? 'OK(WSL)' : '缺失'
            } / 7-Zip ${ok(t.sevenZip ? { available: true } : null)} / vmrun ${ok(t.vmrun ? { available: true } : null)} / WSL ewfmount ${ok(
              wsl.ewfmount,
            )} / TSK ${ok(wsl.fls)}`,
          );
          // A missing optional capability is a stated gap, not a silent false:
          // name the gate it costs and the first place we looked.
          const gaps = [];
          // A second backend is not "火眼 缺失": name which engine answers ges
          // calls, or the operator reads a working parse layer as a broken host.
          const osGes = t.ges.openSource;
          if (t.gesBackend === 'opensource') {
            lines.push(
              osGes?.ready
                ? `解析层：开源后端（WSL ${osGes.distro || 'wsl'}：TSK fls/icat/mmls/fsstat + libewf + qemu-img）；这是默认后端，ges 调用照常可用`
                : `解析层：开源后端不可用（WSL 缺 ${(osGes?.missing || []).join('/') || 'fls/icat/fsstat/mmls'}）：dfir_source 的 ls/read/grep 会失败`,
            );
          }
          if (!t.memprocfs) gaps.push('MemProcFS 未安装 → 内存镜像走 vol / WSL vol，不用 MemProcFS');
          // BootMagix / 雷电 are commercial, but they are NOT without substitutes:
          // emulation runs on vmrun + WSL qemu-img, and APK analysis runs on
          // aapt2/apksigner/jadx/apktool. Saying "无开源替代" taught the operator
          // that the capability was gone when in fact it was simply answered by
          // the other backend — so name the substitute, and only call it a gap
          // when the substitute is missing too.
          if (!t.bootmagixCreate) {
            const emu = t.emulateOpenSource;
            if (emu?.ready) lines.push(`仿真：开源后端（vmrun + WSL ${emu.distro || 'wsl'} qemu-img）；BootMagix create-vm 未装，dfir_emulate create 走开源链`);
            else gaps.push(`BootMagix 未安装，且开源仿真链也不完整（缺 ${emu?.missing?.join('/') || 'vmrun/qemu-img'}）→ 无法建 VM；静态分析仍可用 dfir_mount + TSK`);
          }
          if (!t.thunder) {
            const apk = t.apkBackend;
            if (apk?.available) {
              const caps = Object.entries(apk.capabilities).filter(([, v]) => v).map(([k]) => k);
              lines.push(`应用分析：开源 APK 后端（${caps.join('/')}）；雷电 APPAnalysis 未装，dfir_app 自动落到该链`);
            } else {
              gaps.push(`雷电 APPAnalysis 未安装，且开源 APK 链也不完整（缺 aapt2/java/jadx）→ APK 元数据无法提取`);
            }
          }
          // SQLCipher has no official Windows CLI; the WSL build under the same
          // catalog works, so a WSL-only host is a routing note, not a gap.
          const wslSqlcipher = t.wsl?.sqlcipher?.available;
          if (!t.sqlcipher && !wslSqlcipher) gaps.push('SQLCipher 未安装（Windows 侧无官方 CLI）→ 加密库无法解密');
          else if (!t.sqlcipher) lines.push('SQLCipher：仅 WSL 侧可用（' + (t.wsl?.sqlcipher?.path || '/usr/bin/sqlcipher') + '）→ 用 dfir_tools run wsl-sqlcipher');
          if (t.toolRoots?.length) lines.push(`工具根（只读豁免）：${t.toolRoots.slice(0, 6).join(' ; ')}`);
          if (gaps.length) lines.push(...gaps.map((g) => `缺口：${g}`));
          return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const report = await inspectCase(caseDir, { rehash: Boolean(args.rehash), mode: RUNTIME_MODE });
        const tools = await probeTools();

        // If the case is bound to GoldenEyes, a dead ges status is actionable.
        try {
          const caseObj = await readCase(caseDir);
          if (caseObj.goldeneyes && caseObj.goldeneyes.available) {
            const status = await gesStatus({ timeoutMs: 8000, signal: exec.signal });
            if (!status.ok) {
              report.issues.push({
                code: 'goldeneyes-not-running',
                message: '本案件绑定了火眼，但 ges status 失败：打开火眼并 ges case open，再继续',
              });
            }
          }
        } catch {
          // missing case.json is already reported by inspectCase
        }

        // Tool gaps become hints, not hard failures. Wording is load-bearing: a
        // bare "not on PATH" reads like a broken install, while the real state is
        // "neither the Windows nor the WSL backend has it".
        // Only a host with NEITHER backend has a missing parse layer. With the
        // open-source backend the ges surface works, so filing "tool-missing"
        // here made dfir_check report a broken install on a working host.
        if (!tools.ges.available && !(tools.ges.openSource && tools.ges.openSource.ready)) {
          report.issues.push({ code: 'tool-missing', message: `解析层不可用（火眼与 WSL 开源后端都不可用）：${tools.ges.reason}` });
        } else if (!tools.ges.available) {
          report.issues.push({
            code: 'backend-opensource',
            message: `解析层使用开源后端（WSL ${tools.ges.openSource.distro || 'wsl'}）；没有火眼分类层，按真实文件系统枚举，partial 必须说明`,
          });
        }
        if (!tools.vol) {
          report.issues.push({
            code: 'tool-missing',
            message: `Volatility 3 不可用（Windows 与 WSL 后端均未找到）：${tools.volDetail?.reason ?? '未探测到'}；装到 WSL 可执行 pip install volatility3`,
          });
        }
        try {
          const triageState = await readTriage(caseDir);
          report.counts.triage = summarizeTriage(triageState);
          report.counts.claims = await claimSummary(caseDir);
          {
            report.issues.push(...triageIssues(triageState));
            const n = await nextTriage(caseDir);
            if (n.next) report.next.push(`Triage 下一题：${n.next.questionId}（${n.next.cost}/${n.next.route} TDI=${n.next.tdi}）`);
            else if (n.askUser) report.next.push(`Triage 只剩高成本/延迟项：${[...(n.high ?? []), ...(n.deferred ?? [])].join(', ')}；先问用户`);
          }
        } catch {
          // Triage/claims are advisory; a missing queue must not stop the self-check.
        }
        return { ...report, tools };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_report',
      description:
        '生成 report.md。Pro：答案表 + 验证列 + blocked/unblock + 时间线 + 附录；Lite：题号/答案/依据/置信度/blocked 原因。',
      parameters: {
        caseDir: { type: 'string', description: '可选：案件目录；默认最近一次开立的案件' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            bytes: { type: 'number', required: true },
            questions: { type: 'number', required: true },
            answered: { type: 'number', required: true },
            verified: { type: 'number' },
            mode: { type: 'string' },
            workMode: { type: 'string' },
            evolution: { type: 'object', additionalProperties: true },
          },
        },
        render: (_args, v) => [
          {
            type: 'text',
            text: `报告已生成：${v.path}（${v.answered}/${v.questions} 题已答，${v.bytes} bytes）${v.evolution?.patternId ? `\n案后 wiki：${v.evolution.patternId}` : ''}`,
          },
        ],
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const [caseObj, answers, notes, verifications, ledgerRows] = await Promise.all([
          readCase(caseDir),
          readAnswers(caseDir),
          readNotes(caseDir),
          readLatestVerifications(caseDir),
          readAnswerHistory(caseDir).catch(() => []),
        ]);
        const markdown = renderReport({ caseObj, answers, notes, verifications, mode: RUNTIME_MODE, ledgerRows });
        const path = join(caseDir, 'report.md');
        await writeFile(path, markdown, 'utf8');
        // Keep case.json's updatedAt honest for humans reading the directory.
        caseObj.reportGeneratedAt = new Date().toISOString();
        await writeJson(join(caseDir, 'case.json'), caseObj);
        const evolution = await captureLiteExperience(caseDir).catch((error) => ({
          skipped: true,
          reason: String(error && error.message ? error.message : error),
        }));
        const vsum = await verificationSummary(caseDir);
        return {
          path,
          bytes: Buffer.byteLength(markdown, 'utf8'),
          questions: questionCoverage(caseObj, answers).required,
          answered: questionCoverage(caseObj, answers).answered,
          coverage: questionCoverage(caseObj, answers),
          verified: vsum.pass,
          mode: RUNTIME_MODE,
          workMode,
          evolution,
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_pcap',
      description:
        '流量分析（tshark，Windows 或 WSL 自动选择）：' +
        'summary 协议层级/规模，salience 显著性双端视图（推荐入口），http 前 N 条请求，dns 查询，flows TCP 会话，stream 追踪单条流，extract 导出 HTTP 对象。' +
        'salience 一次扫描给出三种视图：view=hot 回答“最多/最高/最常见”，view=cold 回答“异常/投递/后门”（按罕见度升序、排除静态资源），view=timeline 回答“首次/什么时候”。' +
        '真实大包上 http 只回前 N 条（十万条里 0.04%），**优先用 salience 而不是 http**。' +
        '完整输出写 artifacts/，返回短摘要。',
      parameters: {
        pcap: { type: 'string', required: true, description: 'PCAP 路径（相对工作区或绝对路径）' },
        action: {
          type: 'string',
          enum: ['summary', 'salience', 'http', 'dns', 'flows', 'stream', 'extract'],
          description: '默认 summary；找异常/找最多/找首次都用 salience',
        },
        view: {
          type: 'string',
          enum: ['hot', 'cold', 'timeline'],
          description: 'action=salience 时：hot=最高频（答“最多”），cold=最罕见（答“异常”），timeline=首次出现（答“什么时候”）。默认 hot',
        },
        limit: { type: 'number', description: 'http/dns/flows/salience 最多显示行数，默认 30（salience 建议 20-40）' },
        streamIndex: { type: 'number', description: 'stream 模式：TCP 流编号，默认 0' },
        filter: {
          type: 'string',
          description: 'extract 可选：tshark 显示过滤器（如 http.host == "a.com" 或 tcp.stream==12）。大包必须给，否则整包导出会写入上千个小文件',
        },
        caseDir: { type: 'string', description: '可选：案件目录；默认最近案件，无案件则写工作区 artifacts/' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            pcap: { type: 'string', required: true },
            artifactPath: { type: 'string' },
            lines: { type: 'number' },
            summary: { type: 'string', required: true },
            files: { type: 'array', items: { type: 'object', additionalProperties: true } },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => [
          {
            type: 'text',
            text: v.ok
              ? `pcap ${v.action}${v.artifactPath ? ` → ${v.artifactPath}` : ''}\n${v.summary}`
              : `pcap ${v.action} 失败：${v.error ?? ''}\n${v.summary}`,
          },
        ],
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const pcapPath = resolve(base, args.pcap);
        const st = await stat(pcapPath).catch(() => null);
        if (!st || !st.isFile()) throw new Error(`PCAP 不存在：${pcapPath}`);
        const action = args.action ?? 'summary';
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const artifactRoot = caseDir ? join(caseDir, 'artifacts') : join(base, 'artifacts');
        const dir = join(artifactRoot, 'pcap', `${timestamp()}-${action}`);
        await mkdir(dir, { recursive: true });
        const limit = Math.max(1, Math.min(200, args.limit ?? 30));
        const signal = exec.signal;

        if (action === 'summary') {
          const r = await pcapSummary(pcapPath, { signal, timeoutMs: 120000 });
          if (!r.ok) return { ok: false, action, pcap: pcapPath, summary: r.error ?? 'summary failed', error: r.error };
          const text = [...Object.entries(r.facts).map(([k, v]) => `${k}: ${v}`), '', ...r.protocolText].join('\n');
          const artifactPath = join(dir, 'summary.txt');
          await writeFile(artifactPath, text, 'utf8');
          const proto = r.protocols
            .slice(0, 8)
            .map((p) => `${p.name} ${p.frames}包/${p.bytes}B`)
            .join('; ');
          const facts = [
            r.facts['Number of packets'] ? `包数 ${r.facts['Number of packets']}` : '',
            r.facts['Capture duration'] ? `时长 ${r.facts['Capture duration']}` : '',
          ]
            .filter(Boolean)
            .join('，');
          return {
            ok: true,
            action,
            pcap: pcapPath,
            artifactPath,
            lines: r.protocolText.length,
            summary: `${facts}\n协议：${proto || '(无)'}`,
          };
        }

        if (action === 'extract') {
          const filter = String(args.filter ?? '').trim();
          // Measured: a 133 MB capture + no filter = 9397 objects and 10 minutes,
          // then a second 7-minute pass after narrowing to one host. Refuse that
          // shape instead of repeating it; the summary/http actions are seconds.
          const allowFull = process.env.DFIR_PCAP_ALLOW_FULL_EXTRACT === '1';
          if (!filter && !allowFull && st.size > 50 * 1024 * 1024) {
            return {
              ok: false,
              action,
              pcap: pcapPath,
              summary:
                `包 ${(st.size / 1024 / 1024).toFixed(0)}MB 且未给 filter：整包导出会产出上千个文件、耗时以十分钟计。` +
                '先 action=http 看 host/URI，再 extract filter=\'http.host == "x"\'（或 tcp.stream==N）。' +
                '确实要整包时设 DFIR_PCAP_ALLOW_FULL_EXTRACT=1。',
              error: 'filter required for large pcap',
            };
          }
          const r = await pcapExtract(pcapPath, join(dir, 'http-objects'), { signal, filter });
          const files = r.files.map((f) => `${f.file} (${f.bytes}B)`).join('\n');
          const summary = r.ok
            ? `导出 ${r.totalFiles} 个对象${filter ? `（filter: ${filter}）` : ''}：\n${files || '(无)'}`
            : `导出失败：${r.error}`;
          return {
            ok: r.ok,
            action,
            pcap: pcapPath,
            artifactPath: join(dir, 'http-objects'),
            files: r.files,
            summary: clip(summary, Math.min(MAX_TEXT, 1400)),
            ...(r.ok ? {} : { error: r.error }),
          };
        }

        if (action === 'stream') {
          const r = await pcapStream(pcapPath, args.streamIndex ?? 0, { signal, maxChars: 4000 });
          if (!r.ok) return { ok: false, action, pcap: pcapPath, summary: r.error ?? 'stream failed', error: r.error };
          const artifactPath = join(dir, `stream-${r.stream}.txt`);
          await writeFile(artifactPath, r.text, 'utf8');
          return {
            ok: true,
            action,
            pcap: pcapPath,
            artifactPath,
            lines: r.text.split('\n').length,
            summary: clip(r.text, 1200),
          };
        }

        // Two-ended salience view: HOT for "most frequent" questions, COLD for
        // "what looks anomalous", TIMELINE for "when did it first happen". All
        // three reuse ONE tshark pass, so switching views costs no extra scan.
        if (action === 'salience') {
          const r = await pcapSalience(pcapPath, { signal, timeoutMs: 300000, mode: args.view === 'cold' || args.view === 'timeline' ? args.view : 'hot', limit });
          if (!r.ok) return { ok: false, action, pcap: pcapPath, summary: r.error ?? 'salience failed', error: r.error };
          const text = r.rows.map((x) => x.view === 'timeline'
            ? `T+${x.firstSeenOffsetSec}s\tcount=${x.count}\t${x.path}`
            : `\tcount=${x.count}\t${x.path}`).join('\n');
          const artifactPath = join(dir, `salience-${r.mode}.txt`);
          await writeFile(
            artifactPath,
            [
              `total=${r.total} paths=${r.distinctPaths} window=${r.windowSec}s view=${r.mode}`,
              '', '## paths', text,
              '', '## hosts', r.hosts.map((h) => `\t${h.count}\t${h.host}`).join('\n'),
              '', '## external', r.externalHosts.map((h) => `\t${h.count}\t${h.host}`).join('\n'),
            ].join('\n'),
            'utf8',
          );
          return {
            ok: true,
            action,
            pcap: pcapPath,
            artifactPath,
            lines: r.total,
            summary: [
              `total=${r.total} distinctPaths=${r.distinctPaths} window=${r.windowSec}s view=${r.mode}`,
              text,
              '',
              r.notes.join('\n'),
            ].join('\n'),
          };
        }

        const fn = action === 'http' ? pcapHttp : action === 'dns' ? pcapDns : pcapFlows;
        const r = await fn(pcapPath, { signal, timeoutMs: 120000, limit });
        if (!r.ok) return { ok: false, action, pcap: pcapPath, summary: r.error ?? `${action} failed`, error: r.error };
        const text = r.rows.join('\n');
        const artifactPath = join(dir, `${action}.txt`);
        await writeFile(artifactPath, text, 'utf8');
        return {
          ok: true,
          action,
          pcap: pcapPath,
          artifactPath,
          lines: r.total,
          summary: `total=${r.total}\n${clip(text, 1200)}`,
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_memory',
      description:
        '内存分析（Volatility 3 windows.* 插件）：info / pslist / netscan / cmdline / malfind / dumpfiles。' +
        '完整输出写 artifacts/，返回行数与摘要；首次运行会构建符号缓存，可能较慢。',
      parameters: {
        image: { type: 'string', required: true, description: '内存镜像路径（相对工作区或绝对路径）' },
        action: {
          type: 'string',
          enum: ['info', 'pslist', 'netscan', 'cmdline', 'malfind', 'dumpfiles'],
          description: '默认 info',
        },
        pid: { type: 'number', description: 'dumpfiles 时按 PID 过滤' },
        symbolsDir: { type: 'string', description: '可选：Volatility 符号目录' },
        caseDir: { type: 'string', description: '可选：案件目录；默认最近案件，无案件则写工作区 artifacts/' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            image: { type: 'string', required: true },
            artifactPath: { type: 'string' },
            lines: { type: 'number' },
            summary: { type: 'string', required: true },
            elapsedMs: { type: 'number' },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => [
          {
            type: 'text',
            text: v.ok
              ? `vol ${v.action}：${v.lines ?? '?'} 行，${v.elapsedMs ?? '?'} ms\n${v.summary}\n产物：${v.artifactPath ?? '(无)'}`
              : `vol ${v.action} 失败：${v.error ?? ''}\n${v.summary}`,
          },
        ],
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const imagePath = resolve(base, args.image);
        const st = await stat(imagePath).catch(() => null);
        if (!st || !st.isFile()) throw new Error(`内存镜像不存在：${imagePath}`);
        const action = args.action ?? 'info';
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const artifactRoot = caseDir ? join(caseDir, 'artifacts') : join(base, 'artifacts');
        const dir = join(artifactRoot, 'memory', `${timestamp()}-${action}`);
        const r = await runVol(imagePath, action, {
          pid: args.pid,
          symbolsDir: args.symbolsDir,
          signal: exec.signal,
          timeoutMs: 300000,
        });
        if (!r.ok) {
          return {
            ok: false,
            action,
            image: imagePath,
            summary: clip((r.stderr || r.error || '').slice(-1200), 1200),
            error: r.error ?? r.stderr ?? 'vol failed',
          };
        }
        const s = summarizeVol(action, r.stdout);
        const artifactPath = await saveVolArtifact(dir, action, r.stdout, r.stderr);
        return {
          ok: true,
          action,
          image: imagePath,
          artifactPath,
          lines: s.lines,
          summary: s.summary,
          elapsedMs: r.elapsedMs,
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_sqlite',
      description:
        '只读 SQLite 分析：info（大小/WAL/页）、tables（表与视图）、schema（列/索引/候选时间列）、query（仅 SELECT/WITH/PRAGMA，最多 limit 行）。' +
        '适合浏览器、APP、聊天/交易数据库；完整结果写 artifacts/sqlite/。',
      parameters: {
        path: { type: 'string', description: 'SQLite 文件路径（相对工作区或绝对）；path/database 二选一' },
        database: { type: 'string', description: 'path 的别名，便于按 lite PATH_KEYS 传入' },
        action: { type: 'string', enum: ['info', 'tables', 'schema', 'query'], description: '默认 info' },
        table: { type: 'string', description: 'schema 动作的表名' },
        sql: { type: 'string', description: 'query 动作的只读 SQL' },
        limit: { type: 'number', description: 'query 最多返回行数，默认 50，上限 500' },
        caseDir: { type: 'string', description: '可选：案件目录，用于把完整结果写 artifacts' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            path: { type: 'string', required: true },
            artifactPath: { type: 'string' },
            summary: { type: 'string', required: true },
            rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
            columns: { type: 'array', items: { type: 'string' } },
            encrypted: { type: 'boolean' },
            hint: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => [
          {
            type: 'text',
            text: v.ok === false
              ? `sqlite ${v.action} 失败：${v.summary}${v.hint ? `\n${v.hint}` : ''}`
              : `sqlite ${v.action}：${v.summary}\n产物：${v.artifactPath ?? '(无)'}`,
          },
        ],
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const dbSource = args.path || args.database;
        if (!dbSource) throw new Error('dfir_sqlite requires path（或别名 database）');
        const dbPath = resolve(base, dbSource);
        const action = args.action ?? 'info';
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const artifactRoot = caseDir ? join(caseDir, 'artifacts') : join(base, 'artifacts');
        const dir = join(artifactRoot, 'sqlite', `${timestamp()}-${action}`);

        // node:sqlite cannot open SQLCipher; detect and hand off instead of
        // reporting an opaque "file is not a database".
        let header = '';
        try {
          const fh = await open(dbPath, 'r');
          try {
            const buf = Buffer.alloc(16);
            const { bytesRead } = await fh.read(buf, 0, 16, 0);
            header = buf.subarray(0, bytesRead).toString('latin1');
          } finally {
            await fh.close();
          }
        } catch {
          header = '';
        }
        if (header && !header.startsWith('SQLite format 3')) {
          return {
            ok: false,
            action,
            path: dbPath,
            encrypted: true,
            summary: '文件头不是 SQLite format 3，疑似 SQLCipher/加密库或非 SQLite 文件。',
            hint:
              `用 SQLCipher CLI：${resolveSqlcipher() || 'sqlcipher（安装 sqlcipher 或设 SQLCIPHER_HOME）'}；` +
              '或 DB Browser for SQLCipher。命令：sqlite3.exe <db> → PRAGMA key=\'...\'; .tables',
            rows: [],
            columns: [],
          };
        }

        let result;
        try {
          if (action === 'info') result = await sqliteInfo(dbPath);
          else if (action === 'tables') result = await sqliteTables(dbPath);
          else if (action === 'schema') {
            if (!args.table) throw new Error('schema 动作需要 table');
            result = await sqliteSchema(dbPath, args.table);
          } else {
            if (!args.sql) throw new Error('query 动作需要 sql');
            result = await sqliteQuery(dbPath, args.sql, { limit: args.limit ?? 50, signal: exec.signal });
          }
        } catch (error) {
          const msg = String(error?.message ?? error);
          if (/not a database|file is encrypted|malformed/i.test(msg)) {
            return {
              ok: false,
              action,
              path: dbPath,
              encrypted: true,
              summary: `SQLite 打开失败：${clip(msg, 200)}`,
              hint: `疑似 SQLCipher/加密库；用 ${resolveSqlcipher() || 'sqlcipher CLI'} 或 DB Browser for SQLCipher，先 PRAGMA key。`,
              rows: [],
              columns: [],
            };
          }
          throw error;
        }

        await mkdir(dir, { recursive: true });
        const artifactPath = join(dir, `${action}.json`);
        await writeFile(artifactPath, JSON.stringify(result, null, 2), 'utf8');

        let summary;
        if (action === 'info') {
          summary =
            `size=${result.size}B tables=${result.tableCount} journal=${result.journalMode ?? '?'}` +
            (result.walBytes ? ` WAL=${result.walBytes}B` : '') +
            (result.warning ? `\n${result.warning}` : '');
        } else if (action === 'tables') {
          summary = result.tables
            .slice(0, 25)
            .map((t) => `${t.type} ${t.name}${t.rows != null ? ` rows=${t.rows}` : ''}`)
            .join('\n');
          if (result.tables.length > 25) summary += `\n… 共 ${result.tables.length} 个`;
        } else if (action === 'schema') {
          summary =
            `table=${result.table}\n` +
            result.columns.map((c) => `${c.name} ${c.type}${c.primaryKey ? ' PK' : ''}`).join('\n') +
            (result.hint ? `\n${result.hint}` : '');
        } else {
          summary =
            `columns=${result.columns.join(',')}\nrows=${result.rows.length}${result.more ? ' (more)' : ''}\n` +
            result.rows
              .slice(0, 10)
              .map((r) => JSON.stringify(r))
              .join('\n');
        }

        return {
          ok: true,
          action,
          path: dbPath,
          artifactPath,
          summary: clip(summary, 1400),
          rows: result.rows ?? [],
          columns: result.columns ?? [],
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_timeline',
      description:
        '合并时间线：案件 notes 的 timeline 条目 + 外部 CSV/JSONL/JSON（time/event/source 或 时间/事件/来源），' +
        '按时间排序并写 artifacts/timeline/（timeline.md + timeline.json）。' +
        'bucket=hour|day|month 额外给 UTC 分桶计数（回答“哪一天/哪个月最多”“首次出现在哪个时段”），不改变原始条目。',
      parameters: {
        sources: { type: 'array', description: '外部时间线文件（CSV/JSONL/JSON）', items: { type: 'string' } },
        caseDir: { type: 'string', description: '可选：案件目录；默认最近案件' },
        limit: { type: 'number', description: '摘要条数，默认 15' },
        bucket: {
          type: 'string',
          enum: ['none', 'hour', 'day', 'month'],
          description: '可选：UTC 分桶粒度，默认 none。分桶只统计能解析出时间的条目',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            entries: { type: 'number', required: true },
            valid: { type: 'number', required: true },
            unparsed: { type: 'number', required: true },
            artifactPath: { type: 'string' },
            summary: { type: 'string', required: true },
            bucketUnit: { type: 'string' },
            buckets: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { key: { type: 'string', required: true }, count: { type: 'number', required: true } },
              },
            },
            warnings: { type: 'array', items: { type: 'string' } },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => {
          const lines = [`timeline：${v.entries} 条（有效时间 ${v.valid}，无法解析 ${v.unparsed}）`, v.summary];
          if (v.buckets?.length) {
            lines.push(`UTC 分桶（${v.bucketUnit}，${v.buckets.length} 段，显示前 10）：${v.buckets.slice(0, 10).map((b) => `${b.key}=${b.count}`).join(' ')}`);
          }
          lines.push(`产物：${v.artifactPath ?? '(无)'}`);
          return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const notes = await readNotes(caseDir);
        const files = (args.sources ?? []).map((p) => resolve(base, p));
        const merged = await mergeTimeline({ notes, sourceFiles: files });
        const bucketUnit = ['hour', 'day', 'month'].includes(args.bucket) ? args.bucket : 'none';
        const bucketed = bucketUnit === 'none' ? null : bucketize(merged.entries, bucketUnit);
        const dir = join(caseDir, 'artifacts', 'timeline', timestamp());
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'timeline.json'), JSON.stringify(merged.entries, null, 2), 'utf8');
        const md = [
          renderTimeline(merged.entries),
          bucketed
            ? `\n## UTC 分桶（${bucketUnit}）\n\n| 时间段 | 条数 |\n|---|---|\n${bucketed.buckets.map((b) => `| ${b.key} | ${b.count} |`).join('\n')}\n`
            : '',
        ].join('\n');
        await writeFile(join(dir, 'timeline.md'), md, 'utf8');
        const limit = Math.max(1, Math.min(50, args.limit ?? 15));
        const summary = merged.entries
          .slice(0, limit)
          .map((e) => `${e.iso ?? e.occurredAt ?? '(无时间)'} | ${e.text} | ${e.source}`)
          .join('\n');
        return {
          ok: true,
          entries: merged.entries.length,
          valid: merged.valid,
          unparsed: merged.unparsed,
          artifactPath: join(dir, 'timeline.md'),
          summary: clip(summary, 1400),
          ...(bucketed ? { bucketUnit, buckets: bucketed.buckets.slice(0, 24) } : {}),
          ...(merged.warnings?.length ? { warnings: merged.warnings } : {}),
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_kb',
      description:
        '检索本地知识库。source=notes（默认）查本仓库自带的比赛手册——题型解法、速查表、检材落点，' +
        '覆盖 Windows/内存/流量/移动/Linux/数据库/云仿真/隐写/时间线九类方向，可直接照查当前检材；' +
        'source=wp 查历史比赛 WP（西电取证 Wiki 等），是别人的经验，需先验证适用性。两者都不是本题证据。',
      parameters: {
        query: {
          type: 'string',
          description: '检索词，中英文均可，例如“事件 ID 4624”“Logon Type”“MFT 时间戳”“iOS 备份密码”；list=true 时可省略',
        },
        source: {
          type: 'string',
          enum: ['notes', 'wp'],
          description: '可选：notes=自带比赛手册（默认），wp=历史 WP 知识库',
        },
        list: {
          type: 'boolean',
          description: '可选：只列目录（手册的题型/方向/速查章节，或 WP 的状态），不检索',
        },
        kind: {
          type: 'string',
          description: '可选：按块类型过滤（source=notes 时 meta/direction/subtopic/ref/template，source=wp 时 all/technique/tool/writeup/checklist）',
        },
        direction: { type: 'string', description: 'source=notes：按技术方向过滤，如“Windows 主机取证”“内存取证”' },
        topK: { type: 'number', description: '返回条数 1–5，默认 notes 2 / wp 3' },
        artifact: {
          type: 'string',
          enum: ['memory', 'pcap', 'windows', 'linux', 'mobile', 'database', 'timeline'],
          description: '可选：按检材类型过滤（source=wp）',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            available: { type: 'boolean', required: true },
            source: { type: 'string' },
            builtAt: { type: 'string' },
            total: { type: 'number' },
            items: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  kind: { type: 'string' },
                  title: { type: 'string', required: true },
                  section: { type: 'string' },
                  text: { type: 'string' },
                  event: { type: 'string' },
                  year: { type: 'number' },
                  artifact: { type: 'string' },
                  artifacts: { type: 'array', items: { type: 'string' } },
                  tools: { type: 'array', items: { type: 'string' } },
                  lines: { type: 'array', items: { type: 'number' } },
                  summary: { type: 'string' },
                  source: { type: 'string' },
                  file: { type: 'string' },
                  score: { type: 'number' },
                },
              },
            },
            catalog: { type: 'object', additionalProperties: true },
            note: { type: 'string' },
            error: { type: 'string' },
            hint: { type: 'string' },
          },
        },
        render: (_args, v) => {
          if (!v.available) {
            return [{ type: 'text', text: `知识库不可用：${v.error ?? '未构建'}\n${v.hint ?? ''}` }];
          }
          if (v.catalog) {
            const lines = [`手册目录（构建于 ${v.builtAt ?? '?'}）`];
            const q = v.catalog.qtypes ?? [];
            if (q.length) lines.push(`题型：${q.map((x) => `${x.label}(${x.id})`).join('、')}`);
            const dirs = v.catalog.directions ?? [];
            if (dirs.length) lines.push(`方向：${dirs.join(' / ')}`);
            const refs = v.catalog.refs ?? [];
            if (refs.length) lines.push(`速查：${clip(refs.join(' / '), 900)}`);
            return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT * 2) }];
          }
          const lines = [v.source === 'notes' ? `比赛手册：${v.total} 块（构建于 ${v.builtAt ?? '?'}）` : `WP 知识库：${v.total} 个块（构建于 ${v.builtAt ?? '?'}）`];
          for (const item of v.items) {
            const tag = [item.kind, item.section, item.event, item.year, item.artifact].filter(Boolean).join(' / ');
            lines.push(`- ${item.title}${tag ? `（${tag}）` : ''}`);
            const body = item.text ?? item.summary;
            if (body) lines.push(`  ${body.replace(/\n/g, '\n  ')}`);
            if (item.source) lines.push(`  来源：${item.source}`);
          }
          if (v.note) lines.push(`注：${v.note}`);
          return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT * 2) }];
        },
      },
      async execute(args) {
        const source = args.source === 'wp' ? 'wp' : 'notes';
        if (source === 'notes') {
          if (args.list) {
            const catalog = await listNotes();
            if (!catalog.available) {
              return { available: false, source, items: [], error: catalog.error, hint: catalog.hint };
            }
            return {
              available: true,
              source,
              builtAt: catalog.builtAt,
              items: [],
              catalog: { qtypes: catalog.qtypes, directions: catalog.directions, refs: catalog.refs },
            };
          }
          const result = await searchNotes(args.query ?? '', {
            topK: args.topK ?? 2,
            kind: args.kind,
            direction: args.direction,
            artifact: args.artifact,
          });
          if (!result.available) {
            return { available: false, source, items: [], error: result.error, hint: result.hint };
          }
          return {
            available: true,
            source,
            builtAt: result.builtAt,
            total: result.total,
            items: result.items,
            ...(result.note ? { note: result.note } : {}),
          };
        }
        const result = await searchKb(args.query, {
          topK: args.topK ?? 3,
          artifact: args.artifact,
          kind: args.kind ?? 'all',
        });
        if (!result.available) {
          return { available: false, source, items: [], error: result.error, hint: result.hint };
        }
        return {
          available: true,
          source,
          builtAt: result.builtAt,
          total: result.total,
          items: result.items,
          ...(result.note ? { note: result.note } : {}),
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_route',
      description:
        '按题目/检材类型选 Worker 卡与工具，并生成一段可直接交给 Worker 的工单 prompt。' +
        'Pro 的 Lead 用它派活，Lite 用它切换题型卡；纯规则、可复现。',
      parameters: {
        question: { type: 'string', required: true, description: '题目原文或一句话描述' },
        section: { type: 'string', description: '板块，如 server/mobile/pcap/windows' },
        evidenceKinds: { type: 'array', items: { type: 'string' }, description: '检材类型：disk/memory/pcap/mobile/app/database/registry/evtx/archive/image' },
        evidencePaths: { type: 'array', items: { type: 'string' }, description: '检材路径或 ev-N（用于生成 prompt）' },
        questionIds: { type: 'array', items: { type: 'string' }, description: '本题/本组题号' },
        role: { type: 'string', enum: ['worker', 'checker', 'challenger', 'lead'], description: '默认 worker' },
        timebox: { type: 'string', description: '时间预算，默认 30–60 分钟' },
        budget: { type: 'string', description: '步数预算，默认 30–50 步' },
        caseDir: { type: 'string', description: '可选：案件目录（用于 prompt）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: { type: 'string', required: true },
            label: { type: 'string', required: true },
            section: { type: 'string' },
            techSkill: { type: 'string', required: true },
            roleSkill: { type: 'string', required: true },
            tools: { type: 'array', items: { type: 'string' } },
            firstSteps: { type: 'array', items: { type: 'string' } },
            checklist: { type: 'array', items: { type: 'string' } },
            wpQueries: { type: 'array', items: { type: 'string' } },
            fallback: { type: 'array', items: { type: 'string' } },
            guide: { type: 'object', additionalProperties: true },
            prompt: { type: 'string', required: true },
          },
        },
        render: (_args, v) => [{ type: 'text', text: clip(v.guide?.text ? `${v.prompt}\n\n${v.guide.text}` : v.prompt, MAX_TEXT * 2) }],
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = args.caseDir ? resolve(base, args.caseDir) : 'cases/<案件>';
        const routed = routeQuestion({
          question: args.question,
          section: args.section ?? '',
          evidenceKinds: args.evidenceKinds ?? [],
          evidence: args.evidencePaths ?? [],
          questionIds: args.questionIds ?? [],
          caseDir,
          role: args.role ?? 'worker',
          timebox: args.timebox,
          budget: args.budget,
        });
        // The manual is the point of this preset: the worker receives the
        // checklists and the evidence-location table instead of guessing what
        // to look at. A missing notes.json must not break routing, so the guide
        // degrades to an explanatory line rather than throwing.
        // route.js 只认 9 类检材；题面落在 misc 时，用题面关键词直接挑手册方向
        // （磁盘恢复 / 邮件 / 区块链 / 文档 …），否则这些手册章节永远挂不到卡上。
        // 检材方向与关键词方向冲突时（Win 磁盘上问"管理员密码的哈希"），两个都要给：
        // 只挂检材方向，Worker 拿不到密码学那几段；只挂关键词方向，它不知道去哪取。
        const keywordDirection = resolveDirection(args.question);
        const direction = routed.type === 'misc' ? keywordDirection : null;
        const alsoDirection = routed.type === 'misc' ? null : keywordDirection;
        const card = await guideCard(routed.type, {
          problemType: classifyProblem(args.question),
          direction,
          alsoDirection,
        });
        const guide = card.available
          ? { ...card, text: renderGuideCard(routed.type, routed.label, card) }
          : {
              available: false,
              error: card.error,
              hint: card.hint,
              text: `手册未构建（${card.error ?? 'kb/notes.json missing'}）：先按技术卡执行，运行 node tools/notes-build.mjs 后重试。`,
            };
        // Lead 抄给 Worker 的是 prompt；guide 只在 render 里拼在后面。方向是题面
        // 关键词判出来的，不写进 prompt 的话，Worker 拿到工单只看到「通用/待分类」。
        const promptLines = [routed.prompt];
        if (direction) {
          promptLines.push(`手册方向：${direction}（按该方向的流程与必查检材落点执行，章节见下方 guide）。`);
        } else if (card.also) {
          promptLines.push(`兼看方向：${card.also.title}（检材方向是「${routed.label}」，但题面关键词落在手册的「${card.also.title}」章；两套流程一起执行，速查表见下方 guide）。`);
        }
        const prompt = promptLines.join('\n');
        return { ...routed, prompt, guide };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_mount',
      description:
        'WSL 只读挂载 E01/raw/ext4/LVM/NTFS；VHDX/VMDK/QCOW2 先 qemu-img 转 raw。' +
        'probe 看能力；mount 挂载并记 mounts.json；umount 清理；list 看当前挂载。',
      parameters: {
        action: { type: 'string', enum: ['probe', 'mount', 'umount', 'list'], description: '默认 probe' },
        imagePath: { type: 'string', description: 'mount 必填：镜像绝对路径/相对工作区路径' },
        format: { type: 'string', description: 'auto/e01/raw/vhd/vhdx/vmdk/qcow2，默认 auto' },
        partition: { type: 'string', description: '可选：分区名（如 loop0p2）或留空取第一个分区' },
        lvm: { type: 'boolean', description: '是否激活 LVM 后挂第一个 LV' },
        id: { type: 'string', description: 'umount 指定挂载 id；留空配合 all=true' },
        all: { type: 'boolean', description: 'umount 全部挂载' },
        timeoutMs: { type: 'number', description: '默认 180000' },
        caseDir: { type: 'string', description: '可选：案件目录；mount/umount/list 需要' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            id: { type: 'string' },
            format: { type: 'string' },
            fsType: { type: 'string' },
            mountPoint: { type: 'string' },
            // These four were returned by mountImage() but never declared, so the
            // schema rejected the whole success object: every mount was recorded
            // as `error` even though it had mounted, and dfir_check's mount state
            // was permanently wrong. A returned-but-undeclared field is a bug, not
            // a schema that is "too strict".
            partition: { type: 'string' },
            startSector: { type: 'number' },
            prep: { type: 'string' },
            candidates: { type: 'string' },
            mountsTried: { type: 'array', items: { type: 'object', additionalProperties: true } },
            windowsPath: { type: 'string' },
            loop: { type: 'string' },
            imagePath: { type: 'string' },
            wslImagePath: { type: 'string' },
            rawPath: { type: 'string' },
            workDir: { type: 'string' },
            commands: { type: 'array', items: { type: 'string' } },
            mounts: { type: 'array', items: { type: 'object', additionalProperties: true } },
            removed: { type: 'number' },
            tools: { type: 'object', additionalProperties: true },
            capabilities: { type: 'object', additionalProperties: true },
            warnings: { type: 'array', items: { type: 'string' } },
            output: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => {
          if (!v.ok) return [{ type: 'text', text: `dfir_mount ${v.action} 失败：${v.error ?? v.output ?? ''}` }];
          if (v.action === 'probe') {
            const tools = v.tools ?? {};
            const ok = Object.entries(tools).filter(([, x]) => x?.available).map(([k]) => k);
            // The old render printed only the tool list, so "tools present" read as
            // "mount works" even when WSL has no root channel. A server worker then
            // spent 20+ minutes on sudo mount / docker / ewfexport before giving up.
            // State the capability in the line the model actually sees.
            const c = v.capabilities ?? {};
            const canMount = Boolean(c.root && (c.loop || c.mountLoop));
            const cap = canMount
              ? '可用（root + loop）'
              : `不可用（root=${c.root ? '有' : '无'}，loop=${c.loop ? '有' : '无'}）→ 不要试 mount/sudo；` +
                '用 TSK 直读：mmls 分区表 → fls -o <起始扇区> → icat -o <起始扇区> <inode> 导出；qemu-img 转换同样可用';
            const lines = [`WSL 可用工具：${ok.join(', ') || '(无)'}`, `挂载能力：${cap}`];
            if (v.warnings?.length) lines.push(...v.warnings.map((w) => `注意：${w}`));
            return [{ type: 'text', text: lines.join('\n') }];
          }
          if (v.action === 'list') {
            const rows = (v.mounts ?? []).flatMap((m) => (Array.isArray(m.mounts) && m.mounts.length ? m.mounts : [{ mountPoint: m.mountPoint, fsType: m.fsType, partition: m.partition }]));
            return [{ type: 'text', text: `当前挂载：${v.mounts?.length ?? 0} 个镜像 / ${rows.length} 个卷\n${rows.map((x) => `${x.partition ?? ''} ${x.fsType ?? ''} → ${x.mountPoint}`).join('\n')}` }];
          }
          if (v.action === 'umount') return [{ type: 'text', text: `已卸载 ${v.removed ?? v.mounts?.length ?? 0} 个挂载` }];
          // A multi-partition image mounts several volumes. Showing only the first
          // hid the volume that actually holds the evidence, which is how a session
          // ends up reading the wrong partition for 150 steps.
          const rows = (v.mounts ?? []).map((m) => `${m.partition ?? '?'} ${m.fsType ?? ''} @${m.startSector ?? ''} → ${m.mountPoint}`);
          const failed = (v.mountsTried ?? []).filter((m) => m.ok === false).map((m) => `${m.partition ?? '?'}@${m.startSector ?? ''}`);
          const body = rows.length > 1 ? `已挂载 ${rows.length} 个卷：\n${rows.join('\n')}` : `挂载成功：${v.mountPoint}（${v.fsType || '?'}，${v.format}）`;
          return [{ type: 'text', text: `${body}${failed.length ? `\n未能挂载：${failed.join('、')}（无文件系统或挂载失败，见 mountsTried）` : ''}\n读文件直接用上面的 WSL 路径（已在白名单）；图形界面工具可用：${v.windowsPath ?? ''}（仅用于本机 GUI 打开）` }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const action = args.action ?? 'probe';
        if (action === 'probe') {
          const p = await mountProbe();
          const out = {
            ok: p.wsl?.available !== false,
            action,
            tools: p.tools ?? {},
            capabilities: {
              root: Boolean(p.root?.available),
              loop: Boolean(p.loop?.available),
              mountLoop: Boolean(p.loop?.mountLoop),
              losetup: Boolean(p.loop?.losetup),
            },
            warnings: p.warnings ?? [],
            output: clip(String(p.filesystems ?? ''), 1000),
          };
          if (p.error) out.error = p.error;
          return out;
        }
        const caseDir = await resolveCaseDir(base, args.caseDir);
        if (action === 'list') return { ok: true, action, mounts: await listMounts(caseDir) };
        if (action === 'umount') {
          const r = await unmountImage(caseDir, { id: args.id ?? '', all: Boolean(args.all) });
          const out = { ok: r.ok, action, mounts: [], removed: r.removed ?? 0, output: JSON.stringify(r) };
          if (!r.ok) out.error = r.error;
          return out;
        }
        if (!args.imagePath) throw new Error('dfir_mount mount requires imagePath');
        const imagePath = resolve(base, String(args.imagePath));
        // caseDir is handed to the library so the mount is recorded in ONE place.
        // Recording here as well produced two entries per mount, and umount of
        // the first then left a phantom record pointing at a detached loop.
        const r = await mountImage({
          imagePath,
          format: args.format ?? 'auto',
          partition: args.partition ?? '',
          lvm: Boolean(args.lvm),
          timeoutMs: Math.max(30000, Math.min(1800000, Number(args.timeoutMs ?? 180000))),
          caseDir,
        });
        return { ...r, action };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_search',
      description:
        '跨工具搜索，两种模式。' +
        'action=content（默认）：在检材里找内容命中（GES /case/、WSL 挂载目录、raw 字节）。' +
        'action=find：按路径/文件名在检材里定位文件，返回路径/inode/大小/时间——' +
        '找 NTUSER.DAT、*.evtx、容器配置这类“先找到文件再读”的题用它，不要裸 fls -r（全盘枚举 44 秒、十几万行）。' +
        '零命中会返回覆盖边界；完整结果写 artifacts。火眼查不到时用它换路，不要直接写“不存在”。',
      parameters: {
        query: { type: 'string', required: true, description: 'action=content 时为关键词/正则；action=find 时为文件名或路径模式（如 NTUSER.DAT、*.evtx、Users/*/NTUSER.DAT）' },
        path: { type: 'string', required: true, description: 'GES 虚拟路径（/case/<eid>/vol_<n>）、WSL 挂载点或镜像路径' },
        action: { type: 'string', enum: ['content', 'find'], description: 'content=找内容（默认），find=找文件路径' },
        backend: { type: 'string', enum: ['auto', 'ges', 'wsl', 'raw'], description: '默认 auto' },
        mode: { type: 'string', enum: ['keyword', 'regex'], description: '默认 keyword' },
        glob: { type: 'string', description: '可选：GES/WSL 文件过滤，如 *.csv' },
        maxHits: { type: 'number', description: '默认 20，最大 50（find 模式最大 500）' },
        context: { type: 'number', description: 'WSL 上下文行数，默认 0' },
        caseSensitive: { type: 'boolean', description: '默认 false' },
        encoding: { type: 'string', enum: ['utf8', 'utf16le', 'gbk'], description: 'raw 搜索编码，默认 utf8' },
        autoIndex: { type: 'boolean', description: 'GES keyword 索引未建时是否自动 build，默认 true' },
        timeoutMs: { type: 'number', description: '默认 120000' },
        caseDir: { type: 'string', description: '可选：案件目录；完整结果写该案 artifacts' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            backend: { type: 'string', required: true },
            hits: { type: 'array', items: { type: 'object', additionalProperties: true } },
            totalHits: { type: 'number' },
            truncated: { type: 'boolean' },
            indexState: { type: 'string' },
            indexCoverage: { type: 'string' },
            notes: { type: 'array', items: { type: 'string' } },
            artifactPath: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => {
          const lines = [`搜索（${v.backend}）：${v.totalHits ?? v.hits?.length ?? 0} 命中${v.truncated ? '（截断）' : ''}`];
          for (const h of (v.hits ?? []).slice(0, 10)) {
            lines.push(`- ${h.file ? `${h.file}:${h.line ?? ''}` : ''}${h.text ?? ''}`);
          }
          if (v.notes?.length) lines.push(...v.notes.map((n) => `注意：${n}`));
          if (v.artifactPath) lines.push(`完整结果：${v.artifactPath}`);
          return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const action = args.action === 'find' ? 'find' : 'content';
        const maxHits = action === 'find'
          ? Math.max(1, Math.min(500, Number(args.maxHits ?? 50)))
          : Math.max(1, Math.min(50, Number(args.maxHits ?? 20)));
        const r = await searchEvidence({
          query: args.query,
          path: args.path,
          backend: args.backend ?? 'auto',
          mode: args.mode ?? 'keyword',
          glob: args.glob ?? '',
          maxHits,
          context: Number(args.context ?? 0),
          caseSensitive: Boolean(args.caseSensitive),
          encoding: args.encoding ?? 'utf8',
          autoIndex: args.autoIndex !== false,
          timeoutMs: Math.max(10000, Math.min(600000, Number(args.timeoutMs ?? 120000))),
          action,
        });
        let caseDir = '';
        try { caseDir = await resolveCaseDir(base, args.caseDir); } catch { /* search can run before a case */ }
        let artifactPath = '';
        if (caseDir) {
          const dir = join(caseDir, 'artifacts', 'search');
          await mkdir(dir, { recursive: true });
          artifactPath = join(dir, `${timestamp()}-${slug(args.query).slice(0, 24)}.txt`);
          await writeFile(
            artifactPath,
            `query: ${args.query}\npath: ${args.path}\nbackend: ${r.backend}\nindex: ${r.indexState ?? ''}/${r.indexCoverage ?? ''}\n\n${r.full ?? ''}\n`,
            'utf8',
          );
        }
        return {
          ok: Boolean(r.ok),
          backend: r.backend,
          hits: r.hits ?? [],
          totalHits: r.totalHits ?? 0,
          truncated: Boolean(r.truncated),
          ...(r.indexState ? { indexState: r.indexState } : {}),
          ...(r.indexCoverage ? { indexCoverage: r.indexCoverage } : {}),
          notes: [...(r.notes ?? []), ...(r.hits?.length === 0 ? ['零命中不等于不存在：检查覆盖/编码/压缩/加密，必要时 dfir_mount 或换工具。'] : [])],
          ...(artifactPath ? { artifactPath } : {}),
          ...(r.error ? { error: r.error } : {}),
        };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_emulate',
      description:
        'BootMagix 仿真 + IP preflight：probe 环境、preflight 断言宿主 VMnet 与靶机静态 IP 同网段、' +
        'create/get-ip/network/stop/convert。create/stop/convert 需 confirm=true；不做自动提权、不按进程名 kill。',
      parameters: {
        action: { type: 'string', enum: ['probe', 'preflight', 'create', 'start','get-ip', 'network', 'stop', 'convert'], description: '默认 probe；start 启动本案已登记 VM，避免重复 create' },
        imagePaths: { type: 'array', items: { type: 'string' }, description: 'create 必填；第一块为系统盘' },
        expectedGuestIps: { type: 'array', items: { type: 'string' }, description: 'preflight：靶机静态 IP（从 node.json/netplan/证书 SAN 取）' },
        name: { type: 'string', description: 'VM 名称' },
        cpu: { type: 'number', description: '默认 2' },
        memory: { type: 'number', description: '默认 4096' },
        nic: { type: 'array', items: { type: 'string' }, description: 'hostonly/nat/bridge/custom，默认 hostonly' },
        savePath: { type: 'string', description: '默认 D:\\vms' },
        accountAction: { type: 'string', enum: ['keep', 'reset', 'skip'], description: 'Windows 账户策略；不传则遇到明文密码返回 needsAccountAction' },
        noStart: { type: 'boolean', description: '只创建不启动' },
        vmx: { type: 'string', description: 'get-ip/stop 用' },
        vmId: { type: 'string', description: 'get-ip 用' },
        guestIps: { type: 'array', items: { type: 'string' }, description: 'network：要 ping/测端口的 guest IP' },
        ports: { type: 'array', items: { type: 'number' }, description: 'network：默认 [22]' },
        sshUser: { type: 'string', description: 'network：可选 SSH 用户' },
        sshPassword: { type: 'string', description: 'network：可选 SSH 密码（只用于本次命令，不落库）' },
        src: { type: 'string', description: 'convert：Clonezilla 目录' },
        dest: { type: 'string', description: 'convert：输出目录' },
        confirm: { type: 'boolean', description: 'create/stop/convert 必须 true' },
        timeoutMs: { type: 'number', description: '默认 create 30 分钟，其它 2 分钟' },
        caseDir: { type: 'string', description: '可选：案件目录；create 写 vms.json' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            needsConfirm: { type: 'boolean' },
            ready: { type: 'boolean' },
            // Which engine actually answered: the commercial BootMagix CLI or the
            // vmrun + WSL qemu-img chain. Without it a caller cannot tell a
            // vendor success from an open-source one, and the two have different
            // limitations (no account handling, no guest IP from a lease).
            backend: { type: 'string' },
            vmrun: { type: 'string' },
            distro: { type: 'string' },
            tools: { type: 'object', additionalProperties: true },
            missing: { type: 'array', items: { type: 'string' } },
            cli: { type: 'object', additionalProperties: true },
            mode: { type: 'string' },
            hint: { type: 'string' },
            started:{type:'boolean'},
            needsAccountAction: { type: 'boolean' },
            accounts: { type: 'array', items: { type: 'object', additionalProperties: true } },
            options: { type: 'array', items: { type: 'string' } },
            vm: { type: 'object', additionalProperties: true },
            interfaces: { type: 'array', items: { type: 'object', additionalProperties: true } },
            warnings: { type: 'array', items: { type: 'string' } },
            plans: { type: 'array', items: { type: 'object', additionalProperties: true } },
            output: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => {
          if (v.needsConfirm) return [{ type: 'text', text: `${v.action} 是状态变更动作；确认后用 confirm=true 重试。\n${v.output ?? ''}` }];
          if (v.needsAccountAction) {
            return [{ type: 'text', text: `检测到 Windows 账户密码，需选择 keep/reset/skip 后用 accountAction 重跑。\n账户：${(v.accounts ?? []).map((a) => a.username).join(', ')}` }];
          }
          if (v.ok === false) return [{ type: 'text', text: `dfir_emulate ${v.action} 失败：${v.error ?? v.output ?? ''}` }];
          if (v.action === 'preflight') {
            const lines = ['preflight：'];
            for (const p of v.plans ?? []) lines.push(`- ${p.ip}: ${p.status}${p.adapter ? ` @ ${p.adapter} ${p.hostIp}` : ''}`);
            if (v.warnings?.length) lines.push(...v.warnings.map((w) => `注意：${w}`));
            return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
          }
          if (v.action === 'network') return [{ type: 'text', text: clip(v.output ?? '', MAX_TEXT) }];
          if (v.action === 'get-ip') return [{ type: 'text', text: `IP：${(v.interfaces ?? []).map((i) => `${i.name}=${i.ip || '(空)'}`).join(', ')}` }];
          return [{ type: 'text', text: `dfir_emulate ${v.action}：${v.vm?.displayName ?? v.vm?.location ?? 'ok'}` }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const action = args.action ?? 'probe';
        const readOnly = ['probe', 'preflight', 'get-ip', 'network'].includes(action);
        if (!readOnly && args.confirm !== true) {
          return { ok: false, action, needsConfirm: true, output: 'create/start/stop/convert 会改变宿主/VM 状态；沿用用户对本案动作的授权并传 confirm=true。' };
        }
        if (action === 'probe') {
          const p = await probeEmulation();
          return {
            ok: p.ok,
            action,
            ready: p.ready,
            backend: p.backend,
            vmrun: p.vmrun || '',
            distro: p.opensource?.distro || '',
            tools: p.opensource?.tools ?? {},
            missing: p.opensource?.missing ?? [],
            cli: p.cli ?? {},
            warnings: p.warnings,
            output: clip(JSON.stringify(p, null, 2), MAX_TEXT),
          };
        }
        if (action === 'preflight') {
          const p = await preflightEmulation({
            expectedGuestIps: args.expectedGuestIps ?? [],
            nic: (args.nic ?? ['hostonly']).join(','),
            savePath: args.savePath ?? 'D:\\vms',
            vmCount: (args.imagePaths ?? []).length,
          });
          return {
            ok: p.ok,
            ready: p.ready,
            action,
            backend: p.probe?.backend,
            warnings: p.warnings,
            plans: p.plans,
            output: clip(JSON.stringify(p.probe, null, 2), 1800),
          };
        }
        if(action==='start'){
          const caseDir=await resolveCaseDir(base,args.caseDir),vms=await readVms(caseDir);
          const canonical=p=>resolve(p).replaceAll('\\','/').toLowerCase();
          const vm=vms.find(v=>[v.vmx,v.location && (/\.vmx$/i.test(v.location)?v.location:join(v.location,'vm.vmx'))].filter(Boolean).some(path=>canonical(path)===canonical(args.vmx || '')));
          if(!vm)throw new Error('start 只接受本案 vms.json 已登记的 VMX');
          const result=await startVm({vmx:args.vmx});
          if(result.ok){vm.started=true;vm.startedAt=new Date().toISOString();await writeVms(caseDir,vms);}
          return {ok:result.ok,action,started:result.ok,vm,output:result.output,...(result.ok?{}:{error:result.output})};
        }
        if (action === 'get-ip') {
          const r = await getVmIp({ vmx: args.vmx ?? '', vmId: args.vmId ?? '' });
          const out = {
            ok: r.ok,
            action,
            backend: r.interfaces?.[0]?.source === 'vmrun getGuestIPAddress' ? 'opensource' : undefined,
            interfaces: r.interfaces ?? [],
            warnings: r.warnings ?? [],
            output: r.hint || r.output || '',
          };
          if (!out.backend) delete out.backend;
          if (!r.ok) out.error = r.output || 'get-ip failed';
          return out;
        }
        if (action === 'network') {
          const r = await checkNetwork({
            guestIps: args.guestIps ?? [],
            ports: args.ports ?? [22],
            sshUser: args.sshUser ?? '',
            sshPassword: args.sshPassword ?? '',
            timeoutMs: Math.max(10000, Math.min(300000, Number(args.timeoutMs ?? 60000))),
          });
          const out = { ok: r.ok, action, output: r.output ?? '' };
          if (!r.ok) out.error = r.error || 'network check failed';
          return out;
        }
        if (action === 'stop') {
          const r = await stopVm({ vmx: args.vmx ?? '' });
          const out = { ok: r.ok, action, mode: r.mode ?? '', hint: r.hint ?? '', output: r.output ?? '' };
          if (!r.ok) out.error = r.error || 'stop failed';
          return out;
        }
        if (action === 'convert') {
          const r = await convertClonezilla({ src: args.src ?? '', dest: args.dest ?? '', timeoutMs: Number(args.timeoutMs ?? 1800000) });
          const out = {
            ok: r.ok,
            action,
            backend: r.backend,
            hint: r.needsManualRun ? '开源转换需要按 output 里的命令手工执行：拼接大文件不盲跑。' : '',
            output: clip(JSON.stringify(r.results ?? [], null, 2), 1200),
          };
          if (!r.ok) out.error = r.output || 'convert failed';
          return out;
        }
        const r = await createVm({
          imagePaths: args.imagePaths ?? [],
          name: args.name ?? '',
          cpu: Number(args.cpu ?? 2),
          memory: Number(args.memory ?? 4096),
          nic: args.nic ?? ['hostonly'],
          savePath: args.savePath ?? 'D:\\vms',
          accountAction: args.accountAction ?? '',
          noStart: Boolean(args.noStart),
          timeoutMs: Math.max(60000, Math.min(3600000, Number(args.timeoutMs ?? 1800000))),
        });
        if (r.ok && r.vm) {
          try {
            const caseDir = await resolveCaseDir(base, args.caseDir);
            const vms = await readVms(caseDir);
            vms.push({ ...r.vm, started:r.started===true,name: args.name ?? '', imagePaths: args.imagePaths ?? [], nic: args.nic ?? ['hostonly'], savePath: args.savePath ?? 'D:\\vms', sshPorts: r.sshPorts, usernames: r.usernames, createdAt: new Date().toISOString() });
            await writeVms(caseDir, vms);
          } catch { /* create can run before a case is opened */ }
        }
        const errors = Array.isArray(r.errors) ? r.errors : [];
        const ok = r.ok && errors.length === 0;
        const out = {
          ok,
          action,
          backend: r.backend,
          started:r.started===true,
          needsAccountAction: Boolean(r.needsAccountAction),
          accounts: r.accounts ?? [],
          options: r.options ?? ['keep', 'reset', 'skip'],
          warnings: r.warnings ?? [],
          output: r.output ?? '',
        };
        if (!out.backend) delete out.backend;
        if (r.vm) out.vm = r.vm;
        if (!ok) out.error = errors[0]?.message ?? r.output ?? 'create failed';
        return out;
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_app',
      description:
        'APK/APP 分析：有雷电 APPAnalysis 走厂商 CLI，没有就自动落到开源链（aapt2/apksigner/jadx/apktool/adb）。' +
        '先 health 看 backend 与可用能力；状态变更动作需 confirm=true；原始 JSON 写 artifacts/app。',
      parameters: {
        action: {
          type: 'string',
          enum: ['health', 'case-list', 'case-current', 'case-open', 'case-create', 'evidence-list', 'evidence-add', 'evidence-detail', 'static', 'source', 'unpack', 'dynamic', 'capture', 'frida', 'result', 'raw'],
          description: '默认 health',
        },
        cid: { type: 'string' }, aid: { type: 'string' }, tid: { type: 'string' },
        file: { type: 'string', description: 'APK 路径（开源后端必填，static/source/unpack 都用它）' },
        name: { type: 'string' }, caseNo: { type: 'string' }, casePath: { type: 'string' },
        server: { type: 'string', description: '默认 http://127.0.0.1:9112（仅厂商后端）' },
        argv: { type: 'array', items: { type: 'string' }, description: '子命令参数数组（source/unpack/dynamic/capture/frida/raw）' },
        confirm: { type: 'boolean', description: '状态变更动作必须 true' },
        timeoutMs: { type: 'number', description: '默认 120000' },
        caseDir: { type: 'string', description: '可选：案件目录；原始 JSON 写 artifacts/app' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            backend: { type: 'string' },
            needsConfirm: { type: 'boolean' },
            vendorGap: { type: 'object', additionalProperties: true },
            data: { type: 'object', additionalProperties: true },
            error: { type: 'object', additionalProperties: true },
            output: { type: 'string' },
            artifactPath: { type: 'string' },
            commands: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, v) => {
          if (v.needsConfirm) return [{ type: 'text', text: `${v.action} 是状态变更动作；确认后用 confirm=true 重试。` }];
          const tag = v.backend === 'opensource' ? '（开源 APK 后端）' : '';
          if (!v.ok && !v.data) return [{ type: 'text', text: `dfir_app ${v.action}${tag} 失败：${JSON.stringify(v.error ?? v.output)}` }];
          return [{ type: 'text', text: `dfir_app ${v.action}${tag} ${v.ok ? 'OK' : '部分'}\n${clip(String(v.output ?? ''), MAX_TEXT)}${v.artifactPath ? `\n原始 JSON：${v.artifactPath}` : ''}` }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        let caseDir = '';
        try { caseDir = await resolveCaseDir(base, args.caseDir); } catch { /* app can run before a case */ }
        const auditDir = caseDir ? join(caseDir, 'artifacts', 'app') : '';
        if (auditDir) await mkdir(auditDir, { recursive: true });
        const taskId = `app-${timestamp()}-${Math.random().toString(36).slice(2, 7)}`;
        const r = await runApp({
          action: args.action ?? 'health',
          cid: args.cid ?? '', aid: args.aid ?? '', tid: args.tid ?? '',
          file: args.file ?? '', name: args.name ?? '', caseNo: args.caseNo ?? '', casePath: args.casePath ?? '',
          server: args.server ?? '', auditDir, taskId, argv: args.argv ?? [], confirm: args.confirm === true,
        }, { timeoutMs: Math.max(10000, Math.min(600000, Number(args.timeoutMs ?? 120000))) });
        let artifactPath = '';
        if (auditDir) {
          artifactPath = join(auditDir, `${taskId}.json`);
          await writeFile(artifactPath, JSON.stringify(r, null, 2), 'utf8');
        }
        const out = {
          ok: Boolean(r.ok),
          action: r.action,
          output: r.output ?? '',
          commands: r.commands ?? [],
        };
        if (r.backend) out.backend = String(r.backend);
        if (r.needsConfirm) out.needsConfirm = true;
        if (r.vendorGap && typeof r.vendorGap === 'object') out.vendorGap = r.vendorGap;
        if (r.data !== null && r.data !== undefined) {
          out.data = typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : { value: r.data };
        }
        if (r.error !== null && r.error !== undefined) {
          out.error = typeof r.error === 'object' && !Array.isArray(r.error) ? r.error : { message: String(r.error) };
        }
        if (artifactPath) out.artifactPath = artifactPath;
        return out;
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_verify',
      description:
        'Checker 复核账本：绑定当前答案的 hash，写 verifications.jsonl。' +
        'pass 需要可核对独立性：另一方法在本案留下真实观测，或 ≥2 条能逐字追到答案/观测或带验证维度词的 crossChecks；只写 method 不算。答案后来改了，旧 verdict 自动 stale。Lite 由人工使用，不自动跑。',
      parameters: {
        questionId: { type: 'string', required: true },
        verdict: { type: 'string', required: true, enum: ['pass', 'fail', 'insufficient'] },
        basis: { type: 'string', required: true, description: 'Checker 自己重读/重跑得到的独立证据' },
        method: { type: 'string', description: '独立方法，如 ges/wsl-mount/raw/sqlcipher/vol/tshark' },
        crossChecks: { type: 'array', items: { type: 'string' }, description: '独立旁证列表' },
        notes: { type: 'string' },
        selfCheck: { type: 'boolean', description: 'Lite/人工自查时 true；Pro 独立复核不要填' },
        actor: { type: 'string', description: '默认 checker' },
        caseDir: { type: 'string' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            questionId: { type: 'string', required: true },
            verdict: { type: 'string', required: true },
            answerHash: { type: 'string', required: true },
            independent: { type: 'boolean' },
            selfCheck: { type: 'boolean' },
            verified: { type: 'number' },
            total: { type: 'number' },
          },
        },
        render: (_args, v) => [{ type: 'text', text: `${v.questionId} → ${v.verdict}（已验证 ${v.verified}/${v.total}${v.independent ? '' : '，single-source'}）` }],
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        return verifyAnswer(caseDir, {
          questionId: args.questionId,
          verdict: args.verdict,
          basis: args.basis,
          method: args.method ?? '',
          crossChecks: args.crossChecks ?? [],
          notes: args.notes ?? '',
          selfCheck: Boolean(args.selfCheck),
          actor: args.actor ?? 'checker',
        });
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_writeup',
      description:
        '答案/WP 账本：用户需要比赛 WP 或逐字答案时，保存 writeups/<qid>.md，校验 ≥100 字、逐字 submitValue/answerFormat、Checker pass；' +
        '只有 ready 的 WP 才允许 dfir_submission precheck。默认日常/IR 不要求 WP/格式，用 dfir_report。Writer 不调用平台 submit_answer。',
      parameters: {
        action: { type: 'string', enum: ['save', 'validate', 'list'], description: '默认 save' },
        questionId: { type: 'string', description: 'save/validate 必填' },
        content: { type: 'string', description: 'WP 正文：答案、依据、取证步骤、交叉验证、限制；≥100 字' },
        answerFormat: { type: 'string', description: '平台逐字格式；缺省读 dfir_answer.answerFormat' },
        submitValue: { type: 'string', description: '平台逐字提交值；缺省读 dfir_answer.submitValue，再退 answer' },
        checkerVerdict: { type: 'string', description: '可选：建议 pass；实际仍以 verifications.jsonl 为准' },
        notes: { type: 'string' },
        caseDir: { type: 'string' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            questionId: { type: 'string' },
            path: { type: 'string' },
            status: { type: 'string' },
            chars: { type: 'number' },
            submitValue: { type: 'string' },
            answerFormat: { type: 'string' },
            errors: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'string' } },
            writeups: { type: 'array', items: { type: 'object', additionalProperties: true } },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => {
          if (v.action === 'list') return [{ type: 'text', text: `WP：${(v.writeups ?? []).length} 个\n${(v.writeups ?? []).map((w) => `${w.questionId} ${w.status} ${w.chars}字`).join('\n')}` }];
          const lines = [`${v.questionId} WP → ${v.status}（${v.chars ?? 0} 字）`];
          if (v.path) lines.push(`文件：${v.path}`);
          if (v.submitValue) lines.push(`提交值：${v.submitValue}`);
          if (v.errors?.length) lines.push(...v.errors.map((e) => `错误：${e}`));
          if (v.warnings?.length) lines.push(...v.warnings.map((w) => `注意：${w}`));
          return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const action = args.action ?? 'save';
        if (action === 'list') {
          return { ok: true, action, writeups: await listWriteups(caseDir) };
        }
        if (!args.questionId) throw new Error('dfir_writeup requires questionId');
        if (action === 'validate') {
          const r = await validateWriteup(caseDir, {
            questionId: args.questionId,
            submitValue: args.submitValue ?? '',
            answerFormat: args.answerFormat ?? '',
            mode: RUNTIME_MODE,
          });
          return { ok: r.ok, action, ...r };
        }
        if (action !== 'save') throw new Error(`unknown dfir_writeup action: ${action}`);
        if (!args.content) throw new Error('dfir_writeup save requires content');
        const r = await saveWriteup(caseDir, {
          questionId: args.questionId,
          content: args.content,
          answerFormat: args.answerFormat ?? '',
          submitValue: args.submitValue ?? '',
          checkerVerdict: args.checkerVerdict ?? 'auto',
          notes: args.notes ?? '',
          mode: RUNTIME_MODE,
        });
        return { ok: r.status === 'ready', action, ...r };
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_submission',
      description:
        '平台提交门禁（仅在用户明确要求比赛/竞技场/平台提交时使用）：precheck 检查本地 answer + 独立 Checker pass + ready WP + 精确 submitValue + 错误预算；' +
        '只有 Lead 在 allowed=true 后才能调用平台 submit_answer，随后 record 正确/错误/冷却。日常/IR 不要调用。',
      parameters: {
        action: { type: 'string', enum: ['precheck', 'record', 'list'], description: '默认 precheck' },
        questionId: { type: 'string', description: 'precheck/record 必填' },
        submitValue: { type: 'string', description: '平台逐字提交值' },
        answerFormat: { type: 'string', description: '平台逐字格式' },
        result: { type: 'string', enum: ['correct', 'wrong', 'cooldown', 'error'], description: 'record 必填' },
        platform: { type: 'string', description: '如 didctf' },
        note: { type: 'string' },
        newEvidence: { type: 'string', description: '同题已错 1 次时，第二次提交必须写新增证据' },
        formatRechecked: { type: 'boolean', description: '同题已错 1 次时，第二次提交必须重新核过 answer_format' },
        caseDir: { type: 'string' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            questionId: { type: 'string' },
            allowed: { type: 'boolean' },
            reasons: { type: 'array', items: { type: 'string' } },
            submitValue: { type: 'string' },
            answerFormat: { type: 'string' },
            attempts: { type: 'object', additionalProperties: true },
            checker: { type: 'object', additionalProperties: true },
            writeup: { type: 'object', additionalProperties: true },
            questions: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'string' } },
            result: { type: 'string' },
            next: { type: 'string' },
            gateWasAllowed: { type: 'boolean' },
            records: { type: 'array', items: { type: 'object', additionalProperties: true } },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => {
          if (v.action === 'list') return [{ type: 'text', text: `提交记录：${(v.records ?? []).length} 条` }];
          if (v.action === 'record') {
            const a = v.attempts ?? {};
            return [{ type: 'text', text: `${v.questionId} → ${v.result}（正确 ${a.correct ?? 0}/错误 ${a.wrong ?? 0}/冷却 ${a.cooldown ?? 0}）；下一步：${v.next ?? ''}` }];
          }
          const lines = [`${v.questionId} 提交门禁：${v.allowed ? 'ALLOWED' : 'BLOCKED'}`];
          if (v.submitValue) lines.push(`提交值：${v.submitValue}`);
          if (v.reasons?.length) lines.push(...v.reasons.map((r) => `阻断：${r}`));
          return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
        },
      },
      async execute(args, exec) {
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const action = args.action ?? 'precheck';
        if (action === 'list') {
          return { ok: true, action, records: await readSubmissions(caseDir) };
        }
        if (!args.questionId) throw new Error('dfir_submission requires questionId');
        if (action === 'record') {
          if (!args.result) throw new Error('dfir_submission record requires result');
          const r = await recordSubmission(caseDir, {
            questionId: args.questionId,
            result: args.result,
            submitValue: args.submitValue ?? '',
            answerFormat: args.answerFormat ?? '',
            platform: args.platform ?? '',
            note: args.note ?? '',
            mode: RUNTIME_MODE,
          });
          return { ok: true, action, ...r };
        }
        if (action !== 'precheck') throw new Error(`unknown dfir_submission action: ${action}`);
        const r = await precheckSubmission(caseDir, {
          questionId: args.questionId,
          submitValue: args.submitValue ?? '',
          answerFormat: args.answerFormat ?? '',
          newEvidence: args.newEvidence ?? '',
          formatRechecked: Boolean(args.formatRechecked),
          mode: RUNTIME_MODE,
        });
        const out = { ok: r.allowed, action, ...r };
        if (out.checker == null) delete out.checker;
        return out;
      },
    }),
  );

  register(
    defineTool({
      name: 'dfir_wiki',
      description:
        '案后经验库（WikiSkill 安全版，仅 post-case 复盘用）：raw 快照 / patterns / proposals / skill-impact + 验证门禁。' +
        '运行时取证 agent 不应读 wiki；只产出提案，不自动改技能。只有 Maintainer/Proposer/Lead 复盘时用。',
      parameters: {
        action: { type: 'string', enum: ['status', 'list', 'ingest', 'pattern', 'propose', 'gate'], description: '默认 status' },
        caseDir: { type: 'string', description: 'ingest 用：案件目录；默认最近案件' },
        title: { type: 'string' },
        kind: { type: 'string', description: 'pattern 类型：failure|success|finding|checklist' },
        caseId: { type: 'string' },
        questionId: { type: 'string' },
        symptom: { type: 'string' },
        rootCause: { type: 'string' },
        workaround: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        evidenceRefs: { type: 'array', items: { type: 'string' } },
        source: { type: 'string' },
        targetSkill: { type: 'string', description: 'propose 用：只改一个 skill' },
        purpose: { type: 'string' },
        diff: { type: 'string', description: 'propose 用：atomic unified diff/补丁文本；不会自动应用' },
        patterns: { type: 'array', items: { type: 'string' }, description: 'propose 用：motivating pattern ids' },
        proposalId: { type: 'string', description: 'gate 用' },
        decision: { type: 'string', enum: ['accepted', 'rejected'], description: 'gate 用' },
        validationCommand: { type: 'string', description: 'gate 用：实际验证命令/套件' },
        score: { type: 'number', description: 'gate 用：validation score' },
        baseline: { type: 'number', description: 'gate 用：baseline score' },
        notes: { type: 'string' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            root: { type: 'string' },
            patterns: { type: 'array', items: { type: 'object', additionalProperties: true } },
            proposals: { type: 'array', items: { type: 'object', additionalProperties: true } },
            cases: { type: 'number' },
            logs: { type: 'boolean' },
            skillImpact: { type: 'boolean' },
            caseId: { type: 'string' },
            path: { type: 'string' },
            questions: { type: 'number' },
            submissions: { type: 'number' },
            writeups: { type: 'number' },
            id: { type: 'string' },
            title: { type: 'string' },
            targetSkill: { type: 'string' },
            status: { type: 'string' },
            proposalId: { type: 'string' },
            decision: { type: 'string' },
            score: { type: 'number' },
            baseline: { type: 'number' },
            validationCommand: { type: 'string' },
            applyStatus: { type: 'string' },
            skillImpactPath: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => {
          if (v.action === 'list') {
            const lines = [`patterns=${(v.patterns ?? []).length} proposals=${(v.proposals ?? []).length}`];
            for (const p of v.patterns ?? []) lines.push(`pattern: ${p.id} ${p.title ?? ''}`);
            for (const p of v.proposals ?? []) lines.push(`proposal: ${p.id}`);
            return [{ type: 'text', text: clip(lines.join('\n'), MAX_TEXT) }];
          }
          if (v.action === 'gate') return [{ type: 'text', text: `${v.proposalId} → ${v.decision}（score=${v.score ?? 'n/a'} baseline=${v.baseline ?? 'n/a'}；apply=${v.applyStatus}）` }];
          if (v.action === 'ingest') return [{ type: 'text', text: `ingested ${v.caseId} → ${v.path}（${v.questions} 题 / ${v.submissions} 提交 / ${v.writeups} WP）` }];
          if (v.action === 'propose') return [{ type: 'text', text: `proposal ${v.id} → ${v.targetSkill}（${v.status}）；不会自动应用` }];
          if (v.action === 'pattern') return [{ type: 'text', text: `pattern ${v.id} → ${v.path}` }];
          if (v.status) return [{ type: 'text', text: v.status }];
          return [{ type: 'text', text: `wiki ${v.root ?? ''}：${v.cases ?? 0} cases / ${v.patterns ?? 0} patterns / ${v.proposals ?? 0} proposals` }];
        },
      },
      async execute(args, exec) {
        const action = args.action ?? 'status';
        if (action === 'status') return { ok: true, action, status: 'case-local Raw; global Wiki is available only in a separate post-case review' };
        if (action === 'list') {
          const [patterns, proposals, root] = await Promise.all([listPatterns(), listProposals(), wikiStatus()]);
          return { ok: true, action, root: root.root, patterns, proposals };
        }
        if (action === 'ingest') {
          const base = workspaceOf(ctx, exec);
          const caseDir = await resolveCaseDir(base, args.caseDir);
          const r = await captureLiteExperience(caseDir);
          return { ok: true, action, caseId: r.caseId, path: r.path, questions: r.questions, submissions: 0, writeups: 0 };
        }
        if (action === 'pattern') {
          const r = await addPattern({
            title: args.title,
            kind: args.kind ?? 'finding',
            caseId: args.caseId ?? '',
            questionId: args.questionId ?? '',
            symptom: args.symptom ?? '',
            rootCause: args.rootCause ?? '',
            workaround: args.workaround ?? '',
            tags: args.tags ?? [],
            evidenceRefs: args.evidenceRefs ?? [],
            source: args.source ?? '',
          });
          return { ok: true, action, ...r };
        }
        if (action === 'propose') {
          const r = await proposeSkill({
            targetSkill: args.targetSkill,
            title: args.title,
            purpose: args.purpose ?? '',
            diff: args.diff ?? '',
            patterns: args.patterns ?? [],
            notes: args.notes ?? '',
          });
          return { ok: true, action, ...r };
        }
        if (action === 'gate') {
          const r = await gateProposal({
            proposalId: args.proposalId,
            decision: args.decision,
            validationCommand: args.validationCommand ?? '',
            score: args.score,
            baseline: args.baseline,
            notes: args.notes ?? '',
          });
          const out = { ok: true, action, ...r };
          if (out.score == null) delete out.score;
          if (out.baseline == null) delete out.baseline;
          return out;
        }
        throw new Error(`unknown dfir_wiki action: ${action}`);
      },
    }),
  );

  // ── dfir_board ────────────────────────────────────────────────────────────
  //
  // The case-level blackboard: an append-only record of what this CASE has
  // established, readable and writable by every session bound to the case —
  // unlike `runtime-state.json`, which is a single-owner execution state.
  //
  // This is the write channel a section worker needs. Without it a worker can
  // neither publish a finding nor (because `dfir_answer` requires a bound flow,
  // and binding takes the execution state away from the lead) record an answer
  // at all. A real session did 87 `wsl` calls, 1 `dfir_note` and 0
  // `dfir_answer` while the answer was already on screen.
  //
  // It deliberately does NOT require a flow binding: it reads `case.json` only,
  // so a worker can contribute without disturbing the lead's execution state.
  register(
    defineTool({
      name: 'dfir_board',
      description:
        '案件级黑板：记录「本案已确认的事实」（artifact/timeline/cred/结论/方法论/clue/absence/limitation）。' +
        '与 dfir_note 的分工：note 记过程，board 记已确认、可被取代的事实。' +
        '追加式：事实可被取代（supersedes）但永不删除，被取代的仍可查。' +
        '不需要绑定执行态，因此 worker 也能读写——这是多 agent 共享情报的通道。',
      parameters: {
        action: { type: 'string', enum: ['write', 'list', 'show', 'active'], description: '默认 list' },
        kind: {
          type: 'string',
          enum: ['artifact', 'timeline', 'cred', 'conclusion', 'method', 'clue', 'absence', 'limitation'],
          description: 'write 必填：这条事实是什么类型',
        },
        title: { type: 'string', description: 'write 必填：2-10 字标签，会进每步注入' },
        description: { type: 'string', description: 'write 必填：一句话摘要（含关键值），会进每步注入' },
        doc: { type: 'string', description: 'write 可选：完整证据链（命令/输出/偏移/复核步骤）；不进注入，按需 show 读' },
        status: {
          type: 'string',
          enum: ['confirmed', 'probable', 'unconfirmed', 'disputed'],
          description: '默认 confirmed（clue 默认 unconfirmed）；retracted 只能由 supersedes 产生',
        },
        supersedes: { type: 'array', items: { type: 'string' }, description: 'write 可选：被本条取代的旧条目 id 列表' },
        artifactPath: { type: 'string', description: 'write 可选：本条依据的产物路径（结论 conclusion 必填）' },
        locator: { type: 'string', description: 'write 可选：产物内的定位（表/键/行号/偏移）；结论 conclusion 必填' },
        command: { type: 'string', description: 'write 可选：产生该产物的命令' },
        evidenceRefs: { type: 'array', items: { type: 'string' }, description: 'write 可选：已登记 ev-N' },
        importance: { type: 'number', description: 'write 可选：0-1，越高越不容易被注入截断（默认 0.5）' },
        id: { type: 'string', description: 'show 必填：条目 id' },
        caseDir: { type: 'string', description: '可选：案件目录；默认最近一次开立的案件' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            id: { type: 'string' },
            kind: { type: 'string' },
            status: { type: 'string' },
            total: { type: 'number' },
            active: { type: 'number' },
            retired: { type: 'number' },
            text: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, v) => [{ type: 'text', text: clip(v.text ?? v.error ?? '', MAX_TEXT) }],
      },
      async execute(args, exec) {
        const action = args.action ?? 'list';
        const base = workspaceOf(ctx, exec);
        const caseDir = await resolveCaseDir(base, args.caseDir);
        const board = await import('./board.js');

        if (action === 'write') {
          const entry = await board.writeEntry(caseDir, {
            kind: args.kind,
            title: args.title,
            description: args.description,
            doc: args.doc,
            status: args.status,
            supersedes: args.supersedes,
            evidenceRefs: args.evidenceRefs,
            importance: args.importance,
            anchor: {
              artifactPath: args.artifactPath,
              locator: args.locator,
              command: args.command,
            },
            by: String(args.actor ?? args.by ?? 'agent'),
          });
          const entries = await board.readBoard(caseDir);
          const active = board.activeEntries(entries);
          const supersededNote = entry.supersedes.length
            ? `\n已取代：${entry.supersedes.join(', ')}（旧条目保留可查，状态 retracted）`
            : '';
          return {
            action,
            id: entry.id,
            kind: entry.kind,
            status: entry.status,
            total: entries.length,
            active: active.length,
            retired: entries.length - active.length,
            text: `已写入黑板 ${entry.id} [${entry.kind}] ${entry.title}（${entry.status}）\n` +
              `黑板共 ${entries.length} 条，其中生效 ${active.length} 条${supersededNote}`,
          };
        }

        if (action === 'show') {
          if (!args.id) throw new Error('dfir_board show 需要 id');
          const entries = await board.readBoard(caseDir);
          const entry = entries.find((e) => e.id === args.id);
          if (!entry) {
            const ids = entries.map((e) => e.id).slice(0, 12);
            throw new Error(`黑板没有 ${args.id}；已有：${ids.join(', ') || '(空)'}`);
          }
          return { action, id: entry.id, kind: entry.kind, status: entry.status, total: entries.length,
            text: board.renderEntry(entry, entries) };
        }

        const entries = await board.readBoard(caseDir);
        const active = board.activeEntries(entries);
        if (action === 'active') {
          // The injection-facing view: bounded, ranked, and honest about hiding.
          return {
            action,
            total: entries.length,
            active: active.length,
            retired: entries.length - active.length,
            text: board.renderBoard(entries, { budget: textBudget.state ?? 1200 }) || '（黑板为空）',
          };
        }
        if (action === 'list') {
          return {
            action,
            total: entries.length,
            active: active.length,
            retired: entries.length - active.length,
            text: entries.length
              ? `${board.renderList(entries)}\n\n共 ${entries.length} 条，生效 ${active.length} 条，已取代 ${entries.length - active.length} 条`
              : '（黑板为空：本案件还没有已确认事实。用 dfir_board write 记录第一条。）',
          };
        }
        throw new Error(`unknown dfir_board action: ${action}`);
      },
    }),
  );
  // Swap the surface when the live model class changes (a profile moved between
  // machines, or a session switched models). Removing a tool mid-session is a
  // host tool-removal, which DSH supports; the four Lite tools (scope/source/
  // tools/archive) are registered by the runtime and always stay.
  function setToolset(modelClass) {
    const full = process.env.DFIR_FULL_TOOLSET === '1' || modelClass !== 'local';
    if (full !== toolsetFull) {
      toolsetFull = full;
      for (const [name, entry] of registrations) {
        const want = full || CORE_TOOL_NAMES.has(name);
        if (want && !entry.dispose) entry.dispose = lite.register(entry.definition);
        else if (!want && entry.dispose) {
          entry.dispose();
          entry.dispose = null;
        }
      }
    }
    let visible = 0;
    for (const entry of registrations.values()) if (entry.dispose) visible += 1;
    return { full, visible: visible + 4 };
  }
  setToolset(modelClass);

  // The preset re-derives the model class every turn; hand back a setter so the
  // per-call clip follows the LIVE model instead of freezing the build-time
  // guess. (The tool-result pruner is a host plugin row and remains build-time;
  // preset-entry logs a warning when the live class differs.)
  return {
    setToolset,
    setBudget(next) {
      if (!next) return;
      MAX_TEXT = Math.max(600, Number(next.output) || MAX_TEXT);
      textBudget.output = Number(next.output) || textBudget.output;
      if (next.state) {
        textBudget.state = Number(next.state);
        flowOptions.stateBudget = textBudget.state;
      }
      if (next.pruner) textBudget.pruner = next.pruner;
    },
  };
}
