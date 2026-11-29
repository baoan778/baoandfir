/**
 * The Pro team gate is only honest if its text matches the tools the profile
 * actually registered. Two separate drifts are covered here:
 *
 * 1. DSH 0.2.2 retired `spawn_teammate` (and the experimental-agent-team-profile
 *    bundle that shipped it), so a probe keyed on that name reported "absent" on
 *    a perfectly healthy install and downgraded Pro to the single-agent contract.
 * 2. This preset deliberately drops `tool-subagent-fork`, so requiring
 *    `subagent_fork` would fail every real install by construction.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  TEAM_BOARD_TOOLS,
  TEAM_DELEGATION_TOOLS,
  TEAM_TOOLS,
  buildProtocol,
  probeTeamTools,
} from '../lib/protocol.js';

/** A ctx whose tool getter answers for exactly the names given. */
function toolCtx(names, { getter = true } = {}) {
  const registered = new Set(names);
  return {
    tools: getter ? { get: (name) => (registered.has(name) ? { name } : undefined) } : {},
  };
}

/**
 * DSH 0.2.2 mounts the team tools into each AGENT scope, so the global view is
 * empty on a healthy install. A scope-less probe must therefore not be the only
 * signal: the prompt-assembly callback gets the viewing scope and must use it.
 */
function scopedCtx(globalNames, scopeNames) {
  const global = new Set(globalNames);
  const scoped = new Set(scopeNames);
  const scope = { id: 'agent-root' };
  return {
    scope,
    ctx: {
      tools: {
        get(name, viewingScope) {
          const set = viewingScope && viewingScope === scope ? scoped : global;
          return set.has(name) ? { name } : undefined;
        },
      },
    },
  };
}

// The retired name must not be required anywhere.
assert.ok(!TEAM_TOOLS.includes('spawn_teammate'), 'spawn_teammate is retired in DSH 0.2.2');
assert.deepEqual(TEAM_BOARD_TOOLS, ['team_task_create', 'team_task_list', 'list_agents']);
assert.deepEqual(TEAM_DELEGATION_TOOLS, ['subagent', 'subagent_fork']);

// A real DSH 0.2.2 + this preset registers exactly this: the four team tools
// from dsh-base plus `subagent`, and NOT subagent_fork.
const shipping = probeTeamTools(toolCtx(['team_task_create', 'team_task_list', 'list_agents', 'subagent']));
assert.equal(shipping.probed, true);
assert.equal(shipping.available, true, 'the shipped Pro surface must satisfy its own gate');
assert.deepEqual(shipping.missing, ['subagent_fork']);
assert.equal(shipping.source, 'tools');

// Matching the "all of TEAM_TOOLS" rule instead would fail every install; assert
// the rule is not that, so a future edit cannot silently re-break it.
const wouldFailUnderStrictRule = shipping.missing.length > 0;
assert.ok(wouldFailUnderStrictRule, 'sanity: shipped surface is missing subagent_fork by design');

// Any one delegation tool is enough.
const forkOnly = probeTeamTools(toolCtx(['team_task_create', 'team_task_list', 'list_agents', 'subagent_fork']));
assert.equal(forkOnly.available, true, 'board + subagent_fork must satisfy the gate');

// Board without delegation cannot start workers -> absent.
const boardOnly = probeTeamTools(toolCtx(['team_task_create', 'team_task_list', 'list_agents']));
assert.equal(boardOnly.available, false, 'a board with no way to spawn cannot satisfy the gate');

// Delegation without the board cannot assign sections -> absent.
const noBoard = probeTeamTools(toolCtx(['subagent', 'subagent_fork']));
assert.equal(noBoard.available, false);
assert.deepEqual(noBoard.missing, TEAM_BOARD_TOOLS);

// Nothing at all: absent, and the protocol must say so instead of ordering
// calls to tools that do not exist.
const none = probeTeamTools(toolCtx([]));
assert.equal(none.probed, true);
assert.equal(none.available, false);
assert.deepEqual(none.missing, TEAM_TOOLS);

// No getter at all is "cannot answer", which must not be confused with "no".
const unprobeable = probeTeamTools({ tools: {} });
assert.equal(unprobeable.probed, false);
assert.equal(unprobeable.available, false);

// The host mounts team tools per AGENT, so the service is the reliable signal.
const viaService = probeTeamTools({ get: (key) => (key === 'agentTeams' ? { maxTasks: 256 } : undefined), tools: {} });
assert.equal(viaService.available, true);
assert.equal(viaService.probed, true);
assert.equal(viaService.source, 'service');

// A throwing getter/ctx must never crash preset load.
assert.equal(probeTeamTools({ get: () => { throw new Error('boom'); }, tools: { get: () => { throw new Error('boom'); } } }).available, false);
assert.equal(probeTeamTools(undefined).probed, false);

