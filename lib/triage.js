/**
 * Cost-aware question triage for the single-agent Lite mode.
 *
 * The file is deliberately plain JSON inside the case directory: the local
 * model can read it without a service, and a crash never loses the queue.
 *
 * Design:
 *   - `dfir_open` seeds one item per question with a heuristic cost/route.
 *   - `dfir_triage` lets the agent correct cost/route/status.
 *   - low/medium work is surfaced first; high-cost work stays deferred until
 *     the agent or user explicitly chooses it.
 *   - `dfir_answer` marks the item done/blocked automatically.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const TRIAGE_FILE = 'triage.json';
export const COST_LEVELS = ['low', 'medium', 'high'];
export const ROUTE_KINDS = ['static', 'mount', 'emulate', 'ocr', 'correlate', 'decrypt', 'unknown'];
export const TRIAGE_STATUSES = ['pending', 'in_progress', 'deferred', 'blocked', 'done'];

const COST_ORDER = { low: 0, medium: 1, high: 2 };
const DEFAULT_HORIZON = { low: 2, medium: 5, high: 12 };
const DEFAULT_CONFIDENCE = { low: 0.35, medium: 0.28, high: 0.18 };
const DEFAULT_CONTEXT = { low: 0.1, medium: 0.2, high: 0.3 };

function clamp(n, lo = 0, hi = 1) {
  const x = Number(n);
  if (!Number.isFinite(x)) return lo;
  return Math.min(hi, Math.max(lo, x));
}

/**
 * Difficulty index adapted from PentestGPT v2's TDA: horizon, evidence
 * confidence, context load, historical success. Higher = harder.
 */
export function computeTdi(item = {}) {
  const cost = COST_LEVELS.includes(item.cost) ? item.cost : 'medium';
  const horizon = Number.isFinite(Number(item.horizon)) ? Number(item.horizon) : DEFAULT_HORIZON[cost];
  const confidence = clamp(item.confidence ?? DEFAULT_CONFIDENCE[cost]);
  const contextLoad = clamp(item.contextLoad ?? DEFAULT_CONTEXT[cost]);
  const attempts = Math.max(0, Number(item.attempts) || 0);
  const success = attempts === 0 ? 0.5 : Math.max(0, 1 - attempts * 0.25);
  const tdi = 0.3 * clamp(horizon / 20) + 0.3 * (1 - confidence) + 0.2 * contextLoad + 0.2 * (1 - success);
  return Math.round(tdi * 1000) / 1000;
}

function withTdi(item) {
  return { ...item, tdi: computeTdi(item) };
}


/**
 * Cheap, deterministic evidence domains first. High-cost triggers win: an
 * image/OCR or emulation question must not be classified low just because its
 * wording also contains "文件".
 */
export function classifyCost(text = '') {
  const s = String(text);
  const high = /(OCR|ocr|图片|截图|照片|图像|视频|音频|内存|memory|memdump|仿真|模拟|启动|boot|多检材|跨检材|加密|解密|密钥|密码|口令|爆破|破解|暴力|全盘|遍历|时间线|关联|correlation|pcap|流量|大文件|运行时|运行态|容器镜像|容器层|业务库)/;
  const low = /(文件名|路径|型号|版本|服务|systemd|注册表|registry|配置|进程|端口|账号|用户|哈希|sha|md5|时间戳|大小|数量|数据库|sql|查询|字符串|命令|日志|浏览器|最近|mft|evtx|usb|快捷方式|安装包|apk)/i;
  if (high.test(s)) return 'high';
  if (low.test(s)) return 'low';
  return 'medium';
}

/** Initial route suggestion; the agent may correct it after inspecting data. */
export function classifyRoute(text = '') {
  const s = String(text);
  if (/(OCR|ocr|图片|截图|照片|图像)/.test(s)) return 'ocr';
  if (/(内存|memory|memdump)/i.test(s)) return 'mount';
  if (/(仿真|模拟|启动|boot|服务器|server|容器|container)/.test(s)) return 'emulate';
  if (/(加密|解密|密钥|密码|口令|爆破|破解)/.test(s)) return 'decrypt';
  if (/(多检材|跨检材|时间线|关联|correlation)/.test(s)) return 'correlate';
  if (/(挂载|mount|镜像|image|e01|raw|vmdk|qcow2)/i.test(s)) return 'mount';
  return 'static';
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    items: raw.items
      .filter((x) => x && typeof x.questionId === 'string' && x.questionId.trim())
      .map((x) => {
        const cost = COST_LEVELS.includes(x.cost) ? x.cost : 'medium';
        return withTdi({
          questionId: String(x.questionId),
          text: String(x.text ?? ''),
          cost,
          route: ROUTE_KINDS.includes(x.route) ? x.route : 'unknown',
          status: TRIAGE_STATUSES.includes(x.status) ? x.status : 'pending',
          horizon: Number.isFinite(Number(x.horizon)) ? Number(x.horizon) : DEFAULT_HORIZON[cost],
          confidence: clamp(x.confidence ?? DEFAULT_CONFIDENCE[cost]),
          attempts: Math.max(0, Number(x.attempts) || 0),
          contextLoad: clamp(x.contextLoad ?? DEFAULT_CONTEXT[cost]),
          dependsOn: Array.isArray(x.dependsOn) ? x.dependsOn.map(String) : [],
          note: String(x.note ?? ''),
          updatedAt: typeof x.updatedAt === 'string' ? x.updatedAt : '',
        });
      }),
  };
}

