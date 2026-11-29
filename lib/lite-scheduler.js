/** Lite-only scheduling. TDI is a planning heuristic, never a correctness score. */
import { initTriage, readTriage, writeTriage, computeTdi, summarizeTriage } from './triage.js';
import { readCheckpointPlan } from './checkpoint-v4.js';

export async function initLiteTriage(dir, c) {
  const prior = await readTriage(dir);
  await initTriage(dir, c); const state = await readTriage(dir);
  for (const x of state.items) {
    const q = c.questions.find(q => q.id === x.questionId);
    if (!prior?.items.some(old => old.questionId === x.questionId)) {
      // Wording is only a provisional estimate. Known-key work and directed
      // traffic queries must not be parked merely because they mention crypto.
      x.cost = /已知.{0,12}(?:密钥|密码)|已有.{0,12}(?:密钥|密码)/.test(q.text) ? 'low'
        : /全盘|全量OCR|大规模|仿真|动态运行|穷举|爆破/.test(q.text) ? 'high'
          : /流量|pcap|密钥|密码|关联|内存|图片|截图/.test(q.text) ? 'medium' : x.cost;
      x.horizon = { low: 2, medium: 5, high: 12 }[x.cost];
      x.dependsOn = q.dependsOn || [];
      if (/服务器|server/i.test(q.text)) x.route = 'static';
      x.tdi = computeTdi(x);
    }
  }
  // Go through triage.js instead of a bare atomicJson: on Windows a rename over
  // an existing triage.json fails with EPERM, and only writeTriage retries it.
  await writeTriage(dir, state);
  return { ...summarizeTriage(state), items: state.items };
}

export async function nextLiteTriage(dir, { includeHigh = true, includeDeferred = false } = {}) {
  const state = await readTriage(dir);
  if (!state) return { done: false, reason: 'triage-missing', askUser: false };
  const byId = new Map(state.items.map(x => [x.questionId, x]));
  const remaining = state.items.filter(x => !['done', 'blocked'].includes(x.status));
  const eligible = remaining.filter(x => (includeHigh || x.cost !== 'high') && (includeDeferred || x.status !== 'deferred'));
  const plan = await readCheckpointPlan(dir);
  const waiting = x => {
    const g = plan?.groups.find(g => g.questionIds.includes(x.questionId));
    const inherited = (g?.dependsOn || []).flatMap(id => plan.groups.find(g => g.id === id)?.questionIds || []);
    return [...new Set([...(x.dependsOn || []), ...inherited])].filter(id => byId.get(id)?.status !== 'done');
  };
  const ready = eligible.filter(x => !waiting(x).length);
  const cost = { low: 0, medium: 1, high: 2 };
  ready.sort((a, b) => cost[a.cost] - cost[b.cost] || a.tdi - b.tdi || a.questionId.localeCompare(b.questionId, undefined, { numeric: true }));
  const next = ready.find(x => x.status === 'in_progress' && x.attempts < 2) || ready[0];
  if (next) return { done: false, next, reason: 'dependency-ready; cost and TDI are estimates', askUser: false, summary: summarizeTriage(state) };
  return { done: remaining.length === 0, reason: remaining.length ? `no-ready-question; dependencies/deferred: ${eligible.map(x => `${x.questionId}<-${waiting(x).join(',')}`).join(';')}` : 'all-recorded; blocked is not solved',
    askUser: false, high: remaining.filter(x => x.cost === 'high').map(x => x.questionId), deferred: remaining.filter(x => x.status === 'deferred').map(x => x.questionId), summary: summarizeTriage(state) };
}
