// Host-API surface probe: prints what the mounted DSH runtime actually exports,
// and asserts the pieces this plugin binds to still exist.
//
// Printing alone was not a test: if a host release renamed or dropped one of
// these exports the file still exited 0, so the runner reported PASS while the
// plugin's own import sites were the only thing that would have failed -- and
// only once a real session mounted them.
import assert from 'node:assert/strict';

/** The export this plugin imports from each host module, with its import site. */
const REQUIRED = {
  'dsh-agent-loop': { keys: ['AgentLoop'], usedBy: 'test/host-runtime.mjs' },
  'dsh-session': { keys: ['SessionStore'], usedBy: 'test/host-runtime.mjs' },
  'dsh-session-projection': { keys: ['SessionProjectionRegistry'], usedBy: 'test/host-runtime.mjs' },
  'dsh-system-prompt': { keys: ['SystemPrompt'], usedBy: 'test/host-runtime.mjs' },
  'dsh-token-meter': { keys: ['TokenMeter'], usedBy: 'test/host-runtime.mjs' },
  'dsh-llm': { keys: ['LlmRuntime', 'LlmAdapter'], usedBy: 'lib + test/host-runtime.mjs' },
};

for (const [name, spec] of Object.entries(REQUIRED)) {
  const mod = await import('@deepseek-ai/' + name);
  for (const key of spec.keys) {
    assert.ok(mod[key] !== undefined, `@deepseek-ai/${name} no longer exports ${key} (imported by ${spec.usedBy})`);
  }
  const names = Object.keys(mod);
  console.log(name.padEnd(24), names.length + ' exports');
  if (mod.default?.inject) console.log('  inject', mod.default.inject.join(','));
}

console.log(`ok: ${Object.keys(REQUIRED).length} host modules still export what the plugin binds to`);
