/** Session-10 regressions on the real DSH ToolRuntime; GES/BootMagix are fixture services. */
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {hostRuntime,ScriptedAdapter} from './host-runtime.mjs';
import {registerTools} from '../lib/tools.js';
import {flowFor,flows,LiteFlow} from '../lib/lite-flow.js';
import {appendAnswer,readAnswers,readCase} from '../lib/case-store.js';
import {questionCoverage,finishQuestionTransition} from '../lib/lite-task.js';
import {cleanGesPath} from '../lib/lite-ges-contract.js';
import {toolFailed,runtimeSignals} from '../lib/lite-observation.js';
import {startVm} from '../lib/emulate.js';

const root=await mkdtemp(join(tmpdir(),'dfir-session10-0142-'));
process.env.DFIR_BINDINGS_DIR=join(root,'bindings');
// `dfir_report` triggers auto experience capture, which writes into the DSH
// wiki (`wikiRoot()`). Redirect it: an unisolated report test leaves case
// patterns in the live profile, and those then show up as real experience.
process.env.DFIR_WIKI_DIR=join(root,'wiki');
const a=join(root,'Server01.E01'),b=join(root,'Server02.E01'),caseDir=join(root,'case');
await writeFile(a,'synthetic original A');await writeFile(b,'synthetic original B');await mkdir(join(root,'mount-a'));await mkdir(join(root,'mount-b'));
let nativeReads=0,shellBodies=0,preflightCount=0,preflightReady=true,humanSelection='跳过 S13，只做其余19题';const gesCalls=[];
const gesRunner=async argv=>{
 gesCalls.push(argv);
 const pos=argv.findIndex(s=>['status','evidence','ls','read','grep','glob','copy'].includes(s)),command=argv[pos];
 let data;
 if(command==='status')data={cid:1,ges_url:'http://127.0.0.1:8579',evidence_mounts:[{eid:6,route:'/evidence_mounts/eid-6/',mount_point:join(root,'mount-a')},{eid:7,route:'/evidence_mounts/eid-7/',mount_point:join(root,'mount-b')}]};
 else if(command==='evidence'){const path=argv[argv.indexOf('--path')+1];data={evidences:[{eid:path===a?6:7,name:path===a?'Server01.E01':'Server02.E01',path,status:'complete'}]};}
 else if(command==='ls' && argv[pos+1]==='/case/')data={entries:[{path:'/case/6/  (5项, 共55230条)',is_dir:true},{path:'/case/7/',is_dir:true}]};
 else if(command==='read'){
  const path=argv[pos+1];
  if(path.includes('检材信息'))return {ok:true,stdout:`原始路径,检材ID\n"${path.startsWith('/case/6/')?a:b}",${path.startsWith('/case/6/')?6:7}`,stderr:''};
  return {ok:true,stdout:path.includes('runtime')?'DQ_RUNTIME_FIFO: /run/dq-runtime/secret/runtime.keys.fifo\n/run/dq-runtime missing from static disk':'image=dqmain/app-runtime:3.4.6-keyfix1\ncontainer=dqmain-app-1',stderr:''};
 }else data={entries:[{path:'/case/6/docker/',is_dir:true}],source_complete:true,next_offset:null,total:1};
 return {ok:true,stdout:JSON.stringify(data),stderr:''};
};
const ctx=await hostRuntime(new ScriptedAdapter(async()=> 'ok'));
ctx.provide('workingDirectory');ctx.set('workingDirectory',{get:()=>root});
for(const [name,execute] of [
 ['read',async args=>{nativeReads++;return {text:await readFile(args.file_path,'utf8')};}],
 ['ops_bash',async args=>{shellBodies++;return {stdout:args.command.includes('cli-error')?'ERROR (ls): outside root directory':'observed shell result',exit_code:0,command:args.command};}],
 ['ask_user_question',async()=>({answers:[{id:'ocr',selected:[humanSelection]} ]})],
])ctx.tools.register(defineTool({name,description:'native-name fixture',parameters:{file_path:{type:'string'},command:{type:'string'}},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},execute}));
registerTools(ctx,{ modelClass: 'unknown', liteOptions:{gesRunner,emulationPreflight:async()=>{preflightCount++;return {ok:preflightReady,ready:preflightReady,action:'preflight',warnings:preflightReady?[]:['fixture master unavailable'],plans:[],output:'fixture environment, no VM launched'};}}});
const handle=await ctx.agents.create({sessionId:'session10-replay-'+randomUUID(),agentOptions:{provider:'test',model:'test',maxTokens:2048}}),agent=handle.agent;
const call=async(name,args)=>{const batch=await ctx.tools.execute({agent,calls:[{id:randomUUID(),name,arguments:JSON.stringify(args)}],signal:new AbortController().signal});return batch.results[0].result;};
const good=async(name,args)=>{const r=await call(name,args);assert.equal(r.isError,false,JSON.stringify(r));return r;};
const bad=async(name,args,pattern)=>{const r=await call(name,args);assert.equal(r.isError,true,JSON.stringify(r));assert.match(JSON.stringify(r),pattern);return r;};
const ticket=(questionId,toolName,target,methodFamily='parsed-query',route)=>good('dfir_triage',{action:'next',questionId,toolName,target,methodFamily,...(route?{route}:{}),successCondition:'取得本题可定位证据并保存实际输出'});
const value=result=>result.value || JSON.parse(result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n'));
try{
 await writeFile(join(root,'questions.md'),'S1-S20，S13 已由用户跳过');
 await good('dfir_scope',{action:'intake',path:join(root,'questions.md')});
 await good('dfir_open',{caseName:'session10 replay',caseDir,evidence:[{path:a,kind:'server'},{path:b,kind:'server'}],questions:[{id:'Q0',text:'读取题目清单并登记服务器题目（前置 intake）',topic:'intake'}]});
 const flow=flowFor(agent.session);
 await appendAnswer(caseDir,{questionId:'Q0',answer:'intake complete',basis:'legacy fixture',evidenceRefs:['ev-1'],status:'answered'});
 const oldAnswers=await readFile(join(caseDir,'answers.jsonl'),'utf8');
 const earlyReport=await good('dfir_report',{});assert.match(JSON.stringify(earlyReport),/正式题单尚未/);assert.doesNotMatch(JSON.stringify(earlyReport),/1\/1 题已答/);
 assert.equal((await flow.next()).intakeRequired,true);
 await good('ask_user_question',{});assert.ok(flow.state.pendingExclusions.includes('S13'));assert.match(flow.card().recentSteers.at(-1).message,/S13/);
 const questions=Array.from({length:20},(_,i)=>({id:`S${i+1}`,text:`服务器第${i+1}题的具体字段`,topic:i<5?'server-config':i<12?'crypto-service':'database',evidenceRefs:[i<5?'ev-1':'ev-2']}));
 await good('dfir_scope',{action:'questions',questions,expectedQuestionIds:questions.map(q=>q.id),reason:'读完服务器真实题单，将旧 Q0 占位题迁移为 S1-S20'});
 const c=await readCase(caseDir);assert.equal(c.questions.length,20);assert.equal(c.retiredQuestions[0].id,'Q0');assert.equal(c.questions.find(q=>q.id==='S13').excluded,true);
 assert.equal((await readFile(join(caseDir,'answers.jsonl'),'utf8')),oldAnswers,'migration preserves immutable answer history');
 assert.equal(questionCoverage(c,await readAnswers(caseDir)).required,19);
 const cp=JSON.parse(await readFile(join(caseDir,'checkpoint-plan.json'),'utf8'));assert.equal(cp.groups.flatMap(g=>g.questionIds).length,20);assert.ok(cp.groups.length>1);
 await bad('dfir_triage',{action:'plan',reason:'拒绝用空题号绕过服务器答题任务',nodes:[...flow.plan.nodes,{id:'empty',questionIds:[],evidenceRefs:['ev-1']}]},/sharedFor/);
 await bad('dfir_scope',{action:'questions',questions:[questions[0],questions[0]],reason:'重复题号应在修改前拒绝'},/Duplicate/);
 for(const ref of ['ev-1','ev-2'])await good('dfir_source',{action:'inspect',evidenceRef:ref});
 const source=JSON.parse(await readFile(join(caseDir,'scope.json'),'utf8')).sources['ev-1'];assert.equal(source.parsedRoot,'/case/6/');assert.ok(source.parsedCatalogArtifact);assert.ok(gesCalls.some(argv=>argv.includes('/case/6/检材信息/data.csv')));assert.ok(!gesCalls.some(argv=>argv.some(s=>s.includes('条)/'))));
 await bad('dfir_source',{action:'fallback',evidenceRef:'ev-1',reason:'只列根目录不能证明解析不覆盖'},/query/);
 await ticket('S4','dfir_source','ev-1');await good('dfir_source',{action:'query',evidenceRef:'ev-1',command:'ls',path:'/evidence_mounts/eid-6/'});
 await bad('dfir_source',{action:'fallback',evidenceRef:'ev-1',reason:'挂载根目录为空，想直接转本地工具'},/query/);
 await ticket('S4','dfir_source','ev-1');await bad('dfir_source',{action:'query',evidenceRef:'ev-2',command:'read',path:'/case/7/docker/data.csv'},/target differs|different question evidence scope/);
 await ticket('S4','dfir_source','ev-1');await good('dfir_source',{action:'query',evidenceRef:'ev-1',command:'read',path:'/case/6/docker/data.csv',offset:20,limit:30});
 assert.ok(gesCalls.some(argv=>argv.includes('--offset') && argv.includes('20') && argv.includes('30')));
 assert.equal(flow.state.lastAction.outcome,'observed');assert.ok(flow.state.lastAction.artifactPath);
 await good('dfir_answer',{questionId:'S4',answer:'dqmain-app-1',basis:'/case/6/docker/data.csv 第2行 container=dqmain-app-1',evidenceRefs:['ev-1'],confidence:'high'});
 await good('dfir_source',{action:'fallback',evidenceRef:'ev-1',reason:'已读取 docker 解析数据，独立日志字段需要本地工具补充',query:'rg'});
 await ticket('S1','read','ev-1','native-read');await bad('read',{file_path:'/case/6/docker/data.csv'},/虚拟路径/);
 await ticket('S1','read','ev-1','native-read');await good('read',{file_path:a});assert.equal(nativeReads,1);
 await ticket('S1','ops_bash','ev-1','ges-shell');const shell=await good('ops_bash',{command:'ges read /case/6/docker/data.csv'});assert.match(JSON.stringify(shell),/MSYS_NO_PATHCONV/);assert.match(JSON.stringify(shell),/MSYS2_ARG_CONV_EXCL/);
 await ticket('S1','ops_bash','ev-1','ges-cli-error');await bad('ops_bash',{command:'ges cli-error'},/reported an error/);assert.equal(flow.state.lastAction.outcome,'error','pipeline exit=0 must not hide the GES error');
 assert.equal(shellBodies,2);
 // Runtime clues force actual preflight, survive compaction, and cannot be renamed away.
 await ticket('S7','dfir_source','ev-2');await good('dfir_source',{action:'query',evidenceRef:'ev-2',command:'read',path:'/case/7/crypto/runtime.csv'});
 assert.ok(Object.values(flow.state.runtimeHints).some(h=>h.status==='needs_preflight'));
 await bad('dfir_triage',{action:'next',questionId:'S7',toolName:'ops_bash',target:'ev-2',methodFamily:'keep-static',successCondition:'不应继续静态'},/preflight/);
 flow.observe({seq:600,type:'compaction/start',data:{compactionId:'runtime-clue'}});await flow.snapshot('before-summary');flow.observe({seq:601,type:'compaction/end',data:{compactionId:'runtime-clue'}});
 await bad('dfir_source',{action:'prepare',evidenceRef:'ev-2',capability:'emulation'},/resume/);await good('dfir_checkpoint',{action:'resume'});
 await good('dfir_source',{action:'prepare',evidenceRef:'ev-2',capability:'emulation'});
 await good('dfir_emulate',{action:'preflight',evidenceRefs:['ev-2'],imagePaths:[b]});assert.equal(preflightCount,1,'preflight does not require static fallback or a key');
 await bad('dfir_triage',{action:'route-review',questionId:'S7',route:'static',reason:'环境已就绪仍继续静态应当拒绝',unblockCondition:'并无真实环境阻塞'},/cannot silently/);
 await good('dfir_triage',{action:'route-review',questionId:'S7',route:'emulate',reason:'真实工具结果发现运行时密钥 FIFO，需要运行态获取'});
 await bad('dfir_triage',{action:'next',questionId:'S7',toolName:'ops_bash',target:'ev-2',route:'emulate',methodFamily:'renamed-static',successCondition:'不能换名字代替 VM'},/实际创建/);
 await ticket('S7','dfir_emulate','ev-2','vm-create','emulate');await good('dfir_triage',{action:'finish',outcome:'cancelled'});
 const vmDir=join(caseDir,'artifacts','vms','fixture');await mkdir(vmDir,{recursive:true});const vmx=join(vmDir,'vm.vmx');await writeFile(vmx,'fixture only; not a real VM');
 await flow.vmResult(['ev-2'],{ok:true,vm:{location:vmDir},started:false});
 assert.ok(Object.values(flow.state.runtimeHints).some(h=>h.status==='emulation_created'));
 await bad('dfir_triage',{action:'next',questionId:'S7',toolName:'ops_bash',target:'ev-2',route:'emulate',methodFamily:'created-is-not-started',successCondition:'仅创建不能当作已经启动'},/仅创建未启动/);
 const start=await startVm({vmx},async(program,argv)=>{assert.equal(argv[0],'start');assert.equal(argv[1],vmx);assert.equal(argv[2],'nogui');return {ok:true,stdout:'fixture start; no actual VM launched'};});assert.equal(start.ok,true);
 await flow.vmResult(['ev-2'],{ok:true,vm:{location:vmDir},started:true});assert.ok(Object.values(flow.state.runtimeHints).some(h=>h.status==='emulation_active'));
 assert.equal(JSON.parse(await readFile(join(caseDir,'scope.json'),'utf8')).sources['ev-2'].fallback,null);
 await ticket('S7','ops_bash','ev-2','vm-guest-probe','emulate');await good('ops_bash',{command:'ssh bound-case-vm verify-service'});
 await ticket('S8','dfir_source','ev-2');await good('dfir_source',{action:'query',evidenceRef:'ev-2',command:'read',path:'/case/7/crypto/runtime.csv'});
 preflightReady=false;await good('dfir_emulate',{action:'preflight',evidenceRefs:['ev-2'],imagePaths:[b]});
 await bad('dfir_triage',{action:'route-review',questionId:'S8',route:'emulate',reason:'预检实际失败不应盲目启动仿真'},/preflight is blocked/);
 await good('dfir_triage',{action:'route-review',questionId:'S8',route:'static',reason:'实际预检显示 master 未运行，仅继续可独立验证的静态字段',unblockCondition:'启动本机 BootMagix master 后重做预检，再取得运行态证据'});
 await ticket('S8','read','ev-2','bounded-static','static');await good('dfir_triage',{action:'finish',outcome:'cancelled'});
 // Plan renaming and splitting preserve budgets for the same real question.
 for(let i=0;i<12;i++){
   await flow.next({questionId:'S2',toolName:'read',target:a,methodFamily:'distinct-'+i,successCondition:'budget fixture'});flow.begin('read',[a]);await flow.finish({outcome:'observed'});
 }
 await good('dfir_triage',{action:'plan',nodes:flow.plan.nodes.map(n=>n.questionIds.includes('S2')?{...n,id:'renamed-S2'}:n),reason:'测试同一真实题号在节点更名后仍继承静态预算'});
 await good('dfir_triage',{action:'next',questionId:'S2',toolName:'read',target:'ev-1',methodFamily:'fresh-label',successCondition:'不得重置预算'});await good('dfir_triage',{action:'finish',outcome:'cancelled'});
 await ticket('S3','read','ev-1','independent-question');await good('dfir_triage',{action:'finish',outcome:'cancelled'});
 flow.state.workBudgets.S3.wallMs=600001;
 await good('dfir_triage',{action:'next',questionId:'S3',toolName:'read',target:'ev-1',methodFamily:'wall-limit',successCondition:'推理墙钟时间不能被忽略'});await good('dfir_triage',{action:'finish',outcome:'cancelled'});
 await good('dfir_triage',{action:'plan',reason:'以共享前置回执解锁依赖题，不能只创建空节点却永远无法完成',nodes:[...flow.plan.nodes.map(n=>n.questionIds.includes('S5')?{...n,dependsOn:['shared-key']}:n),{id:'shared-key',questionIds:[],sharedFor:['S5'],evidenceRefs:['ev-1'],dependsOn:[],route:'static'}]});
 assert.equal((await flow.next({questionId:'S5'})).reason.startsWith('no-ready-node'),true);
 await good('dfir_triage',{action:'next',nodeId:'shared-key',toolName:'read',target:'ev-1',methodFamily:'shared-key-read',successCondition:'取得可复核的共享前置回执'});await good('read',{file_path:a});
 await good('dfir_triage',{action:'finish',outcome:'evidence',nodeComplete:true,artifactPath:flow.state.lastAction.artifactPath,locator:'result.text'});
 assert.equal(flow.state.nodes['shared-key'].status,'done');await ticket('S5','read','ev-1','after-shared-key');await good('dfir_triage',{action:'finish',outcome:'cancelled'});
 const report=await good('dfir_report',{});assert.match(JSON.stringify(report),/正式回答 1\/19/);assert.match(JSON.stringify(report),/任务完成：否/);
 const markdown=await readFile(join(caseDir,'report.md'),'utf8');assert.match(markdown,/S13.*用户明确跳过/);assert.doesNotMatch(markdown,/\| Q0 \|/);
 humanSelection='取消跳过 S13，现在回答 S13';await good('ask_user_question',{});assert.equal((await readCase(caseDir)).questions.find(q=>q.id==='S13').excluded,false);assert.equal(flow.card().task.required,20);
 humanSelection='继续跳过 S13，只做其余19题';await good('ask_user_question',{});assert.equal((await readCase(caseDir)).questions.find(q=>q.id==='S13').excluded,true);assert.equal(flow.card().task.required,19);
 const cold=new LiteFlow(flow.id);await cold.restoreBinding();await cold.resume();assert.equal(cold.state.workBudgets.S2.staticActions,12);assert.ok(Object.values(cold.state.runtimeHints).some(h=>h.status==='emulation_active'));
 // An interrupted multi-file question transaction is completed from its saved intent.
 const intent=JSON.parse(await readFile(join(caseDir,'question-transition.json'),'utf8'));intent.status='applying';intent.after.questionRevision++;intent.after.questions.push({id:'S21',text:'新增的独立关联题',evidenceRefs:['ev-1']});intent.after.taskManifest.expectedQuestionIds.push('S21');intent.nodes.push({id:'S21',questionIds:['S21'],evidenceRefs:['ev-1'],dependsOn:[],route:'static'});await writeFile(join(caseDir,'question-transition.json'),JSON.stringify(intent));
 assert.equal((await readCase(caseDir)).questions.length,20);assert.equal(await finishQuestionTransition({caseDir,flow}),true);assert.equal((await readCase(caseDir)).questions.length,21);
 assert.equal(cleanGesPath('/case/6/  (5项, 共55230条)'),'/case/6/');assert.equal(cleanGesPath('/case/6/a (draft).txt'),'/case/6/a (draft).txt');
 assert.equal(cleanGesPath('/case/6/  (5项, 共55230条)/docker/data.csv'),'/case/6/docker/data.csv');
 assert.equal(toolFailed({output:'ERROR (read): no data',exit_code:0}),true);assert.deepEqual(runtimeSignals('runtime.keys.fifo /run/dq-runtime/secret/runtime.keys.fifo'),['runtime-key-fifo','volatile-runtime-path']);
 console.log('Session-10 v0.14.2 passed: placeholder migration/history, user S13 exclusion via human tool receipt, truthful report denominator, decorated GES path, exact same-evidence aliases and cross-evidence rejection, parsed-data fallback gate, native read name, MSYS env, pipeline error classification, runtime-clue preflight after compaction, actual-VM route enforcement, rename-proof budgets and restartable question transaction. Services are fixtures; no VM was launched.');
}finally{await handle.dispose();flows.delete(agent.session.id);await rm(root,{recursive:true,force:true});}
