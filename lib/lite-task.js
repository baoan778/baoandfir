/** Real questions, intake placeholders and explicit user exclusions are distinct. */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readCase } from './case-store.js';
import { atomicJson, readJson, planCheckpoints,evidenceFingerprint } from './checkpoint-v4.js';
import { initLiteTriage } from './lite-scheduler.js';

export const isIntakeQuestion = q => q.role === 'intake' || q.topic === 'intake' || /^Q0$/i.test(q.id) && /读取.*题|登记.*题|前置.?intake/i.test(q.text);
export function questionCoverage(c, answers = new Map()) {
  const real = (c.questions || []).filter(q => !isIntakeQuestion(q));
  const expected = c.taskManifest?.expectedQuestionIds || real.map(q => q.id);
  const missingRegistration = expected.filter(id => !real.some(q => q.id === id));
  const excluded = real.filter(q => q.excluded === true).map(q => q.id);
  const required = expected.filter(id => !excluded.includes(id));
  const answered = required.filter(id => answers.has(id) && !['blocked', 'not_determinable'].includes(answers.get(id).status));
  const blocked = required.filter(id => ['blocked', 'not_determinable'].includes(answers.get(id)?.status));
  const pending = required.filter(id => !answers.has(id));
  return { intakeComplete: real.length > 0 && missingRegistration.length === 0,
    expected: expected.length, registered: real.length, required: required.length, answered: answered.length,
    excluded, blocked, pending, missingRegistration,
    complete: required.length > 0 && missingRegistration.length === 0 && answered.length === required.length };
}

function validateQuestions(questions, c) {
  const ids = new Set();
  for (const q of questions) {
    if (!/^[\p{L}\p{N}_.-]+$/u.test(q.id || '') || !q.text?.trim() || ids.has(q.id)) throw new Error('Question needs unique id and original text');
    if ((q.evidenceRefs || []).some(id => !c.evidence.some(e => e.id === id))) throw new Error('Unknown question evidenceRefs');
    if (q.excluded && !q.excludeReason?.trim()) throw new Error('User-excluded question requires excludeReason');
    ids.add(q.id);
  }
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (!ids.has(id)) throw new Error('Unknown question dependency: ' + id);
    if (visiting.has(id)) throw new Error('Cyclic question dependency');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of questions.find(q => q.id === id).dependsOn || []) visit(dependency);
    visiting.delete(id); visited.add(id);
  }
  for (const id of ids) visit(id);
}

export function questionPlan(c, prior) {
  const ids = new Set(c.questions.map(q => q.id)), nodes = [];
  for (const old of prior.nodes || []) {
    const qids = old.questionIds.filter(id => ids.has(id));
    const sharedFor = (old.sharedFor || []).filter(id => ids.has(id));
    if (qids.length || sharedFor.length) nodes.push({ ...old, questionIds: qids, sharedFor, evidenceRefs: [...new Set((qids.length?qids:sharedFor).flatMap(id=>c.questions.find(q=>q.id===id)?.evidenceRefs || c.evidence.map(e=>e.id)))] });
  }
  const covered = new Set(nodes.flatMap(n => n.questionIds));
  for (const q of c.questions) if (!covered.has(q.id)) {
    let id = q.id;
    if (nodes.some(n => n.id === id)) id = 'question-' + id;
    nodes.push({ id, title: q.text, questionIds: [q.id], evidenceRefs: q.evidenceRefs?.length ? q.evidenceRefs : c.evidence.map(e => e.id), dependsOn: [], route: /运行时|tmpfs|hook/i.test(q.text) ? 'emulate' : 'static' });
  }
  const nodeIds = new Set(nodes.map(n => n.id));
  for (const n of nodes) {
    n.dependsOn = [...new Set([...(n.dependsOn || []).filter(id => nodeIds.has(id)),
      ...n.questionIds.flatMap(id => c.questions.find(q => q.id === id).dependsOn || []).map(id => nodes.find(x => x.questionIds.includes(id))?.id).filter(id => id && id !== n.id)])];
  }
  return nodes;
}

/** A write-ahead intent makes a multi-file question revision restartable. */
export async function finishQuestionTransition(entry) {
  const file = join(entry.caseDir, 'question-transition.json'), intent = await readJson(file);
  if (!intent || intent.status !== 'applying') return false;
  const current=await readCase(entry.caseDir);
  if(current.caseId!==intent.after?.caseId || evidenceFingerprint(current)!==evidenceFingerprint(intent.after))throw new Error('Question transition evidence identity mismatch');
  validateQuestions(intent.after.questions,intent.after);entry.flow.validatePlan(intent.nodes,intent.after);
  await atomicJson(join(entry.caseDir, 'case.json'), intent.after);
  await initLiteTriage(entry.caseDir, intent.after);
  await planCheckpoints(entry.caseDir, { refresh: true });
  if (entry.flow.plan.questionRevision !== intent.after.questionRevision) await entry.flow.revise(intent.nodes, intent.reason);
  await entry.flow.project(); await entry.flow.flush();
  await entry.flow.snapshot('question-revision');
  await atomicJson(file, { ...intent, status: 'committed', committedAt: new Date().toISOString() });
  return true;
}

