import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCase, appendAnswer } from '../lib/case-store.js';
import { LiteFlow } from '../lib/lite-flow.js';
const root=await mkdtemp(join(tmpdir(),'dfir-flow41-'));process.env.DFIR_BINDINGS_DIR=join(root,'bindings');
try {
 const evidence=join(root,'server.txt');await writeFile(evidence,'ExecStart=/opt/test/agent\n');
 const c=await createCase({baseDir:root,caseDir:'case',caseName:'flow',evidence:[{path:evidence,kind:'file'}],questions:[{id:'Q1',text:'系统启动路径',evidenceRefs:['ev-1']},{id:'Q2',text:'统计记录',evidenceRefs:['ev-1'],dependsOn:['Q1']}]});
 const flow=new LiteFlow('flow-test');await flow.bind(c.caseDir);
 // The anchor contract is pinned here on purpose. Every file snapshot() records
 // must be classified before it can lock a case: the three append-only ledgers,
 // the runtime state our own tools rewrite (re-baselined with an audit row), or
 // the hard-fail trio that must only change through the versioned API. A new
 // source that is quietly added to the anchor is how INC-008 happened in the
 // first place, so an unclassified file fails this assert instead of shipping.
 const anchored=Object.keys(JSON.parse(await readFile(join(c.caseDir,'recovery/LATEST.json'),'utf8')).sources).sort();
 const appendOnly=['answers.jsonl','claims.jsonl','progress.jsonl'];
 const runtime=['mounts.json','scope.json','triage.json','vms.json'];
 const hardFail=['case.json','checkpoint-plan.json','execution-plan.json'];
 const unclassified=anchored.filter(n=>!appendOnly.includes(n)&&!runtime.includes(n)&&!hardFail.includes(n));
 assert.deepEqual(unclassified,[],`锚点里出现未分类文件，先决定它属于 append-only / 运行时状态 / 硬失败：${unclassified.join(',')}`);
 assert.match(flow.authorize('read'),/triage next/);
 let action=await flow.next({toolName:'read',methodFamily:'config-read',target:evidence,successCondition:'读取ExecStart'});flow.begin('read');
 assert.match(flow.authorize('read'),/already started/);
 await flow.finish({outcome:'no_gain'});
 flow.observe({seq:10,type:'compaction/start',data:{compactionId:'c1'}});await flow.snapshot('before-summary');
 flow.observe({seq:12,type:'compaction/end',data:{compactionId:'c1'}});await flow.flush();
 assert.match(flow.authorize('read'),/resume/);await assert.rejects(flow.resume(0),/Stale/);
 await flow.resume(1);assert.equal(flow.state.phase,'ready');
 action=await flow.next({toolName:'read',methodFamily:'config-read',target:evidence,successCondition:'读取ExecStart'});flow.begin('read');await flow.finish({outcome:'no_gain'});
 assert.ok((await flow.next({toolName:'read',methodFamily:'config-read',target:evidence,successCondition:'同方法新尝试允许继续，实际重复由输入输出判断'})).action);await flow.finish({outcome:'cancelled'});
 for(let i=2;i<=6;i++){flow.observe({seq:20+i,type:'compaction/start',data:{compactionId:'c'+i}});await flow.snapshot('before-summary');flow.observe({seq:40+i,type:'compaction/end',data:{compactionId:'c'+i}});await flow.resume(i);}
 assert.equal(Object.values(flow.state.methods)[0].noGain,2);
 flow.observe({seq:60,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'很长的原始材料说明。'.repeat(1000)+'先使用火眼仿真'}]}});await flow.flush();
 assert.ok(flow.card().recentSteers.at(-1).message.length<800);assert.match(flow.card().recentSteers.at(-1).message,/先使用火眼仿真/);
 await assert.rejects(flow.next({toolName:'read',methodFamily:'new-name',target:evidence,route:'static',successCondition:'无视用户'}),/requires emulation/);
 action=await flow.next({toolName:'dfir_emulate',methodFamily:'boot',target:evidence,route:'emulate',successCondition:'客机服务可用'});flow.begin('dfir_emulate');await flow.finish({outcome:'error'});
 await appendAnswer(c.caseDir,{questionId:'Q1',answer:'/opt/test/agent',basis:'file line 1',evidenceRefs:['ev-1'],status:'answered'});await flow.project();
 assert.equal((await flow.next()).next.id,'Q2');
 // P0-1 / INC-012: a blocked node used to be a dead end — `next()` said done,
 // no lease could be issued, and blocked→pending had no transition at all.
 await appendAnswer(c.caseDir,{questionId:'Q2',answer:'',basis:'该卷被 BitLocker 挡住，取不到统计记录',evidenceRefs:['ev-1'],status:'blocked',unblockCondition:'拿到恢复密码后重开'});
 await flow.project();
 assert.equal(flow.state.nodes.Q2.status,'blocked');
 assert.equal(flow.diagnosticOpen(),true,'全部剩余题组 blocked 时诊断通道必须打开');
 const blockedNext=await flow.next();
 assert.equal(blockedNext.done,true);
 assert.equal(blockedNext.retryable,true,'blocked 题组必须可重试，不能只回 done');
 assert.deepEqual(blockedNext.blocked.map(b=>b.id),['Q2']);
 assert.match(blockedNext.reason,/reopen/);
 assert.match(JSON.stringify(flow.card().blockedNodes),/Q2/);
 await flow.reopen('Q2','补扫分区表后发现统计记录在另一个可读分区');
 assert.equal(flow.state.nodes.Q2.status,'pending');
 await flow.project();
 assert.equal(flow.state.nodes.Q2.status,'pending','答案未变时 project 不得把重开的节点立刻改回 blocked');
 assert.equal(flow.diagnosticOpen(),false);
 const reopened=await flow.next({toolName:'read',methodFamily:'config-read',target:evidence,successCondition:'重新检查统计记录'});
 assert.ok(reopened.action,'重开的题组必须能再次领到动作');
 await flow.finish({outcome:'no_gain'});
 // A new blocked answer re-blocks it: reopen is a one-shot, not an exemption.
 await appendAnswer(c.caseDir,{questionId:'Q2',answer:'',basis:'再次确认该卷仍不可读',evidenceRefs:['ev-1'],status:'blocked',unblockCondition:'仍需恢复密码'});
 await flow.project();
 assert.equal(flow.state.nodes.Q2.status,'blocked');
 assert.equal(flow.state.nodes.Q2.reopened,undefined);
 await assert.rejects(flow.reopen('NOPE','有足够长的理由说明为什么要重开'),/Unknown node/);
 await assert.rejects(flow.reopen('Q1','有足够长的理由说明为什么要重开'),/只有 blocked/);
 await assert.rejects(flow.reopen('Q2','短'),/reason/);
 const restored=new LiteFlow('flow-test');await restored.restoreBinding();assert.match(restored.gate(),/resume/);await restored.resume();
 assert.equal(restored.state.nodes.Q1.status,'done');assert.equal(Object.values(restored.state.methods)[0].noGain,2);
 restored.observe({seq:65,type:'compaction/start',data:{compactionId:'orphan'}});await restored.snapshot('orphan-before-summary');
 const orphan=new LiteFlow('flow-test');await orphan.restoreBinding();assert.equal(orphan.state.phase,'needs_resume');await orphan.resume();assert.equal(orphan.state.nodes.Q1.status,'done');
 // Runtime state that our own tools rewrite (scope.json) must re-anchor with an
