import {hostRuntime} from './host-runtime.mjs';import {StrataAdapter} from './strata-adapter.mjs';
import {defineTool} from '@deepseek-ai/dsh-tools';import {randomUUID} from 'node:crypto';import assert from 'node:assert/strict';
import {strataEndpoint,skip} from './preconditions.mjs';
const ep=await strataEndpoint();if(!ep.available)skip('strata endpoint '+ep.baseURL+' 不可达（'+ep.reason+'）：真实模型工具调用冒烟需要该端点，跳过。');
const adapter=new StrataAdapter();const ctx=await hostRuntime();ctx.llm.registerAdapter(['strata'],adapter);let calls=0;
ctx.tools.register(defineTool({name:'lookup',description:'Return the value of the requested fixture key.',parameters:{key:{type:'string',required:true}},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},async execute(){calls++;return {value:'fixture-ready'};}}));
const h=await ctx.agents.create({sessionId:'strata-tool-'+randomUUID(),agentOptions:{provider:'strata',model:'swift-iq3_s',maxTokens:1024}});
h.agent.followup({role:'user',id:randomUUID(),source:{kind:'user'},content:[{type:'text',text:'先调用lookup工具，key传status，然后告诉我返回值。'}]});await h.agent.whenIdle();
console.log('REAL_TOOL_CALLS',calls,'ERRORS',h.agent.session.snapshotEvents().filter(e=>e.type==='turn/end').map(e=>e.data.reason));assert.equal(calls,1);await h.dispose();
