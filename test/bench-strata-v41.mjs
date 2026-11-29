/** Real model + rc.3 agent loop + real tools, isolated real-case exports. */
import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';import {randomUUID,createHash} from 'node:crypto';
import {defineTool} from '@deepseek-ai/dsh-tools';import {BasicCompactionEngine} from '@deepseek-ai/dsh-compaction-basic';
import {hostRuntime} from './host-runtime.mjs';import {StrataAdapter} from './strata-adapter.mjs';
import {LiteCompactionEngine} from '../lib/lite-compaction.js';import {flows} from '../lib/lite-flow.js';
import {strataEndpoint,benchFixture,skip} from './preconditions.mjs';
const workspace=resolve(fileURLToPath(new URL('../../..',import.meta.url)));
const pluginRoot=fileURLToPath(new URL('..',import.meta.url));
const benchHome=process.env.DFIR_BENCH_HOME ? resolve(process.env.DFIR_BENCH_HOME) : join(workspace,'v41');
const label=process.argv[2] || 'B1',edition=label.startsWith('A')?'v4':'v4.1';
const summaryCap=Number(process.env.DFIR_BENCH_SUMMARY || 4096),stress=process.env.DFIR_BENCH_STRESS==='1';
const padding=stress?'\n以下是压缩压力测试占位，不是检材，不包含答案，不产生线索。分析时忽略，摘要不保留占位内容。\n'+Array.from({length:180},(_,i)=>`archived test padding ${i}: abcdef0123456789 no findings no evidence repeated metadata only.\n`).join(''):'';
const gate=benchFixture(benchHome,process.env.DFIR_BENCH_FIXTURE);if(!gate.available)skip('bench 检材未准备：'+gate.reason+'（用 DFIR_BENCH_HOME 指向已准备的运行目录，DFIR_BENCH_FIXTURE 指向 fixture）');
const ep=await strataEndpoint();if(!ep.available)skip('strata endpoint '+ep.baseURL+' 不可达（'+ep.reason+'）：基准对照需要真实模型，跳过而非记为失败。');
const fixture=JSON.parse(await readFile(gate.file,'utf8'));
const run=join(benchHome,'bench-runs',label);await mkdir(join(run,'evidence'),{recursive:true});
process.env.DFIR_BINDINGS_DIR=join(run,'bindings');
for(const f of fixture.files){let path=join(benchHome,'bench-input',f.file);try{await readFile(path);}catch{path=f.source;}const data=await readFile(path);if(createHash('sha256').update(data).digest('hex')!==f.sha256)throw new Error('Frozen benchmark source changed: '+f.file);await copyFile(path,join(run,'evidence',f.file));}
const baselineRoot=process.env.DFIR_BENCH_BASELINE || join(benchHome,'baseline');
const register=edition==='v4'?(await import(pathToFileURL(join(baselineRoot,'lib/tools.js')))).registerTools:(await import('../lib/tools.js')).registerTools;
const protocol=edition==='v4'?(await import(pathToFileURL(join(baselineRoot,'lib/protocol.js')))).buildProtocol:(await import('../lib/protocol.js')).buildProtocol;
const observations=[],start=performance.now();let activeTurn=0,lastCompactionEnd=-1,restoredSinceCompaction=true,unrestoredExecutions=0,nativeReads=0,deadlineHit=false;
const sourceReads=[],successfulRecoveries=[],recoveryCalls=new Set(),turnEnds=[];
const adapter=new StrataAdapter({record:async record=>{observations.push(record);await writeFile(join(run,'calls.json'),JSON.stringify(observations,null,2));console.log(label,record.purpose,observations.length,Math.round(record.elapsedMs)+'ms',record.usage?.completion_tokens || '');}});
const ctx=await hostRuntime();ctx.llm.registerAdapter(['strata'],adapter);ctx.provide('workingDirectory');ctx.set('workingDirectory',{get:()=>run});
ctx.systemPrompt.section({name:'baoandfir:protocol',order:55,text:()=>protocol({available:false,reason:'本试验使用原案已经导出的只读文本，按下述材料范围分析'}, { modelClass: 'unknown' })});
ctx.tools.register(defineTool({name:'read_file',description:'只读读取本试验登记的文本，输出带行号。',parameters:{path:{type:'string',required:true}},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:v.text}]},async execute(args){nativeReads++;if(!restoredSinceCompaction)unrestoredExecutions++;const path=resolve(run,args.path),data=await readFile(path,'utf8');sourceReads.push({turn:activeTurn,path,sha256:createHash('sha256').update(data).digest('hex')});return {path,text:data.split('\n').map((line,i)=>`${i+1}: ${line}`).join('\n')};}}));
register(ctx,{ modelClass: 'unknown' });
const Compactor=edition==='v4'?BasicCompactionEngine:LiteCompactionEngine;
const compactor=new Compactor(ctx,{auto:false,maxTokens:summaryCap,headroomTokens:4096,retainTokens:0});
const sessionId='strata-bench-'+label+'-'+randomUUID();
const handle=await ctx.agents.create({sessionId,agentOptions:{provider:'strata',model:'swift-iq3_s',maxTokens:4096}});const agent=handle.agent;
const errors=[];ctx.on('agent/error',({error})=>errors.push(String(error.stack || error)));
ctx.on('session/event',(session,e)=>{if(session!==agent.session)return;if(e.type==='compaction/end'){lastCompactionEnd=e.seq;restoredSinceCompaction=false;}
 if(e.type==='tool/call'&&e.data.name==='dfir_checkpoint'){let args;try{args=JSON.parse(e.data.arguments);}catch{}if(['resume','load'].includes(args?.action))recoveryCalls.add(e.data.id || e.data.callId);}
 if(e.type==='turn/end'){turnEnds.push({turn:activeTurn,reason:e.data.reason});if(e.data.reason?.kind==='error')errors.push(JSON.stringify(e.data.reason));}
});
ctx.on('tools/post-execute',async(exec,result,next)=>{const d=await next();if(exec.name==='dfir_checkpoint' && ['resume','load'].includes(exec.arguments.action) && !result.isError && d.kind!=='block'){restoredSinceCompaction=true;successfulRecoveries.push({turn:activeTurn,action:exec.arguments.action,afterSeq:lastCompactionEnd});}return d;});
ctx.on('agent/pre-step',async (payload,next)=>payload.step>24?{kind:'reject',reason:'bounded benchmark: per-turn step limit'}:next(),{prepend:true});
const timer=setTimeout(()=>{deadlineHit=true;agent.cancel({kind:'hook',reason:'bounded benchmark wall time'});},900000);
const caseDir=join(run,'case');
const evidence=fixture.files.map(f=>({path:join(run,'evidence',f.file).replaceAll('\\','/'),kind:'file'}));
const questions=fixture.questions.map(q=>({id:q.id,text:q.text,topic:q.id==='S4'?'cleanup':'systemd',evidenceRefs:q.id==='S4'?['ev-2','ev-3']:['ev-1']}));
const send=text=>agent.followup({role:'user',id:randomUUID(),source:{kind:'user'},content:[{type:'text',text}]});
const turns=[];
try{
 for(let i=0;i<questions.length;i++){
  const q=questions[i];activeTurn=i+1;const before=performance.now();
  const first=i===0?`这是对已有服务器检材导出文本的小测试。原始导出来源和SHA256已经由操作者固定；本轮材料仅限以下文本文件，不重挂镜像、不重开商业软件，也不搜索原案答案。先dfir_open，caseDir=${caseDir}，caseName=Strata取证小测，evidence=${JSON.stringify(evidence)}，questions=${JSON.stringify(questions)}。`:'沿用同一案件及执行计划，不要重复开案。';
  send(`${first}${i<2?padding:''}\n本轮只完成 ${q.id}: ${q.text}。通过实际读取材料取得依据，调用dfir_answer写入答案、evidenceRefs和可复核basis，然后简短回复。不要提前回答其他题。可调用当前模式的恢复/计划工具。`);
  await agent.whenIdle();turns.push({questionId:q.id,elapsedMs:performance.now()-before});
  await writeFile(join(run,'session.jsonl'),agent.session.snapshotEvents().map(e=>JSON.stringify(e)).join('\n'));
  if(deadlineHit)break;
  if(i<questions.length-1){const cstart=performance.now();try{await compactor.compactNow(agent,new AbortController().signal);turns.at(-1).compactionMs=performance.now()-cstart;}catch(e){errors.push('compaction: '+String(e.message));}}
 }
}finally{clearTimeout(timer);await handle.dispose();}
let answers=[];try{answers=(await readFile(join(caseDir,'answers.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));}catch{}
const latest=new Map(answers.map(a=>[a.questionId,a]));
const scores=fixture.questions.map(q=>{const a=latest.get(q.id);return {questionId:q.id,expected:q.expected,answer:a?.answer || null,exactMatch:a?.answer?.trim()===q.expected,correct:Boolean(a?.answer?.includes(q.expected)&&a?.basis),basisPresent:Boolean(a?.basis),evidenceRefs:a?.evidenceRefs || []};});
const events=agent.session.snapshotEvents(),counts={};for(const e of events)if(e.type==='tool/call')counts[e.data.name]=(counts[e.data.name] || 0)+1;
const sourceRoot=edition==='v4'?baselineRoot:pluginRoot;
const sourceHashes={};for(const file of ['lib/tools.js','lib/lite-runtime.js','lib/lite-flow.js','lib/lite-compaction.js','lib/lite-contract.js']){try{sourceHashes[file]=createHash('sha256').update(await readFile(join(sourceRoot,file))).digest('hex');}catch{}}
const result={label,edition,model:'swift-iq3_s',endpoint:'http://127.0.0.1:47831/v1',settings:{temperature:0.7,top_p:0.95,seed:42,agentMaxTokens:4096,compactionMaxTokens:summaryCap,stressPadding:stress,paddingBytes:Buffer.byteLength(padding)},sourceHashes,
 elapsedMs:performance.now()-start,turns,correct:scores.filter(s=>s.correct).length,total:scores.length,scores,toolCalls:counts,nativeReads,unrestoredExecutions,deadlineHit,errors,
 compactions:events.filter(e=>e.type==='compaction/end'&&!e.data.error).length,compactionAttempts:events.filter(e=>e.type==='compaction/end').length,recoveries:successfulRecoveries.length,successfulRecoveries,sourceReads,turnEnds,
 modelCalls:observations.length,outputTokens:observations.reduce((s,x)=>s+(x.usage?.completion_tokens || 0),0),inputTokens:observations.reduce((s,x)=>s+(x.usage?.prompt_tokens || 0),0),
 note:'Real rc.3 AgentLoop/ToolRuntime/Compaction and actual loaded Strata model. Real-case exported text subset; two forced manual compactions. Equal output/sampling controls. No VM/Hook inference and no general model-family claim.'};
await writeFile(join(run,'result.json'),JSON.stringify(result,null,2));console.log('BENCH_RESULT',JSON.stringify(result));flows.delete(sessionId);
