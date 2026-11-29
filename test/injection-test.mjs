/**
 * injection-test.mjs — the per-step execution-state contract.
 *
 * Two failures are pinned here, both observed on real sessions:
 *
 * 1. The injection used to be `JSON.stringify(card).slice(0, 7000)` — a hardcoded
 *    budget that ignored the model class, truncated mid-JSON, and repeated eleven
 *    top-level fields of which most are constant for one case. On the same
 *    machine the tool-output cap was 1600 chars, so the model read 4.4x more
 *    scaffolding than evidence.
 *
 * 2. A worker spent 87 tool calls, computed the right MD5 tail twice, and made
 *    ZERO `dfir_answer` calls. Telling it "you have 0 answers" had already been
 *    tried. The fix is to compute the candidate set instead of asking the model
 *    to recall it.
 *
 * The `phase` assertion is load-bearing: the recovery gate refuses every tool
 * while the runtime is `needs_resume`, so if the injection stops showing that
 * word the model is blocked by a rule it can no longer see.
 */
import assert from 'node:assert/strict';

import {
  bumpStep,
  candidateAnswers,
  candidateAnswers as _candidateAnswers,
  noteAnswer,
  renderCandidates,
  renderState,
  STALL_STEPS,
  stallLine,
} from '../lib/lite-flow.js';

