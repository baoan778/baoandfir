/** Lite-scoped backend: await disk barriers while retaining the host transaction. */
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import { flowFor } from './lite-flow.js';
export class LiteCompactionEngine extends BasicCompactionEngine {
  static inject = [...BasicCompactionEngine.inject, 'systemPrompt'];
  // The forensics runtime owns case event/pre-step/prompt hooks. Sibling plugin
  // contexts must not register the same named prompt context a second time.
  async compactIfNeeded(agent, trigger, signal) {
    const flow = flowFor(agent.session); await flow.restoreBinding();
    if (flow.caseDir) await flow.snapshot();
    return super.compactIfNeeded(agent, trigger, signal);
  }
  async summarize(input, agent, signal) {
    const flow = flowFor(agent.session); await flow.restoreBinding();
    if (flow.caseDir) {
      await flow.snapshot('before-summary');
      // A human-readable topic snapshot is independent of the recovery anchor.
      const { saveCheckpoint } = await import('./checkpoint-v4.js');
      await saveCheckpoint(flow.caseDir, { label: `compaction-e${flow.state.epoch}`, summary: `恢复锚点已落盘；epoch=${flow.state.epoch}; plan=${flow.state.planRevision}; next=${flow.state.currentNode || 'triage next'}` });
      input={...input,messages:[...input.messages,{role:'user',content:[{type:'text',text:`Lite recovery anchor is durable at ${flow.caseDir}/recovery/LATEST.json. execution-plan.json and live ledgers own progress; do not duplicate their contents. In the required summary structure use at most two terse bullets per section, about 250 words total. Preserve exact case identity, latest user steer, unresolved external resources, and the next recovery action dfir_checkpoint resume. Omit benchmark padding/repeated dumps. A summary never counts as a recovery receipt.`}]}]};
    }
    return super.summarize(input, agent, signal);
  }
}
export default LiteCompactionEngine;
