import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { hostRuntime, ScriptedAdapter } from './host-runtime.mjs';
import { registerTools } from '../lib/tools.js';
import { flowFor, flows, LiteFlow } from '../lib/lite-flow.js';
import { hashFile } from '../lib/case-store.js';
import { cleanGesPath } from '../lib/lite-ges-contract.js';

const root=await mkdtemp(join(tmpdir(),'dfir-continuous-0150-'));
process.env.DFIR_BINDINGS_DIR=join(root,'bindings');
let reads=0, executions=0, phase=0;
const file=join(root,'evidence.txt'), other=join(root,'other.txt'), caseDir=join(root,'case');
await writeFile(file,Array.from({length:80},(_,i)=>'record='+i).join('\n'));
await writeFile(other,'other evidence');
const before=await hashFile(file);
const adapter=new ScriptedAdapter(async()=>{
  if(phase<25)return [{name:'read',args:{file_path:file,offset:phase++}}];
  return 'done';
});
const ctx=await hostRuntime(adapter);
ctx.on('agent/error',({error})=>{throw error;});
ctx.provide('workingDirectory');ctx.set('workingDirectory',{get:()=>root});
const output={schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]};
ctx.tools.register(defineTool({name:'read',description:'Read actual test file',parameters:{file_path:{type:'string',required:true},offset:{type:'number'}},output,async execute(a){reads++;return {text:(await readFile(a.file_path,'utf8')).split('\n')[a.offset || 0]};}}));
ctx.tools.register(defineTool({name:'write',description:'Write test artifact',parameters:{file_path:{type:'string',required:true},content:{type:'string',required:true}},output,async execute(a){await writeFile(a.file_path,a.content);return {ok:true};}}));
ctx.tools.register(defineTool({name:'read_files',description:'Read multiple artifacts',parameters:{paths:{type:'array',items:{type:'string'}}},output,async execute(a){return {texts:await Promise.all(a.paths.map(p=>readFile(p,'utf8')))};}}));
ctx.tools.register(defineTool({name:'ops_bash',description:'Execute only the generated test script using Node',parameters:{command:{type:'string',required:true}},output,async execute(a){
  executions++;
  const script=join(caseDir,'artifacts','probe.mjs');
  assert.ok(a.command.includes(script));
  try {return {ok:true,stdout:(await promisify(execFile)(process.execPath,[script],{timeout:5000,windowsHide:true})).stdout};}
  catch(e){return {ok:false,stderr:e.stderr};}
}}));
registerTools(ctx,{ modelClass: 'unknown' });
const handle=await ctx.agents.create({sessionId:'continuous-'+randomUUID(),agentOptions:{provider:'test',model:'test',maxTokens:2048}});
const agent=handle.agent;
const call=async(name,args)=>{const batch=await ctx.tools.execute({agent,calls:[{id:randomUUID(),name,arguments:JSON.stringify(args)}],signal:new AbortController().signal});return batch.results[0].result;};
const good=async(name,args)=>{const r=await call(name,args);assert.equal(r.isError,false,JSON.stringify(r));return r;};
const bad=async(name,args,re)=>{const r=await call(name,args);assert.equal(r.isError,true,JSON.stringify(r));if(re)assert.match(JSON.stringify(r),re);return r;};
try {
  await bad('read',{file_path:file},/dfir_open/);
  await good('dfir_open',{caseName:'continuous',caseDir,evidence:[{path:file,kind:'file'}],questions:[{id:'Q1',text:'读取记录并验证结果',evidenceRefs:['ev-1']}]});
  const flow=flowFor(agent.session);
  // The real AgentLoop performs 25 direct tool calls, with no triage tickets.
  agent.followup({role:'user',id:randomUUID(),source:{kind:'user'},content:[{type:'text',text:'分析已绑定的测试记录'}]});
  await agent.whenIdle();
  assert.equal(reads,25);assert.equal(flow.state.workBudgets.Q1.staticActions,25);
  assert.equal(flow.state.active,null);assert.equal(flow.state.lastAction.automatic,true);
  assert.ok(flow.state.lastAction.artifactPath);
  flow.state.workBudgets.Q1.wallMs=3600001;
  await good('read',{file_path:file,offset:26});
  assert.equal(reads,26,'elapsed time must not cut off productive analysis');
  await bad('read',{file_path:other},/超出/);
  await bad('write',{file_path:file,content:'damage'},/只读/);
  await bad('write',{file_path:join(caseDir,'case.json'),content:'damage'},/只读|versioned/);
  assert.equal(await hashFile(file),before);

  await good('read',{file_path:file,offset:30});
  await good('read',{file_path:file,offset:30});
  await good('read',{file_path:file,offset:30});
  const count=reads;
  await bad('read',{file_path:file,offset:30},/相同结果 3 次/);assert.equal(reads,count);
  await good('read',{file_path:file,offset:31});
  // Fingerprints survive a durable restart, rather than resetting by renaming nodes.
  const cold=new LiteFlow(flow.id);await cold.restoreBinding();await cold.resume();
  assert.ok(Object.values(cold.state.callRepeats).some(x=>x.streak===3));
  flow.observe({seq:700,type:'compaction/start',data:{compactionId:'test'}});await flow.snapshot('before-summary');
  flow.observe({seq:701,type:'compaction/end',data:{compactionId:'test'}});
  await bad('read',{file_path:file,offset:32},/resume/);
  await good('dfir_checkpoint',{action:'resume'});await good('read',{file_path:file,offset:32});

  const script=join(caseDir,'artifacts','probe.mjs');
  await good('write',{file_path:script,content:'console.log("answer=1")'});
  const command=`node "${script}"`;
  for(let i=0;i<3;i++)await good('ops_bash',{command});
  await bad('ops_bash',{command},/相同结果 3 次/);assert.equal(executions,3);
  await good('write',{file_path:script,content:'console.log("answer=2")'});
  await good('ops_bash',{command});assert.equal(executions,4,'same command must rerun after actual script change');
  const secondScript=join(caseDir,'artifacts','second.mjs');
  await good('write',{file_path:secondScript,content:'console.log("second")'});
  await good('read_files',{paths:[script,secondScript]});
  await bad('read_files',{paths:[script,other]},/超出/);

  await good('dfir_scope',{action:'add-evidence',path:other,kind:'file',reason:'测试显式新增第二份材料并保持题目范围'});
  await good('dfir_scope',{action:'questions',questions:[{id:'Q2',text:'读取第二份材料',evidenceRefs:['ev-2']}],reason:'测试添加独立问题与第二份材料绑定'});
  await bad('read',{file_path:other},/当前题目不包含/);
  await good('dfir_triage',{action:'next',questionId:'Q2'});
  await good('read',{file_path:other});
  await good('dfir_scope',{action:'questions',questions:[{id:'Q2',text:'修订第二题绑定第一份材料',evidenceRefs:['ev-1']}],reason:'测试批量题单修订同时刷新执行图绑定'});
  assert.deepEqual(flow.plan.nodes.find(n=>n.questionIds.includes('Q2')).evidenceRefs,['ev-1']);
  await bad('read',{file_path:other},/当前题目不包含/);
  assert.equal(cleanGesPath('/case/3/  (9项)'),'/case/3/');
  assert.equal(cleanGesPath('/case/3/file (9项).txt'),'/case/3/file (9项).txt');
  assert.equal(await hashFile(file),before);
  console.log(JSON.stringify({suite:'continuous-0150',status:'pass',agentLoopDirectCalls:25,reads,scriptExecutions:executions,checks:['no fixed budget','automatic actions','persistent exact-repeat stop','script revision retry','cross-evidence rejection','original/state write rejection','batch mapping','compaction recovery','real Node script execution']}));
} finally {await handle.dispose();flows.delete(agent.session.id);await rm(root,{recursive:true,force:true});}
