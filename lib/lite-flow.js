/** Durable Lite execution state. A compaction summary never owns case truth. */
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile, rename, open } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { readAnswers, readCase } from './case-store.js';
import { profileDir } from './dsh-home.js';
import { evidenceFingerprint, readJson, listCheckpoints,loadCheckpoint,planCheckpoints } from './checkpoint-v4.js';
import { repeatGate, recordCallResult } from './lite-loop.js';
import { isIntakeQuestion, questionCoverage } from './lite-task.js';
import { pickRecipe } from './recipes.js';
// triage.json has exactly one writer contract (EEXIST/EPERM retry for the
// Windows rename-over-existing case); the flow's projection is one of its
// writers, so it must not keep a second, weaker copy of that logic.
import { writeTriage, initTriage } from './triage.js';

export const flows = new Map();
const hooks = new WeakSet();
export const hashValue = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const now = () => new Date().toISOString();
const clone = x => JSON.parse(JSON.stringify(x));
// Snapshot sources whose contract is "append only". Their bytes must be a
// *prefix* of the live file at resume time, not the whole file: answers,
// claims and progress legitimately grow after the anchor was taken.
const APPEND_ONLY_SOURCES = new Set(['answers.jsonl', 'claims.jsonl', 'progress.jsonl']);
// Sources the plugin's own tools rewrite while the case is being worked on.
// `dfir_source inspect`, `dfir_mount` and `dfir_emulate` re-stamp scope.json,
// mounts.json and vms.json on every call (inspectedAt, artifact paths, mount
// route, VM ids), and `project()` advances triage.json statuses as answers land.
// An exact-hash anchor for them is stale the moment the next evidence inspection
// or projection runs. Treating that drift as tampering dead-locked whole cases —
// phase=recovery_failed, every tool but dfir_checkpoint refusing to run, and the
// only repair (resume) re-running the same comparison — which is what INC-008
// records. These files are runtime state, not the answer ledger: evidence
// identity is verified separately against `state.fingerprint`, so a drift here
// is recorded as an audit event and re-anchored, not fatal.
const RUNTIME_SOURCES = new Set(['scope.json', 'mounts.json', 'vms.json', 'triage.json']);
// `project()` rewrites triage.json on every tool call, changing nothing but the
// `updatedAt` bookkeeping stamp. Hashing those raw bytes would make every
// legitimate resume after a projection look like tampering, so both the anchor
// and the check hash the document with that one field removed.
const VOLATILE_JSON_SOURCES = new Set(['triage.json']);
function sourceBytes(name, data) {
  if (!VOLATILE_JSON_SOURCES.has(name)) return data;
  try {
    const value = JSON.parse(data.toString('utf8'));
    if (!value || typeof value !== 'object') return data;
    delete value.updatedAt;
    return Buffer.from(JSON.stringify(value), 'utf8');
  } catch { return data; }
}
const eventKeyFor = (id, event) => `${id}:${event.seq}:${event.type}`;
// `observedEvents` is shared across the sessions that own one case. On takeover
// keep only a short tail of the displaced session's keys (they can never be
// re-seen once that session is gone) and everything of ours, newest last.
function trimObservedEvents(list, id) {
  const rows = Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
  const mine = rows.filter(x => x.startsWith(id + ':'));
  const theirs = rows.filter(x => !x.startsWith(id + ':'));
  return [...theirs.slice(-32), ...mine].slice(-256);
}
const kindRoute = text => /运行时|运行态|tmpfs|内存.*密钥|hook/i.test(text) ? 'emulate' : 'static';
// Follow DSH_HOME/DSH_PROFILE (see lib/dsh-home.js): a binding written under the
// wrong root is never found again, which reads to the user as "resume silently
// forgot my case".
const bindingRoot = () => process.env.DFIR_BINDINGS_DIR || join(profileDir(), 'data', 'dfir-lite-bindings');
const bindingPath = id => join(bindingRoot(), hashValue(id) + '.json');

export async function durableJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  const fh = await open(temp, 'wx');
  try { await fh.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8'); await fh.sync(); }
  finally { await fh.close(); }
  await rename(temp, path);
}
export function validateNodes(nodes, c) {
  if (!Array.isArray(nodes) || !nodes.length) throw new Error('execution plan needs nodes');
  const qids = new Set(c.questions.map(q => q.id)), refs = new Set(c.evidence.map(e => e.id));
  const by = new Map(), covered = new Set();
  for (const raw of nodes) {
    if (!/^[\p{L}\p{N}_.-]+$/u.test(raw.id || '') || by.has(raw.id)) throw new Error('Invalid/duplicate execution node');
    const n = { id: raw.id, title: String(raw.title || raw.id), questionIds: raw.questionIds || [], sharedFor: raw.sharedFor || [], evidenceRefs: raw.evidenceRefs || [...refs],
      dependsOn: raw.dependsOn || [], route: raw.route || kindRoute(raw.title || ''), successCondition: String(raw.successCondition || '取得可定位证据或记录具体阻塞'),
      maxStaticActions: raw.maxStaticActions ?? 12, maxStaticMs: raw.maxStaticMs ?? 600000, maxNoGain: raw.maxNoGain ?? 2 };
    if (!['static', 'emulate', 'decrypt', 'verify', 'ocr', 'network'].includes(n.route)) throw new Error('Unknown execution route');
    for (const key of ['maxStaticActions', 'maxStaticMs', 'maxNoGain']) if (!Number.isSafeInteger(n[key]) || n[key] < 1 || n[key] > (key === 'maxStaticMs' ? 3600000 : 100)) throw new Error('Invalid route budget');
    if (n.questionIds.some(q => !qids.has(q)) || !n.evidenceRefs.length || n.evidenceRefs.some(r => !refs.has(r))) throw new Error('Unknown question/evidence in execution plan');
    if (!n.questionIds.length && (!n.sharedFor.length || n.sharedFor.some(q => !qids.has(q) || isIntakeQuestion(c.questions.find(x => x.id === q))))) throw new Error('Shared prerequisite needs sharedFor with real question IDs; empty question nodes cannot replace the question list');
    for (const q of n.questionIds) { if (covered.has(q)) throw new Error('Question belongs to multiple execution nodes'); covered.add(q); }
    by.set(n.id, n);
  }
  if (covered.size !== qids.size) throw new Error('Every question must belong to one execution node');
  const active = new Set(), done = new Set();
  const visit = id => { if (!by.has(id)) throw new Error('Unknown dependency'); if (active.has(id)) throw new Error('Cyclic execution plan'); if (done.has(id)) return; active.add(id); for (const d of by.get(id).dependsOn) visit(d); active.delete(id); done.add(id); };
  for (const id of by.keys()) visit(id);
  return [...by.values()];
}