// DSH 0.2.2 registers the team tools into each AGENT scope, so the GLOBAL view
// is empty on a perfectly healthy install. A probe that ignores the scope
// therefore answers "absent" on every real deployment and the gate degrades to
// a single-agent notice. The prompt section is re-evaluated per turn with the
// viewing scope; that is the only correct place to ask.
const scoped = scopedCtx(
  [], // global: nothing (this is what a load-time probe sees)
  ['team_task_create', 'team_task_list', 'list_agents', 'subagent'], // the agent's own scope
);
const probeWithoutScope = probeTeamTools(scoped.ctx);
assert.equal(probeWithoutScope.available, false, 'a global-only probe cannot see per-agent tools');
const probeWithScope = probeTeamTools(scoped.ctx, scoped.scope);
assert.equal(probeWithScope.available, true, 'the viewing scope must be forwarded to the tool getter');
assert.equal(probeWithScope.probed, true);
assert.deepEqual(probeWithScope.missing, ['subagent_fork']);

// The scope must actually reach the getter: the shipped preset renders through
// a text function whose argument carries `scope`, so assert on the source that
// the callback forwards it rather than calling the getter without it.
const presetSource = await readFile(new URL('../lib/preset-entry.js', import.meta.url), 'utf8');
assert.match(
  presetSource,
  /const scope = context\?\.scope;/,
  'preset-entry must read the prompt context scope',
);
assert.match(
  presetSource,
  /probeTeamTools\(ctx,\s*scope\)/,
  'preset-entry must forward that scope into the team probe',
);
// And the section must stay a function: a plain string freezes the first
// render, which at load time has no agent scope.
assert.match(presetSource, /text:\s*\(context\)\s*=>/);
// The one-shot log must wait for a scoped render. A scope-less render (host
// health checks, prompt previews) says nothing about what an agent can reach,
// so consuming the flag there would publish a permanently misleading `absent`.
assert.match(
  presetSource,
  /if \(!logged && scope !== undefined\)/,
  'the turn-scoped team-tools log must not fire on a scope-less render',
);

// The rendered protocol has to agree with the probe in both directions.
const withTeam = buildProtocol({ available: false }, { modelClass: 'unknown', teamTools: shipping });
assert.match(withTeam, /分队分级（TEAM GATE/);
assert.match(withTeam, /`subagent`/);
assert.ok(!withTeam.includes('TEAM GATE 已降级'), 'a healthy profile must not claim degradation');
// The gate must not name a tool this preset does not ship.
const gateParagraph = withTeam.slice(withTeam.indexOf('分队分级（TEAM GATE'), withTeam.indexOf('worker 的写答案通道'));
assert.ok(!gateParagraph.includes('subagent_fork'), 'the gate must not order subagent_fork: Pro drops that row');

const withoutTeam = buildProtocol({ available: false }, { modelClass: 'unknown', teamTools: none });
assert.match(withoutTeam, /TEAM GATE 已降级/);
assert.ok(!withoutTeam.includes('分队分级（TEAM GATE'), 'degraded mode must not order spawns it cannot do');
assert.match(withoutTeam, /subagent/);
const absentParagraph = withoutTeam.slice(withoutTeam.indexOf('TEAM GATE 已降级'), withoutTeam.indexOf('**资源策略'));
assert.ok(!absentParagraph.includes('subagent_fork'), 'degraded text must not advertise a dropped row');

// "Not probed" (no teamTools at all) keeps the authoritative contract: a test
// or doc caller should see the real gate, not a degradation notice.
const unprobed = buildProtocol({ available: false }, { modelClass: 'unknown' });
assert.match(unprobed, /分队分级（TEAM GATE/);

// There is ONE contract now. The two stanzas differ only by probe result, and
// both were asserted above: `shipping` -> full gate, `none` -> degraded. There is
// no second (Lite) rendering to compare against, so no further assertion here.

// Guard against the retired name creeping back into the persona the plugin
// renders. build.mjs generates the Pro persona, so check it there too.
const protocolSource = await readFile(new URL('../lib/protocol.js', import.meta.url), 'utf8');
const gateLine = protocolSource.split('\n').find((line) => line.includes('分队分级（TEAM GATE'));
assert.ok(gateLine, 'gate line must exist');
assert.ok(!/并 `spawn_teammate` 至少/.test(gateLine), 'gate must not order the retired spawn_teammate');
assert.ok(!/`subagent_fork`/.test(gateLine), 'gate must name only the delegation tool this preset ships');

const buildSource = await readFile(new URL('../build.mjs', import.meta.url), 'utf8');
assert.ok(!/用 `spawn_teammate` 至少派出/.test(buildSource), 'build.mjs persona must not order spawn_teammate');
assert.match(buildSource, /分队分级（TEAM GATE/);

// The shipped artifact must carry the corrected persona, or a stale
// cordis.patch.yml silently re-introduces the retired tool name at runtime.
const shipped = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
const shippedGate = shipped.split('\n').find((line) => line.includes('分队分级（TEAM GATE'));
assert.ok(shippedGate, 'shipped patch must contain the Pro gate');
assert.ok(!/并用 `spawn_teammate` 至少派出/.test(shippedGate), 'shipped cordis.patch.yml still orders spawn_teammate; rebuild with build.mjs');

console.log('protocol team probe OK: board+delegation halves, retired name rejected, shipped artifact checked');
