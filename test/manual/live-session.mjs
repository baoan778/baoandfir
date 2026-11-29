/**
 * 真实检材的会话级端到端（手动入口，不进 run-tests）
 *
 * 用 DSH 真实 Host（SessionStore / AgentRegistry / LlmRuntime / SystemPrompt /
 * ToolRuntime / nativeExecutor / AgentLoop）装载插件，再按 Lite 流程在真实
 * E01 上走：
 *   scope intake -> open -> import-questions -> resume -> triage next
 *   -> source inspect -> search(find) -> answer(blocked) -> check -> report
 *
 * 每一步都经 ctx.tools.execute（真实 guard / pre-execute / post-execute / Lite
 * 运行层），不是直接调 handler。默认检材是本机的 `E:\Evidence`；换机器用：
 *
 *   DFIR_LIVE_EVIDENCE=<PC.E01> DFIR_LIVE_QUESTIONS=<题目.txt> node test/manual/live-session.mjs
 *
 * 为什么不在 test/*.mjs：一次要流式哈希 10 GB（约 35 s）并拉起 WSL 检索，
 * 放进日常套件会让每次回归都重复这份成本。它验证的是「链路在真实检材上成立」，
 * 属于发版前/换机后的手动验收。
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostRuntime } from '../host-runtime.mjs';
import { registerTools } from '../../lib/tools.js';

const EVIDENCE = process.env.DFIR_LIVE_EVIDENCE || 'E:\\Evidence\\2-计算机检材\\PC.E01';
const QUESTION_FILE = process.env.DFIR_LIVE_QUESTIONS || 'E:\\Evidence\\题目.txt';
const SECTION = process.env.DFIR_LIVE_SECTION || '计算机取证';

if (!existsSync(EVIDENCE) || !existsSync(QUESTION_FILE)) {
  console.log(`SKIP live session: 检材或题单不存在（${EVIDENCE} / ${QUESTION_FILE}）`);
  console.log('  用 DFIR_LIVE_EVIDENCE / DFIR_LIVE_QUESTIONS 指向真实文件后重跑。');
  process.exit(0);
}

const root = await mkdtemp(join(tmpdir(), 'dfir-e2e-live-'));
process.env.DFIR_BINDINGS_DIR = join(root, 'bindings');
process.env.DFIR_WIKI_DIR = join(root, 'wiki');
process.env.DFIR_AUTO_EVOLVE = '0';

const ctx = await hostRuntime();
ctx.provide('workingDirectory');
ctx.set('workingDirectory', { get: () => root });
registerTools(ctx, { modelClass: 'online', budget: { output: 4000, state: 2500 } });
const handle = await ctx.agents.create({
  sessionId: 'e2e-live-' + randomUUID(),
  agentOptions: { provider: 'test', model: 'test', maxTokens: 4096 },
});
const agent = handle.agent;

const caseDir = join(root, 'cases', 'live-e2e');
const signal = () => new AbortController().signal;

async function call(name, args) {
  const t0 = Date.now();
  const batch = await ctx.tools.execute({
    agent,
    calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }],
    signal: signal(),
  });
  const envelope = batch.results[0].result;
  const ms = Date.now() - t0;
  if (envelope.isError) {
    const text = (envelope.content || []).map((c) => c.text || '').join('\n');
    throw new Error(`${name} failed (${ms}ms): ${text.slice(0, 600)}`);
  }
  return { value: envelope.value, ms };
}

const steps = [];
async function step(label, fn) {
  const t0 = Date.now();
  try {
    const value = await fn();
    const ms = Date.now() - t0;
    steps.push({ label, ok: true, ms });
    console.log(`  ok  ${label} (${ms} ms)`);
    return value;
  } catch (error) {
    steps.push({ label, ok: false, ms: Date.now() - t0, error: String(error.message || error) });
    console.error(`  FAIL ${label}: ${String(error.message || error).slice(0, 400)}`);
    throw error;
  }
}

try {
  console.log(`# evidence: ${EVIDENCE}`);
  console.log(`# questions: ${QUESTION_FILE} (${SECTION})`);
  console.log(`# root: ${root}`);

  await step('scope intake 读题单', async () => {
    const r = await call('dfir_scope', { action: 'intake', path: QUESTION_FILE, section: SECTION });
    const sections = (r.value.sections || []).map((s) => `${s.name}:${s.count}`).join(', ');
    console.log(`      sections=${sections} total=${r.value.questionCount}`);
    return r.value;
  });

  await step('dfir_open 打开检材（流式哈希）', async () => {
    const r = await call('dfir_open', {
      caseName: 'live-e2e',
      scenario: 'competition',
      caseDir,
      evidence: [{ path: EVIDENCE, kind: 'computer' }],
    });
    return r.value;
  });

  await step('scope import-questions 登记板块', async () => {
    const r = await call('dfir_scope', { action: 'import-questions', path: QUESTION_FILE, section: SECTION, caseDir });
    return r.value;
  });

  await step('scope resume 建立执行态', async () => {
    const r = await call('dfir_scope', { action: 'resume', caseDir });
    return r.value;
  });

  await step('triage next 领取 Q1', async () => {
    const r = await call('dfir_triage', { action: 'next', questionId: 'Q1', caseDir });
    return r.value;
  });

  await step('source inspect ev-1', async () => {
    const r = await call('dfir_source', { action: 'inspect', evidenceRef: 'ev-1', caseDir });
    return r.value;
  });

  const scan = await step('search find（真实 WSL 检索）', async () => {
    const r = await call('dfir_search', { action: 'find', query: '*.E01', path: EVIDENCE, evidenceRefs: ['ev-1'], caseDir });
    console.log(`      keys=${Object.keys(r.value).join(',')}`);
    return r.value;
  });

  await step('answer Q1（诚实 blocked，带真实观测锚点）', async () => {
    const witness = JSON.stringify(scan).match(/PC\.E01/)?.[0] || 'PC.E01';
    const r = await call('dfir_answer', {
      questionId: 'Q1',
      answer: 'blocked：已完成检材可读性验证，尚未完成自启动清理脚本的分析',
      basis: `dfir_search action=find query=*.E01 命中 ${witness}（真实检材，backend=wsl）；分区与文件枚举结果落在案件 artifacts。`
        + '本轮只验证链路，不把链路验证当作 Q1 的真实结论。',
      evidenceRefs: ['ev-1'],
      status: 'blocked',
      unblockCondition: '继续对系统卷做注册表 Run/启动目录与脚本内容分析后给出完整路径',
      caseDir,
    });
    return r.value;
  });

  await step('dfir_check 结构自检', async () => {
    const r = await call('dfir_check', { caseDir });
    console.log(`      counts=${JSON.stringify(r.value.counts)} issues=${r.value.issues.length}`);
    return r.value;
  });

  const report = await step('dfir_report 生成报告', async () => {
    const r = await call('dfir_report', { caseDir });
    return r.value;
  });

  const caseObj = JSON.parse(await readFile(join(caseDir, 'case.json'), 'utf8'));
  const reportText = await readFile(report.path, 'utf8');
  const answers = await readFile(join(caseDir, 'answers.jsonl'), 'utf8').catch(() => '');
  const provenance = await readFile(join(caseDir, 'provenance.jsonl'), 'utf8').catch(() => '');
  console.log('\n# artifacts');
  console.log(`  case.json      questions=${caseObj.questions.length} evidence=${caseObj.evidence.length} sha256=${String(caseObj.evidence[0]?.sha256).slice(0, 12)}… source=${caseObj.evidence[0]?.sha256Source}`);
  console.log(`  answers.jsonl  lines=${answers.trim() ? answers.trim().split('\n').length : 0} hasQ1=${answers.includes('"Q1"')}`);
  console.log(`  provenance     lines=${provenance.trim() ? provenance.trim().split('\n').length : 0}`);
  console.log(`  report.md      ${report.path} (${reportText.length} chars, answered=${report.answered}/${report.questions})`);

  if (caseObj.questions.length !== 20) throw new Error(`expected 20 questions, got ${caseObj.questions.length}`);
  if (!/^[0-9a-f]{64}$/.test(String(caseObj.evidence[0]?.sha256))) throw new Error('evidence sha256 missing');
  if (!answers.includes('"Q1"')) throw new Error('Q1 not in answers.jsonl');
  if (!report.path || !existsSync(report.path)) throw new Error('report.md missing');
  console.log('\nE2E LIVE SESSION OK');
} finally {
  console.log(`# case kept at ${caseDir}`);
}