export class LiteFlow {
  constructor(id, options = {}) {
    this.id = id; this.options = options; this.caseDir = ''; this.pending = []; this.chain = Promise.resolve();
    this.state = { version: 41, sessionId: id, revision: 0, epoch: 0, phase: 'ready', active: null, currentNode: null, nodes: {}, methods: {}, workBudgets: {}, runtimeHints: {}, preflights: {}, resources: {}, keys: {}, clusters: {}, steers: [], skills: {}, lastCompaction: null, answeredIds: [] };
  }
  get enabled() { return this.options.enforceLeases !== false; }
  queue(type, data = {}) { this.pending.push({ at: now(), type, ...data }); this.state.revision++; }
  /**
   * Refuse to overwrite runtime state that a newer session already owns.
   *
   * `bind(..., { takeover: true })` only stops the *new* session from silently
   * inheriting the old state. It does nothing about the other direction: after a
   * takeover the old chat is still alive, and its next flush re-wrote its whole
   * (older) state — epoch, phase, steers, lastAction — straight over the new
   * one. The disk epoch is monotonic on purpose (`bind` bumps it for cold/prior
   * state, `compaction/start` and `compaction/prune` bump it too), so a higher
   * disk epoch owned by a *different* session proves our state was superseded.
   *
   * A duplicate LiteFlow object for the same session id (a cold re-bind of one
   * session, and the tests that keep driving the original object) is not a
   * foreign writer: there we adopt the higher epoch instead of failing, so the
   * durable counter can never regress. There is deliberately no cache — the
   * point is to notice a write we did not make, and any cache keyed on less than
   * a full read can miss exactly that.
   */
  async guardDiskEpoch() {
    const disk = await readJson(join(this.caseDir, 'runtime-state.json'));
    const diskEpoch = Number(disk?.epoch);
    if (!Number.isFinite(diskEpoch) || diskEpoch <= Number(this.state.epoch || 0)) return;
    if (disk?.sessionId && disk.sessionId !== this.id) {
      throw new Error(`Execution state was superseded by a newer session (epoch ${diskEpoch} > ${this.state.epoch}); re-bind with dfir_scope action=resume caseDir=<path> instead of writing over it`);
    }
    this.state.epoch = diskEpoch;
  }
  async flush() {
    if (!this.caseDir) return;
    const job = async () => {
      const batch = this.pending.splice(0);
      // If progress.jsonl lands but runtime-state.json fails, the batch used to
      // be unshifted and replayed, appending the same events a second time. Only
      // re-queue the events that were not durably written.
      let written = false;
      try {
        await this.guardDiskEpoch();
        if (batch.length) { await appendFile(join(this.caseDir, 'progress.jsonl'), batch.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8'); written = true; }
        await durableJson(join(this.caseDir, 'runtime-state.json'), this.state);
      } catch (e) {
        if (!written) this.pending.unshift(...batch);
        this.state.phase = 'checkpoint_failed'; this.state.error = String(e.message); throw e;
      }
    };
    const result = this.chain.then(job, job); this.chain = result.catch(() => {}); return result;
  }
  async bind(dir, { cold = false, takeover = false } = {}) {
    dir = resolve(dir);
    if (this.caseDir && this.caseDir !== dir) throw new Error('Flow already bound to a different case');
    const c = await readCase(dir), fingerprint = evidenceFingerprint(c);
    await planCheckpoints(dir);
    const prior = await readJson(join(dir, 'runtime-state.json'));
    if (prior && prior.fingerprint !== fingerprint) throw new Error('Flow evidence fingerprint mismatch');
    // A case carries exactly one live execution state. Inheriting another
    // session's progress (including its epoch, steers and lastAction) has to be
    // an explicit recovery decision: silent inheritance let a fresh chat appear
    // to have already done work it never did. `restoreBinding` and
    // `dfir_scope action=resume` pass takeover=true; `dfir_open` never does.
    if (prior && prior.sessionId && prior.sessionId !== this.id && !takeover) {
      throw new Error('Case already has execution state from another session (' + String(prior.sessionId) + '). 恢复必须显式进行：用 dfir_scope action=resume caseDir=<path> 承接，或在新会话重新 dfir_open；不要静默继承他人的进度。');
    }
    this.caseDir = dir;
    if (prior) {
      if (prior.sessionId && prior.sessionId !== this.id && takeover) this.state.resumedFrom = { sessionId: String(prior.sessionId), at: new Date().toISOString() };
      this.state = { ...this.state, ...prior, sessionId: this.id, active: null };
      // `observedEvents` accumulates across sessions. Namespacing the keys by
      // session (see `eventKey`) keeps the new session from colliding with the
      // old one, but it also means the old session's 256-slot window can fill the
      // list and push out the keys we are about to write. On takeover, keep this
      // session's keys and only a short tail of the displaced session's, so one
      // long-lived case cannot starve the session that now owns it.
      this.state.observedEvents = trimObservedEvents(prior.observedEvents, this.id);
      this.state.activeWork=null; // Time while the host was closed is not model work.
      if(prior.active?.status==='running')this.state.resources[prior.active.id]={kind:'action',status:'outcome-unknown',nodeId:prior.active.nodeId,toolName:prior.active.toolName,target:prior.active.target};
      for(const r of Object.values(this.state.resources))if(r.status==='in-flight')r.status='outcome-unknown';
    }
    this.evidence=c.evidence; this.questions=c.questions; this.taskManifest=c.taskManifest;
    this.state.fingerprint = fingerprint;
    let plan = await readJson(join(dir, 'execution-plan.json'));
    if (!plan) {
      const nodes = c.questions.map(q => ({ id: q.id, title: q.text, questionIds: [q.id], evidenceRefs: q.evidenceRefs?.length ? q.evidenceRefs : c.evidence.filter(e => e.kind !== 'question').map(e => e.id), dependsOn: q.dependsOn || [], route: kindRoute(q.text) }));
      plan = { version: 1, revision: 1, caseId: c.caseId, fingerprint, nodes: nodes.length ? validateNodes(nodes, c) : [] };
      await durableJson(join(dir, 'execution-plan.json'), plan);
    }
    if (plan.fingerprint !== fingerprint) throw new Error('Execution plan evidence mismatch');
    this.plan = plan; this.state.planHash = hashValue(plan); this.state.planRevision = plan.revision;
    if(prior && !prior.workBudgets)for(const n of plan.nodes)for(const id of n.questionIds.length?n.questionIds:n.sharedFor || []){
      const old=this.state.nodes[n.id] || {},b=this.state.workBudgets[id] ||= {staticActions:0,staticMs:0};b.staticActions+=old.staticActions || 0;b.staticMs+=old.staticMs || 0;
    }
    if (cold || prior) { this.state.epoch++; this.state.phase = 'needs_resume'; }
    this.queue('bound', { caseDir: dir, cold });
    await this.saveBinding();
    await this.flush();
    if (!prior) await this.snapshot('case-bound');
    return this;
  }
  async saveBinding() { await durableJson(bindingPath(this.id), {sessionId:this.id,caseDir:this.caseDir,fingerprint:this.state.fingerprint}); }
  async restoreBinding() {
    if (this.caseDir) return false;
    const b = await readJson(bindingPath(this.id)); if (!b) return false;
    if (b.sessionId !== this.id) throw new Error('Binding identity mismatch');
    const c = await readCase(b.caseDir); if (evidenceFingerprint(c) !== b.fingerprint) throw new Error('Binding evidence mismatch');
    await this.bind(b.caseDir, { cold: true, takeover: true }); return true;
  }
  /**
   * The dedupe key carries the session identity.
   *
   * The host restarts `event.seq` at 1 for a fresh chat, while `bind(takeover)`
   * merges the whole prior state — `observedEvents` included. With a bare
   * `seq:type` key the new session's first `1:user/message` collided with the
   * old session's and was dropped as a duplicate, so the user's first steer
   * (and any exclusion it carried) never reached `steers`. Namespacing by
   * `this.id` makes keys unique across sessions.
   */
  eventKey(event) { return eventKeyFor(this.id, event); }
  observe(event) {
    if (!this.caseDir) return;
    const seen=this.state.observedEvents ||= [];
    const eventKey=this.eventKey(event);if(seen.includes(eventKey))return;
    seen.push(eventKey);if(seen.length>256)seen.shift();
    const d = event.data || {};
    if(event.type==='turn/end'){this.chargeWallTime();this.state.activeWork=null;}
    if (event.type === 'compaction/start') {
      this.state.epoch++; this.state.phase = 'compacting'; this.state.active = null;
      this.state.lastCompaction = { id: d.compactionId, startSeq: event.seq };
      this.queue('compaction-start', { compactionId: d.compactionId, epoch: this.state.epoch });
    } else if (event.type === 'compaction/end') {
      if (this.state.lastCompaction?.id === d.compactionId) {
        if (!['checkpoint_failed','recovery_failed'].includes(this.state.phase)) this.state.phase = 'needs_resume';
        this.state.active = null; this.state.lastCompaction.endSeq = event.seq;
        this.queue('compaction-end', { compactionId: d.compactionId, error: d.error || null });
      }
    } else if (event.type === 'compaction/prune') {
      if (!['compacting', 'needs_resume'].includes(this.state.phase)) this.state.epoch++;
      if (!['checkpoint_failed','recovery_failed'].includes(this.state.phase)) this.state.phase = 'needs_resume';
      this.state.active = null; this.queue('tool-output-pruned', { seq: event.seq });
    } else if (event.type === 'user/message' && d.source?.kind === 'user') {
      const fullMessage = (d.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      const message=fullMessage.length>4000 ? fullMessage.slice(0,1000)+'\n…完整用户原文见progress.jsonl同sourceSeq…\n'+fullMessage.slice(-3000) : fullMessage;
      this.state.steers.push({ seq: event.seq, message }); this.state.steers = this.state.steers.slice(-8);
      if (/先.{0,12}(仿真|动态|hook)|使用火眼仿真/i.test(fullMessage)) {
        this.state.pendingEmulationRequest=true;
        this.state.desiredRoute = 'emulate'; this.state.active = null;
        const node = this.state.currentNode; if (node) (this.state.nodes[node] ||= {}).route = 'emulate';
      }
      this.queue('human-steer', { sourceSeq: event.seq, message:fullMessage });
    } else if (['job/registered', 'job/settled'].includes(event.type)) {
      const id = d.id || d.jobId || d.job?.id;
      if(!id)return;
      this.state.resources[id] = { ...this.state.resources[id], kind: 'job', status: event.type.endsWith('settled') ? 'settled' : 'in-flight', sourceSeq: event.seq,
        ...(event.type.endsWith('settled') ? { settledSeq: event.seq } : {}),
        ...(this.state.active ? {nodeId:this.state.active.nodeId,target:this.state.active.target,methodFamily:this.state.active.methodFamily}: {}) };
      this.queue('resource-state', { resourceId: id, ...this.state.resources[id] });
    }
  }
  async revise(nodes, reason) {
    if (String(reason || '').trim().length < 8) throw new Error('Plan revision needs a concrete reason');
    if (this.state.active) throw new Error('Finish the active action before revising the plan');
    const c = await readCase(this.caseDir), previous = this.plan;
    const plan = { version: 1, revision: previous.revision + 1, questionRevision: c.questionRevision || 0, caseId: c.caseId, fingerprint: evidenceFingerprint(c), nodes: validateNodes(nodes, c), reason };
    await mkdir(join(this.caseDir, 'plans'), { recursive: true });
    await durableJson(join(this.caseDir, 'plans', `execution-plan-r${previous.revision}.json`), previous);
    await durableJson(join(this.caseDir, 'execution-plan.json'), plan);
    this.plan = plan; this.questions=c.questions;this.taskManifest=c.taskManifest;this.state.planHash = hashValue(plan); this.state.planRevision = plan.revision;
    this.queue('plan-revised', { revision: plan.revision, reason }); await this.project(); await this.flush();await this.snapshot('plan-revised');return this.card();
  }
  validatePlan(nodes, c) { return validateNodes(nodes, c); }
  async project() {
    this.chargeWallTime();
    const answers = await readAnswers(this.caseDir);
    this.state.taskCoverage=questionCoverage({questions:this.questions || [],taskManifest:this.taskManifest},answers);
    let triage = await readJson(join(this.caseDir, 'triage.json'));
    // One question set, two projections: flow nodes and triage.json. A case
    // opened in the single runtime could carry a plan for C1–C20 while
    // triage.json was empty, so `status` (flow) knew every question and `list`/
    // `update` (triage) reported 0 — and could not reopen a blocked question
    // (P1-1 / INC-017). Fill only the missing items; initTriage keeps every
    // existing item's cost/route/status/attempts.
    const wanted = [...new Set(this.plan.nodes.flatMap(n => n.questionIds || []))];
    if (triage && wanted.some(id => !(triage.items || []).some(item => item.questionId === id))) {
      await initTriage(this.caseDir, { questions: this.questions || [] });
      triage = await readJson(join(this.caseDir, 'triage.json'));
    }
    for (const n of this.plan.nodes) {
      const state = this.state.nodes[n.id] ||= {};
      const questions = (this.questions || []).filter(q=>n.questionIds.includes(q.id));
      if (questions.length && questions.every(q=>q.excluded)) state.status='excluded';
      else if (state.status==='excluded') state.status='pending';
      if (n.questionIds.length && n.questionIds.every(id => questions.find(q=>q.id===id)?.excluded || answers.has(id))) {
        // A blocked node used to be terminal: `next()` never offered it again and
        // only a superseding answer could move it, which `dfir_answer` could not
        // deliver while the agent was being told there was nothing to do. An
        // explicit reopen (dfir_triage action=reopen) keeps the node pending
        // until the answers it was blocked on actually change; then this
        // projection takes over again and re-blocks it if the new answer is
        // still blocked. See INC-012.
        const reopen = state.reopened;
        if (reopen && this.answersFingerprint(n, answers) === reopen.answers) state.status = 'pending';
        else {
          if (reopen) delete state.reopened;
          state.status = questions.every(q=>q.excluded) ? 'excluded' : n.questionIds.some(id => !questions.find(q=>q.id===id)?.excluded && ['blocked', 'not_determinable'].includes(answers.get(id)?.status)) ? 'blocked' : 'done';
        }
      }
      // The projection mirrors flow state into triage.json; it must not erase
      // what a human or scheduler decided. `deferred` (a deliberate "not now")
      // used to be overwritten by the node's own status on every projection, and
      // `attempts` was reset to the flow counter, losing failures recorded by
      // dfir_triage. Only an answer may move an item out of `deferred`, and the
      // attempt counter only ever grows.
      if (triage) for (const q of n.questionIds) {
        const item = triage.items.find(x => x.questionId === q);
        if (!item) continue;
        const answered = answers.has(q);
        item.dependsOn = n.dependsOn.flatMap(id => this.plan.nodes.find(x => x.id === id)?.questionIds || []);
        item.route = state.route || n.route;
        item.attempts = Math.max(Number(item.attempts) || 0, Number(state.actions) || 0);
        if (state.status === 'excluded') item.status = 'deferred';
        else if (answered && state.status) item.status = state.status;
        else if (!item.status || item.status === 'pending') item.status = state.status || item.status || 'pending';
      }
    }
    if(this.state.activeWork?.workIds.every(id=>answers.has(id) || this.questions?.find(q=>q.id===id)?.excluded))this.state.activeWork=null;
    if (triage) { triage.updatedAt = now(); await writeTriage(this.caseDir, triage); }
    await durableJson(join(this.caseDir,'todo-projection.json'),{planHash:this.state.planHash,planRevision:this.plan.revision,items:this.plan.nodes.map(n=>({id:n.id,content:n.title,status:this.state.nodes[n.id]?.status || 'pending',questionIds:n.questionIds}))});
  }
  /**
   * Identity of the answers a node was blocked on. A reopen is only honoured
   * while these bytes are unchanged; the moment a new answer lands the normal
   * projection decides again (and re-blocks if the new answer is still blocked).
   */
  answersFingerprint(node, answers) {
    return hashValue(node.questionIds.map(id => answers.get(id) ?? null));
  }
  /** Nodes whose questions are all terminal with a blocked answer. */
  blockedNodes() {
    return (this.plan?.nodes || [])
      .filter(n => this.state.nodes[n.id]?.status === 'blocked')
      .map(n => ({ id: n.id, title: n.title, questionIds: n.questionIds }));
  }
  /**
   * True when every remaining node is blocked: there is no leasable question
   * left, so the only way forward is diagnosis (read-only evidence queries) or
   * an explicit reopen. `ensureAction` and the tool guard read this to keep
   * enumeration possible without inventing a fake question, and without
   * pretending the case is done.
   */
  diagnosticOpen() {
    if (!this.enabled || !this.caseDir || !this.plan) return false;
    const nodes = this.plan.nodes || [];
    const st = this.state.nodes || {};
    if (!nodes.some(n => st[n.id]?.status === 'blocked')) return false;
    return !nodes.some(n => !['done','blocked','excluded'].includes(st[n.id]?.status) && n.dependsOn.every(d => ['done','excluded'].includes(st[d]?.status)));
  }
  /**
   * Move a blocked node back to pending so `next` can lease a new action.
   * Stays pending only while its answers are unchanged (see project()).
   */
  async reopen(nodeId, reason) {
    await this.project(); await this.flush();
    const gate = this.gate(); if (gate) throw new Error(gate);
    if (String(reason || '').trim().length < 8) throw new Error('Reopen needs a concrete reason (what changed / what to re-check)');
    const node = this.plan.nodes.find(n => n.id === nodeId);
    if (!node) throw new Error(`Unknown node: ${nodeId}；先 dfir_triage action=status 查看题组 id，或 dfir_triage action=plan 修订计划`);
    const state = this.state.nodes[node.id] ||= {};
    if (state.status !== 'blocked') throw new Error(`${node.id} 当前是 ${state.status || 'pending'}，只有 blocked 节点需要 reopen`);
    if (this.state.active) throw new Error('Finish the active action before reopening a node');
    const answers = await readAnswers(this.caseDir);
    state.status = 'pending';
    state.reopened = { at: now(), reason, answers: this.answersFingerprint(node, answers) };
    this.queue('node-reopened', { nodeId: node.id, reason, previous: 'blocked' });
    await this.flush();
    return { ...this.card(), reopened: { nodeId: node.id, reason } };
  }
  chargeWallTime(){
    const active=this.state.activeWork;if(!active)return;
    const elapsed=Math.max(0,Date.now()-active.at);
    if(active.route==='static')for(const id of active.workIds){const b=this.state.workBudgets[id] ||= {staticActions:0,staticMs:0};b.wallMs=(b.wallMs || 0)+elapsed;}
    active.at=Date.now();
  }
  /**
   * Are the live case files still byte-identical to what the last anchor recorded?
   *
   * `snapshot()` used to skip a step-boundary re-anchor whenever
   * `revision`/`epoch` had not moved, on the theory that a revision bump is the
   * only way a source can change. It is not: `dfir_report` stamps
   * `case.json.reportGeneratedAt` and writes it without queueing an event, so the
   * anchor stayed on the previous bytes while `resume` compared the new ones —
   * the same lock as INC-008, just triggered by a different tool. Deciding on
   * content instead of bookkeeping keeps the anchor honest and still avoids a
   * new snapshot when nothing actually changed (triage's `updatedAt` re-stamp is
   * normalized away by `sourceBytes`).
   */
  async sourcesUnchanged(prior) {
    const sources = prior?.sources;
    if (!sources || typeof sources !== 'object') return false;
    for (const [name, ref] of Object.entries(sources)) {
      if (!ref?.sha256) continue;
      let data;
      try { data = sourceBytes(name, await readFile(join(this.caseDir, name))); }
      catch (e) { if (e.code === 'ENOENT') return false; throw e; }
      const sha256 = createHash('sha256').update(data).digest('hex');
      if (APPEND_ONLY_SOURCES.has(name)) {
        // A grown ledger needs a new anchor so the next resume can prefix-check it.
        if (data.length !== Number(ref.bytes || 0) || sha256 !== ref.sha256) return false;
      } else if (sha256 !== ref.sha256) return false;
    }
    return true;
  }
  async snapshot(reason = 'step-boundary') {
    if (!this.caseDir) return null;
    try {
      await this.flush();
      const c = await readCase(this.caseDir), plan = await readJson(join(this.caseDir, 'execution-plan.json'));
      if (evidenceFingerprint(c) !== this.state.fingerprint || hashValue(plan) !== this.state.planHash) throw new Error('Case/plan changed outside versioned API');
      const prior = await readJson(join(this.caseDir, 'recovery/LATEST.json'));
      if (reason === 'step-boundary' && prior?.revision === this.state.revision && prior?.epoch === this.state.epoch && await this.sourcesUnchanged(prior)) return prior;
      const id = `e${this.state.epoch}-r${this.state.revision}-${randomUUID().slice(0, 8)}`;
      const folder = join(this.caseDir, 'recovery', id); await mkdir(folder, { recursive: true });
      const state = { ...clone(this.state), caseDir: this.caseDir, reason, plan: clone(plan), savedAt: now() };
      await durableJson(join(folder, 'state.json'), state);
      const cp = await readJson(join(this.caseDir, 'checkpoint-plan.json'));
      const refs = {};
      for (const name of ['case.json','execution-plan.json','checkpoint-plan.json','answers.jsonl','claims.jsonl','triage.json','progress.jsonl','scope.json','mounts.json','vms.json']) {
        try { const data = await readFile(join(this.caseDir,name)); const norm = sourceBytes(name, data); refs[name] = { bytes: norm.length, sha256: createHash('sha256').update(norm).digest('hex') }; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      const manifest = { version: 1, id, epoch: state.epoch, revision: state.revision, fingerprint: state.fingerprint, planHash: state.planHash, stateHash: hashValue(state), sources: refs, checkpointGroups: cp?.groups.map(g => g.id) || [] };
      await durableJson(join(folder, 'manifest.json'), manifest);
      await writeFile(join(folder, 'resume.md'), JSON.stringify(this.card(), null, 2) + '\n', 'utf8');
      await durableJson(join(this.caseDir, 'recovery/LATEST.json'), { ...manifest, path: id });
      return manifest;
    } catch (e) { this.state.phase = 'checkpoint_failed'; this.state.active = null; this.state.error = String(e.message); throw e; }
  }
  /**
   * Verify the live case files still match the bytes the snapshot anchored.
   *
   * `snapshot()` has always recorded `{bytes, sha256}` for the ten case files in
   * `manifest.sources`, but `resume()` only ever compared stateHash/planHash, so
   * hand-editing `answers.jsonl` and resuming was accepted silently — the anchor
   * claimed to cover the ledgers and did not. Each file is checked against its
   * own write contract: a rewritten file must hash-match exactly, while an
   * append-only ledger only has to keep the anchored bytes as a prefix (answers,
   * claims and progress legitimately grow between snapshot and resume, and
   * treating that as tampering would make every normal resume fail).
   * ENOENT is skipped, matching snapshot()'s "absent file is not a source".
   *
   * Runtime state (RUNTIME_SOURCES) is the third contract: our own tools rewrite
   * it continuously, so a drift is recorded and re-anchored by the next
   * snapshot instead of blocking the case (INC-008).
   */
  async verifySources(m) {
    const sources = m?.sources;
    if (!sources || typeof sources !== 'object') return;
    this.rebaselined = [];
    for (const [name, ref] of Object.entries(sources)) {
      if (!ref?.sha256) continue;
      let data;
      try { data = sourceBytes(name, await readFile(join(this.caseDir, name))); }
      catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      const sha256 = createHash('sha256').update(data).digest('hex');
      if (APPEND_ONLY_SOURCES.has(name)) {
        const anchored = Number(ref.bytes || 0);
        const prefix = data.length >= anchored ? createHash('sha256').update(data.subarray(0, anchored)).digest('hex') : null;
        if (prefix !== ref.sha256) {
          throw new Error(`Recovery inconsistency: ${name} no longer starts with the bytes recorded in the snapshot (expected prefix sha256 ${String(ref.sha256).slice(0, 12)}, got ${String(prefix || `truncated at ${data.length} of ${anchored} bytes`).slice(0, 40)}); ${name} is append-only, so its anchored prefix must survive — inspect the change before resuming`);
        }
        continue;
      }
      if (RUNTIME_SOURCES.has(name)) {
        if (sha256 !== ref.sha256) {
          this.rebaselined.push({ file: name, expected: String(ref.sha256), actual: sha256, at: now() });
          this.queue('recovery-rebaseline', { file: name, expected: String(ref.sha256).slice(0, 12), actual: sha256.slice(0, 12) });
        }
        continue;
      }
      if (sha256 !== ref.sha256) {
        throw new Error(`Recovery inconsistency: ${name} was modified after the snapshot (expected sha256 ${String(ref.sha256).slice(0, 12)}, got ${sha256.slice(0, 12)}); inspect the change before resuming`);
      }
    }
  }
  async resume(epoch, options = {}) {
    try {
    if (!this.caseDir) throw new Error('No bound case');
    if (epoch !== undefined && Number(epoch) !== this.state.epoch) throw new Error('Stale recovery epoch; inspect current runtime context');
    const loadAnchor = async () => {
      const latest = await readJson(join(this.caseDir, 'recovery/LATEST.json'));
      if (!latest || !/^[A-Za-z0-9-]+$/.test(String(latest.path || ''))) return { ok: false, reason: 'Missing/unsafe recovery pointer' };
      const folder = join(this.caseDir, 'recovery', latest.path);
      const m = await readJson(join(folder, 'manifest.json')), saved = await readJson(join(folder, 'state.json'));
      if (!m || !saved || m.stateHash !== hashValue(saved) || m.stateHash !== latest.stateHash || m.id !== latest.id) return { ok: false, reason: 'Recovery manifest/hash mismatch' };
      return { ok: true, m, saved };
    };
    // A missing or half-written anchor used to be a dead end: the only repair
    // (`resume`) read the same broken pointer, so the case could only be freed by
    // moving recovery/ away and restarting the host — which is exactly how a
    // hand-edited LATEST.json turned one bad resume into an unrecoverable case
    // (INC-008). `confirmReanchor` is the sanctioned exit: it rebuilds the anchor
    // from the bytes on disk (the same trust level as a fresh bind), records a
    // `recovery-reanchor` audit row, and then verifies normally. It is opt-in, so
    // a silent resume still fails closed on a damaged anchor.
    let reanchored = '';
    let anchor = await loadAnchor();
    if (!anchor.ok) {
      if (options?.reanchor !== true) {
        throw new Error(anchor.reason === 'Missing/unsafe recovery pointer'
          ? `${anchor.reason}: recovery/LATEST.json 缺失或不可用（被移走、改名或写坏）。先确认不是有人动了案件目录；确认后用 dfir_checkpoint action=resume confirmReanchor=true 重建锚点（会记审计行，再按磁盘现状校验）`
          : anchor.reason);
      }
      await this.snapshot('resume-reanchor');
      anchor = await loadAnchor();
      if (!anchor.ok) throw new Error(`Re-anchor failed: ${anchor.reason}`);
      reanchored = 'stale-anchor';
      this.queue('recovery-reanchor', { anchor: anchor.m?.id || '', reason: 'anchor unusable, rebuilt from disk' });
    }
    const { m, saved } = anchor;
    // The anchored manifest covers the case files themselves, not just the
    // state blob: verify those bytes before trusting any of them below.
    await this.verifySources({ ...m, sources: m.sources ?? {} });
    const c = await readCase(this.caseDir), plan = await readJson(join(this.caseDir, 'execution-plan.json'));
    // Compare the live plan against the hash *captured in the snapshot*. The old
    // check compared the live plan with this.state.planHash, which bind() had just
    // overwritten from the same file, so a plan rewritten after the snapshot
    // always "matched" and resume silently restored work against a new plan.
    if (evidenceFingerprint(c) !== this.state.fingerprint || m.fingerprint !== this.state.fingerprint) throw new Error('Recovery case identity mismatch');
    if (m.planHash !== hashValue(plan)) throw new Error('Recovery plan mismatch: execution-plan.json 在快照之后被修改（reason=' + String(m.planHash || '').slice(0, 12) + '），先确认计划；确认后用 dfir_checkpoint action=resume confirmReanchor=true 重建锚点再继续');
    if (saved.planHash !== m.planHash) throw new Error('Recovery snapshot plan/anchor inconsistent');
    // Snapshot is an anchor, not a replacement for live answers or post-snapshot steers.
     const checkpointPlan=await readJson(join(this.caseDir,'checkpoint-plan.json'));
     if(checkpointPlan?.fingerprint!==this.state.fingerprint)throw new Error('Checkpoint plan identity mismatch');
     const rows=await listCheckpoints(this.caseDir),selected=[],groups=new Set();
     for(const row of rows){const key=row.groupId || 'stage';if(groups.has(key))continue;groups.add(key);const cp=await loadCheckpoint(this.caseDir,row.id);selected.push({id:cp.id,groupId:cp.groupId,questionIds:cp.questionIds,staleQuestions:cp.staleQuestions,scopeChanged:cp.scopeChanged,summary:String(cp.summary || '').slice(0,600)});if(selected.length>=3)break;}
     let claims=[];try{claims=(await readFile(join(this.caseDir,'claims.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));}catch(e){if(e.code!=='ENOENT')throw e;}
     const live=await readAnswers(this.caseDir);
    this.plan = plan; this.state.active = null; this.state.phase = 'ready'; this.state.error = null;
    await this.project(); this.queue('resume', { epoch: this.state.epoch, anchor: m.id, planHash: this.state.planHash });
    await this.flush(); return { ...this.card(), recovered: true, receipt: { epoch: this.state.epoch, planHash: this.state.planHash, revision: this.state.revision }, rebaselinedSources: (this.rebaselined || []).map(r => r.file), ...(reanchored ? { reanchored } : {}),recoveryInputs:{checkpointGroups:checkpointPlan.groups.map(g=>({id:g.id,questionIds:g.questionIds})),checkpoints:selected,answers:[...live.values()].map(a=>({questionId:a.questionId,status:a.status,answer:String(a.answer || '').slice(0,200)})),claimCount:claims.length} };
    } catch(e){this.state.phase='recovery_failed';this.state.active=null;this.state.error=String(e.message);throw e;}
  }
  gate() {
    if (!this.caseDir || !this.enabled) return;
    if (this.state.phase !== 'ready') return `Lite v4.2 ${this.state.phase}; 先 dfir_checkpoint action=resume epoch=${this.state.epoch}。${this.state.error || ''}`;
  }
  async next(args = {}) {
    this.chargeWallTime();
    await this.project(); await this.flush();
    const gate = this.gate(); if (gate) throw new Error(gate);
    const real=(this.questions || []).filter(q=>!isIntakeQuestion(q));
    if (!real.length && (!args.toolName || !/^(read|read_file|read_files|ops_read_files)$/.test(args.toolName) || !/intake|题目/.test(args.methodFamily || ''))) return {done:false,intakeRequired:true,reason:'真实题目尚未登记；dfir_scope intake 读取题单，再 scope questions 追加/迁移占位题；不能把 Q0 完成当作整项任务完成',card:this.card()};
    if(this.plan.nodes.some(n=>!n.questionIds.length && !n.sharedFor?.length)) throw new Error('Legacy empty-question plan needs repair: scope questions with the real list rebuilds it without losing artifacts/answer history');
    const ready = this.plan.nodes.filter(n => !['done', 'blocked','excluded'].includes(this.state.nodes[n.id]?.status) && n.dependsOn.every(d => ['done','excluded'].includes(this.state.nodes[d]?.status)));
    const triage=await readJson(join(this.caseDir,'triage.json'));
    const rank=n=>{const items=(triage?.items || []).filter(x=>n.questionIds.includes(x.questionId));return items.length ? Math.min(...items.map(x=>({low:0,medium:1000,high:2000}[x.cost] || 0)+Number(x.tdi || 0))) : -1;};
    ready.sort((a,b)=>rank(a)-rank(b));
    const n = args.nodeId ? ready.find(n => n.id === args.nodeId) : args.questionId ? ready.find(n => n.questionIds.includes(args.questionId)) : ready.find(n => n.id === this.state.currentNode) || ready[0];
    if (!n) {
      const blocked = this.plan.nodes.filter(x => this.state.nodes[x.id]?.status === 'blocked').map(x => ({
        id: x.id,
        title: x.title,
        questionIds: x.questionIds,
        unblockCondition: x.questionIds
          .map(id => (triage?.items || []).find(item => item.questionId === id)?.unblockCondition)
          .filter(Boolean)
          .join('；'),
      }));
      const all = this.plan.nodes.length>0 && this.plan.nodes.every(x => ['done','blocked','excluded'].includes(this.state.nodes[x.id]?.status));
      // A blocked node used to be a dead end: `done:true` with no hint that work
      // was still possible and no lease to diagnose with. Keep `done` honest but
      // say what can be reopened and how — INC-012.
      return {
        done: all,
        retryable: blocked.length > 0,
        reason: blocked.length
          ? 'no-ready-node：剩余题组都是 blocked。诊断用 dfir_source query（ls/read/grep/glob 免租约）或只读工具继续找线索；有新线索后 dfir_triage action=reopen nodeId=<题组> reason=<什么变了> 重开该题组。'
          : 'no-ready-node; check dependencies and user exclusions',
        blocked,
        card: this.card(),
      };
    }
    const state = this.state.nodes[n.id] ||= {};
    const unknown=Object.entries(this.state.resources).filter(([,r])=>r.nodeId===n.id && ['outcome-unknown','cancel-required'].includes(r.status));
    if(unknown.length)return {done:false,reason:'reconcile external state before repeating this node',resources:Object.fromEntries(unknown),card:this.card()};
    const route = state.route || (n.id === this.state.currentNode && this.state.desiredRoute) || n.route;
    this.state.currentNode = n.id;
    if (!args.toolName) {this.queue('node-selected',{nodeId:n.id});await this.flush();return { done: false, next: { ...n, route }, card: this.card(), instruction: '已选择当前题组；直接调用相关工具，运行层自动登记、校验并保存结果。' };}
    if (!args.methodFamily?.trim() || !args.successCondition?.trim()) throw new Error('Action needs methodFamily and successCondition');
    if(Object.values(this.state.resources).some(r=>r.nodeId===n.id && r.status==='in-flight' && r.target===args.target && r.methodFamily===args.methodFamily))throw new Error('Matching external work is still in-flight; inspect its output/state instead of dispatching it twice');
    if (this.state.active?.status === 'issued' && this.state.active.nodeId === n.id && this.state.active.toolName === args.toolName) {
      this.queue('issued-action-replaced',{actionId:this.state.active.id,reason:'纠正尚未执行的动作参数'});this.state.active=null;
    }
    if (this.state.active) return { done: false, action: this.state.active, instruction: '已有动作；先执行，或 dfir_triage action=finish outcome=cancelled。运行中动作先核实外部状态。' };
    const workIds=n.questionIds.length ? n.questionIds : n.sharedFor;
    if(this.state.pendingEmulationRequest){
      await this.runtimeClue({evidenceRefs:n.evidenceRefs,workIds,artifactPath:join(this.caseDir,'progress.jsonl'),signals:['explicit-human-emulation-request']});
      this.state.pendingEmulationRequest=false;
    }
    const hints=Object.values(this.state.runtimeHints || {}).filter(h=>h.workIds.some(id=>workIds.includes(id)));
    if(args.toolName!=='dfir_emulate' && hints.some(h=>h.status==='needs_preflight')) throw new Error('Route requires emulation; 运行时线索/用户转向已落盘：下一步 source prepare capability=emulation，然后 dfir_emulate preflight；不要求先静态解密成功');
    if(args.toolName!=='dfir_emulate' && hints.some(h=>h.status==='preflighted')) throw new Error('动态预检已有回执：先 triage route-review 选择 emulate/decrypt，或凭失败回执和 unblockCondition 记录受限静态路线');
    const selectedRoute = args.route || (route === 'route_review' ? n.route : route);
    if(!['static','emulate','decrypt','verify','ocr','network'].includes(selectedRoute))throw new Error('Unknown execution route; supported: static/emulate/decrypt/verify/ocr/network; mount is an access method, not a budget bypass');
    if(hints.some(h=>['emulation_required','emulation_created'].includes(h.status)) && selectedRoute!=='emulate')throw new Error('Runtime-dependent task requires emulation; renaming/replanning the node does not clear this route');
    if(hints.some(h=>['emulation_required','emulation_created'].includes(h.status)) && args.toolName!=='dfir_emulate')throw new Error('必须先实际创建/启动本案 VM；仅创建未启动时用 dfir_emulate start，不能把普通静态 shell 改为 emulate 绕过升级');
    if(hints.some(h=>h.status==='decrypt_required') && !['decrypt','verify'].includes(selectedRoute))throw new Error('Known-key route requires decrypt/verify before further static search');
    if (route === 'emulate' && selectedRoute === 'static') throw new Error('Route requires emulation after runtime clue/user steer; static cracking is not a prerequisite');
    const lineage=n.evidenceRefs.map(id=>this.evidence?.find(e=>e.id===id)).map(e=>e?.sha256 || e?.id).sort();
    const key = hashValue([[...workIds].sort(), lineage, args.methodFamily]);
    const method = this.state.methods[key] || { noGain: 0, actions: 0, ms: 0 };
    // Historical counters remain available for diagnosis, never terminate a
    // productive route. Repetition is checked against actual calls at dispatch.
    if (state.route === 'route_review') state.route = n.route;
    if (/brut|crack|digits5|爆破/i.test(args.methodFamily) && Object.values(this.state.keys).some(k => k.target === args.target && ['verified','decrypted'].includes(k.status))) throw new Error('Verified key exists: decrypt/read output, do not crack again');
    const action = { id: randomUUID(), epoch: this.state.epoch, planHash: this.state.planHash, nodeId: n.id, workIds, evidenceRefs: n.evidenceRefs, toolName: args.toolName, methodFamily: args.methodFamily, methodKey: key, route: selectedRoute, target: args.target || '', targetBinding:this.options.targetBinding?.(args.target),successCondition: args.successCondition, status: 'issued', issuedAt: now() };
    for(const id of workIds){const b=this.state.workBudgets[id] ||= {staticActions:0,staticMs:0};delete b.actionLimit;delete b.timeLimit;}
    this.state.activeWork={workIds,route:selectedRoute,at:Date.now()};
    this.state.active = action; this.queue('action-issued', { action }); await this.flush(); return { done: false, next: {id:n.id,route:selectedRoute}, action };
  }
  async prepareCall(toolName, identity) {
    if (!this.state.active || this.state.active.toolName !== toolName) throw new Error('No matching action');
    const denied = repeatGate(this.state, identity);
    if (denied) {
      this.queue('repeat-blocked', { toolName, identity });
      if (this.state.active.status === 'issued') this.state.active = null;
      await this.flush(); throw new Error(denied);
    }
    this.state.active.callIdentity = identity;
  }
  authorize(toolName, targets = []) {
    const gate = this.gate(); if (gate) return gate;
    if (!this.enabled || !this.caseDir) return;
    const a = this.state.active;
    if (!a || a.toolName !== toolName || a.epoch !== this.state.epoch || a.planHash !== this.state.planHash) return `先 dfir_triage next 领取 ${toolName} 动作；不得绕过执行计划。`;
    if (a.status !== 'issued') return 'Action already started; await outcome or reconcile it, do not dispatch twice';
    // Per-node budget wall (fires once per node).
    //
    // WHY: the plan always carried `maxStaticActions` (12). On 2026-11-30 two
    // nodes ran to 20 and 28 static actions — Q2 alone burned 15 minutes on a
    // question whose answer was a directory name. Printing "9/12" was not enough
    // (it was printed from 75% onward and still ignored), so the first action
    // past the cap is now refused with a concrete choice. It fires exactly once:
    // re-sending the same command is allowed, which keeps a genuinely necessary
    // long analysis from being bricked by the guard.
    const wall = budgetWallMessage({
      used: Number(this.state.nodes?.[this.state.currentNode]?.staticActions) || 0,
      cap: Number((this.plan?.nodes || []).find((n) => n.id === this.state.currentNode)?.maxStaticActions) || 0,
      toolName,
      warned: Boolean(this.state.nodes?.[this.state.currentNode]?.budgetWarned),
    });
    if (wall) {
      const node = (this.state.nodes[this.state.currentNode] ||= {});
      node.budgetWarned = true;
      return wall;
    }
    const canonical=p=>String(p).replaceAll('\\','/').replace(/\/$/,'').toLowerCase();
    if(a.target && targets.length && targets.some(p=>{
      if(a.automatic && a.authorizedTargets?.some(target=>canonical(target)===canonical(p)))return false;
      if(canonical(p)===canonical(a.target) || canonical(p).startsWith(canonical(a.target)+'/'))return false;
      const binding=this.options.targetBinding?.(p);
      return !(a.targetBinding?.space==='evidence' && binding?.evidenceRef===a.targetBinding.evidenceRef);
    }))return 'Action target differs from the leased target; 重新 next 携带实际输入的绝对路径即可替换尚未执行的动作，或 finish outcome=cancelled';
  }
  begin(toolName,targets=[]) {
    const error = this.authorize(toolName,targets); if (error) throw new Error(error);
    // Opening a job's output closes the "settled but unread" hint in renderState.
    // Coarse on purpose: the runtime does not hand the flow the tool arguments,
    // so any job-output/kill call acks every settled job. Over-acking only hides
    // a reminder; under-acking was what let four dispatches go unread for 40 min.
    if (/^(?:job_output|get_job_output|list_jobs|job_list|stop_job|job_kill)$/i.test(String(toolName || ''))) this.ackJobs();
    if (!this.enabled || !this.state.active) return;
    this.state.active.status = 'running'; this.state.active.startedAt = Date.now(); this.queue('action-start', { actionId: this.state.active.id });
  }
  ackJobs() {
    for (const r of Object.values(this.state.resources || {})) {
      if (r?.kind === 'job' && r.status === 'settled' && r.settledSeq) r.readSeq = r.settledSeq;
    }
  }
  async finish({ outcome = 'no_gain', artifactPath = '', locator = '', note = '', elapsedMs, actionId,nodeComplete=false,outputDigest } = {}) {
    this.chargeWallTime();
    const a = this.state.active;
    const shared=nodeComplete?this.plan.nodes.find(n=>n.id===(a || this.state.lastAction)?.nodeId):null;
    if(nodeComplete && (outcome!=='evidence' || !shared || shared.questionIds.length || !shared.sharedFor?.length))throw new Error('nodeComplete only closes an executed shared prerequisite with evidence; real questions must use dfir_answer');
    const closeShared=()=>{if(!nodeComplete)return;const node=this.state.nodes[shared.id] ||= {};node.status='done';node.sharedReceipt={artifactPath,locator,note};this.queue('shared-prerequisite-complete',{nodeId:shared.id,sharedFor:shared.sharedFor,artifactPath,locator});};
    if(!a && this.state.lastAction && ['evidence','hypothesis_excluded'].includes(outcome)) {
      const last=this.state.lastAction;if(actionId && actionId!==last.id)throw new Error('Stale action ID');
      if(last.reviewed && !nodeComplete)return this.card();
      if(!artifactPath || !locator || !existsSync(artifactPath))throw new Error('Progress needs an existing artifact and locator');
      const method=this.state.methods[last.methodKey];if(method && !last.reviewed)method.noGain=Math.max(0,method.noGain-1);
      last.reviewed=true;last.artifactPath=artifactPath;last.locator=locator;last.outcome=outcome;closeShared();
      this.queue('action-evidence',{actionId:last.id,outcome,artifactPath,locator,note});await this.project();await this.flush();await this.snapshot();return this.card();
    }
    if (!a) throw new Error('No active action to finish');
    if (actionId && actionId !== a.id) throw new Error('Stale action ID');
    if (!['observed','evidence','hypothesis_excluded','no_gain','error','in_flight','cancelled'].includes(outcome)) throw new Error('Unknown action outcome. Allowed: observed, evidence, hypothesis_excluded, no_gain, error, in_flight, cancelled. 未执行动作可 finish outcome=cancelled。');
    if(a.status==='issued' && ['evidence','hypothesis_excluded','in_flight'].includes(outcome))throw new Error('Action has not executed; cannot claim evidence. Execute the issued tool, or finish outcome=cancelled.');
    if(a.status==='issued' && outcome==='cancelled'){this.state.active=null;this.state.activeWork=null;this.queue('issued-action-cancelled',{actionId:a.id,note});await this.flush();return this.card();}
    if (['evidence','hypothesis_excluded'].includes(outcome) && (!artifactPath || !locator || !existsSync(artifactPath))) throw new Error('Progress needs an existing artifact and reproducible locator');
    const method = this.state.methods[a.methodKey] ||= { noGain: 0, actions: 0, ms: 0 };
    const node = this.state.nodes[a.nodeId] ||= {};
    const ms = Math.min(3600000, Math.max(0, Number(elapsedMs ?? (a.startedAt ? Date.now() - a.startedAt : 0))));
    method.actions++; method.ms += ms; if (['no_gain','error'].includes(outcome)) method.noGain++;
    node.actions = (node.actions || 0) + 1;
    if (a.route === 'static') { node.staticActions = (node.staticActions || 0) + 1; node.staticMs = (node.staticMs || 0) + ms; }
    for(const id of a.workIds || []) { const b=this.state.workBudgets[id] ||= {staticActions:0,staticMs:0};if(a.route==='static'){b.staticActions++;b.staticMs+=ms;} }
    node.status = node.status === 'done' ? 'done' : 'in_progress';
    closeShared();
    if (outcome === 'in_flight') this.state.resources[a.id] = { kind: 'action', status: 'in-flight', nodeId: a.nodeId, artifactPath };
    this.queue('action-finish', { actionId: a.id, nodeId: a.nodeId, methodFamily: a.methodFamily, outcome, artifactPath, locator, note: String(note).slice(0, 1000), elapsedMs: ms });
    recordCallResult(this.state,{...a,artifactPath},outputDigest,outcome);
    this.state.lastAction={...a,outcome,artifactPath,outputDigest};this.state.active = null; await this.project(); await this.flush(); await this.snapshot(); return this.card();
  }
  async runtimeClue({evidenceRefs,workIds,artifactPath,signals}) {
    if(!signals?.length || !workIds?.length)return;
    for(const ref of evidenceRefs){
      const key=hashValue([ref,[...workIds].sort()]);
      const previous=this.state.runtimeHints[key];
      if(previous)continue;
      this.state.runtimeHints[key]={evidenceRef:ref,workIds:[...workIds],artifactPath,signals,status:'needs_preflight'};
      this.queue('runtime-clue',{evidenceRef:ref,workIds,artifactPath,signals});
    }
    await this.flush();
  }
  recordHumanAnswers(callId,text){
    if((this.state.steers || []).some(s=>s.callId===callId))return;
    let answers;try{answers=JSON.parse(text).answers;}catch{return;}
    if(!Array.isArray(answers))return;
    const message=answers.map(a=>`${a.id}: ${[...(a.selected || []),a.custom || ''].filter(Boolean).join('；')}`).join('\n');
    this.state.steers.push({callId,kind:'human-tool-answer',message});this.state.steers=this.state.steers.slice(-8);
    const excluded=[],restored=[];
    for(const match of message.matchAll(/(?:跳过|不做|排除)\s*([A-Za-z]+\d+)/g)){
      const prefix=message.slice(Math.max(0,match.index-8),match.index);
      (/不要|不再|取消|不用|别/.test(prefix)?restored:excluded).push(match[1]);
    }
    for(const match of message.matchAll(/(?:恢复|重新回答|现在回答|继续回答)\s*([A-Za-z]+\d+)/g))restored.push(match[1]);
    this.state.pendingExclusions=[...new Set([...(this.state.pendingExclusions || []),...excluded])].filter(id=>!restored.includes(id));
    this.state.pendingRestorations=[...new Set([...(this.state.pendingRestorations || []),...restored])].filter(id=>!excluded.includes(id));
    if(/先.{0,12}(仿真|动态|hook)|使用火眼仿真/i.test(message)){this.state.pendingEmulationRequest=true;this.state.desiredRoute='emulate';if(this.state.currentNode)(this.state.nodes[this.state.currentNode] ||= {}).route='emulate';}
    this.queue('human-steer',{callId,message,excluded,restored});
  }
  async preflightResult(evidenceRefs,receipt) {
    for(const ref of evidenceRefs){this.state.preflights[ref]={...receipt,at:now()};for(const h of Object.values(this.state.runtimeHints))if(h.evidenceRef===ref && h.status==='needs_preflight')h.status='preflighted';}
    this.queue('emulation-preflight',{evidenceRefs,...receipt});await this.flush();await this.snapshot('emulation-preflight');
  }
  async vmResult(evidenceRefs,result){
    if(!result.ok || !result.vm)return;
    const key=hashValue([evidenceRefs,result.vm.vmx || result.vm.location || result.vm.id]);
    const workIds=this.state.lastAction?.workIds || [];
    (this.state.vmStates ||= {})[key]={evidenceRefs,workIds,started:result.started===true,vm:result.vm,at:now()};
    for(const h of Object.values(this.state.runtimeHints))if(evidenceRefs.includes(h.evidenceRef) && ['emulation_required','emulation_created'].includes(h.status))h.status=result.started===true?'emulation_active':'emulation_created';
    this.queue('emulation-vm-state',{evidenceRefs,vm:result.vm,started:result.started===true});await this.flush();
  }
  async reviewRoute({nodeId,questionId,route,reason,unblockCondition}) {
    this.chargeWallTime();this.state.activeWork=null;
    const node=this.plan.nodes.find(n=>n.id===nodeId || n.questionIds.includes(questionId));
    if(!node || !['emulate','decrypt','static'].includes(route) || String(reason || '').trim().length<8)throw new Error('route-review needs a real node, emulate/decrypt/static and a concrete reason');
    const workIds=node.questionIds.length ? node.questionIds : node.sharedFor;
    const hints=Object.values(this.state.runtimeHints).filter(h=>h.workIds.some(id=>workIds.includes(id)));
    if(hints.some(h=>!this.state.preflights[h.evidenceRef]))throw new Error('Must execute dfir_emulate preflight before route-review');
    if(route==='emulate' && hints.some(h=>!this.state.preflights[h.evidenceRef].ready))throw new Error('Emulation preflight is blocked; resolve its actual environment error or record static with unblockCondition, not repeat blind create');
    if(route==='static' && (hints.some(h=>this.state.preflights[h.evidenceRef].ready) || String(unblockCondition || '').length<8))throw new Error('Runtime-dependent work cannot silently return to static: need failed preflight receipt and concrete unblockCondition');
    for(const h of hints){h.status=route==='emulate'?'emulation_required':route==='decrypt'?'decrypt_required':'dynamic_blocked';h.unblockCondition=unblockCondition || '';}
    this.state.nodes[node.id] ||= {};this.state.nodes[node.id].route=route;
    this.queue('route-reviewed',{nodeId:node.id,route,reason,unblockCondition});await this.flush();await this.snapshot('route-review');return this.card();
  }
  async keyStatus({ target, status, artifactPath, evidenceRef }) {
    if (!target || !['found','verified','decrypted'].includes(status) || !artifactPath || !existsSync(artifactPath)) throw new Error('Key status requires target, local verification receipt, and valid status');
    const previous = this.state.keys[hashValue(target)];
    const rank = { found: 0, verified: 1, decrypted: 2 };
    if(rank[status]>=1){
      const receipt=await readJson(artifactPath);
      const canonical=p=>String(p).replaceAll('\\','/').toLowerCase();
      if(!receipt?.verified || !receipt.sha256 || receipt.target && canonical(receipt.target)!==canonical(target))throw new Error('Verified key needs a structured receipt with verified=true, exact target/sha256 and verification method');
      const {hashFile}=await import('./case-store.js');
      if(!existsSync(target) || await hashFile(target)!==receipt.sha256)throw new Error('Key verification receipt does not match the exact target hash');
      if(!receipt.verificationMethod && !receipt.passwordSource)throw new Error('Key receipt must state the actual verification method');
      if(status==='decrypted' && !(receipt.ok && receipt.extracted && existsSync(receipt.extracted)))throw new Error('Decrypted requires an existing successful extraction/decryption output');
    }
    if (previous && rank[status] < rank[previous.status]) throw new Error('Key verification cannot be silently downgraded');
    this.state.keys[hashValue(target)] = { target, status, artifactPath, evidenceRef, at: now() };
    const cancelled = [];
    if (rank[status] >= 1) for (const [id, job] of Object.entries(this.state.resources)) if (job.target === target && job.methodFamily && /crack|brut|digits5/.test(job.methodFamily) && job.status === 'in-flight') { job.status = 'cancel-required'; cancelled.push(id); }
    for(const id of cancelled)if(this.options.cancelJob){await this.options.cancelJob(id);this.state.resources[id].status='cancelled';}
    this.queue('key-state', { target, status, artifactPath, cancelRequired: cancelled }); await this.flush(); return { status, cancelRequired: cancelled };
  }
  async reconcile({resourceId,status,resourceStatus,artifactPath,note}) {
    status=resourceStatus || status;
    const r=this.state.resources[resourceId];if(!r)throw new Error('Unknown resource');
    if(!['settled','cancelled','in-flight'].includes(status) || !artifactPath || !existsSync(artifactPath) || String(note || '').length<8)throw new Error('Reconcile requires observed status, a saved receipt and concrete note');
    r.status=status;r.receipt=artifactPath;this.queue('resource-reconciled',{resourceId,status,artifactPath,note});await this.flush();return this.card();
  }
  card() {
    return clone({ sessionId: this.id, caseDir: this.caseDir, epoch: this.state.epoch, phase: this.state.phase, revision: this.state.revision, planRevision: this.state.planRevision, planHash: this.state.planHash,
      currentNode: this.state.currentNode, active: this.state.active, nodes: Object.fromEntries(Object.entries(this.state.nodes).map(([k,v]) => [k,{ status: v.status, route: v.route, actions: v.actions, staticActions: v.staticActions, staticMs: v.staticMs,...(v.sharedReceipt?{sharedReceipt:v.sharedReceipt}:{}) }])),
      nextNodes: (this.plan?.nodes || []).filter(n=>!['done','blocked'].includes(this.state.nodes[n.id]?.status)).slice(0,8).map(n=>({id:n.id,title:n.title,questionIds:n.questionIds,route:this.state.nodes[n.id]?.route || n.route,dependsOn:n.dependsOn})),
      blockedNodes: Object.entries(this.state.nodes || {}).filter(([,s])=>s.status==='blocked').map(([id])=>({id,title:(this.plan?.nodes||[]).find(n=>n.id===id)?.title || ''})),
      task:this.state.taskCoverage || questionCoverage({questions:this.questions || [],taskManifest:this.taskManifest}),workBudgets:this.state.workBudgets,runtimeHints:this.state.runtimeHints,preflights:this.state.preflights,vmStates:this.state.vmStates || {},lastObservation:this.state.lastAction ? {artifactPath:this.state.lastAction.artifactPath,outcome:this.state.lastAction.outcome,methodFamily:this.state.lastAction.methodFamily}:null,
      recentSteers: this.state.steers.slice(-3).map(x=>({seq:x.seq,message:x.message.length>700?'…原文见progress.jsonl同sourceSeq…'+x.message.slice(-700):x.message})), keys: Object.values(this.state.keys), resources: this.state.resources, executionPolicy: 'continuous-v1; legacy budgets are diagnostic only' });
  }
}
export function flowFor(session, options) {
  const id = typeof session === 'string' ? session : session?.id;
  if (!id) throw new Error('Flow requires an exact session ID');
  if (!flows.has(id)) flows.set(id, new LiteFlow(id, options));
  return flows.get(id);
}
/**
 * One-line progress readout injected every step (OPT-19).
 *
 * Autopsy of a real 107-tool / 53-minute / zero-answer worker session (see
 * `.scratch/sapper-optimization/16-autopsy-zero-answer-session.md`) showed it
 * never called `dfir_answer` once: it spent the final third standing up an
 * `ewfexport` full conversion, a 900-second full-image grep and a hashcat
 * preparation, while 20 questions sat at 0 answered. Nothing in the per-step
 * context said how many questions existed or how many were answered, so there
 * was no signal that "bank the easy ones first" was still owed.
 *
 * This is not a new gate: it never blocks, it only makes the arithmetic visible.
 */
function progressLine(flow) {
  try {
    const cov = flow.state?.taskCoverage;
    if (!cov || !cov.required) return '';
    const parts = [`进度：已答 ${cov.answered}/${cov.required}`];
    if (cov.blocked?.length) parts.push(`blocked ${cov.blocked.length}`);
    if (cov.pending?.length) parts.push(`未答 ${cov.pending.length}`);
    // There is no case-wide start timestamp in state, and inventing one would
    // make the number wrong after a resume. Wall-clock budget is what the
    // runtime already tracks per work item, so reuse that instead of guessing.
    const budgets = Object.values(flow.state?.workBudgets || {});
    const wallMs = budgets.reduce((a, b) => a + (Number(b?.wallMs) || 0), 0);
    if (wallMs > 60000) parts.push(`已记录分析 ${Math.round(wallMs / 60000)} 分钟`);
    // Per-node budget, made visible instead of silently decorative.
    //
    // WHY: the plan has always carried `maxStaticActions` (12) / `maxNoGain` (2),
    // but nothing enforced them and nothing showed them, so a node could burn 11
    // identical probes on a meta question while every scored question waited
    // (measured 2026-11-30: P1 spent 11 actions over 7 minutes, 0 answers). The
    // numbers are printed once the node crosses 75% so "close it or re-route it"
    // becomes arithmetic the model can see, not a rule it has to remember.
    const cur = flow.state?.currentNode;
    const node = (flow.plan?.nodes || []).find((n) => n.id === cur);
    const used = Number(flow.state?.nodes?.[cur]?.staticActions) || 0;
    const cap = Number(node?.maxStaticActions) || 0;
    if (cap > 0 && used >= Math.max(1, Math.floor(cap * 0.75))) {
      parts.push(`⚠ 本题组已用 ${used}/${cap} 个静态动作${used >= cap ? '（已超预算：先落库或标 blocked，别再加探针）' : ''}`);
    }
    return parts.join(' ｜ ');
  } catch {
    return '';
  }
}

/**
 * The one-shot budget wall for a node. Pure so it can be tested without a flow.
 *
 * Returns a refusal string for the first heavy action past the node's
 * `maxStaticActions`, and '' afterwards (`warned` true) or for light tools.
 * Heavy = shells and code runners, i.e. anything that costs a model round-trip
 * and a process spawn. `dfir_*` bookkeeping (answer / triage / checkpoint) must
 * never be refused here: those are exactly the exits the refusal points to.
 */
const HEAVY_TOOL = /^(?:bash|sh|zsh|pwsh|powershell|shell|exec|run|run_code|run_command|terminal|dfir_search|dfir_tools)$/i;
export function budgetWallMessage({ used, cap, toolName, warned }) {
  if (!(cap > 0) || !(used >= cap) || warned) return '';
  const tool = String(toolName || '');
  if (tool.startsWith('dfir_') && !/^dfir_(?:search|tools)$/i.test(tool)) return '';
  if (!HEAVY_TOOL.test(tool)) return '';
  return `本题组静态动作已用 ${used}/${cap}。限时赛里继续加探针的期望收益已低于其他题：下一步请二选一——① dfir_answer 落库（拿不到就 status=blocked 并写 unblockCondition）；② dfir_triage action=reopen/reason 换路。若这一步确实不可省，原样重发同一命令即可放行（本拦截每题只触发一次）。`;
}

/**
 * Questions that already have evidence but no answer on the ledger.
 *
 * WHY (P0-1): the failure this targets is "did the work, never filed it". A real
 * worker session spent 87 tool calls, computed the correct MD5 tail twice
 * (`e075be`), and made ZERO `dfir_answer` calls. Telling the model "you have 0
 * answers" was already tried (progressLine above) and did not change the
 * behaviour, because deciding *which* question is now answerable is a recall
 * burden the model pays every step.
 *
 * So this computes the candidate set instead of asking the model to remember it.
 * The criterion is code-checkable on purpose — a node counts only when the
 * runtime actually recorded an evidence outcome for it, never because the
 * question "looks done":
 *
 *   - the plan node is marked done, OR the last action closed with
 *     `outcome === 'evidence'` for that node, AND
 *   - the question has no entry in answers.jsonl yet.
 *
 * The caller supplies `answeredIds` (read from the ledger) because the flow
 * state does not track the answer file — the answer is written by the tool, not
 * by the flow.
 */
export function candidateAnswers(flow, answeredIds, { max = 3 } = {}) {
  try {
    const nodes = flow?.plan?.nodes || [];
    const st = flow?.state || {};
    const answered = answeredIds instanceof Set ? answeredIds : new Set(answeredIds || []);
    const lastAction = st.lastAction;
    const out = [];
    for (const node of nodes) {
      const ns = st.nodes?.[node.id] || {};
      const hasEvidence = ns.status === 'done'
        || (lastAction && lastAction.nodeId === node.id && lastAction.outcome === 'evidence');
      if (!hasEvidence) continue;
      for (const qid of node.questionIds || []) {
        if (answered.has(qid)) continue;
        out.push({
          questionId: qid,
          nodeId: node.id,
          title: String(node.title || qid).slice(0, 40),
          artifactPath: ns.sharedReceipt?.artifactPath || (lastAction?.nodeId === node.id ? lastAction.artifactPath : ''),
          locator: ns.sharedReceipt?.locator || '',
        });
      }
      if (out.length >= max) break;
    }
    return out.slice(0, max);
  } catch {
    return [];
  }
}

/**
 * How long has this session been without banking an answer?
 *
 * The `dfir-session-handoff` skill tells the model to suggest a new conversation
 * after ~20 steps with nothing banked. A rule the model has to remember is a rule
 * it will not follow (measured: 12 of 18 forensic sessions filed ZERO answers,
 * one of them while the correct value sat in its own shell output). So the count
 * is kept by the runtime and surfaced in the injection — the model does not have
 * to notice, it only has to read one line.
 *
 * Not a gate: it never blocks and never refuses a call.
 */
export const STALL_STEPS = 20;

/** Called by a successful `dfir_answer`: the stall clock restarts. */
export function noteAnswer(flow) {
  if (!flow?.state) return;
  flow.state.stepsSinceAnswer = 0;
  flow.state.lastAnswerAt = new Date().toISOString();
}

/** Called once per model step. */
export function bumpStep(flow) {
  if (!flow?.state) return;
  flow.state.stepsSinceAnswer = (Number(flow.state.stepsSinceAnswer) || 0) + 1;
}

export function stallLine(flow) {
  const n = Number(flow?.state?.stepsSinceAnswer) || 0;
  if (n < STALL_STEPS) return '';
  return `⚠ 已连续 ${n} 步没有新答案入账（${STALL_STEPS} 步是交接信号）。`
    + '先把手头能确定的题落库；仍无进展就写 HANDOFF.md 并建议开新对话——'
    + '在旧上下文里硬撑比开新对话贵。';
}

/** Render the candidate block; empty when there is nothing to bank. */
export function renderCandidates(candidates) {
  if (!candidates?.length) return '';
  const lines = candidates.map((c) => {
    const where = c.artifactPath ? `（${String(c.artifactPath).split(/[\\/]/).pop()}${c.locator ? ` @ ${c.locator}` : ''}）` : '（无 locator，先补定位）';
    return `  ${c.questionId} ← ${c.title} ${where}`;
  });
  return '已取得证据但尚未落库（可直接 dfir_answer）：\n' + lines.join('\n')
    + '\n落库比继续深挖优先：限时赛里一个已落库的答案胜过三条待验线索。';
}

/**
 * Render the per-step execution state.
 *
 * WHY THIS REPLACED A JSON DUMP (P0-3b): the injection used to be
 * `JSON.stringify(card).slice(0, 7000)` — a hardcoded 7000-char budget that
 * ignored the model class entirely, truncated mid-JSON (so the model read
 * `{"sessionId":"…","task":{"id":"t1","st…`), and repeated eleven top-level
 * fields of which most are constant for a single-agent case (`sessionId`,
 * `caseDir`, `epoch`, `planRevision`, `planHash`). Meanwhile the tool-output cap
 * on the same machine was 1600 chars: the model was reading 4.4x more
 * scaffolding than evidence. This renders only what changes between steps, in
 * the order that matters, and it is bounded by the model's own budget — and it
 * SAYS SO when it truncates instead of silently cutting.
 */
export function renderState(flow, { budget = 2500, candidates = [], gate = '', stall = '' } = {}) {
  const lines = [];
  const st = flow?.state || {};

  // `phase` must survive the slim-down. It is the recovery contract: when the
  // runtime is in `needs_resume` the model is REQUIRED to call
  // `dfir_checkpoint action=resume` before any other tool, and the compaction
  // test asserts the first post-compaction request carries this word. Dropping
  // it from the injection silently removed the requirement from the model's
  // view while the gate kept enforcing it — the worst kind of mismatch.
  const phase = String(st.phase || '');
  if (phase && phase !== 'ready') {
    lines.push(`状态：${phase}${phase === 'needs_resume' ? '（必须先 dfir_checkpoint action=resume，再调用其他工具）' : ''}`);
  }

  const prog = progressLine(flow);
  if (prog) lines.push(prog);

  const cand = renderCandidates(candidates);
  if (cand) lines.push('', cand);
  if (stall) lines.push('', stall);

  const a = st.active;
  if (a) {
    const target = a.target ? String(a.target) : '';
    const short = target.length > 100 ? `${target.slice(0, 97)}…` : target;
    lines.push(`当前动作：${a.toolName || '?'}${short ? ` → ${short}` : ''}（${a.status || '?'}）`);
  }
  const last = st.lastAction;
  if (last) {
    const art = last.artifactPath ? String(last.artifactPath).split(/[\\/]/).pop() : '';
    lines.push(`上一步：${last.outcome || '?'}${art ? ` → ${art}` : ''}`);
  }
  // Settled-but-unread background jobs, named.
  //
  // WHY: the measured failure is "dispatch and forget". On 2026-11-30 a real run
  // issued four background scans inside 40 minutes and read none of them; the one
  // question they were for burned 11 actions and still answered nothing. A job
  // that finishes while the model is thinking is invisible unless the state says
  // its name, so the hint names it and tells the model to read it instead of
  // waiting or re-dispatching. It disappears as soon as the node closes (or the
  // runtime marks it read via job_output), so it cannot become permanent noise.
  const unread = Object.entries(st.resources || {})
    .filter(([, r]) => r?.kind === 'job' && r.status === 'settled' && r.settledSeq && (!r.readSeq || r.readSeq < r.settledSeq))
    .filter(([, r]) => !r.nodeId || !['done', 'blocked'].includes(st.nodes?.[r.nodeId]?.status))
    .slice(-2)
    .map(([id]) => id);
  if (unread.length) {
    lines.push(`⚠ 后台任务已结束但未回读：${unread.join('、')} —— 先 job_output 读它，别空等也别重发`);
  }
  for (const s of (st.steers || []).slice(-2)) {
    const msg = String(s.message || '');
    lines.push(`用户：${msg.length > 200 ? `${msg.slice(0, 197)}…` : msg}`);
  }
  const next = (flow?.plan?.nodes || [])
    .filter((n) => !['done', 'blocked'].includes(st.nodes?.[n.id]?.status))
    .slice(0, 3)
    .map((n) => `${n.id}${n.title ? `·${String(n.title).slice(0, 30)}` : ''}`);
  if (next.length) lines.push(`待办：${next.join(' ｜ ')}`);
  // One verified command recipe for the current question, when its text matches.
  // The model does not lack tools; it lacks the exact spelling that works on
  // this host (Q2: 12 of 20 actions were syntax tries). Every entry carries a
  // `verifiedOn` record; an unverified recipe fails the build (see recipes.js).
  const curNode = (flow?.plan?.nodes || []).find((n) => n.id === st.currentNode);
  const rec = curNode ? pickRecipe(curNode.title) : null;
  if (rec && next.length) lines.push(`语法（${rec.verifiedOn.at} 本机验证）：${String(rec.cmd).slice(0, 360)}`);
  // 同簇取数面：答案登记时带了 cluster，就把"已经打开过的那扇门"摆回眼前。
  //
  // 2026-11-30 实测：`dididi.saz` 一个文件连着出 Q4–Q7 四题，`base.apk` 一个文件
  // 连着出 Q13–Q16 四题，每题 30–60 秒；但只要这一簇换到下一题，运行层没有任何
  // 提示说"这道题和上一题同源"，模型就会重新走一遍"去哪儿取数"的判断。计划阶段
  // 无法预判取数面（Q8 的 APK 根本不在盘里就是反例），所以让它答完自己登记，
  // 下一题再把它摆出来。只在还有待办时出现，答完即消失。
  const cl = Object.entries(st.clusters || {});
  if (cl.length && next.length) {
    const by = new Map();
    for (const [qid, c] of cl) { const key = String(c); if (!by.has(key)) by.set(key, []); if (!by.get(key).includes(qid)) by.get(key).push(qid); }
    const shown = [...by.entries()].slice(-2).map(([c, ids]) => `${c}（已答 ${ids.slice(0, 4).join('/')}）`);
    lines.push(`同簇取数面：${shown.join('；')} —— 本题若同源就直接连答，不必重新取证`);
  }
  // Live environment facts, only when they exist (they are empty in most cases
  // and were being injected as `{}` every single step before).
  const hints = Object.values(st.runtimeHints || {}).filter((h) => h?.status).slice(-2);
  for (const h of hints) lines.push(`线索：${h.status}${h.unblockCondition ? `（${String(h.unblockCondition).slice(0, 80)}）` : ''}`);
  const vms = Object.values(st.vmStates || {}).slice(-2);
  for (const v of vms) lines.push(`VM：${v?.started ? '已启动' : '已创建未启动'}`);
  const keys = Object.values(st.keys || {});
  if (keys.length) lines.push(`已验证密钥：${keys.length} 条（解密优先，勿重复爆破）`);
  if (gate) lines.push(`⚠ ${gate}`);

  const text = lines.join('\n');
  if (!text) return '';
  if (text.length <= budget) return text;
  // Never cut silently: say what was dropped and how to get the full picture.
  return `${text.slice(0, budget)}\n…（状态已截断 ${text.length - budget} 字；完整状态用 dfir_checkpoint status，已确认事实用 dfir_board list）`;
}

export function installFlowHooks(ctx, options = {}) {
  if (hooks.has(ctx) || typeof ctx.on !== 'function') return; hooks.add(ctx);
  ctx.on('session/event', (session, event) => { const flow = flows.get(session.id); if (flow) flow.observe(event); });
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const flow = flowFor(agent.session, options); await flow.restoreBinding();
    // 停滞计数按「真实模型步骤」计：pre-step 每步一次。旧实现挂在 systemPrompt.context 的
    // text 回调里，而该回调每次上下文装配都会跑（一步 2~3 次），19 个真实步骤被记成 37 步，
    // STALL_STEPS=20 的阈值实际 8 步就被击穿（2026-11-29 17:07 现场）。
    if (flow.caseDir) bumpStep(flow);
    const result = await next();
    if (flow.caseDir) { await flow.flush(); if (flow.state.phase === 'ready') await flow.snapshot(); }
    return result;
  }, { prepend: true });
  if (typeof ctx.systemPrompt?.context === 'function') {
    // `systemPrompt.context` resolves `text(context)` SYNCHRONOUSLY
    // (dsh-system-prompt/lib/index.js: `entry.text(context)` with no await), so
    // this callback must never be async: an async one returns a Promise and the
    // whole injection silently becomes "[object Promise]" — which is exactly the
    // bug this comment exists to prevent. Everything it needs must therefore be
    // already in memory, which is why the answered-question set is mirrored into
    // flow state by the answer tool instead of being read from disk here.
    ctx.systemPrompt.context({
      name: 'dfir-lite:execution-state',
      order: 55,
      required: true,
      interpolate: false,
      text: (context) => {
        const id = context.agent?.session?.id || context.session?.id || context.scope?.id;
        const flow = flows.get(id);
        if (!flow?.caseDir) return '';
        // 计数已移到 agent/pre-step（每步一次）；这里只读，避免一步内多次装配重复累加。
        const candidates = candidateAnswers(flow, flow.state?.answeredIds || [], { max: 3 });
        const stall = stallLine(flow);
        const budget = options.stateBudget || (options.modelClass === 'online' ? 2500 : 1000);
        const gate = flow.gate() || '直接调用工具继续当前题目，运行层自动登记动作并保存结果。切题用 dfir_triage next questionId；有新证据允许持续推进，重复相同输入/结果需修正。';
        return renderState(flow, { budget, candidates, gate, stall });
      },
    });
  }
}
