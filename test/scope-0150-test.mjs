import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {hostRuntime,ScriptedAdapter} from './host-runtime.mjs';
import {registerTools} from '../lib/tools.js';
import {flowFor,flows} from '../lib/lite-flow.js';

const root=await mkdtemp(join(tmpdir(),'dfir-scope0150-'));
process.env.DFIR_BINDINGS_DIR=join(root,'bindings');
const parent=join(root,'parent'),image=join(parent,'child.E01'),caseDir=join(root,'case');
await mkdir(parent);await writeFile(image,'original');
let ready=false,reads=0,queries=0;
const gesRunner=async argv=>{
 if(!ready)return {ok:false,stdout:'',stderr:'fixture offline'};
 const command=argv.find(x=>['status','evidence','ls','read','grep','glob'].includes(x));
 let data;
 if(command==='status')data={cid:3,ges_url:'http://fixture.invalid',evidence_mounts:[{eid:3,route:'/evidence_mounts/eid-3/'}]};
 else if(command==='evidence')data={evidences:[{eid:3,path:image,status:'parsed'}]};
 else if(command==='ls')data={entries:argv.includes('/case/')?[{is_dir:true,path:'/case/3/  (9项)'}]:[]};
 else if(command==='read' && argv.some(x=>x.endsWith('/检材信息/data.csv')))data={originalPath:image};
 else {queries++;data={rows:[{value:'evidence fact'}]};}
 return {ok:true,stdout:JSON.stringify(data),stderr:''};
};
const ctx=await hostRuntime(new ScriptedAdapter(async()=> 'ok'));
ctx.provide('workingDirectory');ctx.set('workingDirectory',{get:()=>root});
const output={schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]};
ctx.tools.register(defineTool({name:'read',description:'read',parameters:{file_path:{type:'string'}},output,async execute(a){reads++;return {text:await readFile(a.file_path,'utf8')};}}));
ctx.tools.register(defineTool({name:'write',description:'write',parameters:{file_path:{type:'string'},content:{type:'string'}},output,async execute(a){await writeFile(a.file_path,a.content);return {ok:true};}}));
ctx.tools.register(defineTool({name:'ops_bash',description:'command inspection fixture; no external effects',parameters:{command:{type:'string'}},output,async execute(){return {ok:true};}}));
registerTools(ctx,{ modelClass: 'unknown', liteOptions:{gesRunner}});
const handle=await ctx.agents.create({sessionId:'scope-'+randomUUID(),agentOptions:{provider:'test',model:'test'}}),agent=handle.agent;
const call=async(name,args)=>{const batch=await ctx.tools.execute({agent,calls:[{id:randomUUID(),name,arguments:JSON.stringify(args)}],signal:new AbortController().signal});return batch.results[0].result;};
const good=async(n,a)=>{const r=await call(n,a);assert.equal(r.isError,false,JSON.stringify(r));return r;};
const bad=async(n,a,re)=>{const r=await call(n,a);assert.equal(r.isError,true,JSON.stringify(r));assert.match(JSON.stringify(r),re);};
try {
 await good('dfir_open',{caseName:'nested',caseDir,evidence:[{path:parent,kind:'computer'},{path:image,kind:'computer'}],questions:[{id:'Q1',text:'子检材内容',evidenceRefs:['ev-2']},{id:'Q2',text:'父目录内容',evidenceRefs:['ev-1']}]});
 await bad('read',{file_path:image},/inspect/);
 await good('dfir_source',{action:'inspect',evidenceRef:'ev-2'});
 // No fallback ticket, and an unrelated parent source need not be inspected.
 await good('read',{file_path:image});assert.equal(reads,1);
 const flow=flowFor(agent.session);assert.equal(flow.state.lastAction.targetBinding.evidenceRef,'ev-2');
  assert.equal(JSON.parse(await readFile(join(caseDir,'scope.json'),'utf8')).sources['ev-2'].localAttempts,1,'native evidence reads must be recorded for answer eligibility');
 await good('dfir_source',{action:'fallback',evidenceRef:'ev-2',reason:'服务实际离线，记录本地只读分析的替代路线'});
 ready=true;
 await good('dfir_source',{action:'inspect',evidenceRef:'ev-2'});
 const scope=JSON.parse(await readFile(join(caseDir,'scope.json'),'utf8'));
 assert.equal(scope.sources['ev-2'].fallback,null,'offline fallback must expire on reinspection');
 assert.equal(scope.sources['ev-2'].ready,true);
 assert.equal(scope.sources['ev-2'].parsedRoot,'/case/3/');
 await good('ops_bash',{command:`Get-Content "${image}"`}); // parent source is still uninspected; current child task is independent.
 await good('dfir_source',{action:'query',evidenceRef:'ev-2',command:'grep',path:'/case/3/',query:'value'});
 assert.equal(queries,1);assert.equal(flow.state.lastAction.automatic,true);
 await good('dfir_triage',{action:'next',questionId:'Q2'});
 await bad('dfir_triage',{action:'next',questionId:'Q2',toolName:'read',target:image,methodFamily:'read',successCondition:'不得父目录抢占子检材'},/different question evidence scope/);
 // An embedded path in a shell command must also respect the current question.
 await good('dfir_source',{action:'inspect',evidenceRef:'ev-1'});
 await bad('ops_bash',{command:`Get-Content "${image}"`},/当前题目不包含/);
 await good('dfir_triage',{action:'next',questionId:'Q1'});
 const link=join(caseDir,'artifacts','original-link');await symlink(parent,link,'junction');
 await bad('write',{file_path:join(link,'child.E01'),content:'damage'},/只读/);
 assert.equal(await readFile(image,'utf8'),'original');
 console.log(JSON.stringify({suite:'scope-0150',status:'pass',checks:['most-specific nested evidence','target-only source inspection','local read without fallback','automatic GES query','fallback invalidation','shell question scope','junction write escape denied']}));
} finally {await handle.dispose();flows.delete(agent.session.id);await rm(root,{recursive:true,force:true});}
