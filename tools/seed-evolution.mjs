/**
 * One-time initial evolution run for forensics 0.8.0+.
 *
 * It records the cross-session lessons and the first two atomic proposals in
 * the GLOBAL wiki. It intentionally does not edit skills; the corresponding
 * workflow changes are applied by the plugin update and validated by tests.
 *
 *   node tools/seed-evolution.mjs
 */
import { addPattern, gateProposal, listPatterns, listProposals, proposeSkill, wikiStatus } from '../lib/wiki.js';

const patterns = [
  {
    title: 'Pro/contest 不能退化成单 agent',
    kind: 'failure',
    caseId: 'e5c49cb9',
    symptom: 'Pro 被选中但 42 题只答 17 题，全程没有 spawn/team_task_create',
    rootCause: 'Lead 把长任务当单 agent 连续做，没有按 preset 建 section 与 worker',
    workaround: 'Pro contest/arena 在 intake 后先建 section 任务 + spawn worker/checker；没有任务板就不进入题目分析',
    tags: ['pro', 'contest', 'scheduling'],
  },
  {
    title: '竞技场格式轮盘赌',
    kind: 'failure',
    caseId: '630c1139',
    symptom: 'Q2278 连续 8 个版本号写法错误；Q2274 先试日期再试时间',
    rootCause: '没有先读 answer_format，也没有提交门禁/错误预算',
    workaround: 'arena 必须 dfir_answer(answerFormat,submitValue) → Checker → Writer → dfir_submission precheck；错 1 停，错 2 park',
    tags: ['arena', 'format', 'submit'],
  },
  {
    title: 'Lite dfir_answer 缺 questionId',
    kind: 'failure',
    caseId: 'ff074c90',
    symptom: '连续 2 次 dfir_answer invalid arguments: missing questionId',
    rootCause: '单 agent 在长上下文里丢字段，没有先写 questionId 模板',
    workaround: 'Lite 每次 dfir_answer 先写 {"questionId": "...", "answer": ...}；缺字段就重发而不是换工具',
    tags: ['lite', 'answer', 'tool-call'],
  },
  {
    title: 'Lite blocked 缺少可复用覆盖边界',
    kind: 'limitation',
    caseId: 'edbfffe9',
    symptom: '20/20 答案中 11 题 blocked，部分只写“没找到”',
    rootCause: 'blocked/unblockCondition 与 coverage 没有进入 pattern，下一次无法复用',
    workaround: 'blocked 必须写 unblockCondition + 检索覆盖；案后把边界写进 pattern，而不是只留在会话里',
    tags: ['lite', 'blocked', 'coverage'],
  },
];

const existing = new Set((await listPatterns()).map((p) => p.title));
if (existing.size > 0 && process.env.SEED_FORCE !== '1') {
  console.log(JSON.stringify({ wiki: await wikiStatus(), skipped: 'already seeded; set SEED_FORCE=1 to append' }, null, 2));
  process.exit(0);
}
const created = [];
for (const p of patterns) {
  if (existing.has(p.title)) continue;
  created.push(await addPattern({ ...p, source: 'session audit 2026-10-26' }));
}

const existingProposals = new Set((await listProposals()).map((p) => p.id));
const proposals = [];
for (const spec of [
  {
    targetSkill: 'dfir-role-lead',
    title: 'Pro 先工单/Team bootstrap，再进入题目',
    purpose: 'e5c49cb9: Pro 42 题只答 17；必须把 section/worker/checker 的 bootstrap 放在第一题之前',
    diff: '--- a/skills/dfir-role-lead/SKILL.md\n+++ b/skills/dfir-role-lead/SKILL.md\n@@\n+Pro contest/arena: intake 后先建 section + spawn worker/checker；没有任务板不进入题目\n',
    patterns: ['Pro/contest 不能退化成单 agent'],
  },
  {
    targetSkill: 'dfir-role-worker',
    title: 'answerFormat/submitValue 只在 contest/arena 要求',
    purpose: '630c Q2278 格式轮盘赌；ff074c90 dfir_answer 缺 questionId',
    diff: '--- a/skills/dfir-role-worker/SKILL.md\n+++ b/skills/dfir-role-worker/SKILL.md\n@@\n+daily 只写 questionId/answer/basis；contest/arena 另写 answerFormat/submitValue\n',
    patterns: ['竞技场格式轮盘赌', 'Lite dfir_answer 缺 questionId'],
  },
]) {
  const prop = await proposeSkill({ ...spec, notes: 'initial optimization; manual apply after validation' });
  if (!existingProposals.has(prop.id)) proposals.push(prop);
}

const gates = [];
for (const prop of proposals) {
  gates.push(await gateProposal({
    proposalId: prop.id,
    decision: 'accepted',
    validationCommand: 'node build.mjs && node validate.cjs && node test/apply-test.mjs && node test/output-contract.mjs && node test/wiki-test.mjs',
    score: 1,
    baseline: 0,
    notes: 'initial structural gate; skill changes are applied in the 0.8.x plugin update; manual review required',
  }));
}

console.log(JSON.stringify({ wiki: await wikiStatus(), created, proposals, gates }, null, 2));
