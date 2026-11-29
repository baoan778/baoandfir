// Minimal host mount smoke: create a real agent against the mounted harness with
// a scripted adapter, run one turn, and assert the event sequence.
//
// Earlier this file only printed the handle keys, prototype names and event
// types. Any host change that broke mounting still exited 0 -- the printout was
// read by a human once, then counted as passing coverage forever after.
import assert from 'node:assert/strict';
import { hostRuntime, ScriptedAdapter } from './host-runtime.mjs';

const ctx = await hostRuntime(new ScriptedAdapter(() => 'hello'));
const errors = [];
ctx.on('agent/error', (x) => errors.push(String(x.error?.stack || x.error)));

const handle = await ctx.agents.create({
  sessionId: 'host-smoke-' + Date.now(),
  agentOptions: { provider: 'test', model: 'test' },
});
assert.deepEqual(Object.keys(handle).sort(), ['agent', 'dispose'], 'agent handle shape changed');

const agent = handle.agent;
agent.followup({
  role: 'user',
  id: 'human-1',
  source: { kind: 'user' },
  content: [{ type: 'text', text: 'hello' }],
});
await agent.whenIdle();

const events = agent.session.snapshotEvents().map((e) => e.type);
assert.ok(events.includes('turn/start'), `turn never started: ${events.join(',')}`);
assert.ok(events.includes('turn/end'), `turn never finished: ${events.join(',')}`);
assert.ok(events.includes('assistant/message'), `no assistant reply: ${events.join(',')}`);
assert.deepEqual(errors, [], 'the mounted harness reported agent errors');

await handle.dispose();
console.log(`ok: mounted harness ran one turn (${events.length} events: ${events.join(',')})`);
