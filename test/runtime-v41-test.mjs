/** Strict defaults on the real rc.3 ToolRuntime; no lease bypass. */
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,copyFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {hostRuntime,ScriptedAdapter} from './host-runtime.mjs';
import {registerTools} from '../lib/tools.js';
import {flowFor,flows,LiteFlow,hashValue} from '../lib/lite-flow.js';
import {hashFile} from '../lib/case-store.js';
import {resolveSevenZip} from '../lib/tool-paths.js';
const root=await mkdtemp(join(tmpdir(),'dfir-strict41-'));process.env.DFIR_BINDINGS_DIR=join(root,'bindings');
let reads=0,writes=0,kills=0;const ctx=await hostRuntime(new ScriptedAdapter(async()=> 'ok'));
ctx.provide('workingDirectory');ctx.set('workingDirectory',{get:()=>root});
for(const [name,execute] of [['read_file',async args=>{reads++;return {text:await readFile(args.path,'utf8')};}],['write_file',async()=>{writes++;return {ok:true};}],['todo_write',async()=>({ok:true})],['job_kill',async()=>{kills++;return {ok:true};}]])ctx.tools.register(defineTool({name,description:'test body',parameters:{path:{type:'string'},job_id:{type:'string'},reason:{type:'string'}},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},execute}));
registerTools(ctx,{ modelClass: 'unknown', liteOptions:{gesRunner:async()=>({ok:false,stdout:'',stderr:'fixture unavailable',error:'fixture unavailable'})}});
const handle=await ctx.agents.create({sessionId:'strict-'+randomUUID(),agentOptions:{provider:'test',model:'test',maxTokens:2048}}),agent=handle.agent;
const call=async(name,args)=>{const batch=await ctx.tools.execute({agent,calls:[{id:randomUUID(),name,arguments:JSON.stringify(args)}],signal:new AbortController().signal});return batch.results[0].result;};
const good=async(name,args)=>{const r=await call(name,args);assert.equal(r.isError,false,JSON.stringify(r));return r;};
const bad=async(name,args,pattern)=>{const r=await call(name,args);assert.equal(r.isError,true,JSON.stringify(r));if(pattern)assert.match(JSON.stringify(r),pattern);return r;};
const ticket=(nodeId,toolName,target,methodFamily='unit-read')=>good('dfir_triage',{action:'next',nodeId,toolName,target,methodFamily,successCondition:'取得可定位的测试证据'});
try{
 const first=join(root,'one.txt'),second=join(root,'two.txt'),archive=join(root,'secret.zip');
 await writeFile(first,'first=1\n');await writeFile(second,'second=2\n');
 await good('dfir_scope',{action:'intake'});await bad('read_file',{path:first},/先 dfir_open/);
 await bad('dfir_open',{caseName:'bad',evidence:[{path:root,kind:'directory'}],questions:[]},/Workspace is not evidence/);
 const caseDir=join(root,'case');await good('dfir_open',{caseName:'strict',caseDir,evidence:[{path:first,kind:'file'}],questions:[{id:'Q1',text:'第一个字段',evidenceRefs:['ev-1']},{id:'Q2',text:'第二个字段',evidenceRefs:['ev-1']}]});
 const flow=flowFor(agent.session);
 await bad('read_file',{path:first},/triage next/);assert.equal(reads,0);
 await ticket('Q1','read_file','ev-1 one.txt');await good('read_file',{path:first});assert.equal(reads,1);
 await good('dfir_triage',{action:'finish',outcome:'evidence',artifactPath:first,locator:'line 1'});
 await ticket('Q1','read_file','ev-1');await bad('dfir_triage',{action:'finish',outcome:'evidence',artifactPath:first,locator:'line 1'},/has not executed/);
 await ticket('Q1','read_file',first,'corrected-target');await good('read_file',{path:first});assert.equal(reads,2);
 await bad('todo_write',{},/authoritative/);await bad('write_file',{path:join(caseDir,'runtime-state.json')},/versioned|只读/);assert.equal(writes,0);
 await good('dfir_scope',{action:'add-evidence',path:second,kind:'file',reason:'用户明确新增第二个关联材料，用于第二题'});
 assert.equal(hashValue(JSON.parse(await readFile(join(caseDir,'execution-plan.json'),'utf8'))),flow.state.planHash,'scope revision hash');
 const fp=flow.state.fingerprint;const cold=new LiteFlow(flow.id);await cold.restoreBinding();assert.equal(cold.state.fingerprint,fp);await cold.resume();
 assert.equal(flow.state.phase,'ready',JSON.stringify(flow.card()));
 await good('dfir_scope',{action:'question',questionId:'Q2',evidenceRefs:['ev-2'],dependsOn:['Q1'],reason:'第二题仅使用第二个文本，并依赖第一题结果'});
 assert.deepEqual(flow.plan.nodes.find(n=>n.id==='Q2').evidenceRefs,['ev-2']);assert.deepEqual(flow.plan.nodes.find(n=>n.id==='Q2').dependsOn,['Q1']);
 const alias=join(root,'one-copy.txt');await copyFile(first,alias);await good('dfir_scope',{action:'alias',path:alias,evidenceRef:'ev-1',reason:'原件只读副本，完整 SHA256 验证一致'});
 await bad('dfir_scope',{action:'alias',path:second,evidenceRef:'ev-1',reason:'故意错误的副本必须被拒绝'},/hash-match/);
 await good('dfir_scope',{action:'artifact-root',path:join(root,'outputs'),reason:'本次专用导出目录，便于外部工具保存产物'});
 await bad('dfir_scope',{action:'artifact-root',path:root,reason:'父目录覆盖检材，应拒绝'},/overlap evidence/);
 // Interrupted action is reconciled rather than silently launched twice.
 await ticket('Q1','read_file',first,'interrupted-read');flow.begin('read_file',[first]);await flow.flush();
 const restarted=new LiteFlow(flow.id);await restarted.restoreBinding();await restarted.resume();
 const resource=Object.keys(restarted.state.resources).find(id=>restarted.state.resources[id].status==='outcome-unknown');assert.ok(resource);
 assert.match((await restarted.next({nodeId:'Q1'})).reason,/reconcile/);
 await restarted.reconcile({resourceId:resource,resourceStatus:'settled',artifactPath:first,note:'测试中核实读取已经完成，保存原始文件作为回执'});
 assert.equal(restarted.state.resources[resource].status,'settled');
 flow.state.active=null;await flow.flush();
 // A supplied leading-zero key is really verified/extracted after compaction.
 await writeFile(join(root,'payload.txt'),'plaintext verified\n');
 await promisify(execFile)(resolveSevenZip(),['a','-tzip','-mem=ZipCrypto','-p00427','-y',archive,'payload.txt'],{cwd:root,windowsHide:true});
 await good('dfir_scope',{action:'add-evidence',path:archive,kind:'archive',reason:'新增本次生成的五位数字加密样例，验证密钥流程'});
 await good('dfir_scope',{action:'question',questionId:'Q1',evidenceRefs:['ev-1','ev-3'],reason:'第一题增加压缩包验证步骤，明确绑定第三份材料'});
 flow.observe({seq:600,type:'compaction/start',data:{compactionId:'key-test'}});await flow.snapshot('before-summary');flow.observe({seq:601,type:'compaction/end',data:{compactionId:'key-test'}});
 await bad('dfir_archive',{action:'unlock',path:archive,password:'00427',evidenceRefs:['ev-3']},/resume/);
     // ISSUE-002: resume must reach the host as pure JSON (no undefined fields),
     // else the caller reads "value is not lossless JSON" and retries a recovery
     // that already succeeded.
     const resumed=await good('dfir_checkpoint',{action:'resume'});
     assert.deepEqual(resumed,JSON.parse(JSON.stringify(resumed)),'resume result must be lossless JSON');
 flow.state.resources['crack-job']={kind:'job',nodeId:'Q1',target:archive,methodFamily:'digits5',status:'in-flight'};
 await ticket('Q1','dfir_archive',archive,'known-key-verify');
 const unlocked=await good('dfir_archive',{action:'digits5',path:archive,password:'00427',evidenceRefs:['ev-3']});
 assert.equal(kills,1);assert.equal(flow.state.resources['crack-job'].status,'cancelled');
 const key=Object.values(flow.state.keys).find(k=>k.target===archive);assert.equal(key.status,'decrypted');
 const receipt=JSON.parse(await readFile(key.artifactPath,'utf8'));assert.equal(receipt.candidateCount,1);assert.equal(receipt.passwordSource,'supplied');assert.equal(receipt.sha256,await hashFile(archive));
 assert.match(await readFile(join(receipt.extracted,'payload.txt'),'utf8'),/plaintext verified/);
 await bad('dfir_triage',{action:'next',nodeId:'Q1',toolName:'dfir_archive',target:archive,methodFamily:'digits5',successCondition:'不应再次爆破'},/Verified key exists/);
 const fake=join(caseDir,'artifacts','fake.json');await mkdir(join(caseDir,'artifacts'),{recursive:true});await writeFile(fake,JSON.stringify({verified:true,sha256:'bad',verificationMethod:'fake'}));
 await bad('dfir_triage',{action:'key',target:archive,keyStatus:'verified',artifactPath:fake,evidenceRef:'ev-3'},/cannot be silently downgraded|exact target hash/);
 await bad('job_kill',{job_id:'unrelated'},/registered/);
 // Failure must survive the following compaction/end and prune events.
 flow.state.phase='checkpoint_failed';flow.observe({seq:602,type:'compaction/end',data:{compactionId:'key-test'}});flow.observe({seq:603,type:'compaction/prune',data:{}});assert.equal(flow.state.phase,'checkpoint_failed');
 console.log('Strict v4.1 runtime passed: intake/scope/alias/plan revisions, target correction, protected state, interrupted reconciliation, real known-key extraction after compaction, job cancellation, no repeated cracking, failed recovery stays closed.');
}finally{await handle.dispose();flows.delete(agent.session.id);await rm(root,{recursive:true,force:true});}
