import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {LlmError} from '@deepseek-ai/dsh-llm';
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner';
import {hostRuntime,ScriptedAdapter} from './host-runtime.mjs';
import {registerTools} from '../lib/tools.js';
import {LiteCompactionEngine} from '../lib/lite-compaction.js';
import {flowFor,flows} from '../lib/lite-flow.js';
const root=await mkdtemp(join(tmpdir(),'dfir-compact41-'));process.env.DFIR_BINDINGS_DIR=join(root,'bindings');
const user=text=>({role:'user',id:randomUUID(),source:{kind:'user'},content:[{type:'text',text}]});
async function scenario(kind){
  let agent,engine,summaryCalls=0,requests=0,realReads=0,overflowSent=false;const abort=new AbortController();
 const adapter=new ScriptedAdapter(async options=>{
  if(options.purpose==='compaction'){
   summaryCalls++;const flow=flowFor(agent.session);
   const latest=JSON.parse(await readFile(join(flow.caseDir,'recovery/LATEST.json'),'utf8'));
   assert.equal(latest.epoch,flow.state.epoch,'disk barrier precedes summarizer');
   assert.equal(latest.revision,flow.state.revision);
    if(kind==='cancel'){abort.abort(new Error('fixture manual compaction cancelled'));options.signal.throwIfAborted();}
   return '本案继续；以本地恢复锚点和执行计划为准。';
  }
  requests++;
  if(kind==='overflow'&&!overflowSent){overflowSent=true;throw new LlmError('fixture provider context overflow','CONTEXT_WINDOW_EXCEEDED');}
  const flow=flowFor(agent.session);
  if(flow.caseDir&&flow.state.phase==='needs_resume')return [{name:'dfir_checkpoint',args:{action:'resume'}}];
  return '本轮已处理。';
 });
 const ctx=await hostRuntime(adapter);
 ctx.on('agent/error',({error})=>{throw error;});
 ctx.tools.register(defineTool({name:'read_file',description:'Read exact evidence text',parameters:{path:{type:'string',required:true}},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:v.text}]},async execute(args){realReads++;return {text:await readFile(args.path,'utf8')};}}));
 registerTools(ctx,{ modelClass: 'unknown' });
  engine=new LiteCompactionEngine(ctx,{auto:['pressure','overflow'].includes(kind),retainTokens:0,headroomTokens:4096,maxTokens:2048});
 const originalCompact=engine.compactIfNeeded.bind(engine);let compactChecks=0;engine.compactIfNeeded=async(...args)=>{compactChecks++;try{return await originalCompact(...args);}catch(e){console.log('COMPACT_ERROR',kind,String(e.stack).slice(0,1600));throw e;}};
 const handle=await ctx.agents.create({sessionId:'compact-'+kind+'-'+randomUUID(),agentOptions:{provider:'test',model:'test',maxTokens:2048}});agent=handle.agent;
 const execute=async(name,args)=>{const batch=await ctx.tools.execute({agent,calls:[{id:randomUUID(),name,arguments:JSON.stringify(args)}],signal:new AbortController().signal});return batch.results[0].result;};
 const file=join(root,kind+'.txt');await writeFile(file,'ExecStart=/opt/example/agent\n'.repeat(300));
 let result=await execute('dfir_open',{caseName:kind,caseDir:join(root,kind),evidence:[{path:file,kind:'file'}],questions:[{id:'Q1',text:'启动程序路径',evidenceRefs:['ev-1']}]});assert.equal(result.isError,false,JSON.stringify(result));
 const flow=flowFor(agent.session);
 agent.followup(user(kind==='pressure'?'historical material '.repeat(70000):'historical material '.repeat(600)));await agent.whenIdle();
  if(kind==='region'){
   const events=agent.session.snapshotEvents(),first=events.find(e=>e.type==='user/message'&&e.data.source?.kind==='user'),last=events.filter(e=>e.type==='assistant/message').at(-1);let used=false;
   ctx.on('agent/pre-step',async(_payload,next)=>{if(!used){used=true;assert.ok(await engine.compactRegion(first.seq,last.seq,agent,abort.signal));assert.equal(flow.state.phase,'needs_resume');const denied=await execute('read_file',{path:file});assert.equal(denied.isError,true);assert.equal(realReads,0);}return next();},{prepend:true});
  }
  if(['manual','cancel'].includes(kind)){
   if(kind==='cancel')await assert.rejects(engine.compactNow(agent,abort.signal),/cancelled/);
   else assert.ok(await engine.compactNow(agent,abort.signal));
   assert.equal(flow.state.phase,'needs_resume');
  result=await execute('read_file',{path:file});assert.equal(result.isError,true);assert.equal(realReads,0);
 }
 agent.followup(user('继续当前计划，不重复已完成动作'));await agent.whenIdle();
 if(!summaryCalls)console.log('NO_COMPACTION',kind,engine.config.auto,compactChecks,agent.session.snapshotEvents().slice(-8).map(e=>({type:e.type,data:e.type==='turn/end'?e.data.reason:''})));
 assert.ok(summaryCalls>=1,kind+' must summarize through the actual host backend');
 if(flow.state.phase!=='ready')console.log('RECOVERY_DEBUG',JSON.stringify(agent.session.snapshotEvents().filter(e=>['tool/call','tool/result','assistant/message','turn/end'].includes(e.type)).slice(-8).map(e=>({seq:e.seq,type:e.type,data:e.type==='assistant/message'?e.data.message.content:e.type==='tool/result'?e.data.message.content:e.data}))).slice(0,5000));
 assert.equal(flow.state.phase,'ready',kind+' model executed recovery');
 assert.ok(adapter.calls.some(c=>c.purpose!=='compaction' && JSON.stringify(c.messages).includes('needs_resume')),'first post-compaction model request carries the recovery requirement');
 const events=agent.session.snapshotEvents();
 assert.ok(events.some(e=>e.type==='tool/call'&&e.data.name==='dfir_checkpoint'));
 result=await execute('dfir_triage',{action:'next',toolName:'read_file',methodFamily:'unit-read',target:file,successCondition:'读取ExecStart'});assert.equal(result.isError,false,JSON.stringify(result));
 result=await execute('read_file',{path:file});assert.equal(result.isError,false,JSON.stringify(result));assert.equal(realReads,1);
 await flow.snapshot();
 const pruner=new ToolResultPruner(ctx,{thresholdChars:1000,headChars:100,tailChars:100});
 const pruned=pruner.pruneSession(agent.session);assert.ok(pruned.pruned.length);
 assert.equal(flow.state.phase,'needs_resume');result=await execute('read_file',{path:file});assert.equal(result.isError,true);assert.equal(realReads,1);
 await execute('dfir_checkpoint',{action:'resume'});assert.equal(flow.state.phase,'ready');
 const progress=await readFile(join(flow.caseDir,'progress.jsonl'),'utf8');assert.ok(progress.includes('compaction-start')&&progress.includes('"type":"resume"'));
 await handle.dispose();flows.delete(flow.id);
 return {kind,summaryCalls,requests,pruned:pruned.pruned.length};
}
try {const results=[];for(const kind of ['manual','pressure','overflow','region','cancel'])results.push(await scenario(kind));console.log('Real rc.3 AgentLoop/TokenMeter/ToolRuntime/Compaction passed',JSON.stringify(results));}
finally{await rm(root,{recursive:true,force:true});}