export async function reviseQuestions(entry, args) {
  if (entry.flow.state.active) throw new Error('Finish/cancel the current action before question revision');
  if (!Array.isArray(args.questions) || !args.questions.length) throw new Error('questions needs the real question list; read it with dfir_scope intake, no placeholder is needed');
  if(new Set(args.questions.map(q=>q.id)).size!==args.questions.length)throw new Error('Duplicate question IDs in the revision');
  const before = await readCase(entry.caseDir);
  const reason = args.reason || (before.questions.length ? '' : '首次登记题目清单，建立正式问题与检查点计划');
  if (reason.trim().length < 8) throw new Error('Appending/migrating existing questions requires a concrete reason; existing questions may not be silently replaced');
  const retired = new Set(args.retireIds || []);
  for (const id of retired) {
    const q = before.questions.find(q => q.id === id);
    if (!q || !isIntakeQuestion(q)) throw new Error('Only explicit intake placeholders may be retired; real questions and their answer history are retained');
  }
  const merged = before.questions.filter(q => !retired.has(q.id)).map(q => ({ ...q }));
  for (const raw of args.questions) {
    const q = { ...raw, text: raw.text?.trim() };
    const index = merged.findIndex(old => old.id === q.id);
    if (index < 0) merged.push(q);
    else merged[index] = { ...merged[index], ...q };
  }
  // Legacy Q0 can remain archived without forcing the model to know retireIds.
  if (merged.some(q => !isIntakeQuestion(q))) for (const q of before.questions.filter(isIntakeQuestion)) retired.add(q.id);
  const questions = merged.filter(q => !retired.has(q.id));
  for(const q of questions)if((entry.flow.state.pendingExclusions || []).includes(q.id) && !args.questions.some(x=>x.id===q.id && x.excluded===false)){q.excluded=true;q.excludeReason=q.excludeReason || '用户通过 ask_user_question 明确要求跳过；原始回执见 progress.jsonl human-steer';}
  for(const q of questions)if((entry.flow.state.pendingRestorations || []).includes(q.id) && !args.questions.some(x=>x.id===q.id && x.excluded===true)){q.excluded=false;q.excludeReason='用户明确恢复此题；原始回执见 progress.jsonl human-steer';}
  validateQuestions(questions, before);
  const expected = args.expectedQuestionIds || [...new Set([...(before.taskManifest?.expectedQuestionIds || []), ...questions.filter(q => !isIntakeQuestion(q)).map(q => q.id)])];
  if (new Set(expected).size !== expected.length || expected.some(id => !questions.some(q => q.id === id && !isIntakeQuestion(q)))) throw new Error('expectedQuestionIds must identify registered real questions; incomplete intake is not complete');
  const after = { ...before, questionRevision: (before.questionRevision || 0) + 1, questions,
    retiredQuestions: [...(before.retiredQuestions || []), ...before.questions.filter(q => retired.has(q.id)).map(q => ({ ...q, retiredAt: new Date().toISOString(), reason }))],
    taskManifest: { expectedQuestionIds: expected, source: args.source || before.taskManifest?.source || '', updatedAt: new Date().toISOString() } };
  const nodes = questionPlan(after, entry.flow.plan);
  const history = join(entry.caseDir, 'question-history', `r${after.questionRevision}`);
  await mkdir(history, { recursive: true });
  for (const name of ['case.json', 'execution-plan.json', 'checkpoint-plan.json', 'triage.json']) {
    const value = await readJson(join(entry.caseDir, name));
    if (value) await atomicJson(join(history, name), value);
  }
  // Validate before changing any live file, including all node dependencies.
  entry.flow.validatePlan(nodes, after);
  await entry.flow.snapshot('before-question-revision');
  await atomicJson(join(entry.caseDir, 'question-transition.json'), { status: 'applying', after, nodes, reason });
  try { await finishQuestionTransition(entry); }
  catch (error) { entry.flow.state.phase = 'question_revision_failed'; entry.flow.state.error = error.message; await entry.flow.flush(); throw error; }
  const registered=new Set(after.questions.map(q=>q.id));
  for(const key of ['pendingExclusions','pendingRestorations'])entry.flow.state[key]=(entry.flow.state[key] || []).filter(id=>!registered.has(id));
  await entry.flow.flush();
  return { coverage: questionCoverage(after), questionRevision: after.questionRevision, retiredIds: [...retired], history };
}