/**
 * Read triage.json.
 *
 * The old version returned null for *every* failure, so a single truncated or
 * half-written file looked exactly like "there is no queue yet" and the next
 * `init` silently rebuilt the queue — discarding deferrals, cost overrides and
 * attempt counters without a word. A missing file is still null (that is a
 * first run); an unreadable one is now preserved and reported.
 */
export async function readTriage(caseDir) {
  const path = join(caseDir, TRIAGE_FILE);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`triage.json 无法读取（${error?.code || error?.message}）：先修复或移走 ${path}，不要直接重建队列`);
  }
  try {
    return normalizeState(JSON.parse(text));
  } catch {
    const aside = `${path}.corrupt-${Date.now()}`;
    await writeFile(aside, text, 'utf8').catch(() => {});
    throw new Error(`triage.json 解析失败，已另存为 ${aside}；请人工修复后重试，不要静默重建队列`);
  }
}

/**
 * Exported for the Lite scheduler: it used to overwrite `triage.json` with the
 * generic `atomicJson`, which has no retry for the Windows "rename over an
 * existing file" EPERM. Keeping every queue write on this one path is the point
 * — a queue file written by a second, weaker writer is a queue that can vanish.
 */
export async function writeTriage(caseDir, state) {
  await mkdir(dirname(join(caseDir, TRIAGE_FILE)), { recursive: true });
  state.updatedAt = new Date().toISOString();
  // Same temp-then-rename discipline as writeJson: a truncated queue file used
  // to make readTriage return null and wipe the queue on the next init.
  const path = join(caseDir, TRIAGE_FILE);
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmp, path);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error?.code)) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    await rm(path, { force: true });
    await rename(tmp, path);
  }
  return state;
}

export function summarizeTriage(state) {
  const items = state?.items ?? [];
  const byStatus = Object.fromEntries(TRIAGE_STATUSES.map((s) => [s, 0]));
  const byCost = Object.fromEntries(COST_LEVELS.map((c) => [c, 0]));
  for (const item of items) {
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    byCost[item.cost] = (byCost[item.cost] ?? 0) + 1;
  }
  const tdis = items.map((x) => (Number.isFinite(x.tdi) ? x.tdi : computeTdi(x)));
  return {
    total: items.length,
    byStatus,
    byCost,
    avgTdi: tdis.length ? Math.round((tdis.reduce((a, b) => a + b, 0) / tdis.length) * 1000) / 1000 : 0,
    highTdi: tdis.filter((x) => x >= 0.7).length,
  };
}

/**
 * Seed/merge the queue from case questions. Existing status/cost/route/note is
 * preserved so a re-open never erases local-model progress.
 */
export async function initTriage(caseDir, caseObj) {
  const before = await readTriage(caseDir);
  const byId = new Map((before?.items ?? []).map((x) => [x.questionId, x]));
  const questions = Array.isArray(caseObj?.questions) ? caseObj.questions : [];
  const items = questions.map((q) => {
    const old = byId.get(String(q.id));
    const cost = old?.cost ?? classifyCost(q.text);
    return withTdi({
      questionId: String(q.id),
      text: String(q.text ?? old?.text ?? ''),
      cost,
      route: old?.route ?? classifyRoute(q.text),
      status: old?.status ?? 'pending',
      horizon: old?.horizon ?? DEFAULT_HORIZON[cost],
      confidence: old?.confidence ?? DEFAULT_CONFIDENCE[cost],
      attempts: old?.attempts ?? 0,
      contextLoad: old?.contextLoad ?? DEFAULT_CONTEXT[cost],
      dependsOn: old?.dependsOn ?? [],
      note: old?.note ?? '',
      updatedAt: old?.updatedAt ?? '',
    });
  });
  const state = await writeTriage(caseDir, { version: 1, updatedAt: '', items });
  return { ...summarizeTriage(state), items: state.items };
}

export async function updateTriage(
  caseDir,
  { questionId, cost, route, status, note, horizon, confidence, attempts, contextLoad, dependsOn },
) {
  const state = (await readTriage(caseDir)) ?? { version: 1, updatedAt: '', items: [] };
  const item = state.items.find((x) => x.questionId === String(questionId));
  if (!item) throw new Error(`triage item not found: ${questionId}`);
  if (cost !== undefined && !COST_LEVELS.includes(cost)) throw new Error(`invalid cost: ${cost}`);
  if (route !== undefined && !ROUTE_KINDS.includes(route)) throw new Error(`invalid route: ${route}`);
  if (status !== undefined && !TRIAGE_STATUSES.includes(status)) throw new Error(`invalid status: ${status}`);
  if (cost !== undefined) item.cost = cost;
  if (route !== undefined) item.route = route;
  if (status !== undefined) item.status = status;
  if (note !== undefined) item.note = String(note);
  if (horizon !== undefined) item.horizon = Math.max(0, Number(horizon) || 0);
  if (confidence !== undefined) item.confidence = clamp(confidence);
  if (attempts !== undefined) item.attempts = Math.max(0, Number(attempts) || 0);
  if (contextLoad !== undefined) item.contextLoad = clamp(contextLoad);
  if (dependsOn !== undefined) item.dependsOn = (Array.isArray(dependsOn) ? dependsOn : []).map(String);
  item.updatedAt = new Date().toISOString();
  Object.assign(item, withTdi(item));
  await writeTriage(caseDir, state);
  return { item, summary: summarizeTriage(state) };
}