let passed = 0;
function ok(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}: ${e.message}`);
    throw e;
  }
}

/** Minimal flow double: only what renderState/candidateAnswers read. */
function fakeFlow({ nodes = {}, lastAction = null, active = null, phase = 'ready', steers = [], keys = {}, plan = [] } = {}) {
  return {
    state: { phase, active, lastAction, nodes, steers, keys, runtimeHints: {}, vmStates: {}, workBudgets: {}, taskCoverage: null },
    plan: { nodes: plan },
    gate: () => '',
  };
}

// ── phase must survive the slim-down ───────────────────────────────────────
ok('needs_resume is injected, with the recovery instruction', () => {
  const text = renderState(fakeFlow({ phase: 'needs_resume' }));
  assert.match(text, /needs_resume/, 'the recovery phase must be visible');
  assert.match(text, /dfir_checkpoint action=resume/, 'and must carry its instruction');
});

ok('a ready flow does not nag about recovery', () => {
  const text = renderState(fakeFlow({ phase: 'ready' }));
  assert.ok(!text.includes('needs_resume'));
});

// ── the JSON dump is gone ──────────────────────────────────────────────────
ok('constant fields are not injected', () => {
  const text = renderState(fakeFlow({}));
  for (const junk of ['sessionId', 'planHash', 'planRevision', 'epoch"', 'caseDir']) {
    assert.ok(!text.includes(junk), `must not inject ${junk}`);
  }
});

ok('injection is bounded by the caller budget, not a constant', () => {
  // `nextNodes` is capped at 3, so a realistic state is naturally short. To test
  // the budget we need a state that genuinely overflows: long steers (a real
  // user message can be long) plus live hints.
  const flow = fakeFlow({
    plan: [{ id: 'n0', title: 't', questionIds: ['Q0'] }],
    steers: [{ message: 's'.repeat(600) }, { message: 'r'.repeat(600) }],
  });
  flow.state.runtimeHints = {
    k1: { status: 'needs_preflight', unblockCondition: 'e'.repeat(200) },
    k2: { status: 'preflighted', unblockCondition: 'f'.repeat(200) },
  };
  const local = renderState(flow, { budget: 200 });
  const online = renderState(flow, { budget: 2500 });
  assert.match(local, /已截断/, 'the small budget must truncate this state');
  assert.ok(!online.includes('已截断'), 'the larger budget must fit it');
  assert.ok(online.length > local.length, 'a bigger budget must actually be used');
});

ok('truncation is disclosed, never silent', () => {
  const flow = fakeFlow({
    plan: [{ id: 'n0', title: 't', questionIds: ['Q0'] }],
    steers: [{ message: 's'.repeat(600) }, { message: 'r'.repeat(600) }],
  });
  const text = renderState(flow, { budget: 200 });
  assert.match(text, /已截断/, 'a truncated state must say so');
  assert.match(text, /dfir_checkpoint status|dfir_board list/, 'and must give a recovery path');
});

ok('only live facts are injected', () => {
  const flow = fakeFlow({ keys: { a: { status: 'verified' } } });
  assert.match(renderState(flow), /已验证密钥：1 条/);
  assert.ok(!renderState(fakeFlow({ keys: {} })).includes('已验证密钥'), 'no keys means no line');
});

// ── candidate answers: the "bank what you already have" signal ─────────────
const plan = [
  { id: 'n1', title: 'Q4', questionIds: ['Q4'] },
  { id: 'n2', title: 'Q7', questionIds: ['Q7'] },
  { id: 'n3', title: 'Q9', questionIds: ['Q9'] },
];

ok('a done node with no answer is a candidate', () => {
  const flow = fakeFlow({ plan, nodes: { n1: { status: 'done' } } });
  const c = candidateAnswers(flow, ['Q7', 'Q9']);
  assert.equal(c.length, 1);
  assert.equal(c[0].questionId, 'Q4');
});

ok('a node that already has an answer is not a candidate', () => {
  const flow = fakeFlow({ plan, nodes: { n1: { status: 'done' } } });
  assert.equal(candidateAnswers(flow, ['Q4']).length, 0);
});

ok('an unfinished node is never a candidate', () => {
  const flow = fakeFlow({ plan, nodes: { n1: { status: 'in_progress' } } });
  assert.equal(candidateAnswers(flow, []).length, 0, 'in_progress is not "has evidence"');
});

ok('a last evidence action makes its node a candidate', () => {
  const flow = fakeFlow({
    plan,
    lastAction: { nodeId: 'n2', outcome: 'evidence', artifactPath: 'case/artifacts/q7.txt' },
  });
  const c = candidateAnswers(flow, []);
  assert.equal(c.length, 1);
  assert.equal(c[0].questionId, 'Q7');
  assert.match(c[0].artifactPath, /q7\.txt/);
});

ok('a no_gain action does not make a candidate', () => {
  const flow = fakeFlow({ plan, lastAction: { nodeId: 'n2', outcome: 'no_gain' } });
  assert.equal(candidateAnswers(flow, []).length, 0);
});

ok('candidates are capped', () => {
  const flow = fakeFlow({ plan, nodes: { n1: { status: 'done' }, n2: { status: 'done' }, n3: { status: 'done' } } });
  assert.ok(candidateAnswers(flow, [], { max: 2 }).length <= 2);
});

ok('a flow with no plan yields no candidates', () => {
  assert.deepEqual(candidateAnswers(fakeFlow({}), []), []);
});

// ── rendering ──────────────────────────────────────────────────────────────
ok('an empty candidate list renders nothing', () => {
  assert.equal(renderCandidates([]), '');
  assert.equal(renderCandidates(null), '');
});

ok('the candidate block names the question and gives the next action', () => {
  const text = renderCandidates([{ questionId: 'Q4', title: 'MD5 后6位', artifactPath: 'x/q4.txt', locator: 'line 3' }]);
  assert.match(text, /Q4/);
  assert.match(text, /dfir_answer/, 'must name the tool that banks it');
  assert.match(text, /q4\.txt/);
});

ok('a candidate without a locator is flagged', () => {
  const text = renderCandidates([{ questionId: 'Q5', title: 'x' }]);
  assert.match(text, /无 locator/);
});

ok('renderState surfaces the candidate block', () => {
  const flow = fakeFlow({ plan, nodes: { n1: { status: 'done' } } });
  const cands = candidateAnswers(flow, []);
  const text = renderState(flow, { candidates: cands });
  assert.match(text, /已取得证据但尚未落库/);
  assert.match(text, /Q4/);
});

ok('_candidateAnswers is the same function (no accidental shadowing)', () => {
  assert.equal(typeof _candidateAnswers, 'function');
  assert.equal(_candidateAnswers, candidateAnswers);
});

// ── stall: the handoff clock (dfir-session-handoff) ──────────────────────
//
// A rule the model must remember is a rule it will not follow (12 of 18 real
// forensic sessions filed zero answers). So the runtime keeps the count and the
// injection states it. Not a gate: it never blocks.
ok('the stall clock stays silent until the threshold', () => {
  const flow = fakeFlow({});
  flow.state.stepsSinceAnswer = 0;
  for (let i = 1; i < STALL_STEPS; i += 1) {
    bumpStep(flow);
    assert.equal(stallLine(flow), '', `step ${i} must stay silent`);
  }
});

ok('the stall clock fires at the threshold', () => {
  const flow = fakeFlow({});
  for (let i = 0; i < STALL_STEPS; i += 1) bumpStep(flow);
  const line = stallLine(flow);
  assert.ok(line.includes('没有新答案入账'), 'must name the condition');
  assert.match(line, /HANDOFF\.md/, 'must point at the handoff file');
});

ok('banking an answer resets the clock', () => {
  const flow = fakeFlow({});
  for (let i = 0; i < STALL_STEPS + 5; i += 1) bumpStep(flow);
  assert.ok(stallLine(flow).length > 0);
  noteAnswer(flow);
  assert.equal(flow.state.stepsSinceAnswer, 0);
  assert.equal(stallLine(flow), '');
  assert.ok(flow.state.lastAnswerAt, 'the reset must be timestamped');
});

ok('the stall line reaches the injection', () => {
  const flow = fakeFlow({});
  for (let i = 0; i < STALL_STEPS; i += 1) bumpStep(flow);
  const text = renderState(flow, { stall: stallLine(flow) });
  assert.ok(text.includes('没有新答案入账'), 'the injection must carry it');
});

ok('a fresh flow does not nag', () => {
  assert.equal(stallLine(fakeFlow({})), '');
});

console.log(`\ninjection test OK (${passed} assertions)`);