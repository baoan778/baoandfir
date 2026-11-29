/**
 * The end-to-end proof for the scope fix, on a REAL harness.
 *
 * The unit test in protocol-team-probe-test.mjs only proves the probe function
 * honours a scope it is handed. This test mounts the actual preset into the
 * actual DSH runtime and asks the real SystemPrompt service to assemble the
 * prompt exactly the way it does at agent-run time — then checks which
 * team-gate wording came out.
 *
 * Why it matters: DSH 0.2.2 registers the team tools into each AGENT scope
 * (`dsh-agent-loop` does `this.scope = createScope(loopCtx, this)` and tools are
 * registered through `agent.ctx`), so a load-time probe sees the bare global
 * view and used to log `absent` forever, silently downgrading Pro to the
 * single-agent contract. `dsh-agent`'s `assembleContextFor()` builds
 * `{ agent, scope: agent }`, which is what this test reproduces with an opaque
 * scope key.
 *
 * Both directions are covered, because the failure mode is two-sided: an agent
 * scope that CAN see the team tools must get the live gate, and one that cannot
 * must get the degraded notice rather than orders it cannot carry out.
 */
import assert from 'node:assert/strict';

import { createScope } from '@deepseek-ai/dsh-scope';
import { defineTool } from '@deepseek-ai/dsh-tools';

import { apply } from '../lib/preset-entry.js';
import { hostRuntime } from './host-runtime.mjs';

const ctx = await hostRuntime();

// hostRuntime mounts the prompt/tool services but not the *skills* service (it
// belongs to the skills bundle, not the core loop). Without it the preset's
// registerSkillProvider throws, and because apply() logs and continues, the
// protocol section would be silently absent — the test would then "pass" by
// measuring an empty prompt. Provide a minimal stub so the real path is taken.
ctx.provide('skills', {
  registerProvider(factory) {
    this.provider = factory();
    return () => {};
  },
});

// Mount the real preset the way the loader does.
await ctx.plugin(
  {
    name: 'test/baoandfir-preset',
    // Cordis gates every service access behind inject; the preset declares the
    // same three, so the wrapper must too or the access throws.
    inject: ['tools', 'systemPrompt', 'skills'],
    apply,
  },
  {},
);

const sectionFor = async (scope) => {
  const assembly = await ctx.systemPrompt.assemble({ scope });
  const found = assembly.sections.find((s) => s.name === 'baoandfir:protocol');
  assert.ok(found, `baoandfir:protocol missing from assembly: ${assembly.sections.map((s) => s.name).join(',')}`);
  return found.text;
};

const hasGate = (t) => /TEAM GATE（按案件规模/.test(t) || /分队分级（TEAM GATE/.test(t);
const hasDegrade = (t) => /TEAM GATE 已降级/.test(t);

// An opaque key stands in for an agent: dsh-agent-loop passes the agent object
// itself, but anything stable works as a scope identity for this assertion.
const agent = { id: 'test-agent' };

// Baseline: the scope-less render must already be degraded, because a bare
// global view genuinely has no delegation tools.
const globalText = await sectionFor(undefined);
assert.ok(hasDegrade(globalText), 'the scope-less render cannot see per-agent tools and must stay degraded');
assert.ok(!hasGate(globalText), 'the scope-less render must not order workers it cannot spawn');

// Now mount the team tools into that agent's scope, exactly as
// dsh-tool-agent-team does, and re-render. The gate must come alive.
//
// The scope is minted inside a plugin that injects `tools`, mirroring how the
// real team bundle gets its dependency API; minting from the bare root context
// would leave the scope with no `tools` access at all.
const teamToolNames = ['subagent', 'team_task_create', 'team_task_list', 'list_agents'];
let scopeHandle;
await ctx.plugin(
  {
    name: 'test/team-tools-in-agent-scope',
    inject: ['tools'],
    apply(scopedCtx) {
      scopeHandle = createScope(scopedCtx, agent);
      for (const name of teamToolNames) {
        scopeHandle.ctx.tools.register(
          defineTool({
            name,
            description: `test stub for ${name}`,
            parameters: {},
            output: {
              // The host's schema compiler demands an explicit additionalProperties.
              schema: { type: 'object', additionalProperties: false, properties: {} },
              render: () => name,
            },
            execute: () => name,
          }),
        );
      }
    },
  },
  {},
);

const scopedText = await sectionFor(agent);
assert.ok(
  hasGate(scopedText),
  `the agent scope can see the team tools (${teamToolNames.join(',')}), so the gate must be live, got:\n${scopedText.slice(0, 400)}`,
);
assert.ok(!hasDegrade(scopedText), 'a live team surface must not also emit the degraded notice');

// The scope-less render is unchanged by a per-agent registration: that asymmetry
// is the whole point of the fix, so assert it rather than leaving it implicit.
const globalAfter = await sectionFor(undefined);
assert.ok(hasDegrade(globalAfter), 'per-agent registrations must not leak into the global view');

// The gate paragraph must not name tools this profile deliberately omits.
const gateParagraph = scopedText.slice(scopedText.indexOf('分队分级（TEAM GATE'), scopedText.indexOf('worker 的写答案通道'));
assert.ok(!/subagent_fork/.test(gateParagraph), 'the gate must not require subagent_fork (Pro drops it by design)');
assert.ok(!/spawn_teammate/.test(gateParagraph), 'the gate must not name the retired spawn_teammate');

scopeHandle.dispose();

console.log(
  'preset scope render OK: global=degraded, agent-with-team-tools=gate, ' +
    'and the scope-less view stayed degraded (both directions verified against the real SystemPrompt service)',
);
