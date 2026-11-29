import { Context } from '@deepseek-ai/cordis';
import { AgentRegistry } from '@deepseek-ai/dsh-agent';
import { SessionStore } from '@deepseek-ai/dsh-session';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { LlmRuntime, LlmAdapter } from '@deepseek-ai/dsh-llm';
import { TokenMeter } from '@deepseek-ai/dsh-token-meter';
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop';

// Mount the minimal harness through `ctx.plugin`, not `new Service(ctx)`.
// Since DSH 0.2.2 a service finishes wiring in its `[Service.init]`, which only
// runs when Cordis mounts it — a bare constructor leaves e.g. the agent factory
// unregistered ("no agent factory registered") and the tool registry without an
// executor ("TOOL_EXECUTOR_UNAVAILABLE"). The native executor is a separate
// plugin in this generation, so it has to be mounted explicitly.
export async function hostRuntime(adapter) {
  const ctx = new Context();
  await ctx.plugin(SessionProjectionRegistry, {});
  await ctx.plugin(SessionStore, {});
  await ctx.plugin(AgentRegistry, {});
  await ctx.plugin(LlmRuntime, {});
  await ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false,
    includeRuntimeContext: true,
    personaPrefix: '',
    personaSuffix: '',
  });
  await ctx.plugin(ToolRuntime, {});
  await ctx.plugin(nativeExecutor, {});
  await ctx.plugin(TokenMeter, {});
  await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
  if (adapter) ctx.llm.registerAdapter(['test'], adapter);
  return ctx;
}
export class ScriptedAdapter extends LlmAdapter {
 constructor(fn){super();this.fn=fn;this.calls=[];}
 async resolveModel(provider,id){return {provider,id,name:id,context:{contextWindow:200000},inputModalities:['text']};}
 async *stream(options){this.calls.push(options);const result=await this.fn(options,this.calls.length);
  if(typeof result==='string'){yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text:result};yield {type:'finish',reason:{kind:'stop'}};}
  else {let index=0;for(const c of result){yield {type:'block-start',index,blockType:'tool-call'};yield {type:'tool-call-delta',index,id:c.id || 'call-'+this.calls.length+'-'+index,name:c.name,argumentsDelta:JSON.stringify(c.args || {})};index++;}yield {type:'finish',reason:{kind:'tool-use'}};}
 }
}
