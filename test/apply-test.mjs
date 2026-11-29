// Validate the real apply() path for the SINGLE `baoandfir` preset: tools +
// protocol + skill provider, using the actual @deepseek-ai/dsh-tools vendored
// under the plugin's node_modules.
//   node test/apply-test.mjs
//
// There is one preset now. It always uses the richer runtime (automatic action
// registration + provenance + CP4), and `modelClass` only moves the text budget.
// The stub therefore must provide `tools.guard`: the runtime refuses to run
// prompt-only, which is deliberate — a profile that lost the guard API should
// fail loudly instead of silently downgrading every evidence gate.
import assert from 'node:assert/strict';

import { apply, inject, name } from '../lib/preset-entry.js';

const tools = [];
const sections = [];

function makeCtx() {
  return {
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
      // The official guard API. Returning null means "no complaint" — the real one
      // vetoes a call; a test only needs it to exist.
      guard() {
        return null;
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {};
      },
      context() {
        return () => {};
      },
    },
    skills: {
      registerProvider() {
        return () => {};
      },
    },
    on() {
      return () => {};
    },
    get() {
      return undefined;
    },
  };
}

// ── 1. default (unknown class) ──────────────────────────────────────────────
apply(makeCtx());

assert.equal(name, 'baoandfir/preset');
assert.deepEqual(inject, ['tools', 'systemPrompt', 'skills']);
assert.ok(tools.length >= 26, `expected the full single-runtime tool surface, got ${tools.length}`);
assert.ok(sections.some((s) => s.name === 'baoandfir:protocol'));

const protocolText = sections.find((s) => s.name === 'baoandfir:protocol').text();
assert.match(protocolText, /交付策略/);
assert.match(protocolText, /TEAM GATE/, 'the protocol must still carry a team gate marker');
assert.match(protocolText, /API 无限量/);
assert.match(protocolText, /模型档位/, 'the contract must state the model class');
assert.doesNotMatch(protocolText, /Lite v4\.2/, 'the Lite contract text is retired');
console.log(`apply OK: ${tools.length} tools, 1 protocol section`);

// ── 2. online class: budget line must say so ────────────────────────────────
tools.length = 0;
sections.length = 0;
apply(makeCtx(), { modelClass: 'online' });
const onlineText = sections.find((s) => s.name === 'baoandfir:protocol').text();
assert.match(onlineText, /\*\*online\*\*/, 'online class must be named in the contract');
assert.match(onlineText, /4000/, 'online budget must be quoted');
console.log('apply online OK');

// ── 3. local class: tighter budget, core tool surface ───────────────────────
tools.length = 0;
sections.length = 0;
apply(makeCtx(), { modelClass: 'local' });
const localText = sections.find((s) => s.name === 'baoandfir:protocol').text();
assert.match(localText, /\*\*local\*\*/, 'local class must be named');
assert.match(localText, /1600/, 'local budget must be quoted');
assert.equal(tools.length, 13, `local models must see the 13-tool core surface, got ${tools.length}`);
assert.ok(!tools.some((t) => t.name === 'dfir_pcap'), 'local must not expose niche tools');
assert.ok(tools.some((t) => t.name === 'dfir_answer'), 'local must keep the answer spine');
console.log('apply local OK');

// ── 4. no guard API: must throw, not silently degrade ───────────────────────
{
  const bare = makeCtx();
  delete bare.tools.guard;
  let threw = false;
  try { apply(bare, { modelClass: 'local' }); } catch { threw = true; }
  assert.equal(threw, true, 'a missing tools.guard must fail loudly, not downgrade');
}
console.log('apply guard-required OK');

console.log('apply two model classes on one preset OK');