/** Mark a question done/blocked without requiring the agent to call another tool. */
export async function markTriage(caseDir, questionId, status, note) {
  const state = await readTriage(caseDir);
  if (!state) return null;
  const item = state.items.find((x) => x.questionId === String(questionId));
  if (!item) return null;
  if (TRIAGE_STATUSES.includes(status)) item.status = status;
  if (status === 'blocked') item.attempts = (item.attempts ?? 0) + 1;
  if (note !== undefined) item.note = String(note).slice(0, 240);
  item.updatedAt = new Date().toISOString();
  Object.assign(item, withTdi(item));
  await writeTriage(caseDir, state);
  return item;
}

/**
 * Next question to work on. Cheap/medium first; high-cost items are surfaced
 * only when explicitly requested, so the agent does not silently jump into a
 * multi-hour OCR/emulation path.
 */
export async function nextTriage(caseDir, { includeHigh = false, includeDeferred = false } = {}) {
  const state = await readTriage(caseDir);
  if (!state) return { done: false, next: null, reason: 'triage-missing', askUser: false };
  const active = state.items.filter((x) => {
    if (x.status === 'done') return false;
    if (x.status === 'blocked') return false;
    if (x.status === 'deferred' && !includeDeferred) return false;
    if (x.cost === 'high' && !includeHigh) return false;
    return true;
  });
  active.sort((a, b) => (COST_ORDER[a.cost] - COST_ORDER[b.cost]) || (a.tdi ?? computeTdi(a)) - (b.tdi ?? computeTdi(b)) || a.questionId.localeCompare(b.questionId));
  if (active.length) {
    const next = active.find((x) => x.status === 'in_progress') ?? active[0];
    return {
      done: false,
      next,
      reason: next.status === 'in_progress' ? 'in-progress' : 'next-low-cost',
      askUser: false,
      summary: summarizeTriage(state),
    };
  }
  const highRemaining = state.items.filter((x) => x.cost === 'high' && !['done', 'blocked'].includes(x.status));
  const highPending = highRemaining.filter((x) => x.status !== 'deferred');
  const deferredRemaining = state.items.filter((x) => x.status === 'deferred');
  return {
    done: state.items.length > 0 && state.items.every((x) => ['done', 'blocked'].includes(x.status)),
    next: null,
    reason: highPending.length ? 'high-cost-only' : deferredRemaining.length ? 'deferred-only' : 'all-done',
    askUser: highPending.length > 0 || deferredRemaining.length > 0,
    high: highPending.map((x) => x.questionId),
    deferred: deferredRemaining.map((x) => x.questionId),
    summary: summarizeTriage(state),
  };
}

/** Issues for dfir_check: missing/deferred/high-cost queue state. */
export function triageIssues(state, { answers } = {}) {
  const issues = [];
  if (!state || state.items.length === 0) {
    issues.push({ code: 'triage-missing', ref: 'triage', message: '没有 triage 队列；先调用 dfir_triage action=init' });
    return issues;
  }
  for (const item of state.items) {
    if (item.status === 'deferred') {
      issues.push({ code: 'triage-deferred', ref: item.questionId, message: `${item.questionId} 被 deferred（${item.note || '等待高成本路径'}）` });
    }
    if (item.cost === 'high' && item.status === 'pending') {
      issues.push({ code: 'triage-high-pending', ref: item.questionId, message: `${item.questionId} 是高成本题，先做低成本题，再决定是否继续` });
    }
    if ((item.tdi ?? computeTdi(item)) >= 0.7 && !['done', 'blocked'].includes(item.status)) {
      issues.push({ code: 'triage-high-tdi', ref: item.questionId, message: `${item.questionId} 的 TDI=${item.tdi ?? computeTdi(item)}，考虑换路径或问用户` });
    }
    if ((item.attempts ?? 0) >= 3 && !['done', 'blocked'].includes(item.status)) {
      issues.push({ code: 'triage-repeated-failure', ref: item.questionId, message: `${item.questionId} 已失败 ${item.attempts} 次，停止原地重试` });
    }
    if (item.status === 'blocked' && ['static', 'mount'].includes(item.route)) {
      issues.push({
        code: 'blocked-without-dynamic',
        ref: item.questionId,
        message: `${item.questionId} 已 blocked，但 route=${item.route}；先尝试 dfir_emulate/dfir_media/correlate，或记录动态不可行原因`,
      });
    }
  }
  return issues;
}