// audit row instead of dead-locking the case — INC-008.
 const scopePath=join(c.caseDir,'scope.json');
 await writeFile(scopePath,JSON.stringify({version:4,caseId:c.caseId,fingerprint:restored.state.fingerprint,evidence:[],inspectedAt:'t0'}));
 await restored.snapshot('anchor-with-scope');
 await writeFile(scopePath,JSON.stringify({version:4,caseId:c.caseId,fingerprint:restored.state.fingerprint,evidence:[],inspectedAt:'t1'}));
 const rebind=new LiteFlow('flow-test');await rebind.restoreBinding();
 const recovered=await rebind.resume();
 assert.equal(rebind.state.phase,'ready','scope.json 漂移不应把案件锁成 recovery_failed');
 assert.deepEqual(recovered.rebaselinedSources,['scope.json']);
 assert.match(await readFile(join(c.caseDir,'progress.jsonl'),'utf8'),/recovery-rebaseline/);
 // Everything else stays fail-closed: an edit to case.json must never re-anchor.
 const casePath=join(c.caseDir,'case.json'),caseBytes=await readFile(casePath);
 await writeFile(casePath,Buffer.concat([caseBytes,Buffer.from('\n')]));
 const tampered=new LiteFlow('flow-test');await tampered.restoreBinding();
 await assert.rejects(tampered.resume(),/Recovery inconsistency: case\.json/);
 await writeFile(casePath,caseBytes);
 // Snapshot corruption must not be ignored in favour of a plausible old summary.
 const latest=JSON.parse(await readFile(join(c.caseDir,'recovery/LATEST.json'),'utf8'));await writeFile(join(c.caseDir,'recovery',latest.path,'state.json'),'{}');
 await assert.rejects(restored.resume(),/hash mismatch/);
 // A damaged or missing anchor must not be a dead end: silent resume fails
 // closed, confirmReanchor rebuilds it from disk with an audit row — INC-008.
 const damaged=new LiteFlow('flow-test');await damaged.restoreBinding();
 await assert.rejects(damaged.resume(),/hash mismatch/);
 const rebuilt=await damaged.resume(undefined,{reanchor:true});
 assert.equal(damaged.state.phase,'ready');assert.equal(rebuilt.reanchored,'stale-anchor');
 assert.match(await readFile(join(c.caseDir,'progress.jsonl'),'utf8'),/recovery-reanchor/);
 await rm(join(c.caseDir,'recovery'),{recursive:true,force:true});
 const stranded=new LiteFlow('flow-test');await stranded.restoreBinding();
 await assert.rejects(stranded.resume(),/Missing\/unsafe recovery pointer/);
 assert.equal(stranded.state.phase,'recovery_failed');
 assert.equal((await stranded.resume(undefined,{reanchor:true})).reanchored,'stale-anchor');
 assert.equal(stranded.state.phase,'ready');
 // A tool that rewrites an anchored file without queueing an event must still
 // re-anchor at the next step boundary (the report tool stamps case.json) — INC-008.
 const quiet=new LiteFlow('flow-test');await quiet.restoreBinding();
 await quiet.snapshot();
 const anchorBefore=JSON.parse(await readFile(join(c.caseDir,'recovery/LATEST.json'),'utf8')).id;
 const stamped=JSON.parse(await readFile(join(c.caseDir,'case.json'),'utf8'));
 stamped.reportGeneratedAt='2026-11-27T00:00:00.000Z';
 await writeFile(join(c.caseDir,'case.json'),JSON.stringify(stamped,null,2));
 await quiet.snapshot();
 const anchorAfter=JSON.parse(await readFile(join(c.caseDir,'recovery/LATEST.json'),'utf8')).id;
 assert.notEqual(anchorAfter,anchorBefore,'字节变了但 revision 没变，仍必须重拍锚点');
 const watcher=new LiteFlow('flow-test');await watcher.restoreBinding();
 await watcher.resume();
 assert.equal(watcher.state.phase,'ready');
 // A different chat must not pick up this case's execution state implicitly.
 await assert.rejects(new LiteFlow('silent-intruder').bind(c.caseDir),/already has execution state from another session/);
 const failing=new LiteFlow('disk-failure');await failing.bind(c.caseDir,{takeover:true});const original=failing.options;
 const rec=join(c.caseDir,'recovery');await rm(rec,{recursive:true,force:true});await writeFile(rec,'simulate ENOTDIR');
 await assert.rejects(failing.snapshot('failure'));assert.equal(failing.state.phase,'checkpoint_failed');assert.match(failing.gate(),/checkpoint_failed/);
 console.log('Flow v4.1 passed: six recoveries, persisted budgets/steers/dependencies, restart binding, runtime-source re-anchor, damaged-anchor rebuild, corruption and disk failure fail closed.');
}finally{await rm(root,{recursive:true,force:true});}
