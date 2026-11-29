/** Case-local topic memory. Loading a snapshot never rewinds live answers. */
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, rename, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { answerHash, readAnswers, readCase, readNotes } from './case-store.js';
import { readTriage, summarizeTriage } from './triage.js';
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const slug = t => String(t || 'stage').replace(/[^\p{L}\p{N}-]+/gu, '-').slice(0, 48);
const recordHash = a => digest([answerHash(a), a?.evidenceRefs || []]);
const questionHash = (c, id) => digest(c.questions.find(q => q.id === id) || null);
export const evidenceFingerprint = c => digest((c.evidence || []).map(e => [e.id, e.path, e.sha256, e.size]));
export async function readJson(path, fallback = null) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export async function atomicJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temp, path);
}
function topic(text) {
  for (const [tag, pattern] of [
    ['remote', /远联|远控|远程控制|向日葵|todesk|anydesk|teamviewer|rustdesk/i],
    ['spreadsheet', /表格|excel|xlsx|订单|筛选|工作表/i],
    ['system', /系统|主机名|计算机名|版本|安装时间|时区|网卡|操作系统/i],
    ['app', /apk|app分析|反编译|frida|脱壳/i], ['network', /pcap|流量|dns|tls|http/i],
    ['mobile', /手机|微信|聊天|短信|通话/i], ['decrypt', /密码|密钥|解密|加密|压缩包/i],
    ['server', /服务器|linux|容器|docker|nginx|宝塔/i],
  ]) if (pattern.test(text)) return tag;
  return 'general';
}
export const readCheckpointPlan = dir => readJson(join(dir, 'checkpoint-plan.json'));
export async function planCheckpoints(dir, { groups, maxQuestions = 5, refresh = false } = {}) {
  const c = await readCase(dir), prior = await readCheckpointPlan(dir);
  if (!groups && prior && !refresh) {
    if (prior.fingerprint !== evidenceFingerprint(c)) throw new Error('Checkpoint plan evidence drift');
    return prior;
  }
  if (!groups) {
    groups = [];
    for (const q of c.questions) {
      const tag = q.topic || topic(q.text), refs = q.evidenceRefs?.length ? q.evidenceRefs : c.evidence.map(e => e.id);
      let g = groups.at(-1);
      if (!g || g.tags[0] !== tag || g.questionIds.length >= Math.max(1, Math.min(8, maxQuestions)) || JSON.stringify(g.evidenceRefs) !== JSON.stringify(refs)) {
        g = { id: `g${groups.length + 1}-${slug(tag)}`, title: tag, questionIds: [], evidenceRefs: refs, tags: [tag], dependsOn: [] };
        groups.push(g);
      }
      g.questionIds.push(q.id);
    }
  }
  if (!Array.isArray(groups)) throw new Error('groups must be an array');
  const qids = new Set(c.questions.map(q => q.id)), eids = new Set(c.evidence.map(e => e.id)), seen = new Set(), gids = new Set();
  const normalized = groups.map(g => {
    if (!g.id || !/^[\p{L}\p{N}_-]{1,80}$/u.test(g.id) || gids.has(g.id)) throw new Error('Invalid or duplicate group id');
    gids.add(g.id);
    if (!Array.isArray(g.questionIds) || !g.questionIds.length) throw new Error(`Empty group: ${g.id}`);
    for (const q of g.questionIds) {
      if (!qids.has(q) || seen.has(q)) throw new Error(`Unknown or duplicated question: ${q}`);
      seen.add(q);
    }
    const refs = g.evidenceRefs?.length ? g.evidenceRefs : c.evidence.map(e => e.id);
    if (refs.some(ref => !eids.has(ref))) throw new Error(`Unknown evidence in ${g.id}`);
    return { id: g.id, title: String(g.title || g.id), questionIds: g.questionIds, evidenceRefs: refs, tags: (g.tags || []).map(String), dependsOn: (g.dependsOn || []).map(String) };
  });
  if (seen.size !== qids.size) throw new Error('Every question must belong to exactly one checkpoint group');
  const byId = new Map(normalized.map(g => [g.id, g])), visiting = new Set(), visited = new Set();
  function visit(id) {
    if (!byId.has(id)) throw new Error(`Unknown dependency: ${id}`);
    if (visiting.has(id)) throw new Error(`Cyclic group dependency: ${id}`);
    if (visited.has(id)) return;
    visiting.add(id); for (const dep of byId.get(id).dependsOn) visit(dep);
    visiting.delete(id); visited.add(id);
  }
  normalized.forEach(g => visit(g.id));
  const plan = { version: 2, caseId: c.caseId, fingerprint: evidenceFingerprint(c), createdAt: new Date().toISOString(), groups: normalized };
  await atomicJson(join(dir, 'checkpoint-plan.json'), plan); return plan;
}
export async function saveCheckpoint(dir, { label = '', summary = '', groupId = '', tags = [], entities = [] } = {}) {
  const [c, answers, notes, triage, plan] = await Promise.all([readCase(dir), readAnswers(dir), readNotes(dir), readTriage(dir), readCheckpointPlan(dir)]);
  const group = groupId ? plan?.groups.find(g => g.id === groupId) : null;
  if (groupId && !group) throw new Error(`Unknown checkpoint group: ${groupId}`);
  const questionIds = group?.questionIds || c.questions.map(q => q.id), refs = group?.evidenceRefs || c.evidence.map(e => e.id);
  const rows = questionIds.filter(id => answers.has(id)).map(id => {
    const a = answers.get(id);
    return { questionId: id, status: a.status || 'answered', confidence: a.confidence || '', answer: String(a.answer || '').slice(0, 360),
      basis: String(a.basis || '').slice(0, 720), evidenceRefs: a.evidenceRefs || [], answerHash: recordHash(a), questionScopeHash: questionHash(c, id) };
  });
  const at = new Date().toISOString(), id = `${at.replace(/[-:.TZ]/g, '')}-${slug(groupId || label)}-${randomUUID().slice(0, 8)}`;
  const data = { version: 2, id, at, label: String(label || group?.title || ''), summary: String(summary).slice(0, 2400), caseId: c.caseId, caseDir: dir,
    fingerprint: evidenceFingerprint(c), groupId, questionIds, evidenceRefs: refs, tags: [...new Set([...(group?.tags || []), ...tags].map(String))], entities: entities.map(String),
    questions: questionIds.filter(id=>!c.questions.find(q=>q.id===id)?.excluded).length, answered: rows.filter(a => !c.questions.find(q=>q.id===a.questionId)?.excluded && !['blocked', 'not_determinable'].includes(a.status)).length,
    excludedQuestionIds:questionIds.filter(id=>c.questions.find(q=>q.id===id)?.excluded),
    status: questionIds.every(id=>c.questions.find(q=>q.id===id)?.excluded || answers.has(id) && !['blocked','not_determinable'].includes(answers.get(id).status)) ? 'complete' : 'partial', answers: rows,
    triage: summarizeTriage(triage), pending: questionIds.filter(id => !answers.has(id) && !c.questions.find(q=>q.id===id)?.excluded),
    recentNotes: notes.slice(-8).map(n => ({ kind: n.kind || '', text: String(n.text || '').slice(0, 240), source: n.source || '' })),
    pointers: { answers: 'answers.jsonl', claims: 'claims.jsonl', scope: 'scope.json', attempts: 'source-attempts.jsonl', artifacts: 'artifacts/' } };
  const cpdir = join(dir, 'checkpoints'); await mkdir(cpdir, { recursive: true });
  // Index first, payload second. The reverse order left a saved snapshot with no
  // index row when the process died between the two writes, and loadCheckpoint()
  // then reported "Checkpoint/index integrity mismatch" for a checkpoint that
  // was never tampered with (lite-flow resume turned that into
  // phase=recovery_failed). With this order an interrupted save is simply a
  // snapshot that listCheckpoints() never sees, and a retry writes a new id.
  const sha256 = digest(data);
  await appendFile(join(cpdir, 'index.jsonl'), `${JSON.stringify({ id, at, label: data.label, caseId: c.caseId, fingerprint: data.fingerprint, groupId,
    questionIds, evidenceRefs: refs, tags: data.tags, entities: data.entities, status: data.status, answered: data.answered, questions: data.questions, sha256 })}\n`, 'utf8');
  await writeFile(join(cpdir, `${id}.md`), [`# ${data.label || id}`, '', `Case: ${c.caseId}; group: ${groupId}; ${data.status}; ${data.answered}/${data.questions}`, '', data.summary, '',
    ...rows.map(a => `- ${a.questionId} [${a.status}] ${a.answer}\n  ${a.basis}`), '', `Pending: ${data.pending.join(', ')}`].join('\n'), 'utf8');
  await atomicJson(join(cpdir, `${id}.json`), data);
  return data;
}
export async function listCheckpoints(dir) {
  let names;
  try { names = (await readdir(join(dir, 'checkpoints'))).filter(x => x.endsWith('.json')); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const result = [];
  for (const name of names) {
    try {
      const p = await readJson(join(dir, 'checkpoints', name));
      if (p?.id) result.push({ id: p.id, at: p.at, label: p.label, answered: p.answered, questions: p.questions, groupId: p.groupId || '',
        questionIds: p.questionIds || [], evidenceRefs: p.evidenceRefs || [], tags: p.tags || [], entities: p.entities || [], status: p.status || 'legacy' });
    } catch { /* Malformed snapshots never count as completed. */ }
  }
  return result.sort((a, b) => String(b.at).localeCompare(String(a.at)) || b.id.localeCompare(a.id));
}
export async function loadCheckpoint(dir, id) {
  if (!id) id = (await listCheckpoints(dir))[0]?.id;
  if (!id) return null;
  if (!/^[\p{L}\p{N}_-]+$/u.test(id)) throw new Error('Invalid checkpoint id (no path traversal)');
  const p = await readJson(join(dir, 'checkpoints', `${id}.json`)); if (!p) return null;
  const c = await readCase(dir);
  const scopeChanged=Boolean(p.fingerprint && p.fingerprint!==evidenceFingerprint(c));
  const scope=scopeChanged ? await readJson(join(dir,'scope.json')) : null;
  if (p.caseId !== c.caseId || scopeChanged && !scope?.history?.some(h=>h.fingerprint===p.fingerprint)) throw new Error('Checkpoint belongs to a different evidence scope');
  if (p.version === 2) {
    let index = ''; try { index = await readFile(join(dir, 'checkpoints', 'index.jsonl'), 'utf8'); } catch { /* checked below */ }
    const entry = index.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).find(x => x?.id === id);
    if (!entry) throw new Error(`Checkpoint ${id} 没有索引记录（保存未完成或被手工删除）；用 dfir_checkpoint action=list 查看可用快照，不要把它当作已恢复`);
    if (entry.sha256 !== digest(p)) throw new Error('Checkpoint/index integrity mismatch');
  }
  const live = await readAnswers(dir), staleQuestions = (p.answers || []).filter(a => a.answerHash &&
    ((a.questionScopeHash ? recordHash(live.get(a.questionId)) : answerHash(live.get(a.questionId))) !== a.answerHash || a.questionScopeHash && questionHash(c, a.questionId) !== a.questionScopeHash)).map(a => a.questionId);
  return { ...p, scopeChanged, staleQuestions, restorePolicy: 'summary-only; live answers/claims stay authoritative' };
}
export async function searchCheckpoints(dir, { query = '', questionId = '', evidenceRef = '', tags = [], entities = [], limit = 5 } = {}) {
  const results = [];
  for (const row of await listCheckpoints(dir)) {
    if (questionId && !row.questionIds.includes(questionId) || evidenceRef && !row.evidenceRefs.includes(evidenceRef)) continue;
    if (tags.length && !tags.some(t => row.tags.includes(t)) || entities.length && !entities.some(t => row.entities.includes(t))) continue;
    let loaded; try { loaded = await loadCheckpoint(dir, row.id); } catch { continue; }
    const haystack = JSON.stringify(loaded).toLowerCase(), terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
    if (terms.length && !score) continue;
    results.push({ ...row, score, staleQuestions: loaded.staleQuestions, summary: loaded.summary });
  }
  return results.sort((a, b) => a.staleQuestions.length - b.staleQuestions.length || b.score - a.score || b.at.localeCompare(a.at)).slice(0, Math.max(1, Math.min(20, limit)));
}
export async function checkpointCompletedGroups(dir) {
  const plan = await readCheckpointPlan(dir); if (!plan) return [];
  const answers = await readAnswers(dir), c=await readCase(dir),saved = [];
  for (const group of plan.groups) {
    if (!group.questionIds.every(id => answers.has(id) || c.questions.find(q=>q.id===id)?.excluded)) continue;
    const prior = (await listCheckpoints(dir)).find(cp => cp.groupId === group.id);
    let snapshot; try { snapshot = prior ? await loadCheckpoint(dir, prior.id) : null; } catch { snapshot = null; }
    if (snapshot && snapshot.staleQuestions.length === 0) continue;
    saved.push(await saveCheckpoint(dir, { groupId: group.id, summary: `${group.title}: answers/claims 已持久化；恢复时检查 staleQuestions，按 evidenceRefs 关联。` }));
  }
  return saved;
}
