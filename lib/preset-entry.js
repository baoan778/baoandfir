/**
 * Per-preset entry: the single `forensics` row inside the `baoandfir` preset.
 *
 * Registers all `dfir_*` tools (22 shared + 4 Lite-runtime), the
 * `baoandfir:protocol` prompt section and the bundled skill provider.
 * `config.modelClass` (`online`/`local`) only selects a text budget; team vs
 * single-agent is probed per turn. Delivery (report/WP/submit) is chosen by the
 * agent per conversation, not by a preset workMode.
 */

import { gesAvailability, gesBackend } from './ges.js';
import { bootLog } from './boot-log.js';
import { buildProtocol, probeTeamTools } from './protocol.js';
import { budgetFor, classifyModelId } from './model-capability.js';
import { registerSkillProvider } from './skills.js';
import { registerTools } from './tools.js';

/** Row-facing plugin name. */
export const name = 'baoandfir/preset';

/**
 * `workingDirectory` is deliberately not injected; `workspaceOf()` looks it up
 * lazily so an absent optional service cannot keep the preset pending.
 */
export const inject = ['tools', 'systemPrompt', 'skills'];

export const BAOANDFIR_SECTION_ORDER = 55;

export function apply(ctx, config = {}) {
  // ONE preset, two model classes. `mode` is gone: there is a single runtime now.
  // `modelClass` is what the build detected (online / local / unknown); it only
  // selects a text budget, never a different code path.
  //
  // Runtime fallback: if the build could not tell, the model id on the first turn
  // decides. `registerTools` is called once at load, before any model is known, so
  // the budget it uses is the build answer; `modelClass` is re-derived per turn in
  // the protocol section below when the actual model is visible.
  const configured = String(config?.modelClass || '').toLowerCase();
  const modelClass = ['online', 'local'].includes(configured) ? configured : 'unknown';
  const budget = budgetFor(modelClass);
  bootLog(`preset:model-class:${modelClass}`, null);
  bootLog(`preset:text-budget:${budget.output}`, null);
  let setBudget = null;
  let setToolset = null;
  try {
    const registration = registerTools(ctx, { modelClass, budget });
    setBudget = registration?.setBudget ?? null;
    setToolset = registration?.setToolset ?? null;
    const initial = setToolset ? setToolset(modelClass) : null;
    if (initial) bootLog(`preset:toolset:${initial.full ? 'full' : 'core'}:${initial.visible}`, null);
    bootLog('preset:registerTools', null);
  } catch (error) {
    bootLog('preset:registerTools', error);
    throw error;
  }

  try {
    // Probe once at load for the log line. At load time there is no agent yet,
    // so the tool view is global; DSH 0.2.2 mounts team tools per agent scope
    // and this legitimately logs `unprobed` or `absent` here. The gate text is
    // what actually matters, and it is re-probed per turn below.
    const atLoad = probeTeamTools(ctx);
    bootLog(`preset:team-tools:${atLoad.probed ? (atLoad.available ? 'available' : 'absent') : 'unprobed'}`, null);
    // A text function is re-evaluated per turn and receives the viewing agent
    // scope, which is the only view that can see the per-agent team tools. A
    // plain string would freeze the first render and a scope-less probe would
    // report "absent" forever, ordering the model to spawn workers it cannot
    // start (or dropping the gate on a profile that can).
    //
    // The log line is emitted on the first render that actually carries a scope,
    // not simply the first render: a scope-less render happens during host
    // health checks and says nothing about an agent's real capability, so
    // consuming the one-shot flag on it would publish a misleading `absent`.
    let logged = false;
    let budgetLogged = false;
    let toolsetLogged = false;
    ctx.systemPrompt.section({
      name: 'baoandfir:protocol',
      order: BAOANDFIR_SECTION_ORDER,
      text: (context) => {
        const scope = context?.scope;
        const teamTools = probeTeamTools(ctx, scope);
        if (!logged && scope !== undefined) {
          logged = true;
          bootLog(`preset:team-tools:turn:${teamTools.probed ? (teamTools.available ? 'available' : 'absent') : 'unprobed'}`, null);
        }
        // Backend is re-read per turn, not frozen at load: DFIR_GES_BACKEND can
        // change, and WSL may become reachable after the preset loaded.
        // Runtime fallback: the build guessed from env/ports, but this turn knows
        // the real model id. A profile copied to another machine therefore still
        // gets the right budget instead of the one baked at build time.
        const liveId = String(context?.model?.id || context?.model?.name || context?.modelId || '');
        const liveClass = classifyModelId(liveId, modelClass);
        // Follow the LIVE model, not just in the prose: the per-call text cap and
        // the execution-state budget are re-applied every turn. The tool-result
        // pruner is a static host row, so a class change is logged once; without
        // this line the mismatch was silent.
        const liveBudget = budgetFor(liveClass);
        if (setBudget) setBudget(liveBudget);
        // A local model sees the core tool surface; switching the live model
        // mid-session swaps it back. `online`/`unknown` keep all 27.
        if (setToolset && !toolsetLogged && scope !== undefined) {
          toolsetLogged = true;
          const t = setToolset(liveClass);
          bootLog(`preset:toolset:turn:${t.full ? 'full' : 'core'}:${t.visible}`, null);
        } else if (setToolset) {
          setToolset(liveClass);
        }
        if (!budgetLogged && scope !== undefined && liveClass !== modelClass) {
          budgetLogged = true;
          bootLog(`preset:budget:live=${liveClass}:build=${modelClass}:pruner-stays-build-time`, null);
        }
        return buildProtocol(gesAvailability(), {
          modelClass: liveClass,
          budget: liveBudget,
          teamTools,
          backend: gesBackend(),
        });
      },
    });
    bootLog('preset:protocol', null);
  } catch (error) {
    bootLog('preset:protocol', error);
  }

  try {
    registerSkillProvider(ctx);
    bootLog('preset:skills', null);
  } catch (error) {
    bootLog('preset:skills', error);
  }
}

// Distinguishes "module never loaded" from "loaded but apply never ran".
bootLog('preset:module-load', null);